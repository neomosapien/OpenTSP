# Compile an ONNX step for the Tang Mega 138K Pro

Use the experimental `tang138k` target with the matching two-superlane
prototype and sequencer. A single static ONNX graph with inline tensors
supplies both the prefill and greedy decode entry lists. TSPC emits the
board's complete binary. The board uses volatile DDR for the model, KV
and instruction images. The architectural SRAM stays on chip.

## Compile on Linux

Run from the OpenTSP root after building this revision with
`opentsp-compiler/tools/release.sh`. Set `BUILD` to that external build
directory and `CHECKPOINT` to a local TinyStories-8M checkpoint with
`tokenizer.json` and either `model.safetensors` or `pytorch_model.bin`.
For a checkout of the model used by the prototype, the revision is
`8612e3b15c66ffa94eaa6ee0de5c96edd2d630af`. Use trusted local files.
The exporter uses the optional model dependencies.

```bash
source "$BUILD/env.sh"
OUT="$(mktemp -d)"
python -m opentsp_models.tinystories "$CHECKPOINT" "$OUT/step.onnx"
tspc-tang "$OUT/step.onnx" --mxm32 -o "$OUT/board"
```

For a tuning run, build the repository's Verilator core and let TSPC
measure generated probes. This needs a new output directory. The
optional KV-only input cross-checks the inferred prefill computation.

```bash
bash opentsp-fpga/sim/build.sh "$OUT/rtl" core
python -m opentsp_models.tinystories "$CHECKPOINT" "$OUT/prompt.onnx" --prefill
tspc-tang "$OUT/step.onnx" --mxm32 --prefill "$OUT/prompt.onnx" \
  --tune-core "$OUT/rtl/core" --trials 512 -j 8 -o "$OUT/tuned"
```

The equivalent Python entry point for the first compile is

```python
from tspc.contracts import DeploymentConfig
from tspc.pipeline import compile_onnx

cfg = DeploymentConfig(profile="tang138k", optimize=True, approximate_f32_matmul=True)
result = compile_onnx("step.onnx", work_dir="board", config=cfg)
print(result.path.parent)  # directory for the loader
```

This target dispatches from `compile_onnx` with `route="auto"`. The
returned `CompiledDeployment` identifies `lowering.json` and the
`native-ir1-tang` pipeline. Its consumer is the Tang sequencer. The
ordinary ISS bundle loader and the multi-chip deployment schema expect a
different format. Cycle counts come from a simulator or the board.

## Check the program

Build `tang-sim` in the OpenTSP checkout. Use the same package for
the ISS wrapper, the Verilator core and the board. To verify the tuned
package, run the following with the shared toolchain and Cargo available.

```bash
cargo build --release -p tang-sim
PKG="$OUT/tuned"
"${CARGO_TARGET_DIR:-target}/release/tang-sim" opentsp-fpga/config/tang138k.json \
  "$PKG" --dump "$OUT/stages" --stats "$OUT/stats.tsv" --dump-kv "$OUT/kv" \
  8 7454 2402 257 640
"$OUT/rtl/core" "$PKG/flat" "$PKG/ddr.bin" --check "$OUT/stages" \
  --gaps 1109 8 7454 2402 257 640
TANG_CORE="$OUT/rtl/core" just compiler-tang
```

For the specified checkpoint, the greedy IDs after “Once upon a time”
are `11 612 373 257 1310 2576 3706 20037`. Each statistics row gives
stage, layer, architectural cycles, vectors read and vectors written.
The dump records all active SRAM slices after each non-boot stage.
`--dump-kv` reads out the raw half-open KV interval in board byte order.
For shorter vocabularies use the same tokenizer as the graph.

## Run on a configured board

Transfer `image.bin` and `image.json` unchanged. Keep the compatible
tokenizer separately or put `tokenizer.json` in the image directory. On
the connected machine set `PORT` to `jtag:` followed by the USB Debugger
serial number, `PKG` to the transferred directory and `TOKENIZER` to
the tokenizer file. The JTAG data link needs libftdi1. The Python
environment needs tokenizers. Run from the same OpenTSP revision.

```bash
python3 opentsp-fpga/host/tang.py "$PORT" status
python3 opentsp-fpga/host/tang.py "$PORT" load "$PKG"
python3 opentsp-fpga/host/tang.py "$PORT" generate "$PKG" \
  --tokenizer "$TOKENIZER" --limit 8 "Once upon a time"
```

Load once after configuration, power loss or a program change. Loading
replaces volatile memory. Keep the model, tokenizer, dumps and board
images outside version control. Generation checks immutable DDR regions
and sends a header address, lengths and input token IDs. All embedding,
attention, KV updates, dense layers, normalization, nonlinear operations,
vocabulary projection and token selection execute on the device.

## Contract and limits

* `tspc-import` and `tspc-opt` create checked semantic and structured IR.
  `tspc-sched --machine=tang138k --tang-stream` consumes IR-1, checks the
  machine, extracts typed dependencies and literals, tiles contractions
  and matches ingress phases to SRAM slices. TSPC selects live tensor
  operations and state edges, allocates temporary SRAM, schedules queues,
  assembles instructions with the SDK and links the DMA image. No hand
  program or prepacked weights are inputs to this route.
* The supported family has one token and one position at a time, a
  256-element residual row, 16 heads of width 16, dense inline weights,
  explicit FP16 narrowing, causal stable softmax, K and V state pairs,
  tied vocabulary weights and first-index greedy ArgMax. Static windows
  are 64, 128 or 256. The exporter uses eight layers, 50,257 tokens and a
  window of 256. A global attention mask and a 256-token local mask
  agree at these positions. The last input token runs the decode path.
  Earlier input tokens stop after the last live KV update.
* `--mxm32` opts into the prototype numerical policy. The dot product
  of each group of 32 FP16 inputs and weights rounds once to FP32. Block
  sums accumulate in order. Reductions use fixed trees and per-superlane
  folds. Inverse roots use RSqrt. This can change choices near a tie
  compared with an FP32 framework. The reference for a given device
  program is the matching ISS. Use the provided exporter to preserve
  the required casts and state edges. Unsupported live dataflow is a
  compilation error.
* `--no-optimize` uses first-feasible placement and a separate vocabulary
  reduction. Optimization uses interleaved refills, online first-index
  tracking and split softmax reductions. `--tune-core` further compares
  Xlb3 core clocks for generated matrix and fused selection probes.
  Probe clocks exclude image loading, board transport and DDR stalls.
  They do not guarantee minimum whole-program latency.
* `program.json` and `flat` contain schedules and DMA references.
  `ddr.bin` supplies the separate packed data for simulation.
  `image.bin` is the final board memory image and includes both data
  and instructions. `image.json` describes the header and checksum
  intervals. `lowering.json` records source and tool digests, chosen
  placement, entry counts, state connections and artifact hashes.
  Existing nonempty output directories are rejected.
* Use matching native executables and Python package from the same
  source revision. The wheel alone does not contain the native tools.
  This is a prototype-specific target with the instruction subset of the
  Tang RTL. Tests of this path cannot establish full OpenTSP conformance.
