// SPDX-License-Identifier: Apache-2.0
// The streaming target consumes the verified structured revision directly.
// A folded chip cannot use the default large-profile placement or code pager.
#include "tspc/Sched/Tang.h"
#include "tspc/IR/Program.h"
#include "tspc/Sched/Machine.h"
#include "llvm/Support/FileSystem.h"
#include "llvm/Support/JSON.h"
#include "llvm/Support/ToolOutputFile.h"

#include <algorithm>
#include <array>
#include <functional>
#include <map>
#include <numeric>
#include <optional>

using namespace mlir;

namespace tspc::sched {
namespace {
using llvm::json::Array;
using llvm::json::Object;

constexpr int Streams = 16; // IWS consumes 16 byte planes in one cycle.
constexpr int WordBits = 20;
constexpr int Hemisphere = 44;

struct Route {
  int west, east; // one free quad on each side
  int first, period;
  std::string rows;
  std::array<int, Streams> home, distance;
  int cost;
};

int gap(int q, int row, bool write) {
  return machine().queueById[q]->gap[row][write];
}

// One receive per clock. An IWS reads all the planes simultaneously.
// For each phase (not each word) find an injective mapping to slices.
// A single-slot ring has Countdown + Iterations, a two-slot ring also
// needs two Step records. The first load parcel must follow the store
// setup. AGT references on W can run while R is configured (spec §4).
// Never pair a read with a write to the same SRAM bank.
std::optional<Route> match(int west, int east, int first, StringRef rows) {
  const auto &g = geometry();
  const auto &m = machine();
  Route r{west, east, first, Streams, rows.str(), {}, {}, 0};
  int delta[Streams][2 * Hemisphere] = {};
  int owner[2 * Hemisphere];
  std::fill(std::begin(owner), std::end(owner), -1);
  std::vector<int> edges[Streams];
  for (int p = 0; p < Streams; ++p) {
    for (int q = 0; q < 2 * Hemisphere; ++q) {
      if (!m.present(q) || q / 4 == west / 4 || q / 4 == east / 4)
        continue;
      int row = rows[p % rows.size()] == 'W';
      int store = p + g.TRecv + gap(q, row, false) - g.GapRx;
      int load = first - g.TMem - (g.GapMxmIn - gap(q, 1, true));
      int d = load - store;
      int config = d < Streams ? 2 : 4;
      if (d <= config || d >= 2 * Streams || d % Streams == 0)
        continue;
      edges[p].push_back(q);
      delta[p][q] = d;
    }
    if (edges[p].empty())
      return std::nullopt;
    std::stable_sort(edges[p].begin(), edges[p].end(), [&](int a, int b) {
      return delta[p][a] < delta[p][b];
    });
  }
  std::array<bool, 2 * Hemisphere> seen;
  std::function<bool(int)> assign = [&](int p) {
    for (int q : edges[p]) {
      if (seen[q])
        continue;
      seen[q] = true;
      if (owner[q] < 0 || assign(owner[q])) {
        owner[q] = p;
        r.home[p] = q;
        r.distance[p] = delta[p][q];
        return true;
      }
    }
    return false;
  };
  for (int p = 0; p < Streams; ++p) {
    seen.fill(false);
    if (!assign(p))
      return std::nullopt;
  }
  // Count same-date contenders within the four physical event generators.
  // This is only a static proxy; the optional RTL tuner measures actual
  // elapsed clocks including stream retirement and unit backpressure.
  int pressure = 0;
  for (int p = 0; p < Streams; ++p) {
    int q = r.home[p], t = (first - g.TMem - g.GapMxmIn + gap(q, 1, true)) % Streams;
    int row = rows[p % rows.size()] == 'W';
    int w = (p + g.TRecv + gap(q, row, false) - g.GapRx) % Streams;
    for (int j = 0; j < p; ++j) {
      int v = r.home[j], u = rows[j % rows.size()] == 'W';
      int a = (first - g.TMem - g.GapMxmIn + gap(v, 1, true)) % Streams;
      int b = (j + g.TRecv + gap(v, u, false) - g.GapRx) % Streams;
      // tang_core.sv load_mem selects the generator via load_queue[1:0].
      bool sameGen = (q % 4 == v % 4);
      if (sameGen)
        pressure += (t == a) + (w == b) + (t == b) + (w == a);
    }
  }
  r.cost = pressure;
  return r;
}

Object describeRoute(const Route &r) {
  Array home, distance;
  for (int i = 0; i < Streams; i++) {
    home.push_back(r.home[i]);
    distance.push_back(r.distance[i]);
  }
  return Object{{"w", r.west}, {"e", r.east},
                {"row", r.rows}, {"first", r.first}, {"spacing", r.period},
                {"pressure", r.cost}, {"slice", std::move(home)}, {"age", std::move(distance)}};
}

std::optional<Route> place(bool optimize, Array &candidates) {
  const auto &g = geometry();
  std::optional<Route> best;
  const auto key = [](const Route &r) {
    return std::make_tuple(r.cost, r.first,
                           std::accumulate(r.distance.begin(), r.distance.end(), 0), r.rows);
  };
  // Each side supplies up to two periodic RX queues. Enumerate the
  // period-one, two and four colourings and keep a representative for
  // each (pair of free quads, first issue date) for optional simulation.
  std::map<std::tuple<int, int, int>, Route> representatives;
  for (StringRef pattern : {"E", "W", "EW", "WE", "EEWW", "EWWE", "WEEW", "WWEE",
                            "WEEE", "EWEE", "EEWE", "EEEW", "EWWW", "WEWW", "WWEW", "WWWE"})
    for (int w = 0; w < g.PresentPerHemi; w += 4)
      for (int e = Hemisphere; e < Hemisphere + g.PresentPerHemi; e += 4)
        for (int t = g.TMem + g.GapMxmIn - g.GapRx + g.TRecv;
             t < g.TMem + g.GapMxmIn - g.GapRx + g.TRecv + 3 * Streams; ++t) {
          auto trial = match(w, e, t, pattern);
          if (!trial)
            continue;
          if (!optimize)
            return trial;
          if (!best || key(*trial) < key(*best))
            best = trial;
          auto k = std::make_tuple(w, e, t);
          auto found = representatives.find(k);
          if (found == representatives.end() || key(*trial) < key(found->second))
            representatives.insert_or_assign(k, *trial);
        }
  for (const auto &item : representatives)
    candidates.emplace_back(describeRoute(item.second));
  return best;
}

bool describe(Type t, Object &j) {
  auto ty = dyn_cast<RankedTensorType>(t);
  if (!ty || !ty.hasStaticShape())
    return false;
  Array shape;
  for (int64_t d : ty.getShape()) {
    if (d <= 0)
      return false;
    shape.push_back(d);
  }
  j["shape"] = std::move(shape);
  std::string element;
  llvm::raw_string_ostream(element) << ty.getElementType();
  j["dtype"] = std::move(element);
  return true;
}

bool parameters(DictionaryAttr dict, Object &out) {
  if (!dict)
    return false;
  for (NamedAttribute kv : dict) {
    auto key = kv.getName().getValue();
    if (auto i = dyn_cast<IntegerAttr>(kv.getValue()))
      out[key] = i.getInt();
    else if (auto f = dyn_cast<FloatAttr>(kv.getValue()))
      out[key] = f.getValueAsDouble();
    else if (auto a = dyn_cast<DenseI64ArrayAttr>(kv.getValue())) {
      Array vals;
      for (auto v : a.asArrayRef())
        vals.push_back(v);
      out[key] = std::move(vals);
    } else
      return false;
  }
  return true;
}

LogicalResult lower(ir::Program &p, llvm::raw_ostream &constants, Object &result) {
  auto fn = p.entry;
  if (!llvm::hasSingleElement(fn.getBody()))
    return fn.emitError("streaming target requires straight-line tensor dataflow");
  DictionaryAttr sig = fn->getAttrOfType<DictionaryAttr>("tsp.signature");
  if (!sig || !sig.getAs<ArrayAttr>("inputs") || !sig.getAs<ArrayAttr>("outputs") ||
      sig.getAs<ArrayAttr>("inputs").size() != fn.getNumArguments() ||
      sig.getAs<ArrayAttr>("outputs").size() != fn.getNumResults())
    return fn.emitError("a complete streaming signature is required");
  Array inputs, nodes, outputs;
  llvm::DenseMap<Value, int> index;
  for (auto [i, v] : llvm::enumerate(fn.getArguments())) {
    Object arg;
    if (!describe(v.getType(), arg))
      return fn.emitError("a static input shape is required");
    auto desc = dyn_cast<DictionaryAttr>(sig.getAs<ArrayAttr>("inputs")[i]);
    if (!desc || !desc.getAs<StringAttr>("name"))
      return fn.emitError("a named input is required");
    arg["name"] = desc.getAs<StringAttr>("name").getValue().str();
    index[v] = i;
    inputs.emplace_back(std::move(arg));
  }
  for (Operation &op : fn.getBody().front()) {
    Array args;
    for (auto v : op.getOperands()) {
      if (!index.count(v))
        return op.emitError("nonlocal dependency");
      args.push_back(index.lookup(v));
    }
    if (isa<func::ReturnOp>(op)) {
      outputs = std::move(args);
      continue;
    }
    if (op.getNumResults() != 1 || op.getNumRegions())
      return op.emitError("expected a single-result structured tensor operation");
    Object record;
    Value v = op.getResult(0);
    if (!describe(v.getType(), record))
      return op.emitError("a static result is required");
    int id = index.size();
    index[v] = id;
    StringRef kind = op.getName().getStringRef();
    if (!kind.consume_front("tsp_struct."))
      return op.emitError("expected a structured operation");
    record["kind"] = kind.str();
    record["args"] = std::move(args);
    if (kind == "literal") {
      auto payload = op.getAttrOfType<StringAttr>("payload");
      auto sparse = op.getAttrOfType<BoolAttr>("sparse");
      if (!payload || !sparse || sparse.getValue())
        return op.emitError("expected dense ONNX literal");
      record["offset"] = static_cast<int64_t>(constants.tell());
      record["size"] = static_cast<int64_t>(payload.size());
      constants << payload.getValue();
    } else {
      auto desc = op.getAttrOfType<DictionaryAttr>("program");
      if (!desc || !desc.getAs<StringAttr>("guard") || desc.getAs<StringAttr>("guard").getValue() != "all")
        return op.emitError("unsupported structured guard");
      auto steps = desc.getAs<ArrayAttr>("steps");
      if (!steps || steps.size() != 1)
        return op.emitError("expected a single structural primitive");
      auto step = dyn_cast<DictionaryAttr>(steps[0]);
      if (!step || !step.getAs<StringAttr>("opcode"))
        return op.emitError("structural opcode missing");
      auto ordered = step.getAs<DenseI64ArrayAttr>("args");
      if (!ordered || size_t(ordered.size()) != op.getNumOperands())
        return op.emitError("unexpected local arguments");
      for (auto [slot, value] : llvm::enumerate(ordered.asArrayRef()))
        if (value != int64_t(slot))
          return op.emitError("permuted local arguments");
      StringRef code = step.getAs<StringAttr>("opcode").getValue();
      record["op"] = code.str();
      Object attrs;
      if (!parameters(desc.getAs<DictionaryAttr>("parameters"), attrs))
        return op.emitError("unsupported structured parameters");
      record["attrs"] = std::move(attrs);
      if (kind == "contract" && code == "affine_product") {
        if (op.getNumOperands() != 2)
          return op.emitError("expected two contraction operands");
        auto x = cast<RankedTensorType>(op.getOperand(0).getType());
        auto w = cast<RankedTensorType>(op.getOperand(1).getType());
        if (x.getRank() != 2 || x.getDimSize(0) != 1 || w.getRank() != 2 ||
            x.getDimSize(1) != w.getDimSize(1) || w.getDimSize(1) % geometry().VL)
          return op.emitError("expected whole MXM columns and a single activation row");
        int64_t rows = (w.getDimSize(0) + geometry().BlockRows - 1) / geometry().BlockRows;
        int64_t cols = x.getDimSize(1) / geometry().VL;
        int64_t beats = geometry().LwPerBlock * Streams;
        int64_t limit = std::min<int64_t>(machine().words,
            ((int64_t(1) << WordBits) - geometry().TAcc - geometry().TAbc -
             geometry().GapMxmIn - 2 * beats) / (cols * beats));
        if (!limit)
          return op.emitError("a matrix row exceeds the streaming stage clock");
        record["tile"] = Object{{"groups", rows}, {"cols", cols}, {"group_limit", limit},
                                {"beats", beats}, {"paired", false}};
      }
    }
    nodes.emplace_back(std::move(record));
  }
  Array names;
  for (auto it : sig.getAs<ArrayAttr>("outputs")) {
    auto desc = dyn_cast<DictionaryAttr>(it);
    if (!desc)
      return fn.emitError("invalid result signature");
    auto name = desc.getAs<StringAttr>("name");
    if (!name)
      return fn.emitError("a named result is required");
    names.emplace_back(name.getValue().str());
  }
  result["inputs"] = std::move(inputs);
  result["nodes"] = std::move(nodes);
  result["outputs"] = std::move(outputs);
  result["names"] = std::move(names);
  result["source"] = p.source.getValue().str();
  return success();
}
} // namespace

int compileTang(ModuleOp module, StringRef literals, StringRef plan, bool optimize) {
  const auto &m = machine();
  if (m.profile != "tang138k" ||
      m.sha256 != "b52f979bf5f3b6dc04d0826e0c3438209c00fc9186db5f3973acf6b4d572ba71")
    return module.emitError("unregistered two-superlane streaming machine"), 1;
  if (plan.empty() || literals.empty() || plan == literals || plan == "-" || literals == "-")
    return module.emitError("streaming requires distinct -o and --manifest output files"), 1;
  auto p = ir::Program::read(module);
  if (failed(p) || p->level != ir::Level::Structured)
    return module.emitError("--tang-stream requires verified IR-1"), 1;
  Array candidates;
  auto route = place(optimize, candidates);
  if (!route)
    return module.emitError("no legal SRAM and ingress placement"), 1;
  std::error_code ec;
  llvm::ToolOutputFile data(literals, ec, llvm::sys::fs::OF_None);
  if (ec)
    return module.emitError(ec.message()), 1;
  Object target{{"version", 1}, {"machine", m.sha256}, {"optimized", optimize}};
  if (failed(lower(*p, data.os(), target)))
    return 1;
  target["stream"] = describeRoute(*route);
  target["candidates"] = std::move(candidates);
  llvm::ToolOutputFile meta(plan, ec, llvm::sys::fs::OF_Text);
  if (ec)
    return module.emitError(ec.message()), 1;
  meta.os() << llvm::json::Value(std::move(target)) << "\n";
  data.os().flush();
  meta.os().flush();
  if (data.os().has_error() || meta.os().has_error())
    return module.emitError("failed to write streaming plan"), 1;
  data.keep();
  meta.keep();
  return 0;
}
} // namespace tspc::sched
