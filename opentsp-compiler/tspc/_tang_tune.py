# SPDX-License-Identifier: Apache-2.0
"""Optional feedback from the unmodified target core. Only measures generated probes."""
from concurrent.futures import ThreadPoolExecutor
from itertools import combinations
import math
from pathlib import Path
import subprocess
import tempfile

from ._tang_emit import Encoder, Store, flat, gap, latency, require, span, target, words
from ._tang_head import track
from ._tang_matrix import Engine
from ._tang_vector import Vector


def key(r):
    return (r["w"], r["e"], r["first"], r["row"], tuple(r["slice"]),
            r.get("acc_delay", 0), r.get("fetch_phase", 4))


def neighbors(r):
    """Try phase swaps while preserving the two-slot ring and parcel constraints."""
    mx = target()
    w = r["spacing"]
    for i, j in combinations(range(w), 2):
        bank, age = r["slice"].copy(), r["age"].copy()
        bank[i], bank[j] = bank[j], bank[i]
        for p in (i, j):
            q = bank[p]
            row = r["row"][p % len(r["row"])]
            store = p + latency("receive") + gap(q, row, False) - mx.layout["c2c_rx_gap"]
            read = r["first"] - latency("read") - gap(104, "W", False) + gap(q, "W", True)
            d = read-store
            if not (2 < d < w or w < d < 2*w):
                break
            age[p] = d
        else:
            # Pressure described the original matching. Only measured clocks
            # are used to order these refinements.
            yield dict(r, slice=bank, age=age, pressure=None)


def tile(encoder, r, folder, groups, cols, online=False):
    engine = Engine(encoder, dict(optimized=True, stream=r))
    store = Store()
    count = groups*cols*64
    matrix = engine.schedule("cost", words(store.push(bytes(32*count)), count), groups, cols, track=online)
    boot = Vector(encoder, "start")
    boot.receive(engine.x(cols), words(store.push(bytes(64*cols)), cols*2))
    if online:
        track(engine, matrix, groups)
        boot.receive(engine.y(1), words(store.push(bytes(128)), 4))
        boot.receive(span(engine.i+3, 252, 1), words(store.push(bytes(32)), 1))
    for pages in engine.tables:
        pages.load(boot, store)
    result = Vector(encoder, "ret")
    result.send(engine.y(1).plane(0, 2))
    table = {s.label: s.finish() for s in [boot, matrix, result]}
    program = dict(stages=table, boot=["start", 0], prompt=[], generate=[["cost", 0], ["ret", 0]])
    with (folder / "flat").open("w") as out:
        flat(program, out)
    (folder / "ddr").write_bytes(store.raw)


def search(graph, core, trials, jobs, tmp):
    """Measure one real contraction shape per matching, outside the weights image.

    The first round covers distinct free quads and stream entry dates.
    The rest of the budget improves the winning matching by legal pair
    interchanges. Elapsed CPU time never enters the objective.
    """
    require(graph.plan["optimized"] and trials > 0 and jobs > 0, "RTL search requires optimization and positive bounds")
    core = Path(core).resolve(strict=True)
    plans = graph.plan
    cols = graph.nodes[graph.tasks[-1].data[-1]]["tile"]["cols"]
    groups = cols  # square contraction of the same hidden width
    enc = Encoder()
    table = {}

    def measure(item):
        match, folder = item
        proc = subprocess.run([core, folder / "flat", folder / "ddr", "1", "0"],
                              text=True, capture_output=True)
        require(proc.returncode == 0 and proc.stdout.rstrip().endswith("passed"),
                "RTL cost probe failed: " + (proc.stdout+proc.stderr)[-320:])
        cost = [row.split() for row in proc.stdout.splitlines() if row.startswith("cost ")]
        require(len(cost) == 1 and len(cost[0]) == 4 and cost[0][1] == "1", "unexpected core counters")
        clocks = int(cost[0][-1])
        require(clocks > 0, "invalid core clock count")
        return clocks, match

    def evaluate(routes, workers, online=False):
        work = []
        with tempfile.TemporaryDirectory(dir=tmp) as root:
            for r in routes:
                k = key(r)
                if k in table:
                    continue
                if len(table) >= trials:
                    break
                folder = Path(root) / str(len(table))
                folder.mkdir()
                tile(enc, r, folder, groups, cols, online)
                work.append((r, folder))
                table[k] = None
            for clocks, match in workers.map(measure, work):
                table[key(match)] = clocks, match
        return min(table.values(), key=lambda item: (item[0], key(item[1])))

    with ThreadPoolExecutor(max_workers=jobs) as pool:
        best = evaluate([plans["stream"], *plans["candidates"]], pool)
        baseline = table[key(plans["stream"])][0]
        history = [best[0]]
        while len(table) < trials:
            new = evaluate(neighbors(best[1]), pool)
            if new[0] >= best[0]:
                break
            best = new
            history.append(best[0])
        report = dict(trials=len(table), groups=groups, cols=cols, first=baseline, clocks=best[0], history=history)
        # Use a complete repeating pair of instruction-page sequences for
        # the fusion decision. Compare only counters from like-shaped probes.
        trials -= len(table)
        if trials > 1:
            table.clear()
            m = target()
            width = (m.fetch_block-2)//2
            groups = 2*width
            block = best[1]["spacing"]*(m.f16_rows//8)
            spare = block-m.fetch_latency-math.ceil(m.fetch_block/m.fetch_rate)-2
            midpoint = block//2-latency("abc")
            require(0 <= midpoint < spare, "no balanced refill schedule")
            candidates = [best[1]]
            for i in range(1, spare+1):
                # First equalize the two fetch offsets, then vary the time
                # at which the accumulator samples the committed product.
                candidates.append(dict(best[1], acc_delay=midpoint, fetch_phase=i))
                candidates.append(dict(best[1], acc_delay=i, fetch_phase=max(1, i-midpoint+1)))
            winner = evaluate(candidates, pool, online=True)
            report["online"] = dict(groups=groups, trials=len(table), first=table[key(best[1])][0], clocks=winner[0])
            report["trials"] += len(table)
            best = winner
    plans["stream"] = best[1]
    return report
