# OpenTSP playground

The playground runs OpenTSP programs in a browser tab. The page assembles `.ots` text and executes it on the Rust [instruction-set simulator](../opentsp-iss/README.md), compiled to WebAssembly. It then lists the results and the problems, each at its source line, and shows any cycle of the run on a floorplan of the chip. The site is a directory of static files. Programs and data stay in the browser.

## Build and serve

Install the [shared prerequisites](../docs/installation.md) and the WebAssembly target of the active Rust toolchain. From the repository root:

~~~bash
rustup target add wasm32-unknown-unknown
just web-serve
~~~

`just web-serve` builds the site into `target/web` and serves it at <http://127.0.0.1:8080>. To build without serving, run `python3 opentsp-web/build.py --out DIR` and copy `DIR` to any static web server. `--single FILE` also writes the site as one HTML file that opens from disk, without a server. The browser must support WebAssembly SIMD and `light-dark()` colors.

## Use

- The menu loads an example. **Run**, or Ctrl+Enter, runs the program; **Stop** ends a long run.
- **Program** holds the [assembly source](../opentsp-arch-spec/docs/assembly.md) for the profile `ref` or `mini`. Mistakes are marked while you type, run-time diagnostics after a run.
- **Data** holds the data sheet described below.
- The floorplan shows one cycle. A cell is an instruction queue and a line is a stream; a value is drawn in the stream register that holds it at the start of the cycle, and one written in the cycle as an outline. Select a cell for the next instruction of its queue, or a value for its lanes.
- The cycle is set with the slider, its number, the step buttons or **Play**, or by selecting a line number of the program, a cycle of a problem or a place in the schedule.
- **Results**, **Problems** and **Schedule** are lists of the whole run. The schedule has a row for every queue that acts or waits.
- After an edit, the last run stays in view, dimmed, until the next one.
- Edits last as long as the page is open.

The data sheet fills SRAM before cycle 0 and names the words to show and to check after the run:

~~~text
x = i8 3                          ; every lane of the extern x
4:0x10 = i8 ramp 0 1              ; slice 4, address 0x10: 0, 1, 2, ...
0:8 1:8 2:8 3:8 = f32 random 7    ; four words: the byte planes of one vector
y = hex 00 01 02                  ; bytes; the lanes not given are zero
H dma 0 1 2 3                     ; a host line of the reference harness
show 44:0x9 as i8
expect 44:0x9 = i8 7
~~~

The types are `hex`, `i8`, `u8`, `i16`, `u16`, `i32`, `u32`, `f16` and `f32`. A type of several bytes takes one word per byte plane, plane 0 first.

## Scope

The playground simulates one chip with its links looped back. A run stops at 10,000,000 cycles. The floorplan and the schedule end earlier when a run has more than 1,000,000 events or 64 MB of values, and the page says in which cycle; results and problems cover the whole run.

The module drives the machine through the parser and trace writer of the reference-compatible harness, so the native simulator reproduces a run from the same input.

## Test

~~~bash
cargo test --release -p tsp-iss-web
just web-test
just web-page-test
~~~

`cargo test` runs the cases of `tests/programs` through the library and compares golden words, diagnostics and harness output. `just web-test` builds the site and runs every case on the WebAssembly module and on the native assembler, weight packer and simulator, whose input does not come from the module. The harness input, the text of the object and the output must be equal, and the golden results must hold. It also checks the floorplan's data: every vector a memory slice stores is the one shown at that slice in that cycle. It needs Node.js. `just web-page-test` drives the built page in Chromium, from a server and as one file from disk, and needs Node.js with Playwright. These tests show agreement with the native simulator on those programs. They add nothing to its [assurance](../docs/assurance.md).

## Implementation

`crates/tsp-iss-web` is the simulator as one in-memory call with a C interface. `site` is the page, written as plain JavaScript modules. `examples` lists the programs of the example menu. `build.py` puts them together. Objects are compressed by a Rust implementation of Zstandard, because WebAssembly has no libzstd to link: a saved object holds the same sections as one of `ots-asm`, in other bytes.
