// The built site in Chromium: it loads from a plain file server, runs programs, shows them and recovers from errors.
// Needs Playwright and its browser. OPENTSP_SHOTS=DIR also writes screenshots.
import assert from 'node:assert/strict';
import { createReadStream, existsSync, readFileSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { extname, join, normalize } from 'node:path';
import test, { after, before } from 'node:test';
import { root, site } from './harness.mjs';

const { chromium } = createRequire(import.meta.url)('playwright');
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json' };
const shots = process.env.OPENTSP_SHOTS;

let server;
let browser;
let base;

before(async () => {
  server = createServer((q, a) => {
    const path = join(site, normalize(new URL(q.url, 'http://x').pathname).replace(/\/$/, '/index.html'));
    if (!existsSync(path) || !statSync(path).isFile()) return a.writeHead(404).end();
    a.writeHead(200, { 'content-type': TYPES[extname(path)] ?? 'application/octet-stream' });
    createReadStream(path).pipe(a);
  });
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  base = `http://127.0.0.1:${server.address().port}/`;
  browser = await chromium.launch();
});

after(async () => {
  await browser?.close();
  server?.close();
});

/** A page of its own storage. Any script error or failed request fails the test that opened it. */
async function open(t, options = {}, hash = '') {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce', ...options });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(String(e)));
  page.on('console', m => m.type() === 'error' && errors.push(m.text()));
  page.on('request', r => {
    if (!r.url().startsWith(base) && !/^(blob|data):/.test(r.url())) errors.push(`a request to ${r.url()}`);
  });
  t.after(async () => {
    await context.close();
    assert.deepEqual(errors, []);
  });
  await page.goto(base + hash);
  return page;
}

const says = (page, words) => page.waitForFunction(w => document.getElementById('status').textContent.includes(w), words, { timeout: 30_000 });
const shot = async (page, name, options = {}) => shots && (await page.screenshot({ path: join(shots, `${name}.png`), ...options }));

test('the first example runs on load and every cycle of it can be shown', async t => {
  const page = await open(t);
  await says(page, 'every expected value is there');
  assert.match(await page.textContent('#pane-results'), /44:0x9.*as expected/s);
  await page.fill('#cycle', '9');
  await page.press('#cycle', 'Enter');
  assert.match(await page.textContent('#now'), /VXM\[0\]\s*add\.i8 E:8, E:0, E:4/);
  await page.click('#next');
  assert.equal(await page.inputValue('#scrub'), '12');
  await page.click('#back');
  assert.equal(await page.inputValue('#scrub'), '9');
  await shot(page, 'add');
});

test('the late example names its line, and the repair makes it right', async t => {
  const page = await open(t);
  await says(page, 'every expected');
  await page.selectOption('#example', 'late');
  await says(page, 'diagnostic');
  assert.match(await page.textContent('#pane-problems'), /OTS-E-TIM-001/);
  await page.click('#tab-problems');
  await shot(page, 'late');
  await page.click('#pane-problems button:has-text("line")');
  const line = await page.$eval('#source', a => a.value.slice(a.selectionStart).split('\n')[0]);
  assert.match(line, /add\.i8/);
  await page.fill('#source', (await page.inputValue('#source')).replace('@cycle=8 ', '@cycle=7 '));
  await says(page, 'every expected value is there');
});

test('a mistake is marked where it is, and the page goes on', async t => {
  const page = await open(t);
  await says(page, 'every expected');
  const good = await page.inputValue('#source');
  await page.fill('#source', good.replace('add.i8', 'add.i9'));
  await says(page, 'The program is not accepted');
  assert.match(await page.getAttribute('.gutter .error', 'title'), /OTS-E-/);
  await page.fill('#source', good);
  await says(page, 'every expected');
  await page.click('#tab-data');
  await page.fill('#sheet', 'x = i8 300');
  await says(page, 'The data sheet is not accepted, line 1');
});

test('an edited machine changes the run', async t => {
  const page = await open(t);
  await says(page, 'every expected');
  await page.click('#tab-config');
  const profile = JSON.parse(await page.inputValue('#profile'));
  profile.timing.vxm.d_func += 1;
  await page.fill('#profile', JSON.stringify(profile, null, 2));
  await says(page, 'diagnostic');
  await page.fill('#profile', '{');
  await says(page, 'The machine profile is not accepted');
  await page.click('#config-note button');
  await says(page, 'every expected');
});

test('every example loads', async t => {
  const page = await open(t);
  await says(page, 'every expected');
  const listed = JSON.parse(readFileSync(join(site, 'examples/index.json')));
  for (const { id } of listed) {
    await page.evaluate(() => (document.getElementById('status').textContent = ''));
    await page.selectOption('#example', id);
    await page.waitForFunction(() => /^(Ran|The program is not)/.test(document.getElementById('status').textContent), null, { timeout: 60_000 });
    const status = await page.textContent('#status');
    if (id === 'refused') assert.match(status, /OTS-E-MEM-001/);
    else assert.doesNotMatch(status, id === 'late' ? /^$/ : /differs/, id);
    if (['chain', 'softmax', 'block'].includes(id)) {
      await page.$eval('#scrub', s => ((s.value = Math.round(s.max * 0.4)), s.dispatchEvent(new Event('input'))));
      await shot(page, id);
    }
  }
});

test('a link carries the project', async t => {
  const page = await open(t);
  await says(page, 'every expected');
  await page.fill('#source', `; shared\n${await page.inputValue('#source')}`);
  await says(page, 'every expected');
  await page.click('#share');
  await page.waitForFunction(() => location.hash.startsWith('#p='));
  const other = await open(t, {}, new URL(page.url()).hash);
  await says(other, 'every expected');
  assert.match(await other.inputValue('#source'), /^; shared\n/);
});

test('files are opened and saved, and an object gives the same result', async t => {
  const page = await open(t);
  await says(page, 'every expected');
  const [saved] = await Promise.all([page.waitForEvent('download'), page.click('#save summary').then(() => page.click('[data-save=elf]'))]);
  const elf = readFileSync(await saved.path());
  assert.equal(elf.subarray(1, 4).toString(), 'ELF');
  await page.setInputFiles('#files', [
    { name: 'a.elf', mimeType: '', buffer: elf },
    { name: 'a.txt', mimeType: '', buffer: Buffer.from('x = i8 1\ny = i8 2\nexpect 44:9 = i8 3\n') },
  ]);
  await page.waitForFunction(() => document.getElementById('source').value.includes('MEM[44]'));
  const dir = join(root, 'tests/programs/mem');
  await page.setInputFiles('#files', [join(dir, 'agt_step.mini.case.json'), join(dir, 'agt_step.mini.ots')]);
  await page.waitForFunction(() => document.getElementById('source').value.includes('agt_step'));
  await says(page, 'every expected');
});

test('Stop ends a long run and the next one works', async t => {
  const page = await open(t);
  await says(page, 'every expected');
  const quick = await page.inputValue('#source');
  // 65,536 reads, again and again through nested loops: long enough to press Stop
  const loops = ['0xffff', '0xffff'].map((n, k) => `bundle @cycle=${1 + k} {\n  MEM[4]: iterations ${n}\n}`).join('\n');
  await page.evaluate(() => (document.getElementById('live').checked = false));
  await page.fill('#source', `.arch opentsp-tsa\n.profile mini\n.section text\nbundle @cycle=0 {\n  MEM[4]: read 0x0, E:0, 0x0\n}\n${loops}\n`);
  await page.click('#run');
  await page.waitForFunction(() => document.getElementById('run').textContent === 'Stop');
  await page.click('#run');
  await says(page, 'Stopped');
  await page.fill('#source', quick);
  await page.click('#run');
  await says(page, 'every expected');
});

test('it fits a phone, in the dark too', async t => {
  const page = await open(t, { viewport: { width: 390, height: 844 }, colorScheme: 'dark', isMobile: true, hasTouch: true });
  await says(page, 'every expected');
  await page.fill('#cycle', '12');
  await page.press('#cycle', 'Enter');
  const [content, view] = await page.evaluate(() => [document.documentElement.scrollWidth, innerWidth]);
  assert(content <= view, `${content} px wide in ${view}`);
  await shot(page, 'phone', { fullPage: true });
});
