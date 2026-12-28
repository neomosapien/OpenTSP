# SPDX-License-Identifier: Apache-2.0
"""Local SRAM interval allocation and queue-limited vector region selection."""
from collections import defaultdict
from copy import copy

import numpy as np

from ._tang_emit import planar, require, span, words, target
from ._tang_vector import Vector


class Arena:
    """Reuse locations after their last SSA consumer, with one read per slice."""
    def __init__(self, engine):
        self.quads = [q for q in range(0, 88, 4)
                      if q % 44 < target().slices_per_hemisphere and q not in (engine.i, engine.o)]
        self.live = set()
        self.peak = 0

    def take(self, n, width, avoid=()):
        require(n >= 1 and width in (1, 2, 4), "unsupported plane allocation")
        candidates = []
        for q in self.quads:
            if any(q <= x.q < q+4 for x in avoid):
                continue
            used = sorted((reg.addr, reg.addr+reg.size) for reg in self.live if reg.q == q)
            pos = 0
            for lo, hi in used:
                if pos+n <= lo:
                    break
                pos = hi
            if pos+n <= 192:  # upper words hold long-lived constants and rings
                candidates.append((pos, q))
        require(candidates, f"no {width}x{n} plane slot, operands {avoid}, live {self.live}")
        addr, q = min(candidates)
        result = span(q, addr, width, n)
        self.live.add(result)
        self.peak = max(self.peak, sum(r.width*r.size for r in self.live))
        return result

    def free(self, *regs):
        for reg in regs:
            self.live.discard(reg)


class Region:
    """One SSA region may need several IQ images. Split only at SRAM boundaries."""
    def __init__(self, unit, role):
        self.unit = unit
        self.role = role
        self.arena = unit.arena
        self.stage = self.new_stage()

    def new_stage(self):
        return Vector(self.unit.enc, self.role)

    def flush(self):
        if self.stage.events:
            self.unit.publish(self.role, self.stage)
            self.stage = self.new_stage()

    def emit(self, action, *params):
        # Try before committing. A cut invalidates the private switch maps.
        for attempt in range(2):
            v = copy(self.stage)
            v.events = {q: ev.copy() for q, ev in v.events.items()}
            v.after = defaultdict(int, v.after)
            v.dma = {k: events.copy() for k, events in v.dma.items()}
            v.maps = dict(v.maps)
            if action == 'swap' and (124, 0) not in v.maps:
                v.loadmap(self.unit.exchange, 0)
            if action == 'splat' and (116, 1) not in v.maps:
                v.loadmap(self.unit.broadcast.view(0, (1, 0)), 1, 116)
            getattr(v, action)(*params)
            try:
                v.finish()
            except ValueError as error:
                if attempt or 'overflow IQ' not in str(error):
                    raise
                self.flush()
                continue
            self.stage = v
            return

    def load(self, value, width=4, avoid=()):
        raw = planar(value)
        dest = self.arena.take(len(raw)//(32*width), width, avoid)
        self.emit('receive', dest, words(self.unit.ddr.intern(raw), len(raw)//32))
        return dest

    def duplicate(self, arg, avoid=(), dst=None):
        # Bitwise preservation matters for signed zero and subnormals.
        if dst is None:
            dst = self.arena.take(arg.size, arg.width, [arg, *avoid])
        self.emit('op', f'or.u{arg.width*8}', dst, arg, arg)
        return dst

    def op(self, code, *args, width=4, dst=None):
        count = max(x.size for x in args)
        chosen = {}
        moves = []
        for x in args:
            if x in chosen:
                continue
            held = list(chosen.values()) + ([] if dst is None else [dst])
            if any(set(x.slices).intersection(y.slices) for y in held):
                chosen[x] = self.duplicate(x, held)
                moves.append(chosen[x])
            else:
                chosen[x] = x
        if dst is None:
            dst = self.arena.take(count, width, chosen.values())
        values = [chosen[x].broadcast(count) if x.size == 1 and count != 1 else chosen[x] for x in args]
        self.emit('op', code, dst, *values)
        self.arena.free(*moves)
        return dst

    def fold(self, op, x, lanes, dtype='f32'):
        """Fold interleaved rows in halves, preserving the F32 addition order."""
        width = x.width
        n = x.size//lanes
        require(n*lanes == x.size and n & (n-1) == 0, "fold requires full binary tile")
        prev = x
        while n > 1:
            n //= 2
            k = n*lanes
            a = prev.view(0, (k, 1))
            b = prev.view(k, (k, 1))
            cur = self.op(f'{op}.{dtype}', a, b, width=width)
            if prev != x:
                self.arena.free(prev)
            prev = cur
        return prev

    def across(self, op, x, dtype='f32', avoid=()):
        """Reduce each half, combine its first lane with the opposite half, broadcast."""
        part = self.op(f'reduce.{op}.{dtype}', x)
        other = self.arena.take(part.size, part.width, [part])
        self.emit('swap', part, other)
        both = self.op(f'{op}.{dtype}', part, other)
        self.arena.free(part, other)
        answer = self.arena.take(x.size, x.width, [both, *avoid])
        self.emit('splat', both, answer)
        self.arena.free(both)
        return answer

    def paired_reduce(self, op, pair, rows):
        """At each level the two input banks become the next two output banks."""
        a, b = pair
        while a.size > rows:
            n = a.size//2
            outputs = []
            for j in (0, n):
                dst = self.arena.take(n, a.width, [a, b, *outputs])
                outputs.append(self.op(op+'.f32', a.view(j, (n, 1)), b.view(j, (n, 1)), dst=dst))
            for x in (a, b):
                if x not in pair:
                    self.arena.free(x)
            a, b = outputs
        final = self.op(op+'.f32', a, b)
        for x in (a, b):
            if x not in pair:
                self.arena.free(x)
        result = self.across(op, final, avoid=pair)
        self.arena.free(final)
        return result

    def reduce(self, op, x, rows):
        v = self.fold(op, x, rows)
        y = self.across(op, v)
        if v != x:
            self.arena.free(v)
        return y

    def mean(self, x):
        s = self.reduce('add', x, 1)
        scale = self.load(np.full(32, 1/(32*x.size), '<f4'), avoid=[s])
        value = self.op('mul.f32', s, scale)
        self.arena.free(s, scale)
        return value
