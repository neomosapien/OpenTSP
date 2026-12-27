# OpenTSP on the Tang Mega 138K Pro: build and bring-up

This guide goes from a checkout to generated text on the board. The design itself is described in [fpga-prototype.md](fpga-prototype.md).

**Nobody has done steps 3 to 6 yet.** They were written without access to Gowin EDA or the board. The RTL has only been simulated and run through open-source synthesis. Expect to adjust settings, and treat the first successful run as a result to record, not as given.

## 1. What you need

- A Sipeed Tang Mega 138K Pro Dock and a USB-C cable to its debug port, which carries JTAG and the UART.
- Gowin EDA 1.9.9.03 or later with a license for `GW5AST-138C`. Sipeed's DDR3 example names this version as its own.
- Python 3.10 or later with `numpy`, `torch`, `tokenizers` and `pyserial`.
- `pytorch_model.bin` and `tokenizer.json` of `roneneldan/TinyStories-8M`.

## 2. Build the memory image

The image holds the weights, the tables and the program. It is separate from the bitstream, and only its size and header address depend on the model.

```bash
cargo build --release -p tang-sim
```

```bash
python3 opentsp-fpga/program/tinystories.py CHECKPOINT_DIR PACKAGE_DIR
```

```bash
python3 opentsp-fpga/program/image.py PACKAGE_DIR
```

```bash
cp CHECKPOINT_DIR/tokenizer.json PACKAGE_DIR/
```

`PACKAGE_DIR` now holds `image.bin` (41 MB) and `image.json`.

## 3. Generate the vendor modules

Gowin's modules cannot be redistributed, so generate them with the IP core generator for the part `GW5AST-LV138FPG676AC1/I0`. Put both in one directory, `IP_DIR` below. The settings follow Sipeed's `ddr_test` example.

**PLL**, module name `Gowin_PLL`:

| Setting | Value |
|---|---|
| Input clock | 50 MHz |
| `clkout0` | enabled, not used by the design (400 MHz in the example) |
| `clkout1` | 100 MHz, the controller's input clock |
| `clkout2` | 400 MHz, the memory clock |
| Ports | `lock`, `reset`, and the clock enables `enclk0`, `enclk1`, `enclk2` |

**DDR3 controller**, module name `DDR3_Memory_Interface_Top`:

| Setting | Retail board, 2 × H5TQ4G63EFR-RDC |
|---|---|
| Memory clock, ratio | 400 MHz, 1:4 |
| Data width, device width | 32, 16 |
| Row, column, bank bits | 15, 10, 3 |
| User interface | Controller, with 29 address bits and 256 data bits |
| Timing | tRCD 15 ns, tRP 15 ns, tRAS 37.5 ns, tRC 55 ns, tRRD 10 ns, tFAW 40 ns, tRFC 260 ns, tREFI 7.8 µs, tWTR and tRTP 7.5 ns |

Sipeed's example has a second configuration for boards with Micron memory. It uses 14 row bits, so `ddr_addr` in `board/top.sv` and in the constraints would have to change.

Before anything else, run Sipeed's own `ddr_test` on the board. It shows that the memory, the cable and the EDA installation work.

## 4. Build the bitstream

```bash
python3 opentsp-fpga/board/build.py BUILD_DIR IP_DIR
```

The script writes one source file and `build.tcl` into `BUILD_DIR` and runs `gw_sh`. Set `GW_SH` if the program is elsewhere; with `--prepare` the script stops before running it.

Check these in the reports before loading anything:

1. **Timing.** Every path of the clock `clk` meets 10 ns. If the constraint for `clk` matches no pin, the controller's internal name differs in your version of the IP: correct `board/tang138k_pro.sdc`.
2. **Resources.** Compare with [section 9 of the design](fpga-prototype.md#9-will-it-fit). A much larger number of LUTs means that a memory or a multiplier was not recognized.
3. **Read during write.** The build switches off GowinSynthesis' protection logic for block RAM (`rw_check_on_ram 0`). The RTL never uses a word that is read and written in the same clock, and the simulation stops if it happens.

If the clock is missed, a lower frequency works down to 75 MHz: lower `clkout1` and `clkout2` together, set the controller's memory clock to match, and set `DIVISOR` in `board/top.sv` to the user clock divided by the baud rate. **Do not go below 75 MHz.** The memory clock is four times the user clock, and DDR3 needs [at least 300 MHz](https://ez.analog.com/dsp/sharc-processors/adsp-sc5xxadsp-215xx/a/documents/do9679/what-is-the-minimum-dclk-frequency-supported-for-various-ddr-modes-on-adsp-sc58x-adsp-2158x). A slower core would need a clock of its own, which the design does not have.

If the placer finds no legal placement, compare the report's count of registers without a LUT with [section 9 of the design](fpga-prototype.md#9-will-it-fit): the fit depends on Gowin's placer using a site's LUT and register for different signals.

## 5. Load and check

Program the FPGA's SRAM with `BUILD_DIR/impl/pnr/tang138k.fs`. The LEDs from 0 to 4 show:

| LED | Lit when |
|---|---|
| 0 | the memory is trained |
| 1 | the constants are in the chip's SRAM, after the first prompt |
| 2 | a prompt is running |
| 3 | the core has reported an error |
| 4 | blinking: the clock runs |

`PORT` below is the serial device of the debugger, for example `/dev/ttyUSB1`. The rate is 3 Mbaud.

```bash
python3 opentsp-fpga/host/tang.py PORT status
```

```bash
python3 opentsp-fpga/host/tang.py PORT load PACKAGE_DIR
```

Loading takes about 2.3 minutes at the full line rate and is needed once per power-up. Every block of 64 KB is checked by a checksum and repeated if it is damaged or incomplete. At the end the board reads its memory back and the tool compares it with the image; blocks that differ are stored again.

## 6. Run

```bash
python3 opentsp-fpga/host/tang.py PORT generate PACKAGE_DIR --limit 100 "Once upon a time"
```

The tool first checks that the memory still holds the image, which takes about a second. It prints the text as it arrives, then the number of clocks and cycles that the board counted. **The reference is the simulator, token for token:**

```bash
target/release/tang-sim opentsp-fpga/config/tang138k.json PACKAGE_DIR 8 7454 2402 257 640
```

For "Once upon a time" with the original checkpoint the first eight tokens are `11 612 373 257 1310 2576 3706 20037`.

Ctrl-C stops a run; the board is then ready for the next one.

What to record from a first run: the token sequence, clocks per token, the timing and resource reports, and the version of Gowin EDA.

## 7. If it fails

| Symptom | Look at |
|---|---|
| LED 4 does not blink | The PLL, or reset held: the reset button pulls `rst_n` low |
| LED 0 stays dark | DDR3 training: compare with Sipeed's `ddr_test` on the same board |
| `status` gets no answer | The serial device, and whether the bridge supports 3 Mbaud. For a slower rate change `DIVISOR` and pass `--baud` |
| `load`: a block does not arrive intact | Errors on the serial line: try a slower rate |
| `load`: the memory does not keep what arrives | DDR3: its settings in section 3, then Sipeed's `ddr_test`, then a lower clock |
| `generate`: the memory does not hold this image | The board lost power, or another image was loaded: load it again. If it was just loaded, suspect DDR3 |
| `stopped after N tokens` | The core stopped or the line did. The message has the error bits; the board has been reset and can be used again |
| `status` shows errors after a run | A bit per group of queues: a malformed instruction or one that the prototype does not support. With an intact image, suspect timing or memory errors |
| Different tokens, no error | Memory or timing. Load again and repeat; if the tokens change from run to run, lower the clock |

The same host tool runs against the simulated board, which separates software problems from hardware ones. Expect 20 to 30 seconds per token, and leave out the check of the memory, which would take an hour:

```bash
bash opentsp-fpga/sim/build.sh SIM_DIR board
```

```bash
python3 opentsp-fpga/host/tang.py "sim:SIM_DIR/board PACKAGE_DIR/image.bin --serial" generate PACKAGE_DIR --limit 3 --skip-check "Once upon a time"
```
