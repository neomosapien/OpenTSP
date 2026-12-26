# OpenTSP on the Tang Mega 138K Pro: design

**Status: design for review.** The only implemented part is the profile, [`opentsp-fpga/config/tang138k.json`](../opentsp-fpga/config/tang138k.json). No RTL exists yet. Numbers are marked **M** (measured or checked while writing this), **S** (from a vendor or board source) or **E** (estimate). An E number is a target to verify, not a result.

## 1. Summary

The target is a Sipeed Tang Mega 138K Pro Dock (`GW5AST-LV138FPG676AC1/I0`) running the whole of `roneneldan/TinyStories-8M`. The host only tokenizes text and starts the run.

- **OpenTSP SRAM is on-chip block RAM.** The profile has 24 slices and 192 KiB in total, with fixed latency and one read plus one write port per slice.
- **DDR3 is outside the chip boundary.** It holds the weights and the KV cache. A board-level DMA engine moves them through the host interface that OpenTSP already defines: `PciReceive` in, `PciSend` out. No `Read` or `Write` ever reaches DDR.
- **The program stays statically scheduled.** Weights stream from DDR into SRAM, then into the matrix unit, at cycles fixed by the program.
- **Expected speed (E):** about 54 tokens/s generating and 130 tokens/s on the prompt at 100 MHz.
- **Expected size (E):** about 68% of LUTs, 84% of block RAM and 30% of DSPs. Block RAM is the tightest resource.

The full weight path was run on the ISS with this profile and gave bit-exact results (section 7). Section 12 lists the decisions that need review before RTL starts.

## 2. What the board provides

| Resource | Amount | Source |
|---|---:|---|
| LUT4 / flip-flops | 138,240 / 138,240 | S, [CNX Software](https://cnx-software.com/2023/10/01/sipeed-tang-mega-138k-pro-dock-features-gowin-gw5ast-fpga-risc-v-soc); flip-flop count to be confirmed in Gowin EDA |
| Block RAM | 340 × 18 Kbit = 6,120 Kbit (765 KB) | S, same |
| DSP blocks (27×18) | 298 | S, same |
| DDR3 | 1 GB, 32-bit bus | S, [Sipeed wiki](https://en.wiki.sipeed.com/hardware/en/tang/tang-mega-138k/mega-138k-pro.html) |
| DDR3 user port | 256 bits at 100 MHz = 3.2 GB/s peak (DDR3-800) | S, Sipeed [`pro_ddr_test`](https://github.com/sipeed/TangMega-138KPro-example) |
| DDR3 controller cost | 3,389 LUT, 5,816 registers, 24 block RAMs | S, same example's report |

## 3. What the workload needs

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

### f16 or i8

I compared both with Hugging Face fp32 on six prompts, 864 predicted tokens (M). The emulation rounds the matrix unit as the specification does; it is not an ISS run.

| Format | Same top token as fp32 | Largest logit error | Data per token |
|---|---:|---:|---:|
| **f16 weights and activations** | 859 / 864 (99.4%) | 0.046 | 1× |
| i8, per-row weights, dynamic activations | 846 / 864 (97.9%) | 1.51 | about 0.5× |

The design uses f16. Greedy text can still diverge from fp32 after a near-tie: five of the six f16 continuations had one different choice. The correctness reference is therefore the ISS, bit for bit, not the fp32 text.

Attention scores reached 255 (M). GPT-Neo does not scale them, so `exp` would overflow f32 above about 88. The program subtracts each head's maximum first.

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
| Constants | Program text too large for the IQs |

**DDR timing variation stops at the ingress FIFO.** Three rules keep the program deterministic:

1. A stage waits on a doorbell (`HostWait`) that the DMA engine rings once the FIFO is primed.
2. The core is paced to consume at most 75% of peak DDR bandwidth, so refresh and row changes are absorbed by the FIFO. This rate must be confirmed on the board.
3. If the FIFO ever runs empty, `PciReceive` reports `OTS-E-TIM-001` and the run fails visibly. The core never waits silently for DDR.

## 5. The `tang138k` profile

The profile loads in `tsp-iss info` and passes `schema_invariants.py --check` (M). Encodings and stations are unchanged from `ref`.

| Key | Value | Reason |
|---|---|---|
| `superlanes` | 2 | One vector is one 32-byte DDR beat. Four would double every datapath with no extra bandwidth to feed it. |
| `words_per_slice` | 256 | The smallest the schema allows. |
| `mem_slices_per_hemisphere` | 12 | An f16 weight load reads 16 streams at once, so 16 slices stage weights and 8 are free for activations. 24 × 256 × 32 B = 192 KiB. |
| `mxm.rows`, `f16_rows` | 32, 32 | Square with the lane count. A block is 64 vectors. |
| `planes_per_hemisphere` | 2 | f16 requires a plane pair. |
| `host.cycles_per_vector` | 1 | One vector per cycle from the DMA engine. |
| `host.ingress_depth` | 256 | The schema maximum; absorbs DDR jitter and streamed text. |
| `iq_depth` | 512 bytes | Long instruction sequences stream in through `Ifetch`. |
| `mem.d_func` | 6 | Block RAM read plus stream commit. |
| `mxm_abc`, `mxm_acc` `d_func` | 48 | Covers 32 rows at one row per clock, plus pipeline. |
| `vxm.d_func`; `Exp`, `Log`, `TanH`, `RSqrt` | 12; 48 | Real pipeline lengths (E). |
| all `d_skew` | 0 | Removes the execute-delay ring. |

## 6. Microarchitecture

### 6.1 SRAM slices

- Each slice has the architectural two banks, one read port and one write port, and fixed latency.
- Slices are packed into shared block RAMs: four 256-bit read and write ports per clock, 96 block RAMs in total.
- Tile masks and Scatter use block RAM byte enables.
- Block RAM parity leaves 32 spare bits per word, enough storage for the specified ECC if it is added later.

### 6.2 Stream registers

The stream registers do not fit as flip-flops. Two rows of 32 streams, 45 positions and 256 bits need 737,280; the chip has 138,240. The schema fixes streams and positions, so no profile avoids this.

They are held in block RAM instead. A value written at gap *g* in cycle *c* is visible at gap *G* in cycle *t* when *G − t = g − c*. That difference is constant while the value flows, so a value never has to move:

`address = {row, stream, (gap − cycle) mod 64}`

This gives 4,096 slots in four banks, or 64 block RAMs (M, Yosys). The 32 spare bits per word hold the writer's cycle and gap, which detects reads of missing or stale values.

### 6.3 Clocks per architectural cycle

Sharing block RAM ports and arithmetic units means a busy architectural cycle takes more than one FPGA clock. **The number of clocks depends only on the instructions scheduled in that cycle.** It does not depend on data values or on DDR. A program's run time in clocks is therefore fixed between host doorbells and can be computed in advance.

- An ordinary streaming cycle takes 1 clock. A cycle that loads 16 weight streams takes 4 (E).
- Within a cycle, operand reads happen before commits, as the model requires. Reads of the next cycle may overlap commits when they touch different slots.

### 6.4 Front end

- 81 queues share one IQ RAM. Each has wake timers compared with the current cycle in parallel, and a priority picker takes the ready ones.
- MEM queues have three timers: next parcel, read loop and write loop.
- Supported: parcels, NOP, Repeat, four-level address loops, Sync/Notify, Ifetch/IfetchM, SetVL, Config, SetSegment and the host instructions.

### 6.5 Compute units

| Unit | Design | Rate |
|---|---|---|
| MXM | One 32-lane dot-product engine shared by all planes. Products are summed exactly and rounded once to f32, as specified. | 1 row/clock |
| MXM accumulate | One pipelined f32/i32 adder | 1 row/clock |
| VXM | 8 lanes shared by all 16 ALU queues; all types and operations of the base ISA | 4 clocks per vector operation |
| Exp, TanH, Log, RSqrt | One shared pipelined unit with extended internal precision, because the spec requires correct rounding | about 1 lane/clock |
| SXM | One 32×32 byte crossbar, plus a 16×16 transposer | 1 stream/clock |

### 6.6 DMA engine and sequencer

These are board logic, outside the OpenTSP chip.

- The DMA engine runs descriptors: address, stride, count, direction and an optional byte mask for writes. Weights are stored in the order the program consumes them, so reads are sequential.
- The sequencer loads IQ images, issues restart and start, runs the stage list for each token, and reports tokens over UART.
- The embedding row is fetched by giving the DMA engine the token number as a row index. This address calculation happens on the FPGA, not on the host CPU.

## 7. The inner loop, checked on the ISS

Every matrix–vector product uses the same path:

1. `PciReceive` takes one weight vector per cycle from the ingress FIFO.
2. Sixteen SRAM slices each write one vector in turn.
3. Every 16 cycles, the 16 slices read together and `IWS` loads eight f16 rows.
4. After four loads, `ABC` multiplies the 32×32 block by a piece of the activation vector, which comes from two other SRAM slices.
5. `ACC` adds the eight blocks of a row group.

`Repeat` cannot space operations 64 cycles apart, so the `ABC` and `ACC` queues receive their text through `Ifetch`, delivered by the same DMA stream. It costs about 1% extra traffic.

I ran this whole path on the ISS with the profile above (M):

| Test | Result |
|---|---|
| 64 × 256 product | No diagnostics, 64 / 64 outputs bit-exact against NumPy |
| 1,024 × 256 product with streamed text | No diagnostics, 1,024 / 1,024 bit-exact, 1.011 cycles per weight vector |
| Control: DMA starts 700 cycles late | Rejected with `OTS-E-TIM-001` and `OTS-E-RES-002`, 0 / 1,024 correct |

The largest initial queue image was 105 of 128 units. One stage covers 32 row groups, so the LM head takes 50 stages.

## 8. Running the model

A **stage** is one set of initial queue images plus its DMA descriptors. Between stages the sequencer performs a platform *restart*, which keeps SRAM ([platform.md §1.1](../opentsp-arch-spec/docs/platform.md)). Every stage is an ordinary OpenTSP program that also runs on the ISS.

| Step | Method |
|---|---|
| Embedding and position | Two rows streamed in by DMA, added on the VXM |
| LayerNorm | f32 on the VXM; division by square root uses `RSqrt` |
| Q, K, V, output, MLP, LM head | The section 7 loop |
| Attention scores | Cached K streams in as the matrix. Two heads share a block, so each block gets two `ABC`s with the other head masked to zero. |
| Softmax | Mask future positions, subtract the head's maximum, `Exp`, then multiply by `RSqrt(sum)²` |
| Attention output | V is cached transposed, so it also streams in as a matrix |
| KV update | New K row: 16 vectors out. New V column: the SXM transposer broadcasts each value and masked DMA writes store one byte lane, 512 vectors per layer. |
| GELU | tanh form, matching the model's `gelu_new` |
| Greedy choice | A running maximum and its index are kept per lane during the LM head and reduced at the end. Ties keep the lowest index. |

The largest working set is attention, at about 1,600 vectors of the 6,144 available (E). Placement within slice ports still has to be proven by the program generator.

### Expected speed (E)

| Per token at 100 MHz | Generate | Prompt |
|---|---:|---:|
| Streaming at 75% of DDR peak | 1.71 M clocks | 0.62 M |
| VXM work not overlapped with streaming | 0.09 M | 0.09 M |
| Stage loading, FIFO priming and draining | 0.06 M | 0.04 M |
| **Total** | **1.86 M = 18.6 ms** | **0.75 M = 7.5 ms** |
| **Tokens per second** | **about 54** | **about 130** |

## 9. Will it fit?

| Block | LUT | Block RAM | DSP | Basis |
|---|---:|---:|---:|---|
| DDR3 controller | 3.6 K | 24 | 0 | S |
| SRAM slices | 2 K | 96 | 0 | E |
| Stream registers and operand routing | 8 K | 64 | 0 | RAM M, routing E |
| MXM dot engine | 22.6 K | 0 | 32 | M, Yosys, with multipliers built from LUTs; DSP mapping should lower it |
| MXM storage and accumulate | 1.5 K | 34 | 0 | E |
| VXM, 8 lanes | 22 K | 8 | 32 | E, from a 0.7 K-LUT f32 adder probe (M) |
| Transcendental unit | 6 K | 8 | 20 | E |
| SXM | 8 K | 8 | 0 | E; the crossbar alone probed at 5.6 K LUT, plus pass-through cells (M) |
| Front end and IQs | 12 K | 32 | 0 | E |
| DMA engine and FIFOs | 4 K | 8 | 0 | E |
| Sequencer, UART, registers | 4 K | 2 | 4 | E |
| **Total** | **94 K (68%)** | **284 (84%)** | **88 (30%)** | |

The probes are open-source synthesis of isolated blocks, not place and route. Reductions held in reserve, in order:

1. **16-lane dot engine:** saves about 10 K LUT. A block then takes 64 clocks, still within its transfer time; cached K and V blocks take longer.
2. **4-lane VXM:** saves about 11 K LUT and adds about 5% to token time.
3. **Shallow buffers in distributed RAM** instead of block RAM, trading LUTs for up to 24 block RAMs.
4. **Lower core clock,** behind an asynchronous FIFO to the 100 MHz DDR port.

## 10. Verification

| Level | Check | Reference |
|---|---|---|
| Arithmetic units | Directed corner cases plus random vectors | `tsp-numerics` |
| Core | Stream and SRAM write traces equal at every architectural cycle, on directed and random programs | ISS trace |
| Determinism | Random DDR delays within the FIFO's margin give the same trace *and* the same clock count between doorbells | RTL against itself |
| Underflow | DDR delays beyond the margin raise `OTS-E-TIM-001` | Injected fault |
| Conformance | Vectors generated for `tang138k`, limited to those with a `pass` obligation | [platform.md §7.1](../opentsp-arch-spec/docs/platform.md#71-rtl-conformance) |
| Stages | Every stage on the ISS, with a model of the DMA engine | NumPy model of section 3 |
| Whole model | Prompt to generated text in Verilator with a DDR model | ISS tokens, bit-exact |

Each checker also gets an adverse control: an injected fault it must catch.

**What this environment cannot show:** Gowin EDA and the board are not available here. Timing closure, sustained DDR bandwidth, final utilization and measured tokens per second need a Gowin build and a run on the board. Passing tests will not establish whole-machine correctness.

## 11. Scope and known deviations

- **Not claimed as fully 0.1 conforming.** ECC and the `fault` diagnostics are not implemented, although platform.md §7.1 requires them.
- **No chip-to-chip links.** The schema requires at least one, so the profile declares them, but programs that use them are unsupported.
- **Malformed programs** may stall or stop. Section 7.1 places no obligation on RTL for them. `tsp-iss verify` should pass before a program is loaded.
- **One sequence at a time, greedy only.**
- **Specification and existing profiles are unchanged.**
- **Vendor IP is not redistributed.** The Gowin PLL and DDR3 controller are generated locally in Gowin EDA; the repository holds only wrappers, constraints and settings.

## 12. Decisions for review

| # | Question | Recommendation | Alternative |
|---|---|---|---|
| 1 | Stream registers | Block RAM, with a schedule-determined number of clocks per cycle | None found: flip-flops need five times the chip |
| 2 | Number format | f16: 99.4% agreement | i8: nearly twice as fast, 97.9% agreement |
| 3 | Loading 39.4 MB of weights into DDR | UART first: about 2.2 min at 3 Mbaud if the USB bridge sustains it, 57 min at 115,200 baud | Ethernet or PCIe: seconds, but more RTL and IP |
| 4 | Context length | 256 positions | Up to 2,048: separate local and global programs and a larger cache |
| 5 | ECC | Leave out | Block RAM has room for the check bits; logic cost not yet estimated |

## 13. Milestones

1. **Program on the ISS.** Generate all stages with the DMA model and produce full TinyStories text with no diagnostics. This settles the instruction mix and SRAM placement before RTL.
2. **Arithmetic units,** each checked against `tsp-numerics`.
3. **Core RTL,** with traces matching the ISS on directed and random programs.
4. **Whole model in simulation,** with the DDR model, DMA engine, sequencer and host tool.
5. **Board package:** top level, constraints, Gowin build script, resource report and bring-up guide.
6. **On the board:** timing closure, sustained DDR bandwidth and measured tokens per second.
