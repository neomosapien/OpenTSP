# Using the OpenTSP compiler

Start with the 32-element addition below. It takes no checkpoint and checks
every output. Then use the same `tang138k` profile to build a step that the
Tang Mega 138K Pro can run. These examples use TSPC 0.1.0a1 and OpenTSP 0.1.

| What you have | Entry point | What to run |
|---|---|---|
| Static ONNX model with named tensors | `tspc.pipeline.compile_onnx` | Open the returned descriptor with `tspc.deployment.load` and invoke the ISS |
| Static indexed step with a row ID, position and index result | `compile_onnx` with `stop_index` or `tspc-tang` | Check the package with `tang-sim`, then use the Tang loader |
| StableHLO, PyTorch export or FX | [Source entry points](../pipeline/README.md) | Check the selected deployment and its input signature |
| Existing tensor, decoder or multi-chip examples | [Tutorials](../tutorials/README.md) | Use the reader from the matching example |

A profile specifies the machine. The graph and target capabilities determine
which interface can execute its result. The board accepts one indexed device
step. The same profile also supports ordinary tensor programs on the ISS.

## 1. Prepare a matching installation

Use the [installation guide](../installation/README.md) for the native build
prerequisites. On the tested Linux x86-64 setup use CPython 3.12, the Rust
1.94.0 toolchain and a C++17 compiler. The wheel supplies Python code.
The importer, optimizer, scheduler, assembler and ISS binding come from the
matching build. Run the following in Bash from the repository root. Keep that
shell for the remaining examples.

```bash
export ROOT="$PWD"
source "${OPENTSP_TOOLCHAIN:-$HOME/.local/opt/opentsp-toolchain}/env.sh"
export WORK="$(mktemp -d)"
export BUILD="$WORK/build"
JOBS=4 bash opentsp-compiler/tools/release.sh --build-only "$BUILD"
source "$BUILD/env.sh"
export OUT="$(mktemp -d)"
cd "$OUT"
python -B -s -m tspc.docs.examples.stateless
tspc-tang --help
```

If a matching installation already exists, set `ROOT` and `BUILD`, source
`"$BUILD/env.sh"` and start at the `OUT` line. Choose new output directories
outside the checkout. This avoids importing a different copy of `tspc`.
`--build-only` runs installed smoke examples and skips the full maintainer
qualification. See [testing](../testing/README.md) for the separate checks.

## 2. Compile and run without a board

Copy this into `add.py` in `OUT` and run `python -B -s add.py`. ONNX opset
18 defines a single addition. The two inputs are independent runtime values.

```python
from pathlib import Path
import numpy as np
from onnx import TensorProto, helper
from tspc.contracts import DeploymentConfig
from tspc.deployment import load
from tspc.pipeline import compile_onnx

def vector(name):
    return helper.make_tensor_value_info(name, TensorProto.FLOAT, [1, 32])

graph = helper.make_graph(
    [helper.make_node("Add", ["x", "bias"], ["sum"])],
    "offset", [vector("x"), vector("bias")], [vector("sum")])
model = helper.make_model(graph, opset_imports=[helper.make_opsetid("", 18)])
config = DeploymentConfig(profile="tang138k")
result = compile_onnx(model, config=config, work_dir=Path("addition"))
assert result.pipeline == "native-ir0-ir4"
print(result.path, result.route, result.identity)
x = np.arange(32, dtype=np.float32).reshape(1, 32)
bias = np.full_like(x, 0.5)
with load(result) as device:
    run = device.invoke({"x": x, "bias": bias})
    np.testing.assert_array_equal(run.outputs["sum"], x + bias)
    print(run.outputs["sum"][0, :4], run.cycles)
```

The first four values are `[0.5 1.5 2.5 3.5]`. This example on the recorded
build used 163 ISS cycles. The printed path names a content-addressed JSON
file. Use `result.path` instead of guessing a filename. Keep the descriptor,
its identity and all relative artifacts together. Supply the exact input
names, dtypes and shapes on every call. The context manager closes the device.

To adapt the example, pass a path in place of `model`, keep any external data
next to the ONNX file, and change the feeds and expected values. Bind
symbolic shapes with `input_shapes` at compilation. Check [operator
support](../support/README.md) and [numerical policy](../numerics/README.md)
before interpreting a difference from the source framework.

## 3. Compile TinyStories-8M for the FPGA

Set `CHECKPOINT` to a trusted local directory for
[roneneldan/TinyStories-8M](https://huggingface.co/roneneldan/TinyStories-8M/tree/8612e3b15c66ffa94eaa6ee0de5c96edd2d630af)
with `tokenizer.json` and either `model.safetensors` or `pytorch_model.bin`.
Use `safetensors` for the former or PyTorch for the latter. Check the license
of the files you use. Keep weights and generated images outside the repository.

```bash
: "${CHECKPOINT:?set CHECKPOINT to the local checkpoint directory}"
export STEP="$OUT/step.onnx" PKG="$OUT/board"
python -m opentsp_models.tinystories "$CHECKPOINT" "$STEP"
tspc-tang "$STEP" --profile tang138k --mxm32 --optimize \
  --end-token 50256 -o "$PKG"
```

The optional exporter describes one GPT-Neo step. Its two i32 controls are
the input token and its position. The 16 state pairs carry K and V for eight
layers. The model chooses the first maximum among 50,257 logits. The terminal
index 50256 belongs to this deployment. The compiler accepts the resulting
graph through its public ONNX interface. The [indexed I/O contract](../tang/README.md)
also covers unrelated stateless and stateful graphs.

`--mxm32` explicitly accepts half-precision matrix operands, f32 rounding of
32-product blocks, ordered accumulation and the target reduction rules.
Near ties can change the token compared with a full f32 framework. Use
`--no-optimize` and a fresh output directory for a separate functional
baseline. The CLI enables optimization by default. In Python set
`DeploymentConfig(optimize=True, approximate_f32_matmul=True, profile="tang138k")`
and pass `stop_index=50256`. The [API example](../tang/README.md#compile-a-step)
shows the call.

## 4. Inspect the package before loading it

| Files in `PKG` | Purpose |
|---|---|
| `lowering.json` | Source, profile, machine and IR identities, candidate decisions, ports, instruction counts and artifact digests |
| `program.json` and `flat` | Structured program for the ISS and the flattened text for the RTL simulator |
| `ddr.bin` | Packed input data, including weights and state space, for those simulations |
| `image.bin` and `image.json` | Linked board image and its metadata. Transfer both from the same build |

```bash
python - <<'PY'
import hashlib, json, os
from pathlib import Path

folder = Path(os.environ["PKG"])
record = json.loads((folder / "lowering.json").read_text())
assert record["profile"] == "tang138k"
assert record["route"] == "indexed-dma-v1"
assert record["plan"]["kind"] == "native-ir0-ir4"
assert record["plan"]["level"] == 4
for name, digest in record["artifacts"].items():
    assert hashlib.sha256((folder / name).read_bytes()).hexdigest() == digest, name
for trial in record["attempts"]:
    print(trial.get("optimized"), trial.get("schedule_span"), trial.get("reason"))
print(record["artifacts"]["image.bin"])
PY
```

For the optimized example the final digest is
`dafb69993a458567d7d18238b935984f7d0821c66f2495e21183a86735217192`
for 41,286,816 bytes. Compare identities only with matching inputs and
tools. The CLI prints the identity of `lowering.json`. Its `image_bytes`
field describes the 40,808,576-byte data section before linking. The
`schedule_span` is a compiler comparison metric. Measure actual cycles on
the ISS and actual processor clocks on the FPGA.

## 5. Compare the ISS and RTL

Use the repository's Rust and Verilator toolchains. The stage dump for this
run needs about 318 MB. The simulation consumes the four token IDs of
“Once upon a time” and requests eight new tokens.

```bash
cd "$ROOT"
cargo build --release -p tang-sim
bash opentsp-fpga/sim/build.sh "$OUT/rtl" core
SIM="${CARGO_TARGET_DIR:-$ROOT/target}/release/tang-sim"
CORE="$OUT/rtl/core"
PROFILE="$ROOT/opentsp-fpga/config/tang138k.json"
"$SIM" "$PROFILE" "$PKG" --dump "$OUT/sram.bin" --stats "$OUT/stats.tsv" \
  --dump-kv "$OUT/kv.bin" 8 7454 2402 257 640
"$CORE" "$PKG/flat" "$PKG/ddr.bin" --check "$OUT/sram.bin" \
  --gaps 1109 8 7454 2402 257 640
```

Expect `11 612 373 257 1310 2576 3706 20037`, spelling “, there was a
little girl named Lily”. The reference counts 12,180,327 architectural
cycles including cold boot. The RTL checker compares 1,618 non-boot
stage snapshots under inserted memory delays. For the recorded inputs
`kv.bin` contains 2,097,152 bytes with SHA-256
`2e707886c254a12861a99473375a9358841d79d3d19503783a9a4055da518d7f`.

## 6. Run on the configured board

Use the [board guide](https://github.com/neomosapien/OpenTSP/blob/main/docs/fpga-prototype-board.md)
for device revision, DDR geometry, constraints and volatile configuration.
On the connected host, use the same checkout, make `PKG` point to the
transferred pair and set `TOKENIZER` to the matching tokenizer JSON file.
Install `libftdi1` and the Python `tokenizers` package. Select the intended
USB debugger by serial number. Loading replaces the resident DDR image.

```bash
: "${TOKENIZER:?set TOKENIZER to the matching tokenizer.json}"
PORT="jtag:${SERIAL:?set SERIAL to the USB debugger serial number}"
python3 opentsp-fpga/host/tang.py "$PORT" status
python3 opentsp-fpga/host/tang.py "$PORT" load "$PKG"
python3 opentsp-fpga/host/tang.py "$PORT" generate "$PKG" \
  --tokenizer "$TOKENIZER" --limit 8 "Once upon a time"
python3 opentsp-fpga/host/tang.py "$PORT" status
```

Expect the same completion and zero error bits. Check that memory is ready
and idle before issuing another request. Reload after a power cycle. The
first request includes boot. The host command's delivery rate includes
transport effects. See the [hardware measurements](https://github.com/neomosapien/OpenTSP/blob/main/docs/fpga-prototype.md#measured-performance)
for the separate steady-state calculation.

## Troubleshooting

| Symptom | First check |
|---|---|
| Missing native tool, missing binding or a different import | Source the matching `env.sh` and inspect `python -c 'import tspc; print(tspc.__file__)'` outside the checkout |
| The compiler refuses the output path | Use a new, empty, non-symlink directory. Retain the old package for comparison |
| A stop index needs indexed device I/O | Check the target capability, graph inputs and first-index output. Use the ordinary ISS path without a stop index for tensor results |
| Placement fails | Inspect the first diagnostic for capacity, IQ or unsupported forms. Preserve the graph and selected profile when reporting it |
| Wrong token or state | Compare token IDs, first differing stage and raw KV in that order. Check width, byte order, precision and the position limit |
| JTAG reports a different identity or image check fails | Stop. Recheck the selected cable, bitstream and paired files before reloading |

For a compiler defect, retain the exact command, version, diagnostic, source
and profile hashes and a minimal input that may be shared. See the
[compiler architecture](../architecture/README.md) for the stage that owns
each decision.
