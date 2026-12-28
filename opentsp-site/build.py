#!/usr/bin/env python3
"""Build the OpenTSP website: the homepage, FPGA case study and browser playground.

  python3 opentsp-site/build.py [--out DIR]

fills DIR (default target/site) with static files that any web server can offer, at any path. The page needs no build step of its
own: the logo, the icon, the FPGA run record and one font come from their places in the repository, and opentsp-web/build.py makes the playground."""
import argparse
import shutil
import subprocess
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent
SHARED = {
    "ai-native/run.json": "docs/tang138k-run.json",
    "images/opentsp-logo.svg": "docs/images/opentsp-logo.svg",
    "images/opentsp-icon.svg": "docs/images/opentsp-icon.svg",
    "fonts/geist-mono.woff2": "opentsp-web/site/fonts/geist-mono.woff2",
    "fonts/OFL-geist-mono.txt": "opentsp-web/site/fonts/OFL.txt",
}


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--out", type=Path, default=ROOT / "target/site", help="the directory of the website (default target/site)")
    out = parser.parse_args().out
    if out.exists() and any(out.iterdir()) and not (out / "run.json").exists():
        sys.exit(f"build.py: {out} is not empty and holds no earlier build")
    shutil.rmtree(out, ignore_errors=True)
    shutil.copytree(HERE / "site", out)
    for name, source in SHARED.items():
        (out / name).parent.mkdir(exist_ok=True)
        shutil.copyfile(ROOT / source, out / name)
    if subprocess.run([sys.executable, str(ROOT / "opentsp-web/build.py"), "--out", str(out / "playground")]).returncode:
        sys.exit("build.py: the playground was not built")
    size = sum(p.stat().st_size for p in out.rglob("*") if p.is_file())
    print(f"{out}: {size / 1e6:.1f} MB with the playground")


if __name__ == "__main__":
    main()
