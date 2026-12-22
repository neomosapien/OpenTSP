// The WebAssembly simulator against the native one: on every program case, the same standard output byte for byte.
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Module, cases, config, execute, root } from './harness.mjs';

const native = join(process.env.CARGO_TARGET_DIR ?? join(root, 'target'), 'release/tsp-iss');
assert(existsSync(native), `${native} is not built: cargo build --release -p tsp-iss`);

const budget = c => c.json.budget?.cycles ?? 1 << 20;

/** The case as the page runs it. */
function browser(m, c) {
  const { summary } = m.call('open', { kind: 'case' }, [c.bytes, c.source]);
  assert(summary.ok, summary.error?.message);
  const builtin = ['ref', 'mini'].includes(c.json.profile);
  const request = { source: summary.source, data: summary.data, max_cycles: budget(c), trace: true };
  if (!builtin) request.config = readFileSync(config(c.json.profile), 'utf8');
  return m.call('run', request);
}

const command = (c, input) => execute(native, [config(c.json.profile), '--trace', '--lint', '--max-cycles', String(budget(c))], input);

test('every program case gives the native output', async () => {
  const all = cases();
  const wrong = [];
  let compared = 0;
  // one module at a time computes; the native runs overlap
  const m = new Module();
  const running = new Set();
  for (const c of all) {
    const name = c.path.slice(root.length + 1);
    const r = browser(m, c);
    if (c.json.expect.asm_error) {
      if (r.summary.error?.code !== c.json.expect.asm_error) wrong.push(`${name}: refused with ${r.summary.error?.code}`);
      continue;
    }
    if (!r.summary.ok || r.summary.error) {
      wrong.push(`${name}: ${JSON.stringify(r.summary.error)}`);
      continue;
    }
    if (Object.keys(c.json.expect.words).length && r.summary.expectations_met !== true) wrong.push(`${name}: a golden word differs`);
    const one = command(c, r.input).then(n => {
      running.delete(one);
      compared++;
      if (n.code !== 0) wrong.push(`${name}: the native simulator exits ${n.code}: ${n.err}`);
      else if (!n.out.equals(r.output)) wrong.push(`${name}: ${n.out.length} bytes native, ${r.output.length} in WebAssembly`);
    });
    running.add(one);
    if (running.size >= availableParallelism()) await Promise.race(running);
  }
  await Promise.all(running);
  assert.deepEqual(wrong, []);
  assert(compared >= 195, `only ${compared} cases compared`);
});

test('the comparison notices one changed input byte', async () => {
  const c = cases().find(x => x.path.endsWith('basic/vec_add.mini.case.json'));
  const r = browser(new Module(), c);
  const changed = String(r.input).replace(/^(S 4 10 )([0-9a-f]+)/m, (_, a, b) => a + (parseInt(b, 16) ^ 1).toString(16));
  assert.notEqual(changed, String(r.input));
  const n = await command(c, changed);
  assert.equal(n.code, 0);
  assert(!n.out.equals(r.output));
});
