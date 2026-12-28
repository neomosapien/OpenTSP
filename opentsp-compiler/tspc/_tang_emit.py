# SPDX-License-Identifier: Apache-2.0
"""Instruction selection, IQ construction, and DMA linkage for the Tang target."""
from dataclasses import dataclass
from functools import lru_cache
import hashlib
import itertools
import json
import math
from pathlib import Path
import struct

import numpy as np

from opentsp_tools import refasm, profile
from . import machine


def require(test, detail):
    if not test:
        raise ValueError(detail)


PROFILE = "tang138k"
SPEC_SHA = "3669f913d7b71fb1c5a7acb03afbe8722d2f7f57c1d6e0081e715b4194e78d67"
MACHINE_SHA = "b52f979bf5f3b6dc04d0826e0c3438209c00fc9186db5f3973acf6b4d572ba71"
W = 32
RX = {"E": (128, 129), "W": (142, 143)}
HOST = {None: 0, "position": 1, "token": 2}


@dataclass(frozen=True)
class Span:
    """A bank of byte planes. The inner loop is first."""
    q: int
    addr: int
    width: int
    dims: tuple

    @property
    def size(self):
        return math.prod(n for n, stride in self.dims)

    @property
    def slices(self):
        return range(self.q, self.q + self.width)

    def view(self, offset=0, *dims):
        return Span(self.q, self.addr + offset, self.width, dims or self.dims)

    def plane(self, i, width=1):
        require(0 <= i and i + width <= self.width, 'plane overrun')
        return Span(self.q+i, self.addr, width, self.dims)

    def broadcast(self, count):
        return self.view(0, (count, 0))

    def addresses(self):
        base = [self.addr]
        for n, step in self.dims:
            require(n > 0, 'empty view')
            base = [v+i*step for i in range(n) for v in base]
        return base


def span(q, a, width, n=1):
    return Span(q, a, width, ((n, 1),))


@lru_cache(maxsize=1)
def target():
    spec = profile.load(PROFILE)
    m = machine.load(PROFILE)
    require(hashlib.sha256(Path(spec.path).read_bytes()).hexdigest() == SPEC_SHA and
            m.sha256 == MACHINE_SHA, "unregistered board or machine description")
    return m


def gap(q, row, write):
    desc = target().queues[q]
    g = desc[2 + 2 * (row == 'W') + bool(write)]
    require(desc[0] == q and g >= 0, f"invalid station {q} {row}")
    return g


@lru_cache(maxsize=None)
def latency(op):
    value = profile.load(PROFILE).timing(op)
    require(value[1] == 0, 'nonzero skew')
    return value[0]


class Encoder:
    """Use the SDK encoder for every opcode, including payloads of stream Ifetch."""
    def __init__(self):
        self.asm = refasm.load()
        self.cfg = profile.load(PROFILE).path
        self.cache = {}

    def instruction(self, q, text):
        key = q, text
        if key not in self.cache:
            name = self.asm.queue_name(q)
            prefix = text.split()[0]
            context = {'countdown', 'step', 'iterations', 'streamstep', 'repeat'}
            lines = []
            if prefix in context:
                lines.append("read 0x0, E:0, 0x0" if q < 88 else "sync")
            lines.append(text)
            asm = ".arch opentsp-tsa\n.profile tang138k\n.section text\n"
            for i, line in enumerate(lines):
                asm += f"bundle @cycle={i} {{\n  {name}: {line}\n}}\n"
            _, code = self.asm.assemble(asm, config=self.cfg)
            self.cache[key] = tuple(self.asm.word_units(code.records[-1][3]))
        return self.cache[key]

    def encode(self, q, events, last=-1):
        data = []
        for t, op in events:
            require(t > last, f"queue {q} issue collision {last}, {t} {op}")
            distance = t-last-1
            while distance:
                n = min(distance, target().nop_max)
                data.append(n)
                distance -= n
            data.extend(self.instruction(q, op))
            last = t
        return data, last


def transfer(addr, *levels, counter=None, row=(0, 0), lane=False, layer=0):
    return dict(base=int(addr), levels=list(levels), layer=layer, index=counter, row=row, lane=lane)


def words(addr, count):
    return transfer(addr, (count, 1))


def agt(levels):
    """Convert affine address increments to the ISA carry convention."""
    params = []
    prior = 0
    live = [(n, stride, wait) for n, stride, wait in levels if n != 1]
    require(len(live) <= 4, f"loop rank {levels}")
    for j, (n, step, idle) in enumerate(live):
        require(1 < n <= 65535 and 0 <= idle <= 65535, f"invalid AGT {levels}")
        if idle:
            params.append(f"countdown {idle:#x}")
        inc = step - prior
        require(abs(inc) <= 255, f"address delta {inc}")
        # Repeated fields delimit levels. Retain an explicit zero at a carry.
        if inc or j or len(live) > 1 or (not idle and n == 2):
            params.append(f"step {inc & 65535:#x}")
        if n != 2:
            params.append(f"iterations {n:#x}")
        prior += step * (n-1)
    return params


def regular(ref, period=1):
    dims = [(n, stride) for n, stride in ref.dims if n > 1]
    return [(n, stride, period-1 if j == 0 else 0) for j, (n, stride) in enumerate(dims)]


class Stage:
    def __init__(self, enc, label):
        self.enc, self.label = enc, label
        self.events, self.paged = {}, {}
        self.dma = {'in': [], 'out': []}
        self.fetched = {}
        self.max_date = 0

    def at(self, q, t, op):
        require(t >= 0 and t < (1 << 20), f"{self.label} q{q} illegal date {t}")
        self.max_date = max(self.max_date, t)
        self.events.setdefault(q, []).append((t, op))

    def repeat(self, q, t, op, count, stride=1):
        require(1 <= stride <= 16 and count >= 1, "invalid repeat range")
        self.at(q, t, op)
        rest = count-1
        while rest:
            n = min(rest, 4095)
            self.at(q, t+1, f"repeat {n:#x}, {stride-1:#x}")
            rest -= n
            t += n*stride
        self.max_date = max(self.max_date, t)
        return t

    def mem(self, q, t, is_store, a, stream, levels):
        m = target()
        lo = a + sum(min(0, (n-1)*s) for n, s, _ in levels)
        hi = a + sum(max(0, (n-1)*s) for n, s, _ in levels)
        require(0 <= lo <= hi < m.words and q % 44 < m.slices_per_hemisphere,
                f"{self.label} invalid SRAM q{q} [{lo},{hi}]")
        self.at(q, t, f"{'write' if is_store else 'read'} {a:#x}, {stream}, 0x0")
        for i, s in enumerate(agt(levels)):
            self.at(q, t+1+i, s)
        duration = 1
        for n, _, idle in levels:
            if n > 1:
                duration = n*(duration+idle)
        self.max_date = max(self.max_date, t+duration-1)

    def io(self, direction, when, count, desc):
        expected = 2 if desc is None else math.prod(n for n, stride in desc['levels'])
        require(expected == count, f"wrong {direction} DMA extent")
        self.dma[direction].append((when, count, desc))

    def finish(self):
        encoded = self.paged.copy()
        for q, ev in self.events.items():
            require(q not in encoded, f"two producers for queue {q}")
            # Repeat-while-busy counts from the last *dispatch*. Encode
            # consecutive continuations directly without an intervening NOP.
            ordered = sorted(ev)
            data = []
            last, repeat = -1, False
            for t, op in ordered:
                again = op.startswith('repeat ')
                if again and repeat:
                    data.extend(self.enc.instruction(q, op))
                else:
                    text, _ = self.enc.encode(q, [(t, op)], last)
                    data.extend(text)
                last, repeat = t, again
            encoded[q] = data
        sizes = {q: len(u) for q, u in encoded.items() if len(u) > target().iq_units}
        require(not sizes, f"{self.label} overflow IQ {sizes}")
        require(self.max_date < 1 << 20, f"{self.label} exhausted stage clock")
        out = {'images': {str(q): encoded[q] for q in sorted(encoded)}}
        for k, items in self.dma.items():
            end = -1
            out[k] = []
            for t, count, desc in sorted(items):
                require(t >= end, f"{self.label} overlapping {k} transfer")
                end = t+count
                out[k].append(dict(transfer=desc))
        return out


def checksum(raw):
    value = 0
    for (word,) in struct.iter_unpack('<I', raw):
        value = (((value << 1) | (value >> 31)) + word) & 0xffffffff
    return value


def pack_desc(d):
    if d is None:
        return struct.pack('<8I', 1 << 29, 0, 0, 0, 4096, 4096, 4096, 8192)
    levels = [(1, 0)] * (4-len(d['levels'])) + list(d['levels'])
    require(len(levels) == 4 and all(0 < n < 1 << 20 and 0 <= s < 4096 for n, s in levels),
            f"invalid DMA levels {levels}")
    require(all(0 <= v < 1 << 25 for v in [d['base'], *d['row'], d['layer']]), 'DMA address field')
    tag = d['base'] | (HOST[d['index']] << 26) | (int(d['lane']) << 28)
    return struct.pack('<8I', tag, d['layer'], *d['row'], *(n << 12 | s for n, s in levels))


def flat(program, file):
    for name, obj in program['stages'].items():
        print("stage", name, file=file)
        for q, data in obj['images'].items():
            print("queue", q, *(f"{u:x}" for u in data), file=file)
        for k in ('in', 'out'):
            for r in obj[k]:
                t = r['transfer']
                if t is None:
                    print('out host', file=file)
                else:
                    print(k, t['base'], t['layer'], HOST[t['index']], *t['row'], int(t['lane']),
                          *itertools.chain.from_iterable(t['levels']), file=file)
    for k in ('boot', 'prompt', 'generate'):
        steps = [program[k]] if k == 'boot' else program[k]
        print(k, *itertools.chain.from_iterable(steps), file=file)


def link(program, external, eos, dest):
    """Emit the sequencer's existing vector-addressed binary ABI, no host schedule."""
    start = len(external)//W
    fixed = bytearray()

    def here():
        return start+len(fixed)//W

    def emit(items):
        for n in items:
            fixed.extend(struct.pack('<I', n))
        fixed.extend(bytes(-len(fixed) % W))

    stages = {}
    for name, obj in program["stages"].items():
        text = here()
        emit(itertools.chain.from_iterable(
            [int(q) << 24 | len(blob), *blob] for q, blob in obj['images'].items()))
        stages[name] = here()
        require(max(len(obj['in']), len(obj['out'])) <= 255, "too many DMA descriptors")
        emit([text, here()-text, len(obj['in']) + (len(obj['out']) << 8)])
        for d in obj['in'] + obj['out']:
            fixed.extend(pack_desc(d['transfer']))
    entries = []
    for seq in ([program["boot"]], program["prompt"], program["generate"]):
        entries.append(here())
        require(all(0 <= layer < 64 for _, layer in seq), 'invalid sequencer layer')
        emit([*(0x80000000 | layer << 25 | stages[key] for key, layer in seq), 0])
    header = here()
    emit([*entries, program["positions"], eos])
    lo, hi = program['kv_vectors']
    require(0 < lo < hi <= start and here() <= 1 << 25, "board image exceeds addressable memory")
    whole = external + fixed
    meta = dict(header=header, positions=program["positions"], vectors=here(), checksum=checksum(whole),
                vocabulary=program['vocabulary'],
                fixed=[[0, lo, checksum(whole[:lo*W])], [hi, here()-hi, checksum(whole[hi*W:])]])
    (dest/'ddr.bin').write_bytes(external)
    (dest/'program.json').write_text(json.dumps(program, separators=(',', ':'))+'\n')
    (dest/'image.bin').write_bytes(whole)
    (dest/'image.json').write_text(json.dumps(meta)+'\n')
    with (dest/'flat').open('w') as fp:
        flat(program, fp)
    return meta


def planar(array):
    a = np.ascontiguousarray(array)
    return a.view(np.uint8).reshape(-1, W, a.itemsize).transpose(0, 2, 1).tobytes()


def matrix_bytes(weights):
    rows, cols = weights.shape
    require(cols % W == 0, "MXM column tail")
    half = weights.astype('<f2')
    require(np.array_equal(half.astype(weights.dtype), weights) and np.isfinite(half).all(),
            "MXM weights must round-trip through binary16")
    if rows % W:
        half = np.pad(half, ((0, -rows % W), (0, 0)), mode='edge')
    packed = half.reshape(-1, W, cols//W, W).transpose(0, 2, 1, 3).copy()
    return planar(packed)


class Store:
    def __init__(self):
        self.raw = bytearray()
        self.memo = {}

    def push(self, block):
        require(len(block) % W == 0, 'non-integral board vector')
        at = len(self.raw)//W
        self.raw.extend(block)
        return at

    def intern(self, block):
        if block not in self.memo:
            self.memo[block] = self.push(block)
        return self.memo[block]
