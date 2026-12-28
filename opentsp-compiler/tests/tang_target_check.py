# SPDX-License-Identifier: Apache-2.0
"""A one-layer SSA graph with no real-model files or FPGA program generators."""
import hashlib
import json
import os
from pathlib import Path
import struct
import sys
import subprocess
import tempfile
import unittest

import numpy as np
import onnx

from opentsp_models.tinystories import build
from opentsp_tools import paths
from tspc import pipeline
from tspc.contracts import CompilationError, DeploymentConfig
from tspc._tang_emit import MACHINE_SHA, SPEC_SHA, checksum, target
from tspc.tang import compile_onnx

ROOT = Path(paths.ROOT)
PROFILE = ROOT / "opentsp-fpga/config/tang138k.json"
SIM = Path(os.environ.get("TANG_SIM", ROOT / "target/release/tang-sim"))
CONFIG = DeploymentConfig(profile="tang138k", optimize=True, approximate_f32_matmul=True)


def model(vocab=4099, window=64, with_head=True, change=0):
    # The final row is a partial physical tile. A strict tie spans
    # superlanes, and the online schedule must retain the earlier index.
    def zero(*shape):
        return np.zeros(shape, dtype=np.float32)

    weights = {"wte.weight": zero(vocab, 256), "wpe.weight": zero(window, 256)}
    weights["wte.weight"][-1, 0] = 1
    weights["wte.weight"][31, 1] = 1
    weights["wte.weight"][32, 1] = 1
    weights["wpe.weight"][0, 0] = 1 + change
    weights["wpe.weight"][1, 1] = 1
    weights["wpe.weight"][-1, 0] = 1
    for prefix in ("h.0.ln_1", "h.0.ln_2", "ln_f"):
        weights[prefix + ".weight"] = np.ones(256, np.float32)
        weights[prefix + ".bias"] = zero(256)
    for n in "qkv":
        weights["h.0.attn.attention." + n + "_proj.weight"] = np.eye(256, dtype=np.float32)
    for name, r, c in (("attn.attention.out_proj", 256, 256),
                       ("mlp.c_fc", 1024, 256), ("mlp.c_proj", 256, 1024)):
        weights["h.0." + name + ".weight"] = zero(r, c)
        weights["h.0." + name + ".bias"] = zero(r)
    return build(weights, with_head, 1, vocab, window)


def renamed(source):
    fields = [*source.graph.input, *source.graph.output, *source.graph.initializer]
    names = {x.name for x in fields} | {v for n in source.graph.node for v in n.output}
    rename = {x: f"port_{j}" for j, x in enumerate(sorted(names))}
    for field in fields:
        field.name = rename[field.name]
    for n in source.graph.node:
        n.name = ""
        for edge in (n.input, n.output):
            for i, name in enumerate(edge):
                edge[i] = rename[name]
    onnx.checker.check_model(source, full_check=True)
    return source


class TangTarget(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.work = Path(tmp.name)

    def run_image(self, path, tokens, count, expected, verify_rtl=False):
        dump, cache = self.work / "dump", self.work / "kv"
        args = [str(count), *map(str, tokens)]
        proc = subprocess.run([SIM, PROFILE, path, "--dump", dump, "--dump-kv", cache, *args],
                              capture_output=True, text=True, check=True)
        self.assertEqual(proc.stdout.splitlines()[0], "tokens " + " ".join(map(str, expected)))
        if verify_rtl and os.environ.get("TANG_CORE"):
            subprocess.run([os.environ["TANG_CORE"], path / "flat", path / "ddr.bin",
                            "--check", dump, "--gaps", "113", *args], check=True, capture_output=True)
        return cache.read_bytes()

    def test_profile(self):
        self.assertEqual(PROFILE.read_bytes(), (ROOT / "opentsp-arch-spec/config/tang138k.json").read_bytes())
        self.assertEqual(hashlib.sha256(PROFILE.read_bytes()).hexdigest(), SPEC_SHA)
        self.assertEqual(target().sha256, MACHINE_SHA)
        self.assertEqual((target().vlanes, target().slices_per_hemisphere), (32, 12))

    def test_native_step(self):
        out = self.work / "board"
        artifact = pipeline.compile_onnx(renamed(model()), work_dir=out, config=CONFIG)
        self.assertEqual((artifact.route, artifact.pipeline), ("tang-stream", "native-ir1-tang"))
        self.assertEqual(artifact.identity, hashlib.sha256(artifact.path.read_bytes()).hexdigest())
        meta = json.loads(artifact.path.read_bytes())
        self.assertEqual((meta["vocabulary"], meta["positions"], len(meta["ports"])), (4099, 64, 2))
        self.assertLess(meta["prefill"], meta["decode"])
        for name, digest in meta["artifacts"].items():
            self.assertEqual(hashlib.sha256((out / name).read_bytes()).hexdigest(), digest)
        wire = (out / "image.bin").read_bytes()
        hdr = meta["image"]
        self.assertEqual((len(wire), checksum(wire)), (32*hdr["vectors"], hdr["checksum"]))
        for start, n, check in hdr["fixed"]:
            self.assertEqual(checksum(wire[start*32:(start+n)*32]), check)
        # Cross-check the wire layout against the existing FPGA linker
        # after compilation. It receives no input graph or schedule hints.
        verify = self.work / "independent"
        verify.mkdir()
        for name in ("program.json", "ddr.bin"):
            (verify / name).write_bytes((out / name).read_bytes())
        subprocess.run([sys.executable, ROOT / "opentsp-fpga/program/image.py", verify], check=True)
        self.assertEqual((verify / "image.bin").read_bytes(), wire)
        self.assertEqual(json.loads((verify / "image.json").read_bytes()), hdr)
        head = struct.unpack_from("<8I", wire, hdr["header"]*32)
        self.assertEqual(head[3:5], (64, 65535))
        self.assertEqual(sum(x["groups"] for k, x in meta["matrices"].items() if k.startswith("lm")), 129)
        data = self.run_image(out, [0], 1, [4098], verify_rtl=True)
        self.assertEqual(len(data), 2*64*256*2)
        self.assertTrue(any(data))
        data = self.run_image(out, [0, 0], 1, [31])
        raw = np.frombuffer(data, np.uint8)
        key = raw[:len(raw)//2].reshape(8, 64, 2, 32).transpose(0, 1, 3, 2)
        value = raw[len(raw)//2:].reshape(8, 2, 32, 2, 32).transpose(0, 1, 4, 2, 3)
        self.assertTrue(np.array_equal(key, value.reshape(key.shape)))
        self.assertFalse(key[:, 2:].any())
        self.assertFalse(np.array_equal(key[:, 0], key[:, 1]))
        self.run_image(out, [0]*64, 3, [4098])
        with self.assertRaises(CompilationError):
            pipeline.compile_onnx(model(), work_dir=out, config=CONFIG)
        self.assertEqual((out / "image.bin").read_bytes(), wire)

    def test_first_feasible_and_prefill(self):
        cfg = DeploymentConfig(profile="tang138k", approximate_f32_matmul=True)
        out = self.work / "unoptimized"
        compile_onnx(model(65, 128), prefill=model(65, 128, False), work_dir=out, config=cfg)
        self.run_image(out, [0], 1, [64])
        self.run_image(out, [0, 0], 1, [31])

    def test_cli(self):
        src, out = self.work / "step.onnx", self.work / "compiled"
        onnx.save(renamed(model(65)), src)
        args = [sys.executable, "-m", "tspc.tang", str(src), "-o", str(out)]
        denied = subprocess.run(args, capture_output=True, text=True)
        self.assertNotEqual(denied.returncode, 0)
        self.assertIn("--mxm32", denied.stderr)
        self.assertFalse(out.exists())
        args.append("--mxm32")
        if os.environ.get("TANG_CORE"):
            args.extend(["--tune-core", os.environ["TANG_CORE"], "--trials", "4", "-j", "2"])
        compiled = subprocess.run(args, capture_output=True, text=True, check=True)
        manifest = (out / "lowering.json").read_bytes()
        self.assertIn(hashlib.sha256(manifest).hexdigest(), compiled.stdout)
        self.assertEqual(json.loads(manifest)["source"], hashlib.sha256(src.read_bytes()).hexdigest())
        if os.environ.get("TANG_CORE"):
            self.assertEqual(json.loads(manifest)["tuning"]["trials"], 4)
        self.run_image(out, [0, 0], 1, [31], verify_rtl=True)

    def test_reproducible_identity(self):
        source = model(65).SerializeToString()
        left = pipeline.compile_onnx(source, work_dir=self.work / "a", config=CONFIG)
        right = pipeline.compile_onnx(source, work_dir=self.work / "longer" / "b", config=CONFIG)
        a, b = (json.loads(r.path.read_bytes()) for r in (left, right))
        self.assertEqual(a["artifacts"], b["artifacts"])
        self.assertEqual(a["ir"], b["ir"])
        self.assertEqual(left.identity, right.identity)

    def test_different_compute(self):
        out = self.work / "modified"
        graph = model(65, 64)
        op = next(node for node in graph.graph.node if node.op_type == "Tanh")
        op.op_type = "Neg"
        artifact = compile_onnx(graph, work_dir=out, config=CONFIG, end_token=64)
        ops = json.loads(artifact.path.read_bytes())["ops"]
        self.assertEqual(ops["neg"], 1)
        self.assertNotIn("tanh", ops)
        self.run_image(out, [0], 3, [64])

    def test_reject(self):
        out = self.work / "bad"
        with self.assertRaisesRegex(CompilationError, "approximate_f32_matmul"):
            pipeline.compile_onnx(model(), work_dir=out, config=DeploymentConfig(profile="tang138k"))
        with self.assertRaisesRegex(CompilationError, "prefill state slice"):
            compile_onnx(model(), prefill=model(with_head=False, change=1), work_dir=out, config=CONFIG)
        bad = model()
        for op in bad.graph.node:
            if op.op_type == "ArgMax":
                next(v for v in op.attribute if v.name == "select_last_index").i = 1
        with self.assertRaisesRegex(CompilationError, "arg_max"):
            pipeline.compile_onnx(bad, work_dir=out, config=CONFIG)
        bad = model()
        next(n for n in bad.graph.node if n.op_type == "LessOrEqual").op_type = "Less"
        with self.assertRaises(CompilationError):
            pipeline.compile_onnx(bad, work_dir=out, config=CONFIG)
        self.assertFalse(out.exists())


if __name__ == "__main__":
    unittest.main(verbosity=2)
