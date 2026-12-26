# OpenTSP on the Tang Mega 138K Pro: design

**Status: design for review.** The only implemented part is the profile, [`opentsp-fpga/config/tang138k.json`](../opentsp-fpga/config/tang138k.json). No RTL exists yet. Numbers are marked **M** (measured or checked while writing this), **S** (from a vendor or board source) or **E** (estimate). An E number is a target to verify, not a result.

## 1. Summary

The target is a Sipeed Tang Mega 138K Pro Dock (`GW5AST-LV138FPG676AC1/I0`) running the whole of `roneneldan/TinyStories-8M`. The host only tokenizes text and starts the run. Embedding, all eight layers, the KV cache, the LM head and greedy token selection run as OpenTSP instructions on the board.

- **`ref` does not fit, and scaling it down is not enough.** The stream register file of a two-superlane machine alone needs 737,280 flip-flops if built literally. The chip has 138,240.
- **DDR3 bandwidth limits speed, not arithmetic.** Each generated token moves about 41 MB, nearly all of it f16 weights. At 3.2 GB/s that is at least 12.8 ms, whatever the number of multipliers.
- **So the RTL is a virtualized TSP.** It gives the same results at the same *architectural* cycles as the model, but one architectural cycle takes a variable number of FPGA clocks. SRAM slices live in DDR3 and the stream registers live in block RAM.
- **Profile `tang138k`:** 2 superlanes (32 lanes), 32 SRAM slices of 2 MiB, and 32×32 matrix planes with f16.
- **Expected speed (E):** about 60 tokens/s generating and 145 tokens/s on the prompt, at 100 MHz with 85% DDR efficiency.
- **Expected size (E):** about 68% of LUTs, 69% of block RAM and 30% of DSPs. LUTs are the main fit risk; section 9 lists the reductions held in reserve.

Section 12 lists five decisions that need your review before RTL starts.

## 2. What the board provides

| Resource | Amount | Source |
|---|---:|---|
| LUT4 / flip-flops | 138,240 / 138,240 | S, [CNX Software](https://cnx-software.com/2023/10/01/sipeed-tang-mega-138k-pro-dock-features-gowin-gw5ast-fpga-risc-v-soc); flip-flop count to be confirmed in Gowin EDA |
| Block RAM | 340 × 18 Kbit = 6,120 Kbit (765 KB) | S, same |
| DSP blocks (27×18) | 298 | S, same |
| DDR3 | 1 GB, 32-bit bus | S, [Sipeed wiki](https://en.wiki.sipeed.com/hardware/en/tang/tang-mega-138k/mega-138k-pro.html) |
| DDR3 user port | 256 bits at 100 MHz = 3.2 GB/s peak (DDR3-800) | S, Sipeed [`pro_ddr_test`](https://github.com/sipeed/TangMega-138KPro-example) |
| DDR3 controller cost | 3,389 LUT, 5,816 registers, 24 block RAMs | S, same example's report |

Two consequences matter most. One 256-bit DDR beat is 32 bytes, which is exactly one SRAM word of a two-superlane TSP. And block RAM holds under 2% of the model, so weights must stream from DDR for every token.

## 3. What the workload needs

TinyStories-8M is GPT-Neo: width 256, 8 layers, 16 heads of 16, MLP width 1024, vocabulary 50,257, and a tied embedding/LM head. It has 19,702,528 parameters (M).

| Per generated token | f16 beats (32 B) | Share |
|---|---:|---:|
| LM head, 50,272 × 256 | 804,352 | 63% |
| MLP weights, 8 layers | 262,144 | 20% |
| Attention weights, 8 layers | 131,072 | 10% |
| KV cache reads, 256 positions | 65,536 | 5% |
| KV cache updates | 18,432 | 1% |
| **Total** | **1,281,536** | |

A prompt token skips the LM head and needs 477,184 beats.

- **Compute.** A token needs 19.2 M weight multiplications plus 1.05 M for attention. At one beat per clock, DDR delivers 16 f16 weights per clock, so 16 multipliers already keep pace. The chip has 298 DSPs, so more multipliers would sit idle.
- **Capacity.** Weights take 39.4 MB and the KV cache 2 MiB, which fits in 64 MiB of architectural SRAM.
- **Context limit: 256 positions.** Within 256 positions the model's local attention (window 256) equals global attention, so one static program is exact for every layer. Longer contexts are out of scope.

### f16 or i8

I compared both against Hugging Face fp32 on six prompts, 864 predicted tokens (M). The emulation rounds the matrix unit as the specification does and is not itself an ISS run.

| Format | Same top token as fp32 | Largest logit error | DDR per token |
|---|---:|---:|---:|
| **f16 weights and activations** | 859 / 864 (99.4%) | 0.046 | 1× |
| i8, per-row weights, dynamic activations | 846 / 864 (97.9%) | 1.51 | about 0.5× |

The design uses f16. Even so, greedy text can diverge from fp32 after a near-tie: five of the six f16 continuations had at least one different choice. The correctness reference is therefore the ISS, bit for bit, not the fp32 text.

Attention scores reached 255 (M). GPT-Neo does not scale them, so `exp` would overflow f32 above about 88. The program subtracts each head's maximum before `exp`.

## 4. Why a literal TSP does not fit

| Structure | `ref` | `tang138k` built literally | Available |
|---|---:|---:|---:|
| Stream registers (2 rows × 32 streams × 45 positions) | 7.4 M bits | 737,280 flip-flops | 138,240 |
| On-chip SRAM | 220 MiB | 64 MiB | 0.75 MiB |
| 8-bit matrix cells | 409,600 | 4,096 | 298 DSPs |

One superlane would still need 368,640 flip-flops. No choice of profile makes a literal implementation fit, because streams per row and register positions are fixed by the schema.

## 5. The `tang138k` profile

The profile loads in `tsp-iss info` and passes `schema_invariants.py --check` (M). Instruction encodings and stations are unchanged from `ref`.

| Key | Value | Reason |
|---|---|---|
| `superlanes` | 2 | One SRAM word = one DDR beat. One superlane wastes half of each beat. Four doubles every datapath with no extra bandwidth to feed it. |
| `mem_slices_per_hemisphere` | 16 | One f16 weight load reads 16 streams, so one hemisphere supplies a full load. |
| `words_per_slice` | 65,536 (2 MiB per slice) | Largest the encoding allows. The LM head fits in the west slices; layers and cache fit in the east. |
| `mxm.rows`, `f16_rows` | 32, 32 | Square with the lane count. A block is four loads, 64 beats. |
| `planes_per_hemisphere` | 2 | f16 requires a plane pair. |
| `acc_depth`, extensions | 2, none | Workload needs no more. |
| `iq_depth` | 1,024 bytes | 64 block RAMs for all queues. Longer programs run as stages (section 8). |
| all `d_skew` | 0 | Removes the execute-delay ring. |
| `mem.d_func` | 8 | Lets reads start up to 8 architectural cycles early, hiding DDR latency. |
| other `d_func` | 4 (LW 2, IW 1) | Uniform within a unit, so results commit in order. |

Latencies here do not set FPGA clock speed. If a result is not ready at its commit cycle, architectural time waits.

## 6. Microarchitecture

```
 UART ── loader/stage sequencer ──► IQ RAM ──► front end ──► op FIFO ──► back end
              │                                (dispatch)               │
              │                                         ┌───────────────┼─────────────┐
              ▼                                         ▼               ▼             ▼
 DDR3 ◄── request queue ◄──────────────────────────── MEM         MXM / VXM / SXM   CSR
   │                                                    │               ▲ │
   └──► return FIFO ──► commit queues ──► stream RAM ───┴───────────────┘ └─► commit queues
                                          (4 banks)
```

### 6.1 Elastic time

The front end walks architectural cycles and emits operations plus an end-of-cycle marker. For each cycle *c* the back end does three things in order:

1. **Execute:** read the operands of every operation dispatched at *c*.
2. **Commit:** write every result due at *c* into the stream RAM. Stall if one has not arrived.
3. Advance to *c* + 1.

Reading before writing matches the model's rule that a cycle *c* read never sees a cycle *c* commit. The one exception is a chained VXM read, which takes the previous cycle's commit at the same station. Nothing observable depends on how many clocks a cycle took, so results and architectural cycle numbers should match the ISS. The tests in section 10 check this; it is not proven.

### 6.2 Stream registers in block RAM

A value written at gap *g* in cycle *c* is visible at gap *G* in cycle *t* when *G − t = g − c*. That difference stays constant while the value flows, so each value can stay in one RAM slot:

`address = {row, stream, (gap − cycle) mod 64}`

This gives 4,096 slots of 256 bits, in four banks selected by the low stream bits. Synthesis maps it to 64 block RAMs (M, Yosys). Each word has 32 spare bits, which store the writer's cycle and gap, so reads of missing or stale values are detected at no extra RAM cost.

### 6.3 Front end

- All 89 present queues share one IQ RAM. Each queue has wake timers compared with the current cycle in parallel; a priority picker takes the ready ones.
- MEM queues have three timers: the next parcel, the read loop and the write loop.
- **Two address-loop lanes** (even and odd slices) run beside one lane for everything else. A weight block has 64 references, and one lane alone would take about as long as the DDR transfer.
- Supported: parcels, NOP, Repeat, four-level address loops, Sync/Notify, Ifetch/IfetchM, SetVL, Config and SetSegment.

### 6.4 Memory

- DDR address is `{word, slice}`, so the 16 slices of a load are 16 consecutive beats and mostly hit the open row.
- Requests go to DDR in program order through one queue, which preserves read/write ordering without a cache.
- Masked tiles and Scatter use DDR byte masks, so no read-modify-write is needed.

### 6.5 Compute units

| Unit | Design | Rate |
|---|---|---|
| MXM | One 32-lane dot-product engine shared by all planes. Products are summed exactly and rounded once to f32, as specified. Weights sit in block RAM. | 1 row/clock, 32 clocks per block |
| MXM accumulate | One pipelined f32/i32 adder | 1 row/clock |
| VXM | 8 lanes shared by all 16 ALU queues; all types and operations in the base ISA | 4 clocks per vector operation |
| Exp, TanH, Log, RSqrt | One shared pipelined unit. The spec requires correct rounding, so it uses extended internal precision. | about 1 lane/clock |
| SXM | One 32×32 byte crossbar for all lane-movement operations, plus a 16×16 transposer | 1 stream/clock |

## 7. The inner loop

A matrix–vector product streams each 32×32 f16 block once: four stream loads (`IWS`), one `ABC`, one `ACC`.

The spec restricts the timing. A stream load only starts a new matrix if an `ABC` was dispatched after the previous load, so loads cannot run on every cycle. The schedule issues a load every second cycle and the `ABC` in the gap after the fourth, for 8 architectural cycles per block. The idle cycles are cheap because architectural time is elastic.

Checked on the ISS with this profile (M):

| Test | Result |
|---|---|
| 1,536 × 256 product, one load every 2 cycles | No diagnostics, 1,536 / 1,536 outputs bit-exact against NumPy |
| 64 × 256 product, same cadence | No diagnostics, 64 / 64 bit-exact |
| Control: one load every cycle | Rejected with `OTS-E-RES-002`, 0 / 64 correct |

The whole loop is one Repeat or address loop per queue, except `ACC`, which needs five text units per 32 output rows. A 1,024-byte IQ therefore holds about 48 row groups, and the LM head's 1,571 groups take 33 stages.

## 8. Running the model

### 8.1 Stages

A **stage** is one set of initial queue images. An RTL sequencer loads the images from DDR, starts the core, waits for quiescence, then performs a platform *restart*, which keeps SRAM ([platform.md §1.1](../opentsp-arch-spec/docs/platform.md)). Every stage is an ordinary OpenTSP program that also runs on the ISS.

The sequencer does no model arithmetic. It copies the next prompt token into a fixed SRAM word, reads the chosen token back, reports it to the host, and stops at end-of-text or the token limit.

### 8.2 Mapping

| Step | Method |
|---|---|
| Embedding and position lookup | Address computed from the token (section 8.3), then a mask selects one of the eight rows read |
| LayerNorm | f32 on the VXM; division by square root uses `RSqrt` |
| Q, K, V, output, MLP, LM head | The section 7 loop |
| Attention scores | Cached K rows are loaded as the matrix. Two heads share a block, so each block gets two `ABC`s with the other head masked to zero. |
| Softmax | Mask future positions, subtract the head's maximum, `Exp`, then multiply by `RSqrt(sum)²` |
| Attention output | Cached V is stored transposed, so it loads directly as a matrix |
| GELU | tanh form, matching the model's `gelu_new` |
| Greedy choice | A running maximum and its index are kept per lane during the LM head and reduced at the end. A strict comparison keeps the lowest index on ties. |

Storing V transposed means each new token changes one byte lane in 512 words per layer. The SXM transposer broadcasts the new values, and a read-select-write merges them.

### 8.3 Data-dependent addresses

Gather returns only one byte per superlane, so using it for full rows would be slow. Instead the program computes instruction text: the VXM adds the row offset to a template `Read` or `Write`, and MEM queues take it in with `Ifetch`. This uses only specified instructions. **It is not yet tested** and is the first thing to try in milestone 1. The fallback is 16 Gathers per row, for about 2,000 extra beats per lookup.

### 8.4 Expected speed (E)

| Per token at 100 MHz | Generate | Prompt |
|---|---:|---:|
| DDR beats at 85% efficiency | 1.51 M clocks | 0.56 M |
| VXM work not overlapped with DDR | 0.09 M | 0.09 M |
| Stage loading and draining | 0.04 M | 0.03 M |
| **Total** | **1.64 M = 16.4 ms** | **0.68 M = 6.8 ms** |
| **Tokens per second** | **about 60** | **about 145** |

The 85% figure is an assumption until measured on the board. If the core only closes timing at 75 MHz, generation falls to roughly 45 tokens/s.

## 9. Will it fit?

| Block | LUT | Block RAM | DSP | Basis |
|---|---:|---:|---:|---|
| DDR3 controller | 3.6 K | 24 | 0 | S |
| MXM dot engine | 22.6 K | 0 | 32 | M, Yosys, with multipliers built from LUTs; DSP mapping should lower it |
| MXM storage and accumulate | 1.5 K | 36 | 0 | E |
| VXM, 8 lanes | 22 K | 8 | 32 | E, from a 0.7 K-LUT f32 adder probe (M) |
| Transcendental unit | 6 K | 8 | 20 | E |
| SXM | 8 K | 8 | 0 | E; the crossbar alone probed at 5.6 K LUT, plus pass-through cells (M) |
| Stream RAM and operand routing | 8 K | 64 | 0 | RAM M, routing E |
| Front end and IQs | 14 K | 64 | 0 | E |
| MEM queues and FIFOs | 4 K | 20 | 0 | E |
| Sequencer, UART, registers | 4 K | 2 | 4 | E |
| **Total** | **94 K (68%)** | **234 (69%)** | **88 (30%)** | |

The probes are open-source synthesis of isolated blocks, not place and route. If the design does not fit or meet timing, apply these in order:

1. **16-lane dot engine:** saves about 10 K LUT. A block then takes 64 clocks, equal to its DDR transfer, and cached K and V blocks add about 4% to token time.
2. **4-lane VXM:** saves about 11 K LUT and adds about 5%.
3. **Lower core clock** behind an asynchronous FIFO to the 100 MHz DDR port.

## 10. Verification

| Level | Check | Reference |
|---|---|---|
| Arithmetic units | Directed corner cases plus random vectors | `tsp-numerics` |
| Core | Stream and SRAM write traces equal at every architectural cycle, on directed and random programs | ISS trace |
| Conformance | Vectors generated for `tang138k`, limited to those with a `pass` obligation | [platform.md §7.1](../opentsp-arch-spec/docs/platform.md#71-rtl-conformance) |
| Robustness | The same programs with random DDR stalls must give identical traces | ISS trace |
| Stages | Every stage on the ISS | NumPy model of section 3 |
| Whole model | Prompt to generated text in Verilator with a DDR model | ISS tokens, bit-exact |
| Fit | Yosys resource report for the full design | Section 9 budget |

Each checker also gets an adverse control: an injected fault it must catch.

**What this environment cannot show:** Gowin EDA and the board are not available here. Timing closure, the real DDR controller, final utilization and measured tokens per second need a Gowin build and a run on your board. Passing tests will not establish whole-machine correctness.

## 11. Scope and known deviations

- **Not claimed as fully 0.1 conforming.** ECC and the `fault` diagnostics are not implemented, although platform.md §7.1 requires them. The spare block RAM bits hold the stream tags instead.
- **No chip-to-chip links.** The schema requires at least one, so the profile declares them, but programs that use them are unsupported.
- **Malformed programs** may stall or stop. Section 7.1 places no obligation on RTL for them. `tsp-iss verify` should pass before a program is loaded.
- **One sequence at a time, greedy only.** Batching and temperature sampling are not included.
- **Specification and existing profiles are unchanged.** All work stays under `opentsp-fpga/`, plus this document.
- **Vendor IP is not redistributed.** The Gowin PLL and DDR3 controller are generated locally in Gowin EDA; the repository holds only wrappers, constraints and settings.

## 12. Decisions for review

| # | Question | Recommendation | Alternative |
|---|---|---|---|
| 1 | Number format | f16: 99.4% agreement | i8: nearly twice as fast, 97.9% agreement |
| 2 | Virtualized core | Yes; it is the only option found that fits with 2 superlanes | None found |
| 3 | Loading 39.4 MB of weights | UART first: about 2.2 min at 3 Mbaud if the board's USB bridge sustains it, 57 min at 115,200 baud | Ethernet or PCIe: seconds, but more RTL and IP |
| 4 | Context length | 256 positions | Up to 2,048: separate local and global programs and a larger cache |
| 5 | ECC | Leave out | Implement it for conformance, at extra area not yet estimated |

## 13. Milestones

1. **Program on the ISS.** Generate all stages, prove the computed-address method, and produce full TinyStories text with no diagnostics. This settles the instruction mix before RTL.
2. **Arithmetic units,** each checked against `tsp-numerics`.
3. **Core RTL,** with traces matching the ISS on directed and random programs.
4. **Whole model in simulation,** with the DDR model, sequencer and host tool.
5. **Board package:** top level, constraints, Gowin build script, resource report and bring-up guide.
6. **On your board:** timing closure, DDR efficiency and measured tokens per second.
