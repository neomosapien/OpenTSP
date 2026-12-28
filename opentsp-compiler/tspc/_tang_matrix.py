# SPDX-License-Identifier: Apache-2.0
"""Lower streaming matrix tiles to legal AGT, IWS, ABC, ACC and text refills."""
import math
import struct

from ._tang_emit import Stage, RX, gap, latency, require, span, target, words


def streams(pattern):
    """Cover a periodic ingress colouring with the available RX Repeat queues."""
    for row in 'EW':
        left = {i for i, ch in enumerate(pattern) if ch == row}
        for q in RX[row]:
            if not left:
                break
            for period in (1, 2, 4):
                if period > len(pattern):
                    continue
                cover = next((i for i in range(period)
                              if set(range(i, len(pattern), period)) <= left), None)
                if cover is not None:
                    yield q, row, cover, period
                    left -= set(range(cover, len(pattern), period))
                    break
        require(not left, "not enough ingress queues")


class Pages:
    """A periodic instruction stream only pays storage for distinct page strings."""
    def __init__(self, q):
        self.q = q
        self.words = bytearray()
        self.tables = {}

    def save(self, table):
        if table not in self.tables:
            self.tables[table] = len(self.words)//target().vlanes
            self.words.extend(table)
        require(len(self.words) <= target().words*target().vlanes, f"refill table q{self.q} overflow")
        return self.tables[table]

    def deliver(self, stage, channel, dates, bodies, repeat, row='W'):
        m = target()
        require(len(dates) == len(bodies) and dates, "invalid fetch list")
        gap_cycles = gap(channel, row, False)-gap(self.q, row, True)
        require(gap_cycles > 0, 'upstream instruction feed')
        base = dates[0]-gap_cycles-latency('read')
        period = dates[1]-dates[0] if len(dates) > 1 else 0
        require(all(t == dates[0]+period*i for i, t in enumerate(dates)), "irregular fetch dates")
        # The final page normally contains no further fetch. Exclude it from
        # periodic compression, then pack any remaining short tail together.
        n = len(bodies)
        cycles = (n-1)//repeat if repeat else 0
        depth = cycles*repeat
        if cycles:
            require(bodies[:depth] == bodies[:repeat]*cycles, "non-periodic page stream")
        for i, count, times in ((0, repeat, cycles), (depth, n-depth, 1)):
            if not times or not count:
                continue
            address = self.save(b''.join(bodies[i:i+count]))
            levels = [(2, 1, 0)]
            if count > 1:
                levels += [(count, 2, period-2)]
            if times > 1:
                levels += [(times, 0, 0 if count > 1 else period-2)]
            stage.mem(self.q, base+i*period, False, address, f'{row}:18', levels)
        stage.fetched[channel] = len(dates)

    def load(self, vec, store):
        if self.words:
            n = len(self.words)//target().vlanes
            vec.receive(span(self.q, 0, 1, n), words(store.intern(bytes(self.words)), n))


class Engine:
    def __init__(self, enc, plan):
        self.enc = enc
        self.plan = plan['stream']
        self.optimized = plan['optimized']
        self.i = self.plan['w']
        self.o = self.plan['e']
        self.tables = [Pages(self.i+j) for j in (2, 3)]
        self.stats = {}

    def x(self, count):
        return span(self.i, 0, 2, count)

    def y(self, count):
        return span(self.o, 0, 4, count)

    def schedule(self, name, source, groups, cols, pair=False, transpose=False):
        s = Stage(self.enc, name)
        p = self.plan
        data = target()
        burst = p['spacing']
        block = burst*(data.f16_rows//8)
        blocks = groups*cols
        count = blocks*(block//burst)
        require(count <= 65535 and groups*(1+int(pair)) <= data.words, "split matrix tile")
        # Each of the sixteen staging slices runs two different AGTs. Ring
        # depth is chosen from live distance rather than a fixed map.
        offset = 2
        s.io('in', offset, count*burst, source)
        pattern = p['row']
        for q, row, start, step in streams(pattern):
            s.repeat(q, offset+start, f'pci_receive {row}:24', count*burst//step, step)
        first = p['first'] + offset
        for j, (q, distance) in enumerate(zip(p['slice'], p['age'])):
            row = pattern[j % len(pattern)]
            store = offset+j+latency('receive')+gap(q, row, False)-data.layout['c2c_rx_gap']
            load = first-latency('read')-(gap(104, 'W', False)-gap(q, 'W', True))
            require(load-store == distance, 'invalid stage dependency')
            ring = 1+distance//burst
            require(count % ring == 0, 'partial staging ring')
            levels = ([(count, 0, burst-1)] if ring == 1
                      else [(ring, 1, burst-1), (count//ring, 0, 0)])
            # Addresses 254 and 255 are private to the matrix scheduler.
            s.mem(q, store, True, data.words-2, f'{row}:24', levels)
            s.mem(q, load, False, data.words-2, f'W:{j}', levels)
        s.repeat(104, first, 'iw.f16 W:0', count, burst)
        abc = first+block-burst+latency('iw')
        acc = abc+latency('abc')
        require(abc+pair < first+block, 'a later IWS destroys a live matrix')
        # The two products of a head pair are dispatched on adjacent
        # dates. Activation layout follows the innermost mapped axis.
        if pair:
            xwalk = [(2, 1, 0)]
            if transpose:
                xwalk += [(blocks, 2, block-2)]
            else:
                repeat = groups//(data.vlanes//4)
                require(repeat > 1 and groups % repeat == 0 and cols == 1, "score shape")
                xwalk += [(repeat, 0, block-2), (groups//repeat, 2, 0)]
        else:
            xwalk = [(cols, 1, block-1), (groups, 0, 0)]
        for k in range(2):
            q = self.i+k
            s.mem(q, abc-latency('read')-gap(105, 'W', False)+gap(q, 'W', True),
                  False, 0, f'W:{16+k}', xwalk)
        second = block//2
        for ix, (q, base) in enumerate(((105, abc), (106, acc))):
            def events(j):
                t = base+j*block
                if q == 105:
                    block_ops = [(t, 'abc.f16 W:16')]
                    if pair:
                        block_ops.append((t+1, 'abc.f16 W:16'))
                    return block_ops
                mode = 'accumulate' if j % cols else 'replace'
                return [(t+z*second, f'acc.f32 E:0, {mode}, {z}') for z in range(1+pair)]
            self.page(s, q, blocks, cols, pair, block, events, self.tables[ix])
        store = acc+(cols-1)*block+latency('acc')
        if pair:
            stride = [(2, 1, second-1), (groups, 2, cols*block-2*second)]
        else:
            stride = [(groups, 1, cols*block-1)]
        for k in range(4):
            q = self.o+k
            t = store+gap(q, 'E', False)-gap(106, 'E', True)
            s.mem(q, t, True, 0, f'E:{k}', stride)
        self.stats[name] = dict(blocks=blocks, products=blocks*(1+pair), groups=groups, cols=cols,
                                words=blocks*block, iws=count, first_iws=first, abc=abc, acc=acc,
                                fetches=s.fetched, store=store)
        return s

    def page(self, stage, q, blocks, cols, pair, stride, events, pool):
        m = target()
        per = 4 if pair else 2
        if blocks*per <= m.iq_units:
            for i in range(blocks):
                for t, op in events(i):
                    stage.at(q, t, op)
            return
        # Seek the largest self-refilling chunk aligned with the
        # contraction. It need not divide the output row count.
        width = (m.fetch_block-2)//per
        if not self.optimized or cols > 8:
            width = 1 << (width.bit_length()-1)
        fetched = blocks//width-1
        prefix = blocks-width*fetched
        phase = 4
        require(stride-phase > m.fetch_latency+1+math.ceil(m.fetch_block/m.fetch_rate),
                'fetch latency cannot be hidden')
        dates, pages = [], []
        prev = -1
        for i in range(fetched+1):
            start = 0 if not i else prefix+(i-1)*width
            end = prefix+i*width
            body = [issue for b in range(start, end) for issue in events(b)]
            if i != fetched:
                date = events(end-1)[0][0]+phase
                dates.append(date)
                body.append((date, 'ifetch W:18'))
            data, prev = self.enc.encode(q, sorted(body), prev)
            if i == 0:
                stage.paged[q] = data
            else:
                require(len(data) <= m.fetch_block, 'code page overfull')
                words = data + [0xffffffff]*(m.fetch_block-len(data))
                pages.append(struct.pack(f'<{len(words)}I', *words))
        cycle = 1 if q == 105 else cols//math.gcd(width, cols)
        pool.deliver(stage, q, dates, pages, cycle)
