// The built website: the recorded run is current and shows what the playground shows, the links lead somewhere, the numbers are
// those of the repository, and the page works in a browser. Needs Playwright and Chromium. OPENTSP_SHOTS=DIR also writes screenshots.
import assert from 'node:assert/strict';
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
const REPOSITORY = 'https://github.com/neomosapiens/OpenTSP';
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
async function open(options = {}) {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, ...options });
  const troubles = [];
  page.on('pageerror', e => troubles.push(e.message));
  page.on('console', m => m.type() === 'error' && troubles.push(m.text()));
  page.on('request', q => !/^(data|blob):/.test(q.url()) && !q.url().startsWith(base) && troubles.push(q.url()));
  page.on('response', a => a.status() >= 400 && troubles.push(`${a.status()} ${a.url()}`));
  await page.goto(base);
  await page.waitForSelector('.controls:not([hidden])');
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

test('every link leads to a file, a heading or a part of the page', () => {
  const ids = [...html.matchAll(/ id="([^"]+)"/g)].map(m => m[1]);
  assert.equal(new Set(ids).size, ids.length);
  const links = [...html.matchAll(/ href="([^"]+)"/g)].map(m => m[1]);
  assert.ok(links.length > 50);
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
      const path = join(site, address || 'index.html');
      assert.ok(existsSync(path.endsWith('/') ? join(path, 'index.html') : path), link);
      if (address === 'playground/' && anchor) assert.ok(examples.includes(anchor.replace('example=', '')), link);
      if (!address) assert.ok(ids.includes(anchor), link);
    }
  }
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
