# OpenTSP compiler reference

`opentsp-tspc` `0.1.0a1` is an experimental compiler for a restricted static
inference subset targeting OpenTSP 0.1 profiles and the reference ISS. Its
external SDK dependency stays pinned at `opentsp-tools==0.1.0`. It is separate
from an inference serving engine, and its named tensor interface and decoder
adapter share bundle admission and device execution.

The [user guide](guide/README.md) walks through two ONNX examples and
the [architecture guide](architecture/README.md) follows a program through
IR-0 to IR-4, scheduling, deployment and execution.

See [installation](installation/README.md) and the
[compile and run tutorials](tutorials/README.md). The following documents define
current component behavior.

- [Native compilation for the Tang Mega 138K Pro](tang/README.md).
- [Opt-in version 2 deployment compiler](pipeline/README.md) and [four-chip example](examples/pipeline.py).
- [Supported subset and limitations](support/README.md), with a [machine-readable inventory](support.json).
- [Numerical policy](numerics/README.md) covering source semantics, device arithmetic, and accuracy checks.
- [Artifacts and compatibility](artifacts/README.md) covering portable bundle fields and validation.
- [Runtime, state, faults, and driver protocol](runtime/README.md).
- [Serving integration (vLLM, SGLang, Porbeagle) and observer instrumentation](serving/README.md).
- [Exact shape families](specialization/README.md) covering bounded selection of static tensor bundles.
- [Compiled collective programs](collectives/README.md) covering typed buffers, specialization, and workspace lifetime.
- [Native semantic import](native-import/README.md) for ONNX, Torch export, FX, and StableHLO.
- [Source semantics](native-semantics/README.md) and dynamic invocation checks.
- [Structured computation](native-structure/README.md) and logical helper dependencies.
- [Native program IR](native-program/README.md) and the checked vector execution example.
- [IR, passes, and extensions](extending/README.md), including static collective composition.
- [Verified optimization, cost accounting, and region caching](optimization/README.md).
- [Testing and evidence levels](testing/README.md).

These documents and their runnable examples ship in both the source distribution
and the wheel under `tspc/docs`. Locate them without a source checkout using
`importlib.resources`.

```python
from importlib.resources import files
print(files("tspc") / "docs" / "README.md")
```

The source distribution additionally carries native compiler sources, tests,
the standalone `tools/opentsp-configurator/` package, and build scripts. Native
executables and the OpenTSP ISS binding must match the release environment. A
Python wheel alone provides pure Python modules without a native toolchain.
This component makes no physical-device qualification claim.
