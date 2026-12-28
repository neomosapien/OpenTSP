# SPDX-License-Identifier: Apache-2.0
"""ONNX -> verified IR-1 -> native Tang tile plan -> sequencer image."""
import argparse
from dataclasses import fields
from hashlib import file_digest
import json
import os
from pathlib import Path
import subprocess
import tempfile

from .contracts import CompilationError, CompiledDeployment, DeploymentConfig
from ._tang_emit import PROFILE, SPEC_SHA, require, target
from ._tang_graph import Graph, read_ir
from ._tang_lower import Lower


def _digest(path):
    with Path(path).open("rb") as f:
        return file_digest(f, "sha256").hexdigest()


def _run(args, out=None, *, stdin=None):
    proc = subprocess.run(args, stdin=stdin, stdout=out or subprocess.PIPE, stderr=subprocess.PIPE)
    if proc.returncode:
        reason = proc.stderr.decode(errors="replace")[-2048:].strip()
        raise CompilationError("UnsupportedSignature", "tang", f"{Path(args[0]).name}: {reason}")


def _plan(source, folder, programs, optimized):
    src = folder / "input.onnx"
    if hasattr(source, "SerializeToString"):
        src.write_bytes(source.SerializeToString())
    elif isinstance(source, bytes):
        src.write_bytes(source)
    else:
        src = Path(source).resolve(strict=True)
    importer, opt, sched = programs
    raw, ir0, ir1 = [folder / item for item in ("import.mlir", "ir0", "ir1")]
    with raw.open("wb") as f:
        _run([importer, "--format=onnx", src], f)
    for mode, input_file, output_file in (("semantics", raw, ir0), ("structure", ir0, ir1)):
        # The MLIR parser records its input name in source locations. Read
        # from a file descriptor to keep the random work path out of the IR.
        with input_file.open("rb") as f:
            _run([opt, f"--tspc-machine={PROFILE}", "--tsp-" + mode, "--emit-bytecode",
                  "-", "-o", output_file], stdin=f)
    literals, plan = folder / "constants", folder / "plan.json"
    args = [sched, f"--machine={PROFILE}", "--tang-stream"]
    if optimized:
        args.append("--tang-optimize")
    _run([*args, ir1, "-o", literals, "--manifest", plan])
    graph = Graph(*read_ir(plan, literals)).select()
    require(_digest(src) == graph.plan["source"], "source digest changed during import")
    proof = {name: _digest(file) for name, file in (("ir0", ir0), ("ir1", ir1), ("plan", plan))}
    return graph, proof


def _check(config, options):
    if not config.approximate_f32_matmul:
        raise CompilationError("ConflictingConstraints", "config",
                               "the Tang MXM32 reduction and RSqrt policy requires approximate_f32_matmul=True")
    defaults = DeploymentConfig()
    allowed = {"profile", "optimize", "approximate_f32_matmul", "state"}
    changed = [f.name for f in fields(config)
               if f.name not in allowed and getattr(config, f.name) != getattr(defaults, f.name)]
    changed += [k for k, v in options.items() if v is not None]
    if config.profile != PROFILE or changed:
        raise CompilationError("ConflictingConstraints", "config",
                               f"Tang needs one static device-resident step; unsupported options {changed}")


def compile_onnx(source, *, work_dir, config, tools=None, prefill=None, end_token=None,
                 tune_core=None, trials=512, jobs=1, **options):
    """Emit an image for a Tang board, never a host-interpreted deployment.

    The returned path is lowering.json. Its parent is directly loadable.
    A single decode graph suffices; optional prefill independently checks
    the projected recurrence of an existing prefill graph.
    """
    from .pipeline import _resolve_importer, _tool_digest

    _check(config, options)
    if tools is None:
        tools = (os.getenv("TSPC_OPT"), os.getenv("TSPC_SCHED"))
    if len(tools) < 2 or not all(tools[:2]):
        raise CompilationError("PlanningUnresolved", "tang", "set TSPC_OPT and TSPC_SCHED")
    programs = (_resolve_importer(tools), *tools[:2])
    dest = Path(work_dir)
    if dest.is_symlink() or (dest.exists() and (not dest.is_dir() or any(dest.iterdir()))):
        raise CompilationError("ConflictingConstraints", "output", "use a new or empty output directory")
    try:
        target.cache_clear()
        target()
        dest.parent.mkdir(parents=True, exist_ok=True)
        with tempfile.TemporaryDirectory(dir=dest.parent) as tmp:
            root = Path(tmp)
            graph, hashes = _plan(source, root, programs, config.optimize)
            require(graph.tasks[-1].kind == "argmax", "a decode source with a greedy output is required")
            if prefill is not None:
                checks = root / "prefill"
                checks.mkdir()
                other, other_hashes = _plan(prefill, checks, programs, config.optimize)
                require(other.tasks[-1].kind != "argmax" and graph.fingerprint() == other.fingerprint(),
                        "prefill state slice differs from decode")
                hashes["prefill"] = dict(source=other.plan["source"], **other_hashes)
            ports = {graph.nodes[k]["name"]: graph.plan["names"][graph.plan["outputs"].index(v)]
                     for k, v in graph.updates.items()}
            if config.state and sorted(config.state) != sorted(ports.items()):
                raise CompilationError("ConflictingConstraints", "state", "state pairs differ from inferred recurrence")
            if end_token is None:
                end_token = 50256 if graph.vocab == 50257 else 65535
            require(type(end_token) is int and (0 <= end_token < graph.vocab or end_token == 65535),
                    "end token outside vocabulary")
            bundle = root / "image"
            bundle.mkdir()
            tuning = None
            if tune_core is not None:
                from ._tang_tune import search

                tuning = search(graph, tune_core, trials, jobs, root)
                tuning["core_sha256"] = _digest(tune_core)
            summary = Lower(graph).emit(bundle, end_token)
            if tuning is not None:
                summary["tuning"] = tuning
            summary.update(route="tang-stream", profile_sha256=SPEC_SHA, ir=hashes,
                           optimized=config.optimize, end_token=end_token,
                           tools=dict(zip(("import", "opt", "sched"), map(_tool_digest, programs))),
                           artifacts={f.name: _digest(f) for f in sorted(bundle.iterdir())})
            report = bundle / "lowering.json"
            report.write_text(json.dumps(summary, sort_keys=True, indent=2) + "\n")
            identity = _digest(report)
            os.replace(bundle, dest)
    except CompilationError:
        raise
    except OSError as exc:
        raise CompilationError("PlanningUnresolved", "tang", str(exc)) from exc
    except (ValueError, KeyError, IndexError, TypeError, OverflowError) as exc:
        raise CompilationError("UnsupportedSignature", "tang", str(exc)) from exc
    return CompiledDeployment(dest / "lowering.json", identity, summary["source"], hashes["plan"], None,
                              "tang-stream", pipeline="native-ir1-tang")


def main():
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("step", type=Path, help="static recurrent greedy step, ONNX with inline tensors")
    cli.add_argument("-o", "--output", type=Path, required=True, help="new board package directory")
    cli.add_argument("--prefill", type=Path, help="also verify a separate KV-only source")
    cli.add_argument("--end-token", type=int)
    cli.add_argument("--mxm32", action="store_true", required=True,
                     help="accept FP16 operands, block-32 FP32 accumulation, ordered reductions and RSqrt")
    cli.add_argument("--optimize", action=argparse.BooleanOptionalAction, default=True)
    cli.add_argument("--tune-core", type=Path, help="optional Verilator core for native placement feedback")
    cli.add_argument("--trials", type=int, default=512, help="maximum distinct placements to simulate")
    cli.add_argument("-j", "--jobs", type=int, default=1, help="concurrent RTL cost probes")
    args = cli.parse_args()
    config = DeploymentConfig(profile=PROFILE, optimize=args.optimize, approximate_f32_matmul=args.mxm32)
    try:
        result = compile_onnx(args.step, work_dir=args.output, config=config, prefill=args.prefill,
                              end_token=args.end_token, tune_core=args.tune_core, trials=args.trials, jobs=args.jobs)
    except CompilationError as error:
        cli.error(str(error))
    print(f"{result.path}  sha256={result.identity}")


if __name__ == "__main__":
    main()
