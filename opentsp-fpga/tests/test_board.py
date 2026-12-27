# SPDX-License-Identifier: Apache-2.0
"""The whole model on the simulated RTL, with random weights of its shapes. The core must leave the same bits in SRAM as the
instruction set simulator after every stage of a token, whatever its environment's delays; the board's logic must turn a prompt that
arrives over the serial line into the simulator's tokens. Injected faults must be found.

Needs Verilator and `cargo build --release -p tang-sim`. The build takes a minute and the runs about three. TANG_RTL_BUILD names a
directory with the output of sim/build.sh to use instead of a fresh build."""
import json
import os
import subprocess
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path[:0] = [HERE, os.path.join(HERE, "..", "program"), os.path.join(HERE, "..", "host")]

import image                                                                            # noqa: E402
import tang                                                                             # noqa: E402
import tinystories                                                                      # noqa: E402
from test_program import PROFILE, SIM, random_checkpoint                                # noqa: E402

PROMPT = [7, 50256]
COUNT = 2


def run(*args):
    return subprocess.run([str(a) for a in args], capture_output=True, text=True)


class Board(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        scratch = tempfile.TemporaryDirectory()
        cls.addClassCleanup(scratch.cleanup)
        at = lambda name: os.path.join(scratch.name, name)
        cls.at = staticmethod(at)
        cls.tools = os.environ.get("TANG_RTL_BUILD") or at("rtl")
        if "TANG_RTL_BUILD" not in os.environ:
            for kind in ("core", "cells", "board", "top"):
                subprocess.run(["bash", os.path.join(HERE, "..", "sim", "build.sh"), cls.tools, kind], check=True)
        tinystories.build(random_checkpoint(), at("package"))
        image.main(at("package"))
        with open(at("program.txt"), "w") as f:
            subprocess.run([sys.executable, os.path.join(HERE, "..", "sim", "flat.py"), at("package")], check=True, stdout=f)
        iss = run(SIM, PROFILE, at("package"), "--dump", at("dump"), COUNT, *PROMPT)
        if iss.returncode:
            raise AssertionError(iss.stderr)
        cls.tokens = [int(t) for t in iss.stdout.splitlines()[0].split()[1:]]
        with open(at("package/image.json")) as f:
            cls.image = json.load(f)

    def tool(self, name):
        return os.path.join(self.tools, name)

    def core(self, *options, tool="core"):
        return run(self.tool(tool), self.at("program.txt"), self.at("package/ddr.bin"), *options, 1, *PROMPT)

    def test_core_matches_the_simulator_after_every_stage(self):
        for tool, gaps in (("core", []), ("core", ["--gaps", 5]), ("cells", [])):
            with self.subTest(tool=tool, gaps=gaps):
                r = self.core("--check", self.at("dump"), *gaps, tool=tool)
                self.assertEqual(r.returncode, 0, r.stdout[-2000:] + r.stderr)
                self.assertIn("passed", r.stdout)

    def test_core_comparison_finds_a_flipped_bit(self):
        with open(self.at("dump"), "rb") as f:
            dump = bytearray(f.read())
        dump[len(dump) // 200] ^= 1
        with open(self.at("bad"), "wb") as f:
            f.write(dump)
        self.assertNotIn("passed", self.core("--check", self.at("bad"), "--stages", 20).stdout)

    def test_board_generates_the_simulators_tokens(self):
        expected = ",".join(map(str, self.tokens))
        for kind, options in (("board", ["--seed", 3]), ("board", ["--efficiency", 40, "--latency", 90]), ("top", [])):
            with self.subTest(kind=kind, options=options):
                r = run(self.tool(kind), self.at("package/image.bin"), self.image["header"], *options, "--expect", expected, COUNT, *PROMPT)
                self.assertEqual(r.returncode, 0, r.stdout + r.stderr)

    def test_board_with_a_damaged_weight_differs(self):
        r = run(self.tool("board"), self.at("package/image.bin"), self.image["header"], "--flip", 40001, "--expect",
                ",".join(map(str, self.tokens)), COUNT, *PROMPT)
        self.assertNotEqual(r.returncode, 0, r.stdout)

    def test_host_tool(self):
        board = tang.Board(f"sim:{self.tool('board')} {self.at('package/image.bin')} --serial", 0)
        self.assertEqual(board.status(), (0, 4))
        spare = self.image["vectors"]
        data = bytes(range(256)) * 2
        board.load(data, spare)
        self.assertEqual(board.fetch(spare, 16), data)
        self.assertEqual(list(board.generate(self.image["header"], PROMPT, COUNT)), self.tokens)
        self.assertEqual(list(board.generate(self.image["header"], PROMPT[:1], 1))[:1], self.first_token())
        self.assertEqual(board.status(), (0, 5))
        board.line.process.stdin.close()

    def first_token(self):
        iss = run(SIM, PROFILE, self.at("package"), 1, PROMPT[0])
        return [int(t) for t in iss.stdout.splitlines()[0].split()[1:]]


if __name__ == "__main__":
    unittest.main()
