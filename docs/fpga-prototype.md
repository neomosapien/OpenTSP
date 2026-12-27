# OpenTSP on the Tang Mega 138K Pro: design

**Status: the RTL runs the whole model in simulation.** It has not been built with Gowin EDA or run on a board. Numbers are marked **M** (measured or checked in simulation or with open-source tools), **S** (from a vendor or board source) or **E** (estimate). An E number is a target to verify, not a result. The [build and bring-up guide](fpga-prototype-board.md) covers the steps that remain.

## 1. Summary

The target is a Sipeed Tang Mega 138K Pro Dock (`GW5AST-LV138FPG676AC1/I0`) running the whole of `roneneldan/TinyStories-8M`. The host only tokenizes text and starts the run.

- **OpenTSP SRAM is on-chip block RAM.** The profile has 24 slices and 192 KiB in total, with fixed latency and one read plus one write port per slice.
- **DDR3 is outside the chip boundary.** It holds the weights and the KV cache. A board-level DMA engine moves them through the host interface that OpenTSP already defines: `PciReceive` in, `PciSend` out. No `Read` or `Write` ever reaches DDR.
- **The microarchitecture follows the die.** The datapath is eight identical four-lane tiles, each as wide as the 12 block RAMs it needs per band. DDR logic sits on the left, where the DDR3 pins are (section 3).
- **Latencies come from the floorplan.** Every `d_func` in the profile is a count of pipeline stages in that layout (section 6.4).
- **The program is exact (M).** It runs on the ISS without diagnostics and matches an independent NumPy model bit for bit (section 8.1).
- **The RTL is exact on this program (M).** After every stage its SRAM equals the simulator's, and the complete board logic turns a prompt into the same tokens over its serial line (section 10).
- **Speed:** 2.02 M clocks per generated token and 0.95 M per prompt token in simulation, with memory at 75% of its peak (M). At 100 MHz that is 49 and 105 tokens/s (E, because neither the clock rate nor the memory efficiency is confirmed).
- **Size:** about 74% of LUTs, 78% of block RAM and 66% of DSPs, including the DDR3 controller (M, open-source synthesis).

Section 12 lists the design decisions and their alternatives.

## 2. Board and workload

| Resource | Amount | Source |
|---|---:|---|
| LUT4 / flip-flops | 138,240 / 138,240 | S, [CNX Software](https://cnx-software.com/2023/10/01/sipeed-tang-mega-138k-pro-dock-features-gowin-gw5ast-fpga-risc-v-soc); flip-flops from the layout database |
| Block RAM | 340 × 18 Kbit = 6,120 Kbit (765 KB) | S, same |
| DSP blocks (27×18) | 298 | S, same |
| DDR3 | 1 GB, 32-bit bus | S, [Sipeed wiki](https://en.wiki.sipeed.com/hardware/en/tang/tang-mega-138k/mega-138k-pro.html) |
| DDR3 user port | 256 bits at 100 MHz = 3.2 GB/s peak (DDR3-800) | S, Sipeed [`pro_ddr_test`](https://github.com/sipeed/TangMega-138KPro-example) |
| DDR3 controller cost | 3,389 LUT, 5,816 registers, 24 block RAMs | S, same example's report |

### 2.1 What the workload needs

TinyStories-8M is GPT-Neo: width 256, 8 layers, 16 heads of 16, MLP width 1024, vocabulary 50,257, and a tied embedding/LM head. It has 19,702,528 parameters (M), or 39.4 MB in f16.

| Moved per generated token | 32-byte vectors | Share |
|---|---:|---:|
| LM head, 50,272 × 256 | 804,352 | 63% |
| MLP weights, 8 layers | 262,144 | 21% |
| Attention weights, 8 layers | 131,072 | 10% |
| KV cache in, 256 positions | 65,536 | 5% |
| KV cache out, embeddings in | 4,256 | <1% |
| **Total** | **1,267,360 (40.6 MB)** | |

A prompt token skips the LM head and moves 463,008 vectors.

**Why DDR is needed at all.** The weights are about 50 times larger than all the block RAM on the chip. A TSP system normally solves this with more chips. At 192 KiB of SRAM per chip, f16 weights alone would need about 200 boards. On one board the weights must stream from outside for every token.

**What limits speed.** At the 3.2 GB/s peak, 40.6 MB takes at least 12.7 ms. A token needs about 20 M multiplications, so 16 f16 multipliers would already keep up with DDR. More arithmetic would sit idle.

**Context limit: 256 positions.** Within 256 positions the model's local attention (window 256) equals global attention, so one static program is exact for every layer.

### 2.2 f16 or i8

I compared both with Hugging Face fp32 on six prompts, 864 predicted tokens (M). The emulation rounds the matrix unit as the specification does; it is not an ISS run.

| Format | Same top token as fp32 | Largest logit error | Data per token |
|---|---:|---:|---:|
| **f16 weights and activations** | 859 / 864 (99.4%) | 0.046 | 1× |
| i8, per-row weights, dynamic activations | 846 / 864 (97.9%) | 1.51 | about 0.5× |

The design uses f16. Greedy text can still diverge from fp32 after a near-tie: five of the six f16 continuations had one different choice. The correctness reference is therefore the ISS, bit for bit, not the fp32 text.

Attention scores reached 255 (M). GPT-Neo does not scale them, so `exp` would overflow f32 above about 88. The program subtracts each head's maximum first.

## 3. Floorplan

### 3.1 The die

Positions come from the layout database of the open-source [Apicula](https://github.com/YosysHQ/apicula) project, whose totals equal the vendor's (M).

- **Logic:** 96 rows × 180 columns, eight LUTs and eight flip-flops per site.
- **Block RAM:** six horizontal bands, at rows 9, 27, 45, 63, 81 and 99, with one block every three columns. They hold 60, 52, 58, 58, 52 and 60 blocks.
- **DSP:** five bands between them, at rows 18, 36, 54, 72 and 90, with 58 to 60 blocks each.
- **DDR3 pins:** all on the left edge. Data pins are in rows 56 to 107, address and command pins in rows 4 to 55.
- **Clock, reset and UART pins:** near the bottom right corner.

### 3.2 The four-lane tile

A tile is 36 columns wide, which is 12 block RAMs in a full band. Four lanes need exactly that, twice:

| Band | Contents for four lanes | Blocks |
|---|---|---:|
| Inner (45 or 63) | Stream registers, 4 banks × 2 blocks | 8 |
| Inner (45 or 63) | Matrix weights, 2 banks × 2 blocks | 4 |
| Outer (27 or 81) | SRAM slices, 4 banks × 3 blocks | 12 |

Four tiles side by side make one superlane. Superlane 0 is the upper half of the die and superlane 1 the lower half, mirrored about the center.

```
 columns  1 ........ 33 | 34 ...... 69 | 70 ..... 105 | 106 .... 141 | 142 .... 177
          --------------+--------------+--------------+--------------+-------------
 band  9  DDR3 address  | front end, instruction queues, spill of 5 SRAM blocks
 band 27  and command,  | SRAM   tile0 | SRAM   tile1 | SRAM   tile2 | SRAM   tile3  \
 dsp  36  DMA engine,   | VXM lane     | VXM lane     | VXM lane     | VXM lane       | superlane 0
 band 45  ingress FIFO  | SRF + weights| SRF + weights| SRF + weights| SRF + weights /
 dsp  54                | ------- matrix unit: 32 multipliers, adder tree --------
 band 63  ingress FIFO, | SRF + weights| SRF + weights| SRF + weights| SRF + weights \
 dsp  72  DDR3 data,    | VXM lane     | VXM lane     | VXM lane     | VXM lane       | superlane 1
 band 81  sequencer     | SRAM   tile0 | SRAM   tile1 | SRAM   tile2 | SRAM   tile3  /
 band 99                | transcendental unit, permute maps, spill of 5 SRAM blocks
```

Bands 27 and 81 have only 43 usable blocks across the four tiles, so five SRAM blocks per superlane move to bands 9 and 99.

### 3.3 What crosses between tiles

OpenTSP superlanes are independent except in the matrix unit's sum and the SXM's shift and permute. The layout uses that:

| Signal | Width | Route |
|---|---:|---|
| DDR3 data into the tiles | 256 | Left strip to all tiles, prefetched, so its delay is hidden |
| Partial sums | 86 per tile | Pairwise adder tree toward the center |
| Matrix results | 32 | Center to all tiles |
| SXM byte bus | 256 | One registered broadcast; each tile selects its own four bytes |
| Control | 240 | Three register stages from the front end, which runs ahead |

Everything else, including stream registers, SRAM, weights and VXM lanes, stays inside a tile.

**Wire delay.** The vendor delay table gives roughly 0.5 to 0.75 ns per eight columns. The open-source timing tool models about 1.5 ns, or 9 ns for 44 columns (M). The design plans with the slower figure and places a register about once per tile width.

## 4. Chip boundary

```
 board                          │  OpenTSP chip
                                │
 UART ── loader / sequencer ────┼──► IQ load window, start, restart
              │                 │
 DDR3 ◄──► DMA engine ──────────┼──► ingress FIFO ──► PciReceive ──► streams
 weights,     ▲                 │     (256 vectors)                   │  ▲
 KV cache,    └─────────────────┼◄── egress ◄────── PciSend ◄─────────┤  │
 streamed text                  │                                     ▼  │
                                │        SRAM slices (block RAM), MXM, VXM, SXM
```

The host interface in [microarchitecture §14](../opentsp-arch-spec/docs/microarchitecture.md) is a DMA engine, an ingress FIFO, doorbells and an egress path. On this board the DMA engine reads and writes DDR3 instead of PCIe. The instruction set and the program see no difference.

| Kept in on-chip SRAM | Kept in DDR3 |
|---|---|
| Weights in flight, a few vectors per slice | All weights |
| Activations, attention scores, softmax and MLP temporaries | KV cache |
| Constants and fetched program text | Queue images of the stages |

**DDR timing variation stops at the ingress FIFO.** Three rules keep the results independent of it:

1. Every transfer is known before the stage starts, so the DMA engine runs ahead and fills the FIFO.
2. The core takes about 0.66 vectors per clock, two thirds of the DDR peak. Refresh and row changes are absorbed by the FIFO.
3. If the FIFO runs empty when a `PciReceive` is due, the **architectural cycle is stretched**: all queues stop together until the vector arrives. The program sees the same cycles in the same order.

So DDR can change how many clocks a run takes, never its results. A run at 40% DDR efficiency and 90 clocks of latency gives the same tokens (M). The ISS, which has no clocks, reports a late stream as `OTS-E-TIM-001`.

## 5. The `tang138k` profile

The profile loads in `tsp-iss info` and passes `schema_invariants.py --check` (M). Encodings and stations are unchanged from `ref`.

| Key | Value | Reason |
|---|---|---|
| `superlanes` | 2 | One vector is one 32-byte DDR beat. Four would double every datapath with no extra bandwidth to feed it. |
| `words_per_slice` | 256 | The smallest the schema allows. Two slices share one block RAM depth of 512. |
| `mem_slices_per_hemisphere` | 12 | An f16 weight load reads 16 streams at once, so 16 slices stage weights and 8 are free for activations. 24 × 256 × 32 B = 192 KiB. |
| `mxm.rows`, `f16_rows` | 32, 32 | Square with the lane count. A block is 64 vectors. |
| `planes_per_hemisphere` | 2 | f16 requires a plane pair. |
| `host.cycles_per_vector` | 1 | One vector per cycle from the DMA engine. |
| `host.ingress_depth` | 256 | The schema maximum; absorbs DDR jitter and streamed text. |
| `iq_depth` | 512 bytes | The longest stage queue uses 126 of 128 units; the matrix loop fetches repeating text from SRAM. |
| Timing rows | section 6.4 | Pipeline stages of the floorplan |
| all `d_skew` | 0 | Removes the execute-delay ring. |

## 6. Microarchitecture

### 6.1 SRAM slices

- Each slice has the architectural two banks, one read port and one write port, and fixed latency.
- Slices are packed into four physical banks of six slices each. Slice *s* is in bank *s* mod 4, so a quad's four slices never compete.
- Tile masks and Scatter use block RAM byte enables.
- Block RAM parity leaves 32 spare bits per word, enough storage for the specified ECC if it is added later.

### 6.2 Stream registers

The stream registers do not fit as flip-flops. Two rows of 32 streams, 45 positions and 256 bits need 737,280; the chip has 138,240. The schema fixes streams and positions, so no profile avoids this.

They are held in block RAM instead. A value written at gap *g* in cycle *c* is visible at gap *G* in cycle *t* when *G − t = g − c*. That difference, the diagonal, is constant while the value flows, so a value never has to move. There are 4,096 slots of {row, stream, diagonal mod 64}, in four banks.

**Bank choice matters.** With bank = stream mod 4, the weight loop needs 1.78 clocks per cycle, because its streams keep hitting the same banks (M). Two rules bring the schedule's own demand to 1.04 (M). The built core starts operations at fixed clock offsets, which costs about two more clocks per 16 cycles with the best slice order found, and needs 1.33 in the LM head overall:

1. **Rotated banks:** bank = (stream + diagonal) mod 4. Consecutive vectors on one stream then use different banks.
2. **Late matrix reads:** `LW`, `IW` and `ABC` read their operands with leftover ports, up to 14 cycles late. This is safe because nothing writes downstream of the matrix unit, so a slot is not reused for at least 21 cycles.

**A word must not be reused too early.** The RTL stores a result a fixed number of clocks after its instruction starts, for `ACC` up to 46 cycles before the architecture makes it visible. If the word's previous value still has a reader, a stretched cycle could corrupt it. The program places its slices so that this never happens, and the core's simulator stops at any program that breaks the rule ([`reuse_check.svh`](../opentsp-fpga/sim/reuse_check.svh)). The hardware does not check it.

### 6.3 Clocks per architectural cycle

Sharing block RAM ports and arithmetic units means some architectural cycles take more than one FPGA clock. The number depends on the instructions scheduled in and around that cycle, and on whether ingress data is there. It never depends on data values.

The program generator uses this: it assigns streams to slices so that no bank is used twice in one cycle.

### 6.4 Latencies

Each timing row is the number of register stages between a stream read and the stream write in the layout, plus a small margin.

| Row | `d_func` | Main stages |
|---|---:|---|
| `mem` | 10 | Stream read 4, so that a `Write` lands before the next `Read`; SRAM 2; band to band 2; write port 2 |
| `vxm` | 24 | Stream read 4, operand select and rotation 4, arithmetic 9, four beats 3, write port 2, margin 2 |
| `Exp`, `Log`, `TanH`, `RSqrt` | 60 | One shared unit of up to 47 stages; the lanes follow each other, one per clock |
| `mxm_lw`, `mxm_iw` | 14 | Late operand reads and the weight RAM write |
| `mxm_abc` | 24 | First row through multiplier, alignment, adder tree and rounding; `ACC` consumes later rows as they appear |
| `mxm_acc` | 46 | 32 rows at one per clock, adder 5, return to the tiles 4 |
| `sxm` / `sxm_cross` | 16 / 12 | Crossbar in four beats, map lookup, trips to the center and back |
| `c2c` | 2 | Ingress data waits in a register next to the stream registers |
| `icu.fetch_latency` | 28 | Return of fetched text to the front end and through the decoder |

### 6.5 Front end

- The 81 queues are divided among seven generators: four for the SRAM slices, and one each for the VXM, the matrix and SXM units, and the host link. Each keeps its queues' text in its own block RAM and works on one queue per clock.
- A generator decodes ahead of time. It unrolls `Repeat` and four-level address loops, and puts each operation with its cycle into a small FIFO, in the order of the cycles.
- One issue stage compares the heads of these FIFOs with the current cycle and starts everything that is due. After that an operation moves through fixed register stages, so the distance to the tiles adds no architectural latency.
- A cycle that needs a port or unit twice takes another clock; all queues wait together.
- Text loading continues while a stage runs: the next stage's queue images arrive before the current one ends.

Section 11 lists the instructions that are not supported.

### 6.6 Compute units

| Unit | Design | Rate |
|---|---|---|
| MXM | One 32-lane dot-product engine shared by all planes, on 32 multipliers. Products are summed exactly and rounded once to f32, as specified. | 1 row/clock |
| MXM accumulate | One pipelined f32 adder | 1 row/clock |
| VXM | Eight physical lanes, two per tile and superlane pair, shared by all 16 ALU queues | 4 clocks per vector operation |
| Exp, TanH, RSqrt | One shared pipelined unit with extended internal precision, because the specification requires correct rounding; 46 multipliers | 1 lane/clock |
| SXM | Crossbar of byte multiplexers, a quarter of the lanes per clock | 4 clocks per operation |

Wide multiplexers and multipliers are instantiated as Gowin cells ([`mux.sv`](../opentsp-fpga/rtl/mux.sv), [`mul.sv`](../opentsp-fpga/rtl/mul.sv)). The open-source mapper needed 25 K more LUTs without them (M). The SRAM and the matrix unit's memories are Gowin cells too ([`ram.sv`](../opentsp-fpga/rtl/ram.sv)), so that their output registers sit inside the block RAM.

### 6.7 DMA engine and sequencer

These are board logic, outside the OpenTSP chip ([`tang_board.sv`](../opentsp-fpga/rtl/tang_board.sv), [`board_dma.sv`](../opentsp-fpga/rtl/board_dma.sv)).

- **One image in DDR** holds weights, tables, queue images and the lists of stages. [`image.py`](../opentsp-fpga/program/image.py) writes it.
- **The DMA engine** has one channel in and one out. A transfer is a base address and up to four nested loops, plus offsets for the layer, the position or the token, and an optional byte lane for writes. Weights are stored in the order the program consumes them, so reads are sequential.
- **The sequencer** runs a boot list once, then a prompt list or a generate list for each position. It loads the queue images, restarts the core and starts the transfers. `pick` returns the token, which it feeds back and sends to the host.
- **The embedding row** is fetched by using the token number as a row index. This address calculation happens on the FPGA, not on the host CPU.
- **The host link** is a UART at 3 Mbaud with six commands: write, read, checksum of the memory, generate, status, reset. [`tang.py`](../opentsp-fpga/host/tang.py) uses it. During generation only token numbers cross it.
- **Lost bytes and stopped runs.** The board drops a command whose bytes stop coming for 0.7 s and says so. A reset is accepted at any other time; it waits until the answers to all memory reads are in, so nothing old reaches the next run. The host compares what DDR holds with the image after loading and before each run.

## 7. The matrix loop

Every matrix–vector product uses the same loop:

1. `PciReceive` takes one weight vector per cycle from the ingress FIFO.
2. Sixteen SRAM slices each write one vector in turn.
3. Every 16 cycles, the 16 slices read together and `IWS` loads eight f16 rows.
4. After four loads, `ABC` multiplies the 32×32 block by a piece of the activation vector, which comes from two other SRAM slices.
5. `ACC` adds the blocks of a row group and writes 32 results.

**Two products per block.** Attention needs each cached block twice, once per head. The next install starts two cycles after a block is ready, so the two `ABC`s are adjacent. The engine needs 32 clocks per product, so the second `ACC` comes 32 cycles after the first.

**Program text.** `Repeat` cannot space operations 64 cycles apart, so the `ABC` and `ACC` queues fetch their text with `Ifetch` from one SRAM slice, in chunks that repeat. No program text comes from DDR while weights stream. The LM head, 804,352 vectors, is a single stage.

The core needs 1.33 clocks per architectural cycle in the LM head (M), so it takes 0.75 weight vectors per clock. That is close to what DDR3 can sustain; memory and core are roughly balanced.

## 8. The program

A **stage** is one set of queue images plus its DMA transfers. Between stages the sequencer performs a platform *restart*, which keeps SRAM ([platform.md §1.1](../opentsp-arch-spec/docs/platform.md)). There are 18 distinct stages. The eight layers share them, because the DMA engine adds the layer, position and token offsets to the addresses.

| Stage | Method |
|---|---|
| `embed` | Token and position rows added on the VXM; the attention mask compares 256 positions with the current one |
| `norm_0`, `norm_1`, `norm_2` | Residual addition and LayerNorm in f32; division by the square root uses `RSqrt` |
| `queries`, `out`, `expand`, `contract`, `head` | The matrix loop |
| `cache` | New K row: 16 vectors to DDR. New V column: `Distribute` copies each value to all lanes, and masked DMA writes store one byte lane, 512 vectors per layer |
| `scores` | Cached K as the matrix, two heads per block |
| `exponentials`, `softmax` | Mask, subtract each head's maximum, `Exp`, multiply by `RSqrt(sum)²` |
| `attention`, `join` | Cached V, stored transposed, as the matrix; one accumulator per head |
| `gelu` | The tanh form, matching the model's `gelu_new` |
| `pick` | During `head`, each lane keeps its best logit and row group. This stage reduces them to one token; ties keep the lowest number |

### 8.1 Results on the ISS (M)

- **Clean run:** no diagnostic and no lint in any stage.
- **Arithmetic:** the NumPy model picks the same 286 tokens. In a separate run, 574 intermediate arrays over seven tokens, 261,632 values, equal an independent NumPy model bit for bit.
- **Controls:** a DMA stream that starts late is rejected with `OTS-E-TIM-001`, a dropped cache write changes the text, and one flipped SRAM bit is found.
- **Complete stories:** "Once upon a time" and "One day, a big dragon" each ran to the end-of-text token, 286 generated tokens in 31,738 stages.
- **Against the float32 model:** 284 of the 286 tokens are the choice of the PyTorch model given the same prefix. The other two are near ties, with logits less than 0.01 apart, and follow from the f16 weights.

### 8.2 Clocks and speed

Clocks per stage of one generated token in the simulated core, with ingress data always ready (M):

| Per generated token | Clocks | Share |
|---|---:|---:|
| `head` | 1,071 K | 54% |
| `expand`, `contract` | 343 K | 17% |
| `queries`, `out` | 175 K | 9% |
| `exponentials`, `softmax` | 154 K | 8% |
| `scores`, `attention` | 114 K | 6% |
| Everything else | 135 K | 7% |
| **Total** | **1,991 K** | |

The complete board logic, with its DMA engine and a memory that accepts a command in a random part of the clocks and answers after 40:

| Memory efficiency | Clocks per generated token | Clocks per prompt token | At 100 MHz |
|---:|---:|---:|---|
| 100% | 1,995 K | 923 K | 50 and 108 tokens/s |
| 85% | 1,995 K | 923 K | 50 and 108 tokens/s |
| 75% | 2,022 K | 948 K | 49 and 105 tokens/s |
| 60% | 2,428 K | 1,086 K | 41 and 92 tokens/s |

The clock rate and the DDR efficiency are assumptions that only the board can confirm. The first token also needs the prompt's time, and booting takes under a thousand clocks.

### 8.3 Reproducing it

```bash
cargo build --release -p tang-sim
```

```bash
python3 opentsp-fpga/program/tinystories.py CHECKPOINT_DIR PACKAGE_DIR
```

```bash
target/release/tang-sim opentsp-fpga/config/tang138k.json PACKAGE_DIR 8 7454 2402 257 640
```

`CHECKPOINT_DIR` holds `pytorch_model.bin` of `roneneldan/TinyStories-8M`. The numbers after `PACKAGE_DIR` are the token count and the prompt, here "Once upon a time". `just fpga-program` runs the program's regression test with random weights, and `just fpga-rtl` that of the RTL.

## 9. Will it fit?

Synthesis of all the RTL with Yosys (M). LUTs include carry cells and distributed RAM:

| Block | LUT | Flip-flops | Block RAM | DSP |
|---|---:|---:|---:|---:|
| VXM, eight lanes | 29.0 K | 18.9 K | 0 | 32 |
| Transcendental unit | 5.0 K | 6.3 K | 6 | 93 |
| MXM and accumulators | 12.5 K | 9.5 K | 18 | 68 |
| SXM | 2.0 K | 0.6 K | 0 | 0 |
| Stream registers and SRAM | 4.5 K | 4.4 K | 156 | 0 |
| Queue generators | 32.6 K | 11.3 K | 44 | 0 |
| Issue stage, ingress and egress | 3.9 K | 4.3 K | 16 | 0 |
| DMA engine, sequencer, UART | 5.2 K | 4.3 K | 2 | 4 |
| **Prototype** | **95 K** | **60 K** | **242** | **197** |
| DDR3 controller (S) | 3.4 K | 5.8 K | 24 | 0 |
| **Total** | **98 K (71%)** | **65 K (47%)** | **266 (78%)** | **197 of 298 (66%)** |

The open-source packer counts 99 K LUTs for the prototype alone, because it uses some LUTs to route signals. That gives about 74% with the controller. Gowin's own synthesis will differ.

**The fit depends on registers that work without their LUT.** 36 K of the flip-flops take their data from a memory, a multiplier, a multiplexer or another flip-flop, not from a LUT beside them (M). The open-source placer spends a LUT site on each, needs 131 K of 138 K sites that way, and found no legal placement for the whole prototype. The chip does not have this limit: the select wire of a site can feed its register directly. In three bitstreams that Gowin's tools built for this board ([Sipeed's examples](https://github.com/sipeed/TangMega-138KPro-example)), 1,267 registers are connected so while the LUT beside them drives other logic (M). Gowin's guide for its [earlier families](https://cdn.gowinsemi.com.cn/UG288E.pdf) describes the same input (S). Only a Gowin build can show how well its placer uses this at the density of this design.

**Timing.** Every unit was placed and routed by itself with the open-source tools, between registers (M, one seed; the issue stage two):

| Unit | MHz |
|---|---:|
| Whole VXM: eight lanes and the transcendental unit | 85 before the last change to its slowest path |
| Issue stage with decoders and event FIFOs | 143, 147 |
| Queue generator, SRAM slices | 145 |
| Queue generator, VXM | 152 |
| Queue generator, matrix and SXM units | 147 |
| DMA engine, sequencer, UART | 143 |
| MXM with accumulators | 144 |
| Transcendental unit | 152 |
| One VXM lane | 156 |
| SXM | 194 |
| Stream registers and SRAM | 245 |

The VXM is the limit. Other seeds of earlier versions differed by up to 15 MHz. **These are upper bounds:** in the complete design the wires are longer and the logic is denser. The clock of the complete design is not known, because the open-source tools cannot place it (above; two reduced versions gave no usable placement either), and their timing model is approximate, so 100 MHz remains a target for a Gowin build.

A separate experiment pinned a skeleton of the datapath to the floorplan; it routed completely at 108 MHz (M). Its sources, and [`place.py`](../opentsp-fpga/floorplan/place.py), which pins the block RAMs of the real netlist in the same way, are in [`opentsp-fpga/floorplan`](../opentsp-fpga/floorplan/run.sh). The board build does not pass the floorplan to Gowin EDA yet: its constraints need the block names that Gowin's own synthesis gives, so for now its placer works freely.

If the design does not reach its clock, the reserve is a **lower core clock** for everything, including DDR3: the design has a single clock domain, and speed falls in proportion. **This reserve ends at 75 MHz,** about 37 tokens/s: DDR3 needs a memory clock of [at least 300 MHz](https://ez.analog.com/dsp/sharc-processors/adsp-sc5xxadsp-215xx/a/documents/do9679/what-is-the-minimum-dclk-frequency-supported-for-various-ddr-modes-on-adsp-sc58x-adsp-2158x) in its normal mode (S), and the core runs at a quarter of it. Below that the core would need a clock of its own, with asynchronous FIFOs at the memory port of `board/top.sv`; that is not built. A 16-lane dot engine or four VXM lanes would save logic, but no reduction is needed for size.

## 10. Verification

| Level | Check | Reference | Status |
|---|---|---|---|
| Program | Every stage on the ISS with a model of the DMA engine | NumPy model | Passes |
| Arithmetic units | Corner cases and random vectors; all 880 million f32 inputs on which the transcendental unit has to compute | `tsp-numerics` | Passes |
| Queue generators | Order and cycle of every operation of the program | A separate reading of the text in Python | Passes |
| Core | SRAM after each of the program's stages, with and without gaps in the ingress data | ISS dump, bit for bit | Passes |
| Random programs | SRAM after each stage of [random programs](../opentsp-fpga/tests/test_random.py): every supported vector operation in every type, all conversions, chained operands, loop nests, maps, shifts, matrix products and host transfers | ISS dump, bit for bit | Passes |
| Corner programs | SRAM after each stage of [legal programs](../opentsp-fpga/tests/test_corners.py) that fill the core's counters: many products in flight, installs that overtake them, waits of more than 2^17 and 2^19 cycles, and state that a restart must clear | ISS dump, bit for bit | Passes |
| Story | "Once upon a time" on the simulated board, through the host tool, memory at 75%: 40 tokens in 83.7 M clocks | ISS tokens | Equal |
| Complete stories | The same prompt to the model's end-of-text token, 164 tokens; and a prompt of 189 tokens with 62 generated, which ends at position 250 of 256. Both ran before the last changes to the issue stage | ISS tokens | Equal |
| Gowin primitives | The same core and unit checks on the cells that the board build instantiates | As above | Passes, with stand-in cells |
| Stream word reuse | No result replaces a word that still has a reader, for any delay | Checker in the simulated core | Passes |
| Board logic | Prompt to tokens over the serial line, for several memory speeds; also through `board/top.sv` | ISS tokens | Passes |
| Host tool | Load, generate and status against the simulated board; a lost byte, a memory fault and a stopped run | ISS tokens, and the data itself | Passes |

Most levels also have an adverse control that must be caught: an injected wrong result in each arithmetic unit, a flipped bit in the reference dump, a damaged weight in the image, a late stream on the ISS.

**What these checks do not cover:**

- **The chip's layout.** The simulated board executes the RTL clock by clock. It knows nothing of where logic sits, of wire delays or of the clock frequency; section 9 is the only evidence on those.
- **Every program.** Random programs reach about 900 combinations of operation, type and chaining, but not all timings. They found one error that the TinyStories program does not trigger: two different transcendental functions could overlap when a lane operation was issued between them. A review of the RTL then found five more that random programs had missed, now the corner programs. The core is compared only at stage ends, not in every cycle.
- **Conformance.** The vectors of [platform.md §7.1](../opentsp-arch-spec/docs/platform.md#71-rtl-conformance) have not been run on it.
- **Vendor models.** The Gowin cells, PLL and DDR3 controller are stand-ins written for this project.

**What this environment cannot show:** Gowin EDA and the board are not available here. Timing closure, sustained DDR bandwidth, final utilization and measured tokens per second need a Gowin build and a run on the board. Passing tests will not establish whole-machine correctness.

## 11. Scope and known deviations

- **Not claimed as 0.1 conforming.** ECC and the `fault` diagnostics are not implemented, although platform.md §7.1 requires them. This is an implementation of the instructions that the workload needs.
- **Unsupported instructions.** Most raise an error bit that the host can read. Some are not detected, for example several instructions in one parcel, and no tool yet checks that a program stays within the supported set:
  - VXM: `Log`; f16 and i8 forms of the transcendental functions; superlane groups of four
  - SXM: `Transpose`, `Rotate`, `Select` and wide map loads
  - MXM: i8 and other types than f16 weights; planes other than 0; the separate load and install of weights; i32 accumulation
  - SRAM: `Gather`, `Scatter`, `SetSegment`
  - Control: `IfetchM`, `Sync`, `Notify`, `HostWait`, `SetVL`, `Config`, and several instructions in one parcel
- **Stage length.** A stage must end before cycle 2^20; the scheduler refuses a longer one. The longest, `head`, has 804,547 cycles.
- **No waiting instructions.** An instruction that the architecture would hold until its queue or path is free is not supported; a schedule avoids it. One `Ifetch` at a time may be open per queue.
- **No chip-to-chip links.** The schema requires at least one, so the profile declares them, but programs that use them are unsupported.
- **Diagnostics are the simulator's job.** `tang-sim` runs every stage on the ISS and reports any diagnostic. A program should pass there before it is loaded.
- **One sequence at a time, greedy only.**
- **Specification and existing profiles are unchanged.**
- **Vendor IP is not redistributed.** The Gowin PLL and DDR3 controller are generated locally in Gowin EDA; the repository holds only wrappers, constraints and settings.

## 12. Decisions

These choices were reviewed and accepted. The alternatives remain possible later changes.

| # | Question | Decision | Alternative |
|---|---|---|---|
| 1 | Stream registers | Rotated block RAM banks, with a schedule-determined number of clocks per cycle | None found: flip-flops need five times the chip |
| 2 | Number format | f16: 99.4% agreement | i8: nearly twice as fast, 97.9% agreement |
| 3 | Loading 39.4 MB of weights into DDR | UART first: about 2.2 min at 3 Mbaud if the USB bridge sustains it, 57 min at 115,200 baud | Ethernet or PCIe: seconds, but more RTL and IP |
| 4 | Context length | 256 positions | Up to 2,048: separate local and global programs and a larger cache |
| 5 | ECC | Leave out | Block RAM has room for the check bits; logic cost not yet estimated |

## 13. Milestones

1. **Program on the ISS: done.** Section 8.1.
2. **Arithmetic units: done,** checked against `tsp-numerics`.
3. **Core RTL: done for this program.** Section 10 says what is not covered.
4. **Whole model in simulation: done,** with DMA engine, sequencer, memory model and host tool.
5. **Board package: written, not built.** Top level, constraints, build script and [guide](fpga-prototype-board.md).
6. **On the board: open.** It needs Gowin EDA and the hardware: timing closure, sustained DDR bandwidth and measured tokens per second.
