# SPDX-License-Identifier: Apache-2.0
"""List scheduling of vector, switch, and ingress/egress operations."""
from collections import defaultdict

from ._tang_emit import Stage, agt, gap, latency, regular, require


class Vector(Stage):
    """Schedule an affine vector batch at its earliest available station dates.

    SRAM slices are kept exclusive over a batch including its AGT tail.
    Independent reads, writes, and vector and switch execution can overlap.
    """
    def __init__(self, enc, label):
        super().__init__(enc, label)
        self.after = defaultdict(int)
        self.vcount = 0
        self.turn_count = 0
        self.maps = {}

    @staticmethod
    def read_date(q, row, unit):
        delta = gap(unit, row, False)-gap(q, row, True)
        require(delta > 0, 'invalid dataflow direction')
        return -delta-latency('read')

    @staticmethod
    def write_date(q, row, unit):
        delta = gap(q, row, False)-gap(unit, row, True)
        require(delta > 0, 'invalid return path')
        return delta

    def earliest(self, jobs):
        return max(self.after[q]-offset for q, offset, *_ in jobs)

    def record(self, t, jobs):
        intervals = {}
        for q, offset, store, ref, operand, period in jobs:
            args = regular(ref, period)
            at = t+offset
            dur = max(len(agt(args))+1, ref.size*period)
            require(q not in intervals or at >= intervals[q], f'{self.label} double-booked q{q}')
            intervals[q] = at+dur
            self.mem(q, at, store, ref.addr, operand, args)
        self.after.update(intervals)

    def receive(self, dest, source, row='E'):
        unit = 128 if row == 'E' else 142
        n = dest.size*dest.width
        phases = [(q, i+latency('receive')+self.write_date(q, row, unit),
                   True, dest, row+':24', dest.width) for i, q in enumerate(dest.slices)]
        t = max(self.after['in'], self.earliest(phases))
        self.record(t, phases)
        self.repeat(unit, t, 'pci_receive '+row+':24', n)
        self.after['in'] = t + max(2, n)
        self.io('in', t, n, source)

    def send(self, src, desc=None):
        n = src.width*src.size
        phases = [(q, i+self.read_date(q, 'W', 126), False, src, 'W:30', src.width)
                  for i, q in enumerate(src.slices)]
        t = max(self.after['out'], self.earliest(phases))
        self.record(t, phases)
        self.repeat(126, t, 'pci_send W:30', n)
        self.after['out'] = t+max(2, n)
        self.io('out', t, n, desc)

    def op(self, opcode, result, *args):
        """Read all operands on the same date. Fan-out is free for identical sources."""
        unit = min(range(88, 104), key=lambda q: (len(self.events.get(q, ())), q))
        date = latency(opcode)
        jobs, inputs, operands = [], {}, []
        n = result.size
        for a in args:
            require(a.size == n, f"{self.label} {opcode} wrong shape {a} for {result}")
            if a not in inputs:
                row = 'W' if a.q >= 44 else 'E'
                first = len(inputs)*4
                inputs[a] = f'{row}:{first}'
                for k, q in enumerate(a.slices):
                    jobs.append((q, self.read_date(q, row, unit), False, a, f'{row}:{first+k}', 1))
            operands.append(inputs[a])
        out = 'E' if result.q >= 44 else 'W'
        for k, q in enumerate(result.slices):
            jobs.append((q, date+self.write_date(q, out, unit), True, result, f'{out}:{12+k}', 1))
        t = max(self.after['alu'], self.after['ret']-date, self.earliest(jobs))
        self.record(t, jobs)
        self.repeat(unit, t, opcode+' '+', '.join([out+':12', *operands]), n)
        self.after['alu'] = t+n
        self.after['ret'] = t+date+n
        self.vcount += n
        return result

    def loadmap(self, ref, number, unit=124):
        require(ref.width == ref.size == 1, 'map must be a byte vector')
        jobs = [(ref.q, self.read_date(ref.q, 'W', unit), False, ref, 'W:22', 1)]
        t = max(self.after['map'], self.after[unit], self.earliest(jobs))
        self.record(t, jobs)
        self.at(unit, t, f'loadmap {number:#x}, W:22')
        self.after[unit] = self.after['map'] = t+1
        self.maps[unit, number] = t+latency('loadmap')+1

    def swap(self, src, dst):
        """Swap superlanes by an injective lane permutation of each byte plane."""
        require((src.width, src.size) == (dst.width, dst.size), 'swap shape')
        n = src.size
        for k in range(src.width):
            a, b = src.q+k, dst.q+k
            jobs = [(a, self.read_date(a, 'W', 124), False, src, 'W:20', 1),
                    (b, latency('permute')+self.write_date(b, 'E', 124), True, dst, 'E:20', 1)]
            t = max(self.after[124], self.maps[124, 0], self.earliest(jobs))
            self.record(t, jobs)
            self.repeat(124, t, 'permute W:20, 0x0, E:20', n)
            self.after[124] = t+n
            self.turn_count += n
        return dst

    def scatter_value(self, src, maps, desc):
        """Broadcast each new value component to a masked DDR column.

        Each pair of heads has already been split and replicated within
        the two superlanes. The 16 maps are reloaded after a restart.
        """
        require(src.width == 2 and src.size == 16, 'V column geometry')
        self.after["map"] = max(self.after["map"], self.after[124]+latency("permute")+1)
        for j in range(16):
            self.loadmap(maps.view(j, (1, 0)), j, 116)
        turn = 122
        n = src.size*2
        d = gap(turn, 'W', False)-gap(116, 'W', True)+latency('distribute')
        jobs = [(q, self.read_date(q, 'W', 116)+k, False, src.view(0, *src.dims, (16, 0)),
                 'W:26', 2) for k, q in enumerate(src.slices)]
        tx = d+latency('shift')+gap(140, 'E', False)-gap(turn, 'E', True)
        t = max(self.earliest(jobs), self.maps[116, 15], self.after['out']-tx)
        self.record(t, jobs)
        for j in range(16):
            self.repeat(116, t+j*n, f'distribute W:26, {j:#x}, W:27', n)
        self.repeat(turn, t+d, 'shift W:27, up, 0x0, E:26', 16*n)
        self.repeat(140, t+tx, 'pci_send E:26', 16*n)
        self.after['out'] = t+tx+16*n
        self.io('out', t+tx, 16*n, desc)

    def splat(self, src, dst):
        # Broadcast lane zero within each superlane, then turn to the
        # opposite stream row to reach SRAM again.
        n = src.size
        require(src.width == dst.width and n == dst.size, 'broadcast shape')
        delta = latency('distribute')+gap(122, 'W', False)-gap(116, 'W', True)
        for k in range(src.width):
            a, b = src.q+k, dst.q+k
            jobs = [(a, self.read_date(a, 'W', 116), False, src, 'W:28', 1),
                    (b, delta+latency('shift')+self.write_date(b, 'E', 122), True, dst, 'E:28', 1)]
            t = max(self.after[116], self.maps[116, 1], self.after[122]-delta, self.earliest(jobs))
            self.record(t, jobs)
            self.repeat(116, t, 'distribute W:28, 0x1, W:29', n)
            self.repeat(122, t+delta, 'shift W:29, up, 0x0, E:28', n)
            self.after[116], self.after[122] = t+n, t+n+delta
            self.turn_count += 2*n
        return dst
