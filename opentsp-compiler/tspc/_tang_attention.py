# SPDX-License-Identifier: Apache-2.0
"""Paired-head lowering, transposed V updates and numerically stable probability rows."""
from ._tang_emit import words, transfer
from ._tang_region import Region


def update(u, projection, key, value):
    """Stage K by position. The transpose for V is produced by device writes."""
    r = Region(u, 'cache')
    regs = u.arena
    pair = 8
    query, k, v = [r.op('convert.f32.f16', projection.view(j*pair, (pair, 1)), width=2)
                   for j in range(3)]
    masked = u.mx.x(2*pair)
    for side in (0, 1):
        r.op('mask.f16', query, u.mask16.view(side, (1, 0)),
             dst=masked.view(side, (pair, 2)), width=2)
    regs.free(query)
    stride = 2*u.g.context
    r.emit('send', k, transfer(key, (pair, stride), (2, 1), counter='position', row=(64, 2)))
    regs.free(k)
    flipped = regs.take(pair, 2, [v])
    r.emit('swap', v, flipped)
    halves = regs.take(2*pair, 2, [v, flipped, u.mask16])
    for side, (first, second) in enumerate(((v, flipped), (flipped, v))):
        r.op('select.b16', first, second, u.mask16.view(0, (1, 0)), width=2,
             dst=halves.view(pair*side, (pair, 1)))
    regs.free(v, flipped)
    # Changing one lane of each outgoing vector writes a transposed column.
    r.emit('scatter_value', halves, u.broadcast,
           transfer(value, (16, 2), (2, 32), (pair, stride), (2, 1),
                    counter='position', lane=True, row=(64, 0)))
    regs.free(halves)
    r.flush()
    u.prefill_stop = len(u.steps)


def probabilities(u, scores):
    if u.mx.optimized:
        return split_probabilities(u, scores)
    r = Region(u, 'softmax')
    reg = u.arena
    tiles = u.g.context//32
    # Transpose the SRAM traversal, not the keys. Consecutive vectors
    # now run across the heads, then advance one 32-position block.
    layout = ((2, 1), (8, tiles*2), (tiles, 2))
    score = r.op('select.f32', scores.view(0, *layout), u.neg_inf,
                 u.causal.view(0, (16, 0), (tiles, 1)))
    maxima = r.reduce('max', score, 16)
    centered = r.op('sub.f32', score, maxima.view(0, (16, 1), (tiles, 0)))
    reg.free(score, maxima)
    ex = r.op('exp.f32', centered)
    reg.free(centered)
    sums = r.reduce('add', ex, 16)
    inv = r.op('rsqrt.f32', sums)
    reg.free(sums)
    scale = r.op('mul.f32', inv, inv)
    reg.free(inv)
    weighted = r.op('mul.f32', ex, scale.view(0, (16, 1), (tiles, 0)))
    reg.free(ex, scale)
    r.op('convert.f32.f16', weighted, width=2, dst=u.mx.x(tiles*16).view(0, *layout))
    reg.free(weighted)
    r.flush()


def attention(u, task):
    wq, wk, wv, k, v = task.data
    key, value = u.cache[k], u.cache[v]
    rows = u.mx.y(24)
    u.dot('qkv', u.matrix_base[(wq, wk, wv)], rows.size, 8)
    update(u, rows, key, value)
    tiles = u.g.context//32
    matrices = 8*tiles
    u.publish_dot('scores', words(key, 64*matrices), matrices, 1, pair=True)
    probabilities(u, u.mx.y(2*matrices))
    u.publish_dot('context', words(value, 64*matrices), 8, tiles, pair=True, transpose=True)
    r = Region(u, 'mix')
    y = u.mx.y(16)
    combined = r.op('select.f32', y.view(0, (8, 2)), y.view(1, (8, 2)), u.mask32)
    r.flush()
    return combined


def split_probabilities(u, scores):
    """Bank the two halves of each reduction on distinct SRAM slices."""
    r = Region(u, 'softmax')
    reg = u.arena
    half = u.g.context//64
    # The leading half and trailing half of the time axis meet first.
    # Each subsequent pair of subtrees also occupies distinct banks.
    layout = ((2, 1), (8, half*4), (half, 2))
    masked = []
    for j in range(2):
        dest = reg.take(16*half, 4, [u.neg_inf, u.causal, *masked])
        tile = scores.view(j*half*2, *layout)
        mask = u.causal.view(j*half, (16, 0), (half, 1))
        masked.append(r.op('select.f32', tile, u.neg_inf, mask, dst=dest))
    maxima = r.paired_reduce('max', masked, 16)
    ex = []
    for tile in masked:
        x = r.op('sub.f32', tile, maxima.view(0, (16, 1), (half, 0)))
        reg.free(tile)
        y = reg.take(tile.size, 4, [x, *ex])
        ex.append(r.op('exp.f32', x, dst=y))
        reg.free(x)
    reg.free(maxima)
    sums = r.paired_reduce('add', ex, 16)
    inv = r.op('rsqrt.f32', sums)
    reg.free(sums)
    scale = reg.take(16, 4, [inv, *ex])
    r.op('mul.f32', inv, inv, dst=scale)
    reg.free(inv)
    for j, x in enumerate(ex):
        y = r.op('mul.f32', x, scale.view(0, (16, 1), (half, 0)))
        reg.free(x)
        r.op('convert.f32.f16', y, width=2, dst=u.mx.x(half*32).view(j*half*2, *layout))
        reg.free(y)
    reg.free(scale)
    r.flush()
