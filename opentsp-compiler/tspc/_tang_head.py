# SPDX-License-Identifier: Apache-2.0
"""Tile the output dimension and fuse ArgMax without materializing logits in DDR."""
import numpy as np

from ._tang_emit import W, gap, latency, planar, require, span, target, words
from ._tang_vector import Vector
from ._tang_region import Region


def tiles(total, ceiling):
    """Power-of-two extents preserve the fold tree and avoid synthetic rows."""
    while total:
        n = 1 << (min(ceiling, total).bit_length()-1)
        yield n
        total -= n


def choose(u, peak, indices):
    r = Region(u, 'argmax')
    best = r.across('max', peak)
    same = r.op('cmp.eq.f32', peak, best)
    u.arena.free(peak, best)
    wide = r.op('convert.u16.i32', indices)
    u.arena.free(indices)
    good = r.op('select.i32', wide, u.limit32, same)
    u.arena.free(wide, same)
    answer = r.across('min', good, 'i32')
    r.emit('send', answer.plane(0, 2), None)
    u.arena.free(good, answer)
    r.flush()


def vocabulary(u, task):
    w, contraction = task.data
    spec = u.g.nodes[contraction]['tile']
    base, cols = u.matrix_base[(w,)], spec['cols']
    groups = spec['groups']
    if u.mx.optimized and cols == 8:
        return online(u, w, spec)
    reg = u.arena
    # One score vector per group. IDs are unsigned; ties retain the
    # first global row including the last physical tile's replicated tail.
    hi = min(spec['group_limit'], 128)
    peak = lane = None
    start = 0
    for n in tiles(groups, hi):
        u.dot('lm', base+start*cols*spec['beats'], n, cols)
        scores = u.mx.y(n)
        r = Region(u, 'rank')
        score = r.fold('max', scores, 1)
        if n == 1:
            score = r.duplicate(score)
        indices = np.arange(32*start, 32*(start+n), dtype='<u2')
        ids = r.load(indices, 2)
        equal = r.op('cmp.eq.f32', scores, score)
        candidates = r.op('select.u16', ids, u.limit16, equal, width=2)
        reg.free(ids, equal)
        index = r.fold('min', candidates, 1, 'u16')
        if index != candidates:
            reg.free(candidates)
        if peak is None:
            lane, peak = index, score
        else:
            wins = r.op('cmp.gt.f32', score, peak)
            newpeak = r.op('max.f32', score, peak)
            reg.free(peak, score)
            newlane = r.op('select.u16', index, lane, wins, width=2)
            reg.free(lane, index, wins)
            lane, peak = newlane, newpeak
        r.flush()
        start += n
    require(start == groups, 'lost LM rows')
    choose(u, peak, lane)


def track(mx, stage, groups):
    """Fold each column of logits directly as its final ACC passes VXM.

    Age = number of row groups since the last strict improvement in this
    lane, reset at a tile boundary. On a tie the earlier row wins.
    """
    q = mx.i + 3
    stat = mx.stats[stage.label]
    at = stat['acc'] + (stat['cols']-1)*stat['words']//stat['blocks'] + latency('acc')
    first = at + gap(88, 'E', False) - gap(106, 'E', True)
    period = stat['words']//groups
    run = [(groups, 0, period-1)]
    for k, z in enumerate(mx.y(1).slices):
        stage.mem(z, first + Vector.read_date(z, 'W', 88), False, 0, f'W:{20+k}', run)
        stage.mem(z, first + latency('max.f32') + Vector.write_date(z, 'E', 88),
                  True, 0, f'E:{4+k}', run)
    chain = 1 + latency('not.u8')
    stage.mem(q, first-chain+Vector.read_date(q, 'E', 88), False, 252, 'E:16', run)
    stage.mem(q, first+chain+latency('mask.u8')+Vector.write_date(q, 'W', 88),
              True, 252, 'W:28', run)
    # NEG(NOT(a)) = a+1. No signed overflow for tiles of <=127 groups.
    # Four byte planes from ACC are consumed twice on the same date.
    steps = [(-chain, 'not.u8 E:12, E:16'),
             (0, 'neg.i8 E:13, E:12.chain'),
             (0, 'cmp.le.f32 E:8, E:0, W:20'),
             (0, 'max.f32 E:4, E:0, W:20'),
             (chain, 'mask.u8 W:28, E:13.chain, E:8.chain')]
    for j in range(groups):
        for k, (dt, text) in enumerate(steps):
            stage.at(88 + (j*len(steps)+k) % 16, first+period*j+dt, text)
    stage.vcount = groups*len(steps)


def online(u, w, spec):
    """Keep the global peak on four slices and the local age on a fifth."""
    base, cols = u.matrix_base[(w,)], spec['cols']
    peak = u.mx.y(1)
    age = span(u.mx.i+3, 252, 1)
    groups = spec['groups']
    # Five wide ALU instructions and at most one NOP per instruction,
    # striped over 16 issue queues. The signed helper never sees -128.
    cap = min(127, spec['group_limit'], 16*(target().iq_units//3)//5)
    reg = u.arena
    r = Region(u, 'rank')
    r.emit('receive', peak, words(u.ddr.intern(planar(np.full(W, -np.inf, '<f4'))), 4))
    ids = r.load(np.arange(W, dtype='<u2'), 2)
    scale = r.load(np.full(W, W, dtype='<u2'), 2)
    for start in range(0, groups, cap):
        n = min(cap, groups-start)
        r.emit('receive', age, words(u.ddr.intern(bytes(W)), 1))
        r.flush()
        src = words(base+start*cols*spec['beats'], n*cols*spec['beats'])
        mul = u.mx.schedule('lm'+str(len(u.steps)), src, n, cols, track=True)
        track(u.mx, mul, n)
        u.publish('lm', mul)
        count = r.op('convert.u8.u16', age, width=2)
        limit = r.load(np.full(W, n, dtype='<u2'), 2)
        changed = r.op('cmp.lt.u16', count, limit, width=2)
        reg.free(limit)
        distance = r.op('mul.u16', count, scale, width=2)
        reg.free(count)
        end = r.load(np.arange((start+n-1)*W, (start+n)*W, dtype='<u2'), 2)
        index = r.op('sub_mod.u16', end, distance, width=2)
        reg.free(end, distance)
        new = r.op('select.u16', index, ids, changed, width=2)
        reg.free(index, ids, changed)
        ids = new
    r.flush()
    reg.free(scale)
    choose(u, peak, ids)
