# SPDX-License-Identifier: Apache-2.0
"""Streaming lowering of the selected dataflow. One image contains both entry lists."""
from collections import Counter
import hashlib
import json

import numpy as np

from ._tang_attention import attention
from ._tang_emit import Encoder, Store, W, link, matrix_bytes, planar, require, span, transfer, words
from ._tang_head import vocabulary
from ._tang_matrix import Engine
from ._tang_region import Region, Arena
from ._tang_vector import Vector


class Lower:
    def __init__(self, graph):
        self.g = graph
        self.ddr, self.enc = Store(), Encoder()
        self.mx = Engine(self.enc, graph.plan)
        self.arena = Arena(self.mx)
        self.stages = {}
        self.steps = []
        self.meta = []
        self.env = {}
        self.refs = graph.uses.copy()
        self.prefill_stop = 0
        self.constants = []
        self.layer = 0
        self.layout()
        self.spills = 0

    def layout(self):
        g = self.g
        self.matrix_base = {}
        self.cache = {}
        self.positions = {}
        self.weights = []

        def pack(ws):
            if ws not in self.matrix_base:
                block = b''.join(matrix_bytes(g.a[w]) for w in ws)
                start = self.ddr.push(block)
                self.matrix_base[ws] = start
                self.weights.append(dict(values=ws, base=start, words=len(block)//W,
                                         sha256=hashlib.sha256(block).hexdigest()))

        pack((g.table,))
        for t in g.tasks:
            if t.kind == 'attention':
                pack(t.data[:3])
            elif t.kind == 'matrix':
                pack(t.data)
        for t in g.tasks:
            if t.kind == 'position':
                data = g.a[t.data[0]][:g.context]
                position = np.arange(g.context, dtype='<f4')[:, None].repeat(W, axis=1)
                packed = planar(np.concatenate((data, position), axis=1))
                self.positions[t.result] = self.ddr.push(packed)
        self.kv_lo = len(self.ddr.raw)//W
        for t in g.tasks:
            if t.kind == 'attention':
                for output in t.data[-2:]:
                    self.cache[output] = self.ddr.push(bytes(2*g.context*256))
        self.kv_hi = len(self.ddr.raw)//W
        # Upper words are disjoint from SSA temporaries, paired matrix
        # inputs/results, text SRAM and the last two staging addresses.
        a, b, c, d = self.arena.quads

        def reserve(q, addr, width, v):
            chunk = planar(v)
            n = len(chunk)//W
            dest = span(q, addr, width, n//width)
            self.constants.append((dest, words(self.ddr.push(chunk), n)))
            return dest

        self.exchange = reserve(b, 220, 1, np.arange(W, dtype='u1') ^ 16)
        lane = np.arange(W) < 16
        maps = np.arange(16, dtype='u1')[:, None].repeat(W, axis=1)
        self.broadcast = reserve(a, 220, 1, maps)
        self.mask16 = reserve(c, 220, 2, np.where([lane, ~lane], 65535, 0).astype('<u2'))
        self.mask32 = reserve(c, 224, 4, np.where(lane, -1, 0).astype('<i4'))
        self.limit16 = reserve(a, 218, 2, np.full(W, 65535, '<u2'))
        self.limit32 = reserve(b, 218, 4, np.full(W, 65535, '<i4'))
        self.neg_inf = reserve(c, 218, 4, np.full(W, -np.inf, '<f4'))
        self.ordinal = reserve(a, 196, 4, np.arange(g.context, dtype='<f4'))
        self.causal = span(d, 196, 4, g.context//W)

    def publish(self, role, stage):
        name = role[:7]+str(len(self.steps))
        self.stages[name] = stage.finish()
        self.steps.append([name, self.layer])
        self.meta.append(dict(name=name, role=role, layer=self.layer, latest=stage.max_date,
                              iq_max=max(len(units) for units in self.stages[name]['images'].values()),
                              vectors=getattr(stage, 'vcount', 0), fetches=stage.fetched))

    def publish_dot(self, role, *args, **options):
        name = role[:7]+str(len(self.steps))
        self.publish(role, self.mx.schedule(name, *args, **options))

    def dot(self, role, addr, groups, cols):
        self.publish_dot(role, words(addr, groups*cols*64), groups, cols)

    def gather(self, r, task):
        if task.kind == 'token':
            base = self.matrix_base[(task.data[0],)]
            tok = self.arena.take(8, 2)
            r.emit('receive', tok, transfer(base, (8, 64), (2, 1), counter='token', row=(512, 2)))
            x = r.op('convert.f16.f32', tok)
            self.arena.free(tok)
            return x
        whole = self.arena.take(9, 4, [self.causal, self.ordinal])
        r.emit('receive', whole, transfer(self.positions[task.result], (36, 1),
                                          counter='position', row=(1152, 36)))
        r.op('cmp.le.f32', self.ordinal, whole.view(8, (1, 0)), dst=self.causal)
        self.arena.free(whole)
        result = whole.view(0, (8, 1))
        self.arena.live.add(result)
        return result

    def value(self, r, v):
        if v not in self.env:
            a = self.g.a[v]
            if a.size == 1:
                a = np.full(W, a.item(), '<f4')
            require(a.dtype == np.float32 and a.size % W == 0, 'unsupported vector literal')
            self.env[v] = r.load(a)
        return self.env[v]

    def scalar(self, r, t, following):
        if t.kind in ('token', 'position'):
            return self.gather(r, t)
        xs = [self.value(r, v) for v in t.args]
        if t.kind == 'mean':
            return r.mean(xs[0])
        if t.kind == 'convert':
            code = 'convert.'+self.g.dtype(t.args[0])+'.'+self.g.dtype(t.result)
            dest = None
            if following is not None and following.kind in ('matrix', 'attention', 'argmax') and \
                    following.args == (t.result,) and self.refs[t.result] == 1:
                dest = self.mx.x(xs[0].size)
            return r.op(code, xs[0], width=2 if self.g.dtype(t.result) == 'f16' else 4, dst=dest)
        if t.kind == 'view':
            return xs[0]
        return r.op(t.kind+'.f32', *xs)

    def lower(self):
        tasks = self.g.tasks
        r = Region(self, 'vector')
        n_attention = 0
        for i, task in enumerate(tasks):
            result = None
            if task.kind in ('matrix', 'attention', 'argmax'):
                hidden = self.env[task.args[0]]
                require(hidden.width == 2, 'non-f16 contraction source')
                # A matrix result shared along a DAG edge must survive the
                # next contraction. Preserve its live aliases before reusing Y.
                for v, old in list(self.env.items()):
                    if old.q == self.mx.o and old.width == 4 and self.env[v] == old:
                        saved = r.duplicate(old)
                        self.env.update({k: saved for k, val in self.env.items() if val == old})
                        self.spills += 1
                where = self.mx.x(hidden.size)
                if where != hidden:
                    r.duplicate(hidden, dst=where)
                r.flush()
                if task.kind == 'matrix':
                    spec = self.g.nodes[task.result]['tile']
                    require(spec['groups'] <= spec['group_limit'] and hidden.size == spec['cols'],
                            'unsupported intermediate matrix extent')
                    self.dot('dense', self.matrix_base[task.data], spec['groups'], spec['cols'])
                    result = self.mx.y(spec['groups'])
                elif task.kind == 'attention':
                    self.layer = n_attention
                    n_attention += 1
                    result = attention(self, task)
                else:
                    vocabulary(self, task)
            else:
                result = self.scalar(r, task, tasks[i+1] if i+1 < len(tasks) else None)
            if result is not None:
                require(self.g.vectors(task.result) == result.size, f'bad extent for {task.result}')
                self.env[task.result] = result
            for v in task.args:
                self.refs[v] -= 1
                if self.refs[v] == 0:
                    obj = self.env.pop(v)
                    if obj not in self.env.values():
                        self.arena.free(obj)
        r.flush()
        boot = Vector(self.enc, 'boot')
        for reg, desc in self.constants:
            boot.receive(reg, desc)
        for p in self.mx.tables:
            p.load(boot, self.ddr)
        self.stages['boot'] = boot.finish()
        require(0 < self.prefill_stop <= len(self.steps), 'no complete KV update')
        return dict(boot=['boot', 0], stages=self.stages,
                    prompt=self.steps[:self.prefill_stop], generate=self.steps if tasks[-1].kind == 'argmax' else [],
                    positions=self.g.context, kv_vectors=[self.kv_lo, self.kv_hi])

    def emit(self, dest, eos):
        program = self.lower()
        program['end_token'] = eos
        program['vocabulary'] = self.g.vocab
        image = link(program, self.ddr.raw, eos, dest)
        report = dict(version=1, target='tang138k', profile=self.g.plan['machine'],
                      source=self.g.plan['source'], policy='fp16-mxm32-fp32',
                      placement=self.mx.plan, image=image, stages=self.meta, weights=self.weights,
                      matrix_spills=self.spills, peak_temporary_words=self.arena.peak, cache=self.cache,
                      ports={self.g.nodes[k]['name']: self.g.plan['names'][self.g.plan['outputs'].index(v)]
                             for k, v in self.g.updates.items()}, matrices=self.mx.stats,
                      outputs=self.g.plan['names'], positions=self.g.context, vocabulary=self.g.vocab,
                      ops=dict(Counter(t.kind for t in self.g.tasks)), state_slice=self.g.fingerprint(),
                      prefill=len(program['prompt']), decode=len(program['generate']))
        (dest/'lowering.json').write_text(json.dumps(report, indent=2)+'\n')
        return report
