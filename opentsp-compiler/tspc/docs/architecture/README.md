# TSPC architecture

TSPC makes two decisions at different scales. It assigns the graph's work
and state to devices, then gives individual instructions a place and a time
on each device. A profile describes the resources available to make those
decisions. The caller chooses the input signature, numerical policy and
deployment constraints. See the [user guide](../guide/README.md) to run the
examples and the [support inventory](../support/README.md) for accepted inputs.

## The native path

This diagram follows the native ONNX route in `tspc.pipeline.compile_onnx`.
The Python driver owns candidate selection and publication. The C++ tools
construct and check the IR. The selected execution interface determines
which files and runtime consume the final schedule.

```mermaid
flowchart TD
  source["Static model and bindings"] --> ir0["IR-0 · Source and semantics"]
  ir0 --> ir1["IR-1 · Structured computation"]
  ir1 --> opt["Optional rewrites at IR-1"]
  ir1 --> ir2["IR-2 · Distribution"]
  opt --> ir2
  ir2 --> ir3["IR-3 · Physical tiles and layouts"]
  ir3 --> ir4["IR-4 · Scheduled instructions"]
  machine["Machine, policy and constraints"] --> ir2
  machine --> ir3
  machine --> ir4
  ir4 --> emit["Emission, assembly and checks"]
  emit --> resident["Tensor deployment"]
  emit --> indexed["Indexed DMA package"]
  resident --> iss["ISS deployment runtime"]
  indexed --> sim["Stage ISS and RTL simulation"]
  indexed --> board["FPGA sequencer"]
```

| Boundary | Decision and invariant | Where to inspect it |
|---|---|---|
| IR-0 | Preserve source operations, types, optional inputs and literals. Resolve bindings and record shape, effect and numerical constraints | `tspc-import`, `--tsp-semantics`, [source semantics](../native-semantics/README.md) |
| IR-1 | Express the computation and dependencies in structured form. Optional rewrites must retain the public signature and required effects | `--tsp-structure`, `--tsp-optimize`, [structured IR](../native-structure/README.md) |
| IR-2 | Assign ownership to logical ranks and specify transfers and physical bindings. A single rank still passes through distribution | `--tsp-distribute`, [distribution](../native-distribution/README.md) |
| IR-3 | Map values to physical vectors, layouts and addressable windows on the selected machine. Check shapes, capacities and precision | `--tsp-tile`, `Physical.cpp` and `Windows.cpp` |
| IR-4 | Choose issue dates, resource assignments, transfers, refills and launch boundaries. Record the schedule and its parent identity | `--tsp-schedule`, `Schedule.cpp` and `WindowSchedule.cpp` |
| Emission | Verify the scheduled form, encode queue programs, place data and retain enough metadata to identify the execution | `tspc-sched`, `ots-asm`, `tspc.coordinator` and `tspc._indexed_io` |

A **level** describes what has been decided. A **revision** identifies a
particular step in a derivation. Rewriting IR-1 several times changes the
revision while keeping the same level. In the optimized TinyStories example
the revisions are 0, 1, 9, 10, 11 and 12 for IR-0, IR-1, optimized IR-1,
IR-2, IR-3 and IR-4 respectively. Consumers check the level, revision,
machine and relevant parent relationships. Other graphs can finish with different revision numbers.

### Inspect a derivation

After the [ONNX export](../guide/README.md#3-compile-tinystories-8m-for-the-fpga),
use the installed tool variables in the same shell. The example replays
the optimized candidate in separate invocations. The snapshots include
model literals. Save them outside source control.

```bash
IR="$(mktemp -d)"
"$TSPC_IMPORT" --format=onnx --expand-estimators --materialize-external \
  "$STEP" > "$IR/import.mlir"
lower_step() {
  "$TSPC_OPT" --tspc-machine=tang138k "$1" --emit-bytecode < "$IR/$2" > "$IR/$3"
}
lower_step --tsp-semantics import.mlir ir0.bc
lower_step --tsp-structure ir0.bc ir1.bc
lower_step --tsp-optimize=passes=all ir1.bc ir1-opt.bc
lower_step --tsp-distribute ir1-opt.bc ir2.bc
lower_step --tsp-tile=approximate-f32-matmul=true ir2.bc ir3.bc
lower_step --tsp-schedule ir3.bc ir4.bc
python - "$IR/ir4.bc" "$PKG/lowering.json" <<'PY'
import hashlib, json, pathlib, sys
ir, report = map(pathlib.Path, sys.argv[1:])
selected = json.loads(report.read_bytes())
assert selected["plan"]["optimized"]
assert hashlib.sha256(ir.read_bytes()).hexdigest() == selected["semantics"]
print(selected["plan"]["kind"], selected["plan"]["revision"])
PY
```

The check assumes the optimized form won with the same input, profile and
tool versions as in the user guide. For a different selection inspect
`attempts` and compare the matching candidate. A byte match detects a
divergence between the driver and the replay. Arithmetic correctness needs
a separate execution comparison.

## Decisions above and below a profile

`DeploymentConfig` carries rank count, bindings, state pairs, search budget
and optional numerical permissions. `tspc.pipeline` resolves the source and
machine, then calls `tspc.coordinator.compile_group`. The coordinator passes
these choices to the native tools and collects schedule, manifest and IR
identities. The [deployment guide](../pipeline/README.md) also covers the
StableHLO, PyTorch export and FX interfaces, placement objectives, and
explicit alternative routes. Check `result.pipeline`, `result.route` and
`result.departure` when comparing deployments.

The SDK profile gives the architectural geometry, bank organization, queue
limits and timing. The compiler machine file adds physical placement choices
and supported external I/O. For example, `tang138k` has 32 lanes and 12
active memory slices on either side. A half-precision install can take 16
byte planes from both sides together. Requiring all 16 on one side would
incorrectly reject this target. An instruction queue holds 128 32-bit text
units. The pager must budget both resident text and outstanding fetch data.

### Ordinary tensor programs

Tensor inputs and results have an explicit ABI. The scheduler tracks
lifetimes, chooses SRAM homes and can reuse a location after the last
consumer. Some programs need several images. For eligible pure results it
can partition the graph by output dependencies and supply arguments to an
image only when needed. A shared dependency can then require recomputation.
Effects and persistent updates restrict such cuts. The scheduler can retry
mandatory placement when optional chaining exhausts a bank. See
[physical feasibility](../native-feasibility/README.md) for limits and
failure classifications.

The generic deployment records bindings, program objects and data
requirements. `tspc.deployment.load` admits the descriptor against its
identity and device allocation. A handle owns the resources for invocation
and cleanup. Explicit multi-rank placement adds topology and link checks.
This deployment format has its own [runtime contract](../runtime/README.md).

### Indexed device programs

A machine may advertise `external_io = indexed-dma-v1`. The initial
structural test in `indexedABI` looks for two one-element i32 input tensors,
a lookup using the first input and a cast of an ArgMax as a scalar i32
result. Further validation checks the whole graph, optional state
replacements, the first-index rule, numerical forms and address bounds.
The Xlb3 interface requires one device-resident rank and one deployment
stage. Inside this stage the sequencer can run many independent queue images.

**A worked example.** The TinyStories exporter builds a 614-node ONNX step.
The first two inputs select a token and a position. Sixteen half-precision
state arrays carry eight key/value pairs. The same compiler passes handle a
table lookup without state. Model names, vocabulary size, weights and token
IDs are absent from the selection rule.

1. **Layout.** `Windows.cpp` derives typed `tsp_tile.window` values and
   explicit uses. Key rows support score products. Value columns support
   weighted sums. In the example, the 16 arrays each hold
   `16 × 256 × 16` half values. Together they occupy 2 MiB in board DDR.
2. **Schedule.** `WindowSchedule.cpp` allocates live scratch, places matrix
   traffic, schedules producers and consumers, and emits transfers and
   refills. The state-producing prefix ends at the last required update.
   A stateless graph can have an empty prefix. On this run IR-3 contains
   1,152 windows. The output has 118 prefix stages and 158 stages for a
   complete step. The prefix is part of the full list.
3. **Selection.** The vocabulary projection computes 50,257 dot products
   of width 256. Tiles of 32 rows need 50,272 slots. Repeating the last
   row for padding preserves the first maximum. When the graph permits,
   a running maximum and index are kept as tiles arrive. The example uses
   13 projection stages and 14 reduction stages, then one selection stage.
4. **Link.** The emitter accepts verified IR-4. `tspc._indexed_io` checks the
   device ABI, assembles the scheduled text, resolves refill data and builds
   the transfer descriptors. It publishes the complete directory from a
   temporary sibling. The ISS and RTL consume text and data separately.
   The board loader transfers a linked image and verifies its metadata.

The indexed driver compares the sum of last issue dates plus one over
scored stages. The functional and optimized forms here scored 1,418,420
and 1,382,366. The chosen form used 1,342,860 architectural cycles for one
complete step. The measured FPGA used about 6.76 million 50 MHz clocks
per steady-state decode step. These numbers answer different questions.
The linker leaves `cycles` unset and reports `schedule_span` explicitly.

## How to locate a discrepancy

| First difference | Compare |
|---|---|
| Input or IR-0 | Opset, initializer bytes, symbolic bindings, checkpoint export |
| IR-1 or IR-2 | Reduction order, state effects, candidate choice and rank ownership |
| IR-3 or IR-4 | Machine digest, bank placement, issue dates and queue refill ownership |
| Same schedule, different execution | Decoded instructions, packed words, then per-stage SRAM and KV bytes |
| Same tokens, different speed | Launch count and architectural cycles first, then stalls, memory traffic and board-clock counts |

Use [testing and evidence levels](../testing/README.md) to choose a check.
The measured FPGA example covers the [indexed instruction subset](../tang/README.md).
It does not establish support for other boards or full ISA conformance.
