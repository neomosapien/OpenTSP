// The built website: the recorded run is current and shows what the playground shows, the links lead somewhere, the numbers are
// those of the repository, and the page works in a browser. Needs Playwright and Chromium. OPENTSP_SHOTS=DIR also writes screenshots.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createReadStream, existsSync, readFileSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { extname, join, normalize } from 'node:path';
import test, { after, before } from 'node:test';
import { root } from '../../opentsp-web/tests/harness.mjs';
import { flowing } from '../../opentsp-web/site/js/recording.js';
import { position } from '../../opentsp-web/site/js/chip.js';
import { file, reduce, simulate, text } from '../record.mjs';

const site = join(root, 'target/site');
const html = readFileSync(join(site, 'index.html'), 'utf8');
const read = path => readFileSync(join(root, path), 'utf8');
const REPOSITORY = 'https://github.com/neomosapien/OpenTSP';
const TYPES = { '.svg': 'image/svg+xml', '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.wasm': 'application/wasm' };

/** The anchor that GitHub gives a heading. */
const slug = heading => heading.trim().toLowerCase().replace(/[^\p{L}\p{N} _-]/gu, '').replaceAll(' ', '-');

let server;
let browser;
let base;

before(async () => {
  // under a path, as on a project page
  server = createServer((q, a) => {
    const url = new URL(q.url, 'http://x').pathname;
    const path = join(site, normalize(url.replace(/^\/project\//, '/')).replace(/\/$/, '/index.html'));
    if (!url.startsWith('/project/') || !existsSync(path) || !statSync(path).isFile()) return a.writeHead(404).end();
    a.writeHead(200, { 'content-type': TYPES[extname(path)] ?? 'application/octet-stream' });
    createReadStream(path).pipe(a);
  });
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  base = `http://127.0.0.1:${server.address().port}/project/`;
  browser = await createRequire(import.meta.url)('playwright').chromium.launch();
});

after(async () => {
  await browser?.close();
  server?.close();
});

/** The page in a new window; `troubles` collects errors, failed requests and requests to other hosts. */
async function open(options = {}, path = '') {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, ...options });
  const troubles = [];
  page.on('pageerror', e => troubles.push(e.message));
  page.on('console', m => m.type() === 'error' && troubles.push(m.text()));
  page.on('request', q => !/^(data|blob):/.test(q.url()) && !q.url().startsWith(base) && troubles.push(q.url()));
  page.on('response', a => a.status() >= 400 && troubles.push(`${a.status()} ${a.url()}`));
  await page.goto(base + path);
  if (!path) await page.waitForSelector('.controls:not([hidden])');
  return { page, troubles };
}

const cycle = page => page.locator('.cycle').textContent().then(t => Number(t.replace(/\D/g, '')));

test('the recorded run is current, and its values are where the playground shows them', () => {
  const simulated = simulate();
  const run = reduce(simulated);
  assert.ok(readFileSync(file, 'utf8') === text(run), 'run.json is not current: node opentsp-site/record.mjs');
  const n = run.registers;
  let seen = 0;
  for (let t = 0; t <= run.last; t++) {
    const shown = run.values.filter(([from, , , moves]) => from <= t && t <= from + moves);
    const mine = shown.map(([from, stream, at]) => `${stream} ${stream < 32 ? at + t - from : at - t + from}`);
    const theirs = flowing(simulated.recording.stream, n, t).map(v => `${v.row * 32 + v.stream} ${position(v.row, v.gap, n)}`);
    assert.deepEqual(mine.sort(), theirs.sort(), `cycle ${t}`);
    seen += mine.length;
  }
  assert.ok(seen > 10000, `${seen} values`);
  assert.equal(run.stages[0][0], 0);
  assert.equal(run.stages.length, 8);
});

function checkLinks(html, directory, minimumLinks) {
  const ids = [...html.matchAll(/ id="([^"]+)"/g)].map(m => m[1]);
  assert.equal(new Set(ids).size, ids.length);
  const links = [...html.matchAll(/ href="([^"]+)"/g)].map(m => m[1]);
  assert.ok(links.length > minimumLinks);
  const examples = JSON.parse(readFileSync(join(site, 'playground/examples/index.json'))).map(x => x.id);
  for (const link of links) {
    const [address, anchor] = link.split('#');
    if (link.startsWith(REPOSITORY)) {
      const path = address.slice(REPOSITORY.length).replace(/^\/(blob|tree)\/main\//, '/');
      if (path === '/issues') continue;
      const target = path ? path.slice(1) : 'README.md';
      assert.ok(existsSync(join(root, target)), link);
      if (anchor) assert.ok([...read(target).matchAll(/^#+ (.+)$/gm)].some(m => slug(m[1]) === anchor), link);
    } else if (link.startsWith('https://')) {
      assert.match(link, /^https:\/\/doi\.org\//);
      assert.ok(read('README.md').includes(link) || read('opentsp-arch-spec/README.md').includes(link), link);
    } else {
      const path = join(site, directory, address || 'index.html');
      assert.ok(existsSync(path.endsWith('/') ? join(path, 'index.html') : path), link);
      if (address === 'playground/' && anchor) assert.ok(examples.includes(anchor.replace('example=', '')), link);
      if (!address) assert.ok(ids.includes(anchor), link);
      if (address === '../' && anchor) assert.ok(readFileSync(join(site, 'index.html'), 'utf8').includes(`id="${anchor}"`), link);
    }
  }
}

test('every link leads to a file, a heading or a part of the page', () => {
  checkLinks(html, '.', 50);
  checkLinks(story, 'ai-native', 20);
});

test('the numbers are those of the repository', () => {
  const shown = id => html.match(new RegExp(`id="${id}">([^<]+)<`))[1];
  const encoding = JSON.parse(read('opentsp-arch-spec/isa-db/generated/encoding.json'));
  assert.equal(shown('n-instructions'), String(encoding.instructions.length));
  const vectors = ['ref', 'mini'].map(p => Number(read('opentsp-arch-spec/docs/bring-up.md').match(new RegExp(`^\\| \`${p}\` \\|.* (\\d+) \\|$`, 'm'))[1]));
  assert.equal(shown('n-vectors'), (vectors[0] + vectors[1]).toLocaleString('en-US'));
  assert.equal(shown('n-queues'), String(simulate().recording.machine.queues.length));
  assert.ok(read('README.md').includes(shown('n-cycles')));
  assert.ok(read('README.md').includes(`| Software ISS, measured | ${shown('n-speed')} |`));
});

test('the program on the page is the example of the playground', () => {
  const plain = s => s.replace(/<[^>]+>/g, '').replace(/;.*$/gm, '').replace(/\s+/g, ' ').trim();
  const page = plain(html.match(/<pre class="code"[^>]*>([\s\S]*?)<\/pre>/)[1]);
  const example = plain(read('opentsp-web/examples/add.ots'));
  assert.equal(page, example.slice(example.indexOf('bundle')));
});

test('the chip plays, pauses and goes to a stage', async () => {
  const { page, troubles } = await open();
  const first = await cycle(page);
  await page.waitForFunction(first => Number(document.querySelector('.cycle').textContent.replace(/\D/g, '')) > first + 3, first);
  await page.getByRole('button', { name: 'Pause' }).click();
  await page.getByRole('button', { name: 'Go to Softmax' }).click();
  assert.equal(await cycle(page), 590);
  assert.equal(await page.locator('.stage').textContent(), 'Softmax');
  await page.waitForTimeout(300);
  assert.equal(await cycle(page), 590, 'it stands still');
  // the 44 values of this cycle all move west
  const lit = await page.evaluate(() => {
    const canvas = document.querySelector('canvas');
    const dots = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data;
    let n = 0;
    for (let i = 0; i < dots.length; i += 4) if (dots[i] === 0xdf && dots[i + 1] === 0xe7 && dots[i + 2] === 0xfb) n++;
    return n;
  });
  assert.ok(lit > 44 * 20, `${lit} pixels of values`);
  await page.getByRole('button', { name: 'Play' }).click();
  await page.waitForFunction(() => document.querySelector('.cycle').textContent !== 'cycle 590');
  assert.deepEqual(troubles, []);
  await page.close();
});

test('a reader who asks for less motion gets a chip that stands still', async () => {
  const { page } = await open({ reducedMotion: 'reduce' });
  const first = await cycle(page);
  await page.waitForTimeout(300);
  assert.equal(await cycle(page), first);
  assert.ok(await page.getByRole('button', { name: 'Play' }).isVisible());
  await page.close();
});

test('the page fits screens of every width', async () => {
  for (const width of [1920, 1440, 1024, 900, 760, 390, 320]) {
    const { page, troubles } = await open({ viewport: { width, height: 900 }, reducedMotion: 'reduce' });
    await page.evaluate(() => document.fonts.ready);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width);
    const cut = await page.evaluate(() =>
      [...document.querySelectorAll('h1, h2, h3, p, li, a, dt, dd, td, th')].filter(e => e.scrollWidth > e.clientWidth + 1 && getComputedStyle(e).display !== 'inline').map(e => e.textContent.trim().slice(0, 50)),
    );
    assert.deepEqual(cut, [], `cut off at ${width}`);
    assert.ok(await page.evaluate(() => [...document.fonts].every(f => f.status === 'loaded')));
    assert.deepEqual(troubles, []);
    if (process.env.OPENTSP_SHOTS) await page.screenshot({ path: join(process.env.OPENTSP_SHOTS, `site-${width}.png`), fullPage: true });
    await page.close();
  }
});

test('the links to the playground open it', async () => {
  const { page, troubles } = await open();
  await page.getByRole('link', { name: 'Run it in the browser playground' }).click();
  await page.waitForFunction(() => /VXM\[0\]: add\.i8/.test(document.body.textContent) || /VXM\[0\]: add\.i8/.test(document.querySelector('textarea')?.value ?? ''));
  assert.match(page.url(), /\/project\/playground\/(index\.html)?#example=add$/);
  assert.deepEqual(troubles, []);
  await page.close();
});

const story = readFileSync(join(site, 'ai-native/index.html'), 'utf8');
const record = JSON.parse(read('docs/tang138k-run.json'));

test('the case study reports the recorded clock differences and target files', () => {
  assert.equal(readFileSync(join(site, 'ai-native/run.json'), 'utf8'), read('docs/tang138k-run.json'));
  const { hardware, compiler, example, measurements: m } = record;
  const digest = file => createHash('sha256').update(readFileSync(join(root, file))).digest('hex');
  assert.equal(digest('opentsp-fpga/config/tang138k.json'), compiler.profile_sha256);
  assert.equal(digest('opentsp-arch-spec/config/tang138k.json'), compiler.profile_sha256);
  assert.equal(digest('opentsp-compiler/compiler/machines/tang138k.json'), compiler.machine_sha256);
  assert.equal(compiler.image_sha256, record.paired_runs.final.image);
  assert.equal(example.architectural_cycles, example.boot_cycles +
    (example.input_ids.length - 1) * m.prefill_cycles + example.output_ids.length * m.decode_cycles);
  const clocks = (pairs, extra) => pairs.reduce((sum, [a, b]) => sum + Math.abs(a - b), 0) / pairs.length / extra;
  const prefill = clocks(m.prefill_clocks_1_2_inputs, 1);
  const decode = clocks(m.decode_clocks_1_36_outputs, 35);
  const head = clocks(m.head_clocks_1_9_repeats, 8);
  const guide = read('docs/fpga-prototype.md');
  for (const [id, expected, actual] of [
    ['pre-rate', hardware.fpga_hz / prefill, m.prefill_tokens_s],
    ['dec-rate', hardware.fpga_hz / decode, m.decode_tokens_s],
    ['lm-ms', 1000 * head / hardware.fpga_hz, m.head_ms],
  ]) {
    assert.ok(Math.abs(expected - actual) < 1e-9);
    assert.ok(story.includes(`id="${id}">${expected.toFixed(3)}<`), id);
    assert.ok(guide.includes(expected.toFixed(3)), id);
  }
  assert.ok(html.includes(m.decode_tokens_s.toFixed(3)));
  assert.ok(story.includes((100 * head / decode).toFixed(1) + '%'));
  assert.ok(story.includes((example.fpga_clocks / hardware.fpga_hz).toFixed(3) + ' seconds'));
  for (const type of ['Setup', 'Hold']) assert.ok(story.includes(hardware.minimum_slack_ns[type].toFixed(3) + ' ns'));
  assert.ok(story.includes(`All ${hardware.pnr_used_available.BSRAM[0]} block RAMs`));
});

test('the FPGA replay shows precisely the recorded IDs and text, including pauses and rewinds', async () => {
  const { page, troubles } = await open({ reducedMotion: 'reduce' });
  const { prompt, pieces, output_ids: ids } = record.example;
  await page.locator('.case-link a').click();
  assert.equal(page.url(), base + 'ai-native/');
  const slider = page.getByRole('slider');
  await slider.waitFor();
  assert.equal(await page.locator('#prompt').textContent(), prompt);
  assert.equal(await slider.inputValue(), String(ids.length));
  await page.getByRole('button', { name: 'Replay' }).click();
  await page.waitForFunction(() => document.querySelector('#position').valueAsNumber > 0);
  await page.getByRole('button', { name: 'Pause' }).click();
  const paused = await slider.inputValue();
  await page.waitForTimeout(650);
  assert.equal(await slider.inputValue(), paused);
  await slider.press('Home');
  for (let i = 0; i <= ids.length; i++) {
    if (i) await slider.press('ArrowRight');
    assert.equal(await page.locator('#counter').textContent(), `${i} / ${ids.length}`);
    assert.equal(await page.locator('#continuation').textContent(), pieces.slice(0, i).join(''));
    assert.equal(await page.locator('#ids').textContent(), i ? ids.slice(0, i).join(' ') : '—');
  }
  await slider.press('ArrowLeft');
  await page.getByRole('button', { name: 'Play', exact: true }).click();
  await page.getByRole('button', { name: 'Replay' }).waitFor();
  assert.equal(await slider.inputValue(), String(ids.length));
  await page.getByRole('link', { name: 'Status' }).first().click();
  assert.equal(page.url(), base + '#status');
  assert.deepEqual(troubles, []);
  await page.close();
});

test('the complete run is readable without scripts', async () => {
  const { page, troubles } = await open({ javaScriptEnabled: false }, 'ai-native/');
  assert.equal(await page.locator('#continuation').textContent(), record.example.pieces.join(''));
  assert.equal(await page.locator('#ids').textContent(), record.example.output_ids.join(' '));
  assert.equal(await page.locator('.transport').isVisible(), false);
  assert.deepEqual(troubles, []);
  await page.close();
});

test('the FPGA case study, program and controls fit each screen without external requests', async () => {
  for (const width of [1920, 1440, 1024, 900, 760, 390, 320]) {
    const { page, troubles } = await open({ viewport: { width, height: 900 }, reducedMotion: 'reduce' }, 'ai-native/');
    await page.getByRole('slider').waitFor();
    await page.evaluate(() => document.fonts.ready);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width);
    const cut = await page.evaluate(() =>
      [...document.querySelectorAll('h1, h2, h3, p, li, a, dt, dd, pre, button, .transport, .events-grid div')]
        .filter(e => e.scrollWidth > e.clientWidth + 1 && getComputedStyle(e).display !== 'inline').map(e => e.textContent.trim().slice(0, 50)),
    );
    assert.deepEqual(cut, [], `cut off at ${width}`);
    assert.ok(await page.evaluate(() => [...document.fonts].every(f => f.status === 'loaded')));
    if (process.env.OPENTSP_SHOTS) await page.screenshot({ path: join(process.env.OPENTSP_SHOTS, `story-${width}.png`), fullPage: true });
    const y = () => page.locator('#position').evaluate(e => e.getBoundingClientRect().top + window.scrollY);
    const end = await y();
    await page.locator('#position').press('Home');
    assert.equal(await y(), end, `slider moves at ${width}`);
    assert.deepEqual(troubles, []);
    await page.close();
  }
});
