# SPDX-License-Identifier: Apache-2.0
"""The memory image that the board runs from: ddr.bin, then program.json in the format of rtl/tang_board.sv.

usage: image.py PACKAGE_DIR > IMAGE        prints the address of the header, in vectors, to stderr"""
import json
import os
import struct
import sys

INDEX = {None: 0, "position": 1, "token": 2}
VECTOR = 32


def descriptor(t):
    """A DMA transfer (tinystories.desc), or None for the token that goes to the host: two vectors."""
    if t is None:
        return struct.pack("<8I", 1 << 29, 0, 0, 0, *[1 << 12] * 3, 2 << 12)
    levels = [(1, 0)] * (4 - len(t["levels"])) + [tuple(lv) for lv in t["levels"]]
    if len(levels) > 4 or any(count >= 1 << 20 or stride >= 1 << 12 for count, stride in levels) or max(t["base"], t["layer"], *t["row"]) >= 1 << 25:
        raise ValueError(f"the DMA engine cannot do {t}")
    return struct.pack("<8I", t["base"] | INDEX[t["index"]] << 26 | t["lane"] << 28, t["layer"], *t["row"],
                       *[count << 12 | stride for count, stride in levels])


def pad(data):
    return data + bytes(-len(data) % VECTOR)


def program(p, at, end_token=50256):
    """The program p as bytes for vector address `at`, and the address of its header."""
    out = bytearray()
    here = lambda: at + len(out) // VECTOR
    stages = {}
    for name, st in p["stages"].items():
        text = here()
        words = [w for q, units in st["images"].items() for w in (int(q) << 24 | len(units), *units)]
        out += pad(struct.pack(f"<{len(words)}I", *words))
        count = here() - text
        stages[name] = here()
        out += pad(struct.pack("<3I", text, count, len(st["in"]) | len(st["out"]) << 8))
        for t in st["in"] + st["out"]:
            out += descriptor(t["transfer"])
    lists = []
    for steps in ([p["boot"]], p["prompt"], p["generate"]):
        lists.append(here())
        out += pad(struct.pack(f"<{len(steps) + 1}I", *[1 << 31 | layer << 25 | stages[name] for name, layer in steps], 0))
    header = here()
    out += pad(struct.pack("<5I", *lists, p["positions"], end_token))
    return bytes(out), header


def build(package):
    with open(os.path.join(package, "ddr.bin"), "rb") as f:
        data = f.read()
    with open(os.path.join(package, "program.json")) as f:
        text, header = program(json.load(f), len(data) // VECTOR)
    return data + text, header


if __name__ == "__main__":
    image, header = build(sys.argv[1])
    print(header, file=sys.stderr)
    sys.stdout.buffer.write(image)
