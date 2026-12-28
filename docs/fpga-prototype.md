# OpenTSP on the Tang Mega 138K Pro

This is a two-superlane FPGA prototype for [TinyStories-8M](https://huggingface.co/roneneldan/TinyStories-8M). The [board guide](fpga-prototype-board.md) covers the vendor build and the prompt-to-token test. The [profile](../opentsp-fpga/config/tang138k.json) is unchanged from the original branch. The implementation supports the subset below.

## Logical machine and physical resources

| Contract | Implementation |
|---|---|
| Two superlanes, 16 byte lanes each | A stream word is 256 bits. Matrix loads read two adjacent byte planes together from the even and odd stream banks. |
| 32 streams per row, 45 positions | The committed file uses 48 physical diagonals per stream. A separate store holds pending writes. |
| 12 active memory slices per hemisphere | The 88-entry address space has active IDs 0–11 and 44–55. Each active slice has 256 words of 32 bytes. All 192 KiB reside in on-chip block RAM. |
| 512 bytes of IQ per active queue | One 128 × 32-bit region per queue. The generators share instruction memories within each group. Text is loaded between stages. The core also supports a restricted `Ifetch`. |
| f16 32 × 32 matrix, two planes per hemisphere, two accumulator indices | Each superlane supplies eight physical products per clock. A row takes two beats for all 32 lanes. Product sums retain full precision through the dot reduction before the f32 rounding step. One adder updates the f32 accumulator. |
| 32 logical vector elements | Two physical lane pipelines, one per superlane, and a shared special-function pipeline. Within-superlane reductions preserve the original order. |
| Switch operations | Eight byte lanes per clock. Sixteen maps feed Shift, Permute and Distribute. |

Three banks of 2,048 × 256 bits implement the active slices. Four address generators each cover six slices. Within each group, the pair number selects the bank. The generator number, slice within the pair and word select the address. One generator can issue a load while another samples a store operand. Separate RAM addresses carry the load and the returning store. The load interlock checks all four outstanding store tags. A load reserves a pending slot immediately and uses the data port on return. While that port is free, an ingress vector can be accepted in the load issue clock with a separate reservation.

The [core](../opentsp-fpga/rtl/tang_core.sv) has seven hardware event generators, four for memory and one each for vector, matrix/switch and link queues. They decode parcels and loops ahead of execution. The issue state machine selects ready events and waits for physical operands, space, ingress data and execution results. It shares datapaths between events within an architectural cycle. A matrix product can proceed while the front end does other work. The cost of sharing is substantial, especially when streaming the vocabulary projection. A logical cycle can span many processor clocks.

The vendor flow maps wide storage onto `SDPX9B` blocks, packs narrow memories into depth-appropriate configurations, and registers the memory outputs. The text prefetch FIFO and the seven event queues use synchronous RAM reads. Short delay lines use registers. The physical layout is whatever the routed reports show. The original exploration under `opentsp-fpga/floorplan` uses [Apicula](https://github.com/YosysHQ/apicula) data and is separate from this build.

## Stream visibility under stalls

A value at gap `g` in architectural cycle `c` follows a diagonal `g − c`. Several writes can target the same diagonal at different dates. In the original implementation an early physical write could overwrite a still-live value when a later operation stalled. A reproducer initialized two slices with bytes `0x11` and `0x22`. The delayed reader could return `0x2222` in place of `0x2211`.

The [calendar](../opentsp-fpga/rtl/stream_calendar.sv) reserves one slot per byte plane at issue. The logical commit date and producer class choose the region. The count at that date chooses the slot. Capacity assumes a supported, legal program without conflicting writers at the same station, stream and date. The two VXM latencies share a single date count.

| Source | Logical latency | Dates × slots | Total |
|---|---:|---:|---:|
| VXM lane or function | 24 or 60 | 64 × 64 | 4,096 |
| SRAM read | 10 | 16 × 32 | 512 |
| MXM accumulator | 46 | 64 × 4 | 256 |
| SXM Distribute | 16 | 32 × 4 | 128 |
| SXM Shift or Permute | 12 | 16 × 4 | 64 |
| Host receive | 2 | 4 × 4 | 16 |

The [store](../opentsp-fpga/rtl/tang_store.sv) keeps all 256 data bits and 12 destination bits in each pending entry. It uses 5,072 of 5,120 physical entries. Each date ring extends beyond its maximum logical latency. Physical stalls leave the calendar in place. The accumulator books four planes before its result is ready. Later fills must meet the reserved date. The calendar can read ahead while a consumer is stalled. It holds read data and valid bits together until the current date can retire them. The issue logic permits early writes only to gaps that remaining consumers cannot sample. The registered write path preserves read-before-commit at each date. A final ACC, TURN or RX plane can finish its private write one clock into the next date. The corresponding gaps are 2, 4 and 5. The core has no stream input at those gaps or at 3, 5 and 6 one date later. The physical diagonal stays constant and the checked simulator verifies the original due date. The delay cells between the calendar taps shift on a registered enable. Allocation and retirement use the current counts, including on consecutive advances. Pending-store slot overflow sets a sticky error.

The issue logic uses the diagonal modulo 64. At time `t` the store recovers the gap as `(diagonal + t) mod 64`, then selects committed row, stream and `(gap − t) mod 48`. Distinct live gaps from 0 through 44 cannot collide in this file at the same instant. The crucial extra rule is deferred retirement. Address arithmetic alone cannot prevent a premature overwrite.

Startup primes the queue heads without consuming a logical cycle. Stage completion waits for outstanding stream commits, address configuration, fetched IQ delivery and physical drain. An instruction's consumer readiness delay alone does not create a pending architectural write. See [the alias test](../opentsp-fpga/tests/test_stream.py) and [the simulation monitor](../opentsp-fpga/sim/reuse_check.svh), which tracks full commit dates and uses an independent 64-diagonal shadow file.

## What runs on the FPGA

The external computer loads a program and weight image, tokenizes the input, starts the request and decodes returned IDs into text. The board's [sequencer](../opentsp-fpga/rtl/tang_board.sv) loads stage text, schedules DMA and advances positions and layers. A [platform restart](../opentsp-arch-spec/docs/platform.md) between stages preserves SRAM. The 50 MHz core and the 100 MHz DDR3 user interface communicate through ordered dual-clock FIFOs. The controller reserves a response tag before issuing a read and limits outstanding reads to 60. The return FIFO holds 128 entries. The memory channel uses byte enables for the transposed value cache.

The [TSPC target](../opentsp-compiler/tspc/docs/tang/README.md) compiles a recurrent ONNX graph to the sequencer format. It emits distinct prefill and generation lists. Prefill drops operations after the last required KV update. Generation includes the vocabulary projection and greedy selection. The optimized compiler interleaves maximum and index tracking with tiled projections. It generates its own instruction queues and DMA descriptors.

### Hand-scheduled reference

The [reference program](../opentsp-fpga/program/tinystories.py) uses board DDR3 for immutable tables, weights, program text and a mutable 2 MiB KV cache. DMA feeds and drains the existing OpenTSP host streams. DDR3 holds no architectural SRAM slices. Both prefill and greedy generation execute all eight transformer blocks on the programmed device.

| Stages | Computation |
|---|---|
| `embed` | Token and position lookup, vector addition and attention mask |
| `norm_0`, `norm_1`, `norm_2` | Residuals and f32 normalization using RSqrt |
| `queries`, `out`, `expand`, `contract` | Q/K/V, attention output and MLP projections |
| `cache`, `scores` | Store K rows and V columns and evaluate attention scores |
| `exponentials`, `softmax` | Mask, subtract per-head maximum, exponentiate and normalize |
| `attention`, `join` | Weighted values and head assembly |
| `gelu` | Tanh form of GELU |
| `head`, `pick` | Dense vocabulary projection and argmax with the lowest index on ties |

For each 32 × 32 f16 matrix block, four stream installs take eight rows apiece. `ABC` computes the product and `ACC` combines partial results. The LM head occupies a single stage. It processes 50,272 rows including padding for the 50,257-token vocabulary. The last prompt position and each subsequent generation step execute the head.

The head receives 804,352 32-byte weight vectors, one per architectural cycle in this schedule. The head routes four successive vectors east, west, east, east using three receive queues, in the original DDR order. Each group of 32 logits consumes eight blocks. The ABC and ACC queues fit seven blocks per recurring fetch, with an eight-chunk rotation for ACC. The QKV, expansion and head stages share the same 36 words of refill text on SRAM slice 55. Attention scores and values use three blocks per refill, contraction uses six, and the output projection fits both queues without a refill. The running comparison processes two result groups per recurring fetch and ends without a redundant refill. All 50,257 choices retain their original indices. A copy of the final embedding pads the last group, and lower indices win ties.

[The staging map](../opentsp-fpga/program/weight_map.json) fixes the offset to the first install and assigns the 16 weight planes to slices. A legal placement must preserve the write-to-read interval and avoid physical bank conflicts. Use the ISS to check the entire generated program. Then compare the actual RTL clock counts on a long prompt and consecutive decode steps. A lower architectural cycle count can still take more physical clocks when the event queues compete for ports. The original [map search](../opentsp-fpga/program/weight_map.py) supplies candidates using an earlier port model.

## Checking the result

- `just compiler-tang` checks the Python API, CLI, ISS outputs, KV layout and image linkage. Set `TANG_CORE` to the Verilator executable for placement probes and differential simulation.
- `just fpga-program` compares the ISS program with a NumPy reference using synthetic weights.
- `just fpga-rtl` checks arithmetic, queue generation, stream stalls and wraparound, randomized programs, stage-end SRAM and cycle counts, the board logic, host recovery, asynchronous FIFOs and JTAG framing. Fault controls perturb results, reference bytes or transport checksums. The cycle comparisons cover the tested schedules.
- The `cells` builds use project models of Gowin primitives. The dedicated link test models the user-register data phase. Top-level simulation substitutes PLL and DDR models and uses UART. The physical build adds `GW_JTAG` and the actual vendor IP.
- [The board guide](fpga-prototype-board.md) separates device timing and pin checks from programming, memory tests and generation. The architectural reference is the ISS running the same quantized program. A floating-point checkpoint can choose different tokens near ties.

## Limits

This prototype has no claim of full [OpenTSP 0.1 RTL conformance](../opentsp-arch-spec/docs/platform.md#71-rtl-conformance). ECC, fault handling and chip-to-chip communication remain incomplete. A diagnostic-free result on this workload cannot establish behavior for all legal programs or traces. Some unsupported parcels do not raise an error.

- Vector `Log`, f16 and i8 transcendental forms and groups of four superlanes are unsupported.
- The switch lacks Transpose, Rotate, Select and wide map loads.
- The matrix path supports the workload's f16 stream installs, plane selection and f32 accumulation. Other formats, separate load/install and i32 accumulation are outside this subset.
- Memory lacks Gather, Scatter and SetSegment. Control lacks IfetchM, Sync, Notify, HostWait, SetVL, Config and multiple instructions per parcel.
- Programs must be statically scheduled without architectural queue waits. Each queue allows one open Ifetch. The current RTL can start only one Ifetch per architectural cycle across all queues. The matrix and comparison generators check that constraint when constructing their schedules. A stage must end before cycle 2²⁰.
- The supplied model uses one sequence, greedy generation and at most 256 positions.
