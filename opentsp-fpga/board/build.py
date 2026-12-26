# SPDX-License-Identifier: Apache-2.0
"""Builds the bitstream for the Tang Mega 138K Pro Dock with Gowin EDA.

usage: build.py BUILD_DIR IP_DIR [--prepare]

IP_DIR holds the Verilog files that Gowin's IP core generator wrote for the PLL and the DDR3 controller;
docs/fpga-prototype-board.md gives their settings. The script writes one source file,
opentsp.sv, with the ROMs and the device's primitives switched on, and build.tcl, and runs `gw_sh build.tcl`; GW_SH names another
program. --prepare stops before that."""
import os
import re
import subprocess
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
RTL = os.path.join(HERE, "..", "rtl")
PART, DEVICE = "GW5AST-LV138FPG676AC1/I0", "GW5AST-138C"

OPTIONS = {
    "synthesis_tool": "gowinsynthesis", "output_base_name": "tang138k", "top_module": "tang138k_top", "verilog_std": "sysv2017",
    "rw_check_on_ram": 0, "timing_driven": 1, "place_option": 2, "route_option": 2, "gen_text_timing_rpt": 1, "print_all_synthesis_warning": 1,
    "use_cpu_as_gpio": 1, "use_sspi_as_gpio": 1,
}


def sources():
    """All RTL in one text, so that the switch and the include file hold for every module in any tool."""
    read = lambda *path: open(os.path.join(*path)).read()
    header = read(RTL, "tang.svh")
    parts = ["`define GOWIN\n"] + [read(RTL, name) for name in read(RTL, "files.txt").split()]
    parts += [subprocess.run([sys.executable, os.path.join(RTL, "tables.py")], check=True, capture_output=True, text=True).stdout]
    parts += [read(HERE, "top.sv")]
    return re.sub(r'^`include "tang\.svh"$', lambda _: header, "\n".join(parts), flags=re.M)


def find(folder, module):
    """The generated file that defines the module; _tmp.v files are Gowin's instantiation templates."""
    for at, _, names in os.walk(folder):
        for name in names:
            path = os.path.join(at, name)
            if name.endswith(".v") and not name.endswith("_tmp.v"):
                with open(path, errors="replace") as f:
                    if re.search(rf"^module\s+{module}\b", f.read(), re.M):
                        return path
    sys.exit(f"no Verilog file below {folder} defines {module}")


def main():
    args = [a for a in sys.argv[1:] if a != "--prepare"]
    if len(args) != 2:
        sys.exit(__doc__)
    out, ip = map(os.path.abspath, args)
    cores = [find(ip, module) for module in ("Gowin_PLL", "DDR3_Memory_Interface_Top")]
    os.makedirs(out, exist_ok=True)
    with open(os.path.join(out, "opentsp.sv"), "w") as f:
        f.write(sources())
    lines = [f"set_device -name {DEVICE} {PART}"]
    lines += [f"add_file {{{path}}}" for path in ["opentsp.sv", *cores, *(os.path.join(HERE, f"tang138k_pro.{kind}") for kind in ("cst", "sdc"))]]
    lines += [f"set_option -{name} {value}" for name, value in OPTIONS.items()] + ["run all", ""]
    with open(os.path.join(out, "build.tcl"), "w") as f:
        f.write("\n".join(lines))
    if "--prepare" not in sys.argv:
        subprocess.run([os.environ.get("GW_SH", "gw_sh"), "build.tcl"], cwd=out, check=True)


if __name__ == "__main__":
    main()
