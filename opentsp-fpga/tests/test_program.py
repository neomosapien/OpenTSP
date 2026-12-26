# SPDX-License-Identifier: Apache-2.0
"""The TinyStories program on the simulated tang138k chip, with random weights of the model's shapes: every stage must run without
a diagnostic and give the bits of the NumPy model, and the checks must catch injected faults.

Needs `cargo build --release -p tang-sim`. TANG_SIM names another binary.
"""
import os
import subprocess
import sys
import tempfile
import unittest

import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.join(HERE, "..", "..")
sys.path.insert(0, os.path.join(HERE, "..", "program"))

import reference                                                                        # noqa: E402
import tinystories                                                                      # noqa: E402
from stage import Arr, ScheduleError                                                    # noqa: E402

SIM = os.environ.get("TANG_SIM", os.path.join(ROOT, "target", "release", "tang-sim"))
PROFILE = os.path.join(HERE, "..", "config", "tang138k.json")
PROMPT = [7, 50256, 1234]


def random_checkpoint(seed=1):
    rng = np.random.default_rng(seed)
    weight = lambda *shape: (rng.standard_normal(shape) * 0.08).astype(np.float32)
    p = {"transformer.wte.weight": weight(50257, 256), "transformer.wpe.weight": weight(2048, 256)}
    for i in range(8):
        h = f"transformer.h.{i}."
        for n in ("ln_1", "ln_2"):
            p[h + n + ".weight"], p[h + n + ".bias"] = 1 + weight(256), weight(256)
        for n in ("q", "k", "v", "out"):
            p[h + f"attn.attention.{n}_proj.weight"] = weight(256, 256)
        p[h + "mlp.c_fc.weight"], p[h + "mlp.c_proj.weight"] = weight(1024, 256), weight(256, 1024)
        p[h + "attn.attention.out_proj.bias"], p[h + "mlp.c_proj.bias"], p[h + "mlp.c_fc.bias"] = weight(256), weight(256), weight(1024)
    p["transformer.ln_f.weight"], p["transformer.ln_f.bias"] = 1 + weight(256), weight(256)
    return p


class Program(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.scratch = tempfile.TemporaryDirectory()
        cls.addClassCleanup(cls.scratch.cleanup)
        cls.package, cls.dump = cls.scratch.name, os.path.join(cls.scratch.name, "dump")
        cls.tensors = random_checkpoint()
        tinystories.build(cls.tensors, cls.package)
        run = cls.sim("--dump", cls.dump, "2", *PROMPT)
        if run.returncode:
            raise AssertionError(run.stderr)
        cls.tokens = [int(t) for t in run.stdout.splitlines()[0].split()[1:]]

    @classmethod
    def sim(cls, *args):
        return subprocess.run([SIM, PROFILE, cls.package, *map(str, args)], capture_output=True, text=True)

    def test_every_stage_is_bit_exact(self):
        count, arrays, _, wrong = reference.compare(self.tensors, self.dump, PROMPT + self.tokens)
        self.assertEqual(wrong, [])
        self.assertEqual((count, arrays), (4, 4 * 82))

    def test_the_comparison_catches_one_wrong_bit(self):
        step = tinystories.stages()[1].index(("norm_1", 7))                       # in the first token; word 160 of slice 48 holds x
        at = step * reference.STEP + 16 + (reference.SLICES.index(48) * 256 + 160) * 32 + 9
        with open(self.dump, "r+b") as f:
            f.seek(at)
            byte = f.read(1)[0]
            f.seek(at)
            f.write(bytes([byte ^ 1]))
            f.flush()
            wrong = reference.compare(self.tensors, self.dump, PROMPT + self.tokens)[3]
            f.seek(at)
            f.write(bytes([byte]))
        self.assertEqual(wrong, ["position 0 norm_1 7 x: 1 of 256 differ"])

    def test_a_late_stream_is_reported(self):
        run = self.sim("--late", 200, "1", *PROMPT)
        self.assertNotEqual(run.returncode, 0)
        self.assertIn("OTS-E-TIM-001", run.stderr)

    def test_two_uses_of_a_port_are_refused(self):
        st = tinystories.Stage("clash")
        with self.assertRaises(ScheduleError):
            tinystories.vop(st, "add.f32", Arr((0, 1, 2, 3), 10, 4), Arr((4, 5, 6, 7), 10, 4), Arr((4, 5, 6, 7), 20, 4))


if __name__ == "__main__":
    unittest.main()
