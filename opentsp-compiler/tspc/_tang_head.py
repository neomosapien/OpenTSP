# SPDX-License-Identifier: Apache-2.0
"""Tile the output dimension and fuse ArgMax without materializing logits in DDR."""
import numpy as np

from ._tang_emit import require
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
