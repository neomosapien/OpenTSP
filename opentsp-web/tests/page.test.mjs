// The built site in Chromium: it loads, runs programs, shows their results and says what is wrong and where.
// Needs Playwright and its browser. OPENTSP_SHOTS=DIR also writes screenshots.
import assert from 'node:assert/strict';
import { createReadStream, existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { extname, join, normalize } from 'node:path';
import test, { after, before } from 'node:test';
import { pathToFileURL } from 'node:url';
import { execute, root, site } from './harness.mjs';

const { chromium } = createRequire(import.meta.url)('playwright');
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json' };
const shots = process.env.OPENTSP_SHOTS;

/** Nested loops of 65,535 reads: some seconds until the cycle budget ends them. */
const LONG = `.arch opentsp-tsa
.profile mini
.section text
bundle @cycle=0 {
  MEM[4]: read 0x0, E:0, 0x0
}
bundle @cycle=1 {
  MEM[4]: iterations 0xffff
}
bundle @cycle=2 {
  MEM[4]: iterations 0xffff
}
`;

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

/** A fresh page, ready to run. Any script error or request to another place fails the test that opened it. */
async function open(t, options = {}, url = base) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, ...options });
  const page = await context.newPage();
  page.setDefaultTimeout(10_000);
  const errors = [];
  page.on('pageerror', e => errors.push(String(e)));
  page.on('console', m => m.type() === 'error' && errors.push(m.text()));
  page.on('request', r => {
    if (!r.url().startsWith(url) && !/^(blob|data):/.test(r.url())) errors.push(`a request to ${r.url()}`);
  });
  t.after(async () => {
    await context.close();
    assert.deepEqual(errors, []);
  });
  await page.goto(url);
  await says(page, 'Ready to run');
  return page;
}

const says = (page, words) => page.waitForFunction(w => document.getElementById('status').textContent.includes(w), words);
const shot = async (page, name, options = {}) => shots && (await page.screenshot({ path: join(shots, `${name}.png`), ...options }));
const edit = async (page, from, to) => {
  const source = await page.inputValue('#source');
  assert(source.includes(from), `the program has no ${from}`);
  await page.fill('#source', source.replace(from, to));
};
/** The text of the line the caret of an editor is on. */
const caretLine = (page, id) =>
  page.$eval(id, a => {
    const start = a.value.lastIndexOf('\n', a.selectionStart - 1) + 1;
    return a.value.slice(start).split('\n')[0];
  });

test('the first example runs and shows its result', async t => {
  const page = await open(t);
  await shot(page, '1-ready');
  assert.equal(await page.isVisible('#results'), false);
  await page.click('#run');
  await says(page, 'Ran 17 cycles. Every result is as expected');
  assert.match(await page.textContent('#results'), /44:0x9.*as expected.*100.*101.*115/s);
  assert.equal(await page.isVisible('#problems'), false);
  await shot(page, '2-add');
});

test('an edited program gives another result, and the keyboard runs it', async t => {
  const page = await open(t);
  await page.click('#run');
  await says(page, 'as expected');
  await edit(page, 'add.i8', 'sub.i8');
  await says(page, 'Edited since the last run');
  assert.match(await page.getAttribute('#results', 'class'), /stale/);
  await page.press('#source', 'Control+Enter');
  await says(page, 'A result is not the expected one');
  assert.match(await page.textContent('#results'), /differs, first in lane 0.*got.*-100.*expected.*100/s);
  assert.equal(await page.locator('#results .wrong').count(), 16);
  await shot(page, '3-wrong');
  await page.click('#tab-data');
  await page.fill('#sheet', 'x = i8 5\ny = i8 3\nshow 44:0x9 as i8\n');
  await page.click('#run');
  await says(page, 'Ran 17 cycles');
  assert.match(await page.textContent('#result-list'), /^44:0x9i8(2){16}$/);
});

test('a run-time problem is explained at its line, and the repair makes it right', async t => {
  const page = await open(t);
  await page.selectOption('#example', 'late');
  await page.waitForFunction(() => document.getElementById('source').value.startsWith('; late'));
  await page.click('#run');
  await says(page, '2 problems; a result is not the expected one');
  assert.match(await page.textContent('#problem-list li'), /line 21.*cycle 10, VXM\[0\].*OTS-E-TIM-001.*too early or too late/s);
  await shot(page, '4-late');
  await page.click('#problem-list .link');
  assert.match(await caretLine(page, '#source'), /add\.i8/);
  await edit(page, 'bundle @cycle=8', 'bundle @cycle=7');
  await says(page, 'Edited since the last run');
  assert.equal(await page.isVisible('#problems'), false);
  await page.click('#run');
  await says(page, 'Every result is as expected');
});

test('a mistake is marked while typing, in the program and in the data', async t => {
  const page = await open(t);
  await edit(page, 'add.i8', 'add.i9');
  await says(page, 'The program has a mistake in line 20');
  assert.match(await page.textContent('#problem-list'), /OTS-E-DEC-003.*add\.i9/s);
  assert.equal(await page.locator('#pane-ots .gutter .error').textContent(), '20');
  await shot(page, '5-mistake');
  await page.click('#run');
  await says(page, 'The program has a mistake in line 20');
  await edit(page, 'add.i9', 'add.i8');
  await says(page, 'Ready to run');
  await page.click('#tab-data');
  await page.fill('#sheet', 'x = i8 1\ny = i8 300\n');
  await says(page, 'The data sheet has a mistake in line 2');
  await page.click('#tab-ots');
  await page.click('#problem-list .link');
  assert.equal(await caretLine(page, '#sheet'), 'y = i8 300');
  await shot(page, '6-data');
  // text that looks like markup stays text
  await page.fill('#sheet', '<img src=x onerror=alert(1)> = i8 1');
  await says(page, 'The data sheet has a mistake in line 1');
  assert.equal(await page.locator('img').count(), 0);
});

test('an example does not lose the edits it replaces', async t => {
  const page = await open(t);
  await edit(page, '; add:', '; mine:');
  await page.selectOption('#example', 'chain');
  await page.click('#notice button');
  assert.match(await page.inputValue('#source'), /^; mine:/);
  assert.equal(await page.inputValue('#example'), '');
  await page.click('#run');
  await says(page, 'Every result is as expected');
  await page.selectOption('#example', 'chain');
  await page.waitForSelector('#notice button');
  await page.selectOption('#example', 'add');
  await page.waitForSelector('#notice', { state: 'hidden' });
});

test('every example runs, and the simulator is not surprised by any', async t => {
  const page = await open(t);
  const listed = JSON.parse(readFileSync(join(site, 'examples/index.json')));
  assert(listed.length > 15);
  // what the examples about mistakes show
  const special = { late: /2 problems; a result is not/, timing: /4 problems/, banks: /2 problems/, rotate: /1 problem;/, host: /^Ran 312 cycles\w/, refused: /mistake in line 7/ };
  for (const { id } of listed) {
    await page.selectOption('#example', id);
    // the page is ready again once the example is loaded; a big one is checked by the click below
    await page.waitForFunction(() => document.getElementById('status').textContent.startsWith('Ready'));
    await page.click('#run');
    await page.waitForFunction(() => /^(Ran|The)/.test(document.getElementById('status').textContent));
    assert.match(await page.textContent('#status'), special[id] ?? /^Ran [\d,]+ cycles\. Every result is as expected/, id);
  }
});

test('Stop ends a long run, an edit does too, and the next run works', async t => {
  const page = await open(t);
  const quick = await page.inputValue('#source');
  await page.click('#tab-data');
  await page.fill('#sheet', '');
  await page.click('#tab-ots');
  const running = () => page.waitForFunction(() => document.getElementById('status').textContent.includes('cycle '));
  await page.fill('#source', LONG);
  await page.click('#run');
  await running();
  assert.equal(await page.textContent('#run'), 'Stop');
  await page.click('#run');
  await says(page, 'Stopped');
  assert.equal(await page.textContent('#run'), 'Run');
  await page.click('#run');
  await running();
  await page.fill('#source', quick);
  await says(page, 'Ready to run');
  await page.click('#run');
  await says(page, 'Ran 17 cycles');
});

test('it fits a phone, in the dark too', async t => {
  const page = await open(t, { viewport: { width: 390, height: 844 }, colorScheme: 'dark', isMobile: true, hasTouch: true });
  await page.selectOption('#example', 'late');
  await page.waitForFunction(() => document.getElementById('source').value.startsWith('; late'));
  await page.click('#run');
  await says(page, '2 problems');
  const [content, view] = await page.evaluate(() => [document.documentElement.scrollWidth, innerWidth]);
  assert(content <= view, `${content} px wide in ${view}`);
  await shot(page, '7-phone', { fullPage: true });
});

test('the one-file build runs from disk without a server', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'opentsp-page-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'playground.html');
  const built = await execute(process.env.PYTHON ?? 'python3', [join(root, 'opentsp-web/build.py'), '--out', join(dir, 'site'), '--single', file], '');
  assert.equal(built.code, 0, built.err);
  const page = await open(t, {}, pathToFileURL(file).href);
  await page.click('#run');
  await says(page, 'Every result is as expected');
  await page.selectOption('#example', 'block');
  await says(page, 'Ready');
  await page.click('#run');
  await says(page, 'Ran 10,558 cycles. Every result is as expected');
});
