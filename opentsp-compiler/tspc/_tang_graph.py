# SPDX-License-Identifier: Apache-2.0
"""Dataflow selection for the static recurrent, one-row streaming ABI.

Infer recurrence from SSA edges. Never depend on ONNX tensor names, layer
numbers, the number of transformer blocks, or an instruction template file.
"""
from collections import Counter
from dataclasses import dataclass
import hashlib
import json
import math

import numpy as np
import onnx

from ._tang_emit import require, MACHINE_SHA


@dataclass(frozen=True)
class Task:
    kind: str
    result: int
    args: tuple
    data: tuple = ()


def read_ir(plan_path, literal_path):
    plan = json.loads(plan_path.read_bytes())
    require(plan['version'] == 1 and plan['machine'] == MACHINE_SHA, 'unsupported streaming plan')
    arrays = {}
    offset = 0
    with literal_path.open('rb') as weights:
        for i, item in enumerate(plan['nodes'], len(plan['inputs'])):
            if item['kind'] == 'literal':
                require(item['offset'] == offset and item['args'] == [], 'invalid literal offset')
                data = weights.read(item['size'])
                proto = onnx.TensorProto.FromString(data)
                require(not proto.external_data and len(data) == item['size'], 'incomplete literal')
                a = onnx.numpy_helper.to_array(proto)
                require(list(a.shape) == item['shape'] and item['dtype'] == {
                    'float32': 'f32', 'float16': 'f16', 'int32': 'i32', 'int64': 'i64'
                }.get(a.dtype.name), 'literal type mismatch')
                arrays[i] = a
                offset += len(data)
            require(all(0 <= k < i for k in item['args']), 'forward operand')
        require(not weights.read(1), 'unbound literal bytes')
    return plan, arrays


class Graph:
    def __init__(self, plan, arrays):
        self.plan = plan
        self.nodes = plan['inputs'] + plan['nodes']
        self.a = arrays
        self.inputs = len(plan['inputs'])
        self.tasks = []
        self.taken = set()
        self.updates = {}
        self.done = set()
        self.attention = {}
        self.slot = self.token = None
        self.table = None
        self.context = None

    def kind(self, i):
        return self.nodes[i].get('op', self.nodes[i].get('kind', 'argument'))

    def dims(self, v):
        return tuple(self.nodes[v]['shape'])

    def dtype(self, v):
        return self.nodes[v]['dtype']

    def match(self, v, op, count, attrs=None):
        node = self.nodes[v]
        require(self.kind(v) == op and len(node.get('args', ())) == count,
                f'SSA {v} expected {op}/{count}, got {self.kind(v)}')
        require(node['attrs'] == (attrs or {}), f'SSA {v} {op} parameters {node["attrs"]}')
        self.taken.add(v)
        return node['args']

    def cast(self, v, dst):
        ident = {'f32': 1, 'f16': 10, 'i32': 6}[dst]
        require(self.dtype(v) == dst, f'cast {v} dtype')
        return self.match(v, 'cast', 1, dict(to=ident))[0]

    def reshape(self, v, shape):
        x, dims = self.match(v, 'linear', 2, dict(allowzero=0))
        require(self.dims(v) == shape and tuple(self.a[dims]) == shape, f'unexpected reshape {v}')
        return x

    def axis(self, v, operation):
        x, axis = self.match(v, operation, 2, dict(keepdims=1, noop_with_empty_axes=0))
        require(self.a[axis].shape == (1,) and int(self.a[axis][0]) in (-1, len(self.dims(x))-1),
                f'unsupported fold axis {v}')
        return x

    def reciprocal(self, v):
        one, root = self.match(v, 'div', 2)
        require(one in self.a and self.a[one].shape == () and float(self.a[one]) == 1, 'expected 1/sqrt')
        return self.match(root, 'sqrt', 1)[0]

    def product(self, v):
        x, w = self.match(v, 'affine_product', 2, dict(alpha=1, beta=1, transA=0, transB=1))
        require(w in self.a and self.dtype(w) == self.dtype(v) == 'f32' and
                self.dims(v) == (1, self.dims(w)[0]) and self.dims(x) == (1, self.dims(w)[1]),
                f'unsupported contraction {v}')
        narrow = self.cast(x, 'f32')
        require(self.dtype(narrow) == 'f16', f'activation {v} is not exactly representable in FP16')
        return narrow, w

    def position(self, condition, comparison, length):
        ix, slot = self.match(condition, comparison, 2)
        require(ix in self.a and np.array_equal(self.a[ix], np.arange(length)), 'non-canonical position axis')
        require(slot < self.inputs and self.dtype(slot) == 'i32' and self.dims(slot) == (1,), 'position port')
        require(self.slot in (None, slot) and self.context in (None, length), 'incompatible position axes')
        self.slot, self.context = slot, length

    def recurrence(self, v, length):
        mask, row, old = self.match(v, 'select', 3)
        require(old < self.inputs and self.dims(v) == self.dims(old) == (16, length, 16)
                and self.dtype(old) == self.dtype(v) == 'f16', 'invalid state slot geometry')
        require(old not in self.updates and v in self.plan['outputs'], 'state is aliased or not returned')
        self.updates[old] = v
        self.position(self.reshape(mask, (1, length, 1)), 'eq', length)
        return row

    def fuse_attention(self, v):
        """Recognize a pair of batched contractions linked by stable softmax.

        The ABI stores K in row-major tiles and V in transposed tiles. Derive
        which recurrence feeds which layout from the transpose edge.
        """
        probs, value = self.match(v, 'batch_product', 2)
        require(self.dims(v) == (16, 1, 16), 'requires 16 heads of width 16')
        window = self.dims(probs)[-1]
        require(window in (64, 128, 256) and self.dims(probs) == (16, 1, window),
                'unsupported attention window')
        p = self.cast(self.cast(probs, 'f32'), 'f16')
        ex, scale = self.match(p, 'mul', 2)
        left, right = self.match(scale, 'mul', 2)
        require(left == right and self.axis(self.reciprocal(left), 'sum') == ex, 'attention denominator')
        delta, = self.match(ex, 'exp', 1)
        masked, top = self.match(delta, 'sub', 2)
        require(self.axis(top, 'maximum') == masked, 'softmax maximum')
        mask, scores, inf = self.match(masked, 'select', 3)
        require(inf in self.a and self.a[inf].shape == () and np.isneginf(self.a[inf]), 'invalid score padding')
        self.position(self.reshape(mask, (1, 1, window)), 'le', window)
        query, kt = self.match(scores, 'batch_product', 2)
        key, = self.match(kt, 'permute', 1, dict(perm=[0, 2, 1]))
        k, value = self.cast(key, 'f32'), self.cast(value, 'f32')
        rows = (self.cast(query, 'f32'), self.recurrence(k, window), self.recurrence(value, window))
        projections = [self.reshape(self.cast(arg, 'f16'), (16, 1, 16)) for arg in rows]
        sources, weights = zip(*(self.product(proj) for proj in projections))
        require(len(set(sources)) == 1 and all(self.dims(w) == (256, 256) for w in weights),
                'Q/K/V inputs are not shared')
        self.attention[v] = (sources[0], weights, k, value)

    def gather(self, i):
        weight, idx = self.match(i, 'take', 2, {'axis': 0})
        require(weight in self.a and idx < self.inputs and self.dims(idx) == (1,)
                and self.dtype(idx) == 'i32' and self.dims(i) == (1, 256), 'invalid gather')
        require(self.dtype(weight) == self.dtype(i) == 'f32', 'expected float embedding table')
        if idx == self.slot:
            require(self.dims(weight)[0] >= self.context, 'position table too short')
            op = 'position'
        else:
            require(weight == self.table and self.token in (None, idx), 'untied token lookup')
            self.token = idx
            op = 'token'
        return Task(op, i, (), (weight,))

    def visit(self, i):
        if i in self.done or i in self.a:
            return
        op = self.kind(i)
        if i in self.attention:
            x, ws, k, v = self.attention[i]
            task = Task('attention', i, (x,), (*ws, k, v))
        elif op == 'affine_product':
            x, w = self.product(i)
            require(self.dims(w)[0] % 32 == 0, 'intermediate projection has a partial output tile')
            task = Task('matrix', i, (x,), (w,))
        elif op == 'take':
            task = self.gather(i)
        elif op == 'mean':
            a = self.axis(i, 'mean')
            require(self.dims(a) == (1, 256), 'expected a full normalized row')
            task = Task('mean', i, (a,))
        elif op == 'div':
            task = Task('rsqrt', i, (self.reciprocal(i),))
        elif op == 'cast':
            src = self.cast(i, self.dtype(i))
            require({self.dtype(i), self.dtype(src)} == {'f16', 'f32'}, 'unsupported vector conversion')
            task = Task('convert', i, (src,))
        elif op == 'linear':
            src = self.reshape(i, (1, 256))
            require(src in self.attention, 'unsupported view')
            task = Task('view', i, (src,))
        elif op in ('add', 'sub', 'mul', 'tanh', 'abs', 'neg', 'exp', 'max', 'min'):
            args = tuple(self.match(i, op, 1 if op in ('tanh', 'abs', 'neg', 'exp') else 2))
            require(self.dtype(i) == 'f32' and len(self.dims(i)) == 2 and self.dims(i)[0] == 1 and
                    all(self.dtype(v) == 'f32' and self.dims(v) in
                        ((), (1,), (1, 1), self.dims(i), self.dims(i)[1:]) for v in args),
                    f'incompatible vector shape for {op}')
            task = Task(op, i, args)
        else:
            raise ValueError(f'unsupported live primitive {op} at {i}')
        for v in task.args:
            self.visit(v)
        self.tasks.append(task)
        self.done.add(i)

    def select(self):
        names = [n['name'] for n in self.plan['inputs']]
        require(len(names) == len(set(names)) and len(self.plan['names']) == len(set(self.plan['names'])),
                'duplicate state port')
        for v, node in enumerate(self.nodes):
            if self.kind(v) == 'batch_product' and self.kind(node['args'][1]) != 'permute':
                self.fuse_attention(v)
        require(self.attention and len(self.updates) == self.inputs-2, 'incomplete state mapping')
        outputs = self.plan['outputs']
        require(len(set(outputs)) == len(outputs) and len(outputs) in (self.inputs-2, self.inputs-1),
                'unexpected graph results')
        extra = [v for v in outputs if v not in self.updates.values()]
        require(len(extra) <= 1, 'unmapped output')
        if extra:
            choice = self.cast(extra[0], 'i32')
            logits, = self.match(choice, 'arg_max', 1, dict(axis=1, keepdims=0, select_last_index=0))
            hidden, self.table = self.product(logits)
            self.visit(hidden)
            self.tasks.append(Task('argmax', extra[0], (hidden,), (self.table, logits)))
        else:
            # A KV-only source produces the prefill sequence of device steps.
            token_tables = [node['args'][0] for node in self.nodes if node.get('op') == 'take'
                            and node['args'][1] != self.slot]
            require(len(token_tables) == 1, 'token table')
            self.table = token_tables[0]
            for v in self.attention:
                self.visit(v)
        require(self.token is not None and self.slot != self.token and
                self.token not in self.updates and self.slot not in self.updates, 'unbound data ports')
        require(len(self.attention) == sum(t.kind == 'attention' for t in self.tasks),
                'unreachable KV effects')
        require(all(self.kind(i) in ('argument', 'literal') or i in self.taken
                    for i in range(len(self.nodes))) or not extra, 'unused primitive outside live computation')
        self.vocab = self.a[self.table].shape[0]
        require(len(self.attention) <= 64, 'sequencer layer counter would wrap')
        require(32 <= self.vocab <= 65535, 'unsupported vocabulary')
        self.uses = Counter(i for t in self.tasks for i in t.args)
        return self

    def fingerprint(self):
        """Live dependencies of the prefill slice, independent of SSA renumbering."""
        hashes = {}
        for i, val in self.a.items():
            hashes[i] = hashlib.sha256(str((val.dtype, val.shape)).encode()+val.tobytes()).hexdigest()
        for i in range(self.inputs):
            hashes[i] = self.nodes[i]['name']
        cuts = []
        for t in self.tasks:
            if t.kind == 'argmax':
                break
            keys = t.data[:-2] if t.kind == 'attention' else t.data
            raw = (t.kind, self.dims(t.result), self.dtype(t.result), tuple(hashes[j] for j in t.args+keys))
            hashes[t.result] = hashlib.sha256(repr(raw).encode()).hexdigest()
            if t.kind == 'attention':
                states = [self.nodes[next(k for k, y in self.updates.items() if y == v)]['name']
                          for v in t.data[-2:]]
                cuts.append((hashes[t.result], states))
        return hashlib.sha256(repr((self.context, cuts)).encode()).hexdigest()

    def vectors(self, v):
        size = math.prod(self.dims(v))
        require(size == 1 or size % 32 == 0, f"partial vector {v}")
        return max(1, size//32)
