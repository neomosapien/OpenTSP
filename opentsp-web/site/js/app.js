// The page: it keeps the project, asks the simulator to check and run it, and shows one cycle of the recorded run.
import { Chip } from './chip.js';
import { Editor } from './editor.js';
import { Recording, NONE, lowerBound } from './recording.js';
import { pack, unpack } from './share.js';
import { Simulator, Stopped } from './sim.js';
import { Timeline } from './timeline.js';
import { TYPES, elements, width } from './values.js';
import { $, download, el, plural } from './util.js';

const DRAFT = 'opentsp-playground';
/** A run on edit replaces the last one only when that took no longer (milliseconds). */
const QUICK = 1500;
const LANES_SHOWN = 64;

/** Where the page's files come from; a bundle can bring its own. */
const files = globalThis.OPENTSP_FILES ?? {
  worker: () => new URL('./worker.js', import.meta.url),
  bytes: async path => {
    const r = await fetch(new URL(`../${path}`, import.meta.url));
    if (!r.ok) throw new Error(`${path}: ${r.status} ${r.statusText}`);
    return new Uint8Array(await r.arrayBuffer());
  },
};
const text = async path => new TextDecoder().decode(await files.bytes(path));

const editors = {
  ots: new Editor($('pane-ots'), { language: 'ots', label: 'Program', id: 'source' }),
  data: new Editor($('pane-data'), { language: 'data', label: 'Data sheet', id: 'sheet' }),
  config: new Editor($('pane-config'), { language: 'json', label: 'Machine profile', id: 'profile' }),
};
const chip = new Chip($('chip'));
const timeline = new Timeline($('timeline'), $('schedule'), $('spacer'));

let sim = null;
let reference = { diagnostics: {}, lints: {}, instructions: [] };
let catalogue = [];
/** The edited machine profile, or null for the one the program names. */
let config = null;
let recording = null;
let last = { request: null, input: null, ms: 0 };
let cycle = 0;
let picked = null;
let playing = 0;
/** Counts edits: an answer to an older text is dropped. */
let edition = 0;

// ---- messages

function status(line, detail = '', bad = false) {
  $('status').replaceChildren(line, ...(detail ? [el('small', {}, detail)] : []));
  $('status').classList.toggle('bad', bad);
}

let toastTimer = 0;
function toast(message) {
  $('toast').textContent = message;
  $('toast').hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => ($('toast').hidden = true), 6000);
}

function tip(content, e) {
  const t = $('tip');
  t.hidden = !content;
  if (!content) return;
  t.textContent = content;
  const { innerWidth: w, innerHeight: h } = window;
  t.style.left = `${Math.max(4, Math.min(e.clientX + 14, w - t.offsetWidth - 8))}px`;
  t.style.top = `${e.clientY + 18 + t.offsetHeight > h ? e.clientY - t.offsetHeight - 10 : e.clientY + 18}px`;
}

// ---- tabs

function select(tab) {
  const list = tab.closest('[role=tablist]');
  for (const t of list.querySelectorAll('[role=tab]')) {
    const on = t === tab;
    t.setAttribute('aria-selected', on);
    t.tabIndex = on ? 0 : -1;
    $(t.getAttribute('aria-controls')).hidden = !on;
  }
  if (tab.id === 'tab-memory') showMemory();
  if (tab.id === 'tab-isa') showInstructions();
}

for (const list of document.querySelectorAll('[role=tablist]')) {
  const tabs = [...list.querySelectorAll('[role=tab]')];
  list.addEventListener('click', e => {
    const t = e.target.closest('[role=tab]');
    if (t) select(t);
  });
  list.addEventListener('keydown', e => {
    const step = { ArrowRight: 1, ArrowLeft: -1 }[e.key];
    if (!step) return;
    const t = tabs[(tabs.indexOf(document.activeElement) + step + tabs.length) % tabs.length];
    t.focus();
    select(t);
  });
}

// ---- checking and running

const request = extra => ({ source: editors.ots.value, data: editors.data.value, ...(config === null ? {} : { config }), ...extra });

function setConfig(value) {
  config = value;
  const text =
    'This is the profile the program names. Edit it to run the program on a machine of your own: other latencies, sizes or numbers of lanes.';
  const back = el('button', { onclick: () => (setConfig(null), changed(true)) }, 'Back to the program’s profile');
  $('config-note').replaceChildren(...(config === null ? [text] : ['The program runs on this edited profile. ', back]));
}

/** Put the problems of the assembler, the sheet and the run on the lines they belong to. */
function mark(problems, run = []) {
  const at = place => problems.filter(p => p.place === place && p.line).map(p => ({ line: p.line, kind: p.kind, text: say(p) }));
  editors.ots.mark([...at('program'), ...run.filter(d => d.line).map(d => ({ line: d.line, kind: 'error', text: say(d) }))]);
  editors.data.mark(at('data'));
  editors.config.mark([]);
}

const meaning = code => reference.diagnostics[code] ?? reference.lints[code] ?? '';
const say = p => [p.code, p.message ?? meaning(p.code)].filter(Boolean).join(': ');

function problemsOf(summary) {
  return [
    ...(summary.ok ? [] : [{ ...summary.error, kind: 'error' }]),
    ...summary.warnings.map(w => ({ ...w, kind: 'warning' })),
  ];
}

const PLACES = { program: 'ots', data: 'data', profile: 'config' };
const NAMES = { program: 'program', data: 'data sheet', profile: 'machine profile' };

function refused(summary) {
  const p = summary.error;
  status(`The ${NAMES[p.place]} is not accepted${p.line ? `, line ${p.line}` : ''}`, say(p), true);
  const problems = problemsOf(summary);
  mark(problems);
  showProblems(problems);
}

async function run({ keep = false } = {}) {
  if (!sim) return;
  sim.stop();
  pause();
  const mine = ++edition;
  const r = request({ trace: false });
  const began = performance.now();
  $('run').textContent = 'Stop';
  const slow = setTimeout(() => status('Running…'), 250);
  try {
    const reply = await sim.call('run', r, [], c => {
      if (mine === edition) status('Running…', `cycle ${c.toLocaleString('en')}`);
    });
    if (mine !== edition) return;
    last = { request: r, input: reply.input, ms: performance.now() - began };
    if (!reply.summary.ok) {
      refused(reply.summary);
      return;
    }
    finished(reply, keep);
  } catch (e) {
    if (mine !== edition) return;
    last.ms = Infinity; // do not start it again on the next key
    if (e instanceof Stopped) status('Stopped');
    else status('The simulator failed', e.message, true);
  } finally {
    clearTimeout(slow);
    if (mine === edition) $('run').textContent = 'Run';
  }
}

function finished(reply, keep) {
  const s = reply.summary;
  recording = new Recording(s, reply.tables);
  picked = null;
  chip.picked = null;
  chip.show(recording.machine, recording);
  if (config === null) editors.config.value = recording.machine.config;
  setConfig(config);

  const found = problemsOf(s);
  mark(found, s.recording.diagnostics);
  const n = s.diagnostic_count;
  const cycles = plural(s.last_cycle === null ? 0 : s.last_cycle + 1, 'cycle');
  const c = s.recording.counts;
  const detail = [
    `${s.machine.profile}, ${s.machine.vlanes} lanes`,
    plural(c.executed, 'instruction'),
    `simulated in ${last.ms < 1000 ? `${Math.max(1, Math.round(last.ms))} ms` : `${(last.ms / 1000).toFixed(1)} s`}`,
    s.recording.truncated_at !== null && `the display ends at cycle ${s.recording.truncated_at.toLocaleString('en')}`,
  ];
  let head = `Ran ${cycles}`;
  if (s.error) head = `Stopped: ${s.error.message}`;
  else if (n) head = `Ran ${cycles} with ${plural(n, 'diagnostic')}, the first at cycle ${s.first.cycle.toLocaleString('en')}`;
  else if (s.expectations_met === true) head = `Ran ${cycles}, and every expected value is there`;
  if (!s.error && s.expectations_met === false) head += n ? '; a result differs' : ', but a result differs from the expected one';
  status(head, detail.filter(Boolean).join(' · '), Boolean(s.error || n || s.expectations_met === false));

  $('scrub').max = $('cycle').max = recording.last;
  $('of').textContent = `of ${recording.last.toLocaleString('en')}`;
  timeline.show(recording);
  showResults(s);
  showProblems(found, s.recording);
  goto(keep ? Math.min(cycle, recording.last) : 0);
  if ($('tab-memory').getAttribute('aria-selected') === 'true') showMemory();
  if (!keep && !matchMedia('(prefers-reduced-motion: reduce)').matches) play();
}

async function check() {
  const mine = edition;
  try {
    const { summary } = await sim.call('check', request());
    if (mine !== edition) return;
    if (!summary.ok) refused(summary);
    else {
      mark(problemsOf(summary));
      showProblems(problemsOf(summary));
      status('Edited since the last run', 'Run the program to see what it does now.');
    }
  } catch (e) {
    if (!(e instanceof Stopped)) status('The simulator failed', e.message, true);
  }
}

let typing = 0;
function changed(now = false) {
  edition++;
  if (sim?.busy) {
    sim.stop();
    $('run').textContent = 'Run';
  }
  keepDraft();
  clearTimeout(typing);
  typing = setTimeout(() => {
    if (!sim) return;
    if ($('live').checked && last.ms < QUICK) run({ keep: true });
    else check();
  }, now ? 0 : 350);
}

// ---- the cycle shown

function goto(t) {
  cycle = Math.max(0, Math.min(t, recording?.last ?? 0));
  if (!recording) return;
  chip.cycle = cycle;
  chip.part = 0;
  chip.draw();
  timeline.goto(cycle);
  $('scrub').value = cycle;
  if (document.activeElement !== $('cycle')) $('cycle').value = cycle;
  showNow();
  showVector();
  if (!$('pane-memory').hidden) showMemory();
}

function pause() {
  cancelAnimationFrame(playing);
  playing = 0;
  chip.part = 0;
  $('play').textContent = 'Play';
}

function play() {
  if (!recording) return;
  if (cycle >= recording.last) goto(0);
  const still = matchMedia('(prefers-reduced-motion: reduce)').matches;
  let at = cycle;
  let then = performance.now();
  $('play').textContent = 'Pause';
  const step = time => {
    const speed = Number($('speed').value) || Math.max(4, recording.last / 8);
    at += Math.min(0.25, Math.max(0, time - then) / 1000) * speed;
    then = time;
    if (at >= recording.last) {
      pause();
      goto(recording.last);
      return;
    }
    const whole = Math.floor(at);
    if (whole !== cycle) goto(whole);
    chip.part = still || speed > 60 ? 0 : at - whole;
    chip.draw();
    playing = requestAnimationFrame(step);
  };
  playing = requestAnimationFrame(step);
}

const jump = t => {
  pause();
  goto(t);
};

// ---- what happens in the cycle

function showNow() {
  const list = recording.executing(cycle);
  const lines = new Set(list.map(i => recording.exec.line[i]).filter(l => l !== NONE));
  editors.ots.executing(lines);
  const waits = [...recording.waiting(cycle)].filter(([q]) => !list.some(i => recording.exec.queue[i] === q));
  $('now').replaceChildren(
    ...list.map(i => {
      const line = recording.exec.line[i];
      const content = [el('b', {}, recording.queueName.get(recording.exec.queue[i])), recording.texts[recording.exec.text[i]]];
      return el('li', {}, line === NONE ? content : el('button', { title: `line ${line}`, onclick: () => showLine('program', line) }, ...content));
    }),
    ...waits.map(([q, why]) => el('li', { class: 'quiet' }, el('b', {}, recording.queueName.get(q)), `waits (${why})`)),
    ...(list.length + waits.length ? [] : [el('li', { class: 'quiet' }, 'No instruction executes.')]),
  );
}

function showLine(place, line) {
  const which = PLACES[place];
  select($(`tab-${which}`));
  editors[which].reveal(line, true);
}

const lanes = (values, bad = null) => {
  const box = el('div', { class: 'lanes' });
  const fill = n =>
    box.replaceChildren(
      ...values.slice(0, n).map((v, k) => el('span', { title: `lane ${k}`, class: bad?.[k] !== undefined && bad[k] !== v ? 'wrong' : null }, v)),
      ...(n < values.length ? [el('button', { class: 'link', onclick: () => fill(values.length) }, `all ${values.length} lanes`)] : []),
    );
  fill(LANES_SHOWN);
  return box;
};

let vectorType = 'i8';
/** The vector picked on the chip, wherever it is now; wider types take the byte planes from the streams beside it. */
function showVector() {
  const box = $('vector');
  if (!picked) {
    box.replaceChildren(el('p', { class: 'quiet' }, 'Select a value on a stream to see its lanes.'));
    return;
  }
  const v = picked;
  const row = 'EW'[v.row];
  const gap = v.from + (cycle - v.born);
  const s = recording.stream;
  const w = width(vectorType);
  const base = v.stream - (v.stream % w);
  // the planes are written together, one stream after the other
  const planes = Array.from({ length: w }, (_, k) => {
    if (base + k === v.stream) return recording.bytes(v.value);
    for (let i = lowerBound(s.cycle, v.born); i < s.count && s.cycle[i] === v.born; i++) {
      if (s.row[i] === v.row && s.stream[i] === base + k && s.gap[i] === v.from) return recording.bytes(s.value[i]);
    }
    return null;
  });
  const values = elements(vectorType, planes);
  const gone = gap >= recording.machine.registers ? 'it has left the chip' : `now ${plural(cycle - v.born, 'register')} on`;
  const where = `written in cycle ${v.born.toLocaleString('en')}${cycle > v.born ? `, ${gone}` : ''}`;
  const type = el('select', { 'aria-label': 'Type', id: 'vector-type', onchange: e => ((vectorType = e.target.value), showVector()) });
  type.append(...TYPES.map(t => el('option', { selected: t === vectorType }, t)));
  box.replaceChildren(
    el(
      'div',
      { class: 'vector' },
      el('b', { class: v.row ? 'west' : 'east' }, w > 1 ? `${row}:${base}…${base + w - 1}` : `${row}:${v.stream}`),
      type,
      el('span', { class: 'quiet' }, where),
    ),
    values ? lanes(values) : el('p', { class: 'quiet' }, `The streams beside it carry no ${vectorType} byte planes written with it.`),
  );
}

// ---- results, diagnostics, SRAM, instructions

function showResults(s) {
  const box = $('pane-results');
  const rows = s.results.map(r => {
    const verdict = r.ok === undefined ? null : r.ok ? el('span', { class: 'ok' }, '✓ as expected') : el('span', { class: 'no' }, `✗ differs from lane ${r.first_wrong} on`);
    const bad = r.ok === false ? r.expected : null;
    return el(
      'div',
      { class: 'result' },
      el('h3', {}, el('button', { class: 'link', onclick: () => showLine('data', r.line) }, el('code', {}, r.target)), el('small', {}, r.type), verdict),
      lanes(r.values, bad),
      bad && el('p', { class: 'quiet' }, 'expected'),
      bad && lanes(bad),
    );
  });
  const sent = s.egress.map(e =>
    el('div', { class: 'result' }, el('h3', {}, 'Vector for the host', el('small', {}, `cycle ${e.cycle}`)), lanes(e.hex.match(/../g) ?? [])),
  );
  const none = el('p', { class: 'quiet' }, 'The data sheet lists no words. Add a line such as ', el('code', {}, 'show 44:0x9 as i8'), ' to it to see one here.');
  box.replaceChildren(...(rows.length + sent.length ? [...rows, ...sent] : [none]));
}

function showProblems(problems, rec = null) {
  const diagnostics = rec?.diagnostics ?? [];
  const lints = rec?.lints ?? [];
  const notes = rec?.notes ?? [];
  const count = problems.length + diagnostics.length;
  $('tab-problems').replaceChildren('Diagnostics', ...(count ? [' ', el('b', {}, count.toLocaleString('en'))] : []));
  const name = q => recording?.queueName.get(q) ?? String(q);
  const line = (place, n) => (n ? el('button', { class: 'link', onclick: () => showLine(place, n) }, `line ${n}`) : '');
  const at = c => (c === undefined ? '' : el('button', { class: 'link', onclick: () => jump(c) }, c.toLocaleString('en')));
  const all = [
    ...problems.map(p => ['', NAMES[p.place], p.code ?? '', p.message, line(p.place, p.line)]),
    ...diagnostics.map(d => [at(d.cycle), name(d.queue), d.code, meaning(d.code), line('program', d.line)]),
    ...lints.map(d => [at(d.cycle), name(d.queue), d.code, meaning(d.code), line('program', d.line)]),
    ...notes.map(n => [at(n.cycle), '', n.kind, n.text, '']),
  ];
  const most = 500;
  $('pane-problems').replaceChildren(
    all.length
      ? el(
          'div',
          { class: 'wide' },
          el(
            'table',
            {},
            el('thead', {}, el('tr', {}, ...['Cycle', 'Where', 'Code', 'What', 'Source'].map(h => el('th', {}, h)))),
            el('tbody', {}, ...all.slice(0, most).map(r => el('tr', {}, ...r.map((c, k) => el('td', {}, k === 2 ? el('code', {}, c) : c))))),
          ),
        )
      : el('p', { class: 'quiet' }, 'Nothing to report.'),
    ...(all.length > most ? [el('p', { class: 'quiet' }, `The first ${most} of ${all.length.toLocaleString('en')}.`)] : []),
  );
}

let slice = null;
let memoryType = 'i8';
function showMemory() {
  const box = $('pane-memory');
  if (!recording) {
    box.replaceChildren(el('p', { class: 'quiet' }, 'Run the program first.'));
    return;
  }
  const slices = recording.slices;
  if (!slices.length) {
    box.replaceChildren(el('p', { class: 'quiet' }, 'The program has no data and writes none.'));
    return;
  }
  if (slice === null || (!slices.includes(slice) && !recording.queueName.has(slice))) slice = slices[0];
  const pick = (label, id, options, value, set) => {
    const s = el('select', { id, onchange: e => (set(e.target.value), showMemory(), $(id)?.focus()) });
    s.append(...options.map(([v, t]) => el('option', { value: v, selected: v === value }, t)));
    return el('label', {}, `${label} `, s);
  };
  const shown = slices.includes(slice) ? slices : [...slices, slice].sort((a, b) => a - b);
  const words = [...recording.sram(slice, cycle)];
  const most = 256;
  const rows = words.slice(0, most).map(([addr, w]) =>
    el(
      'tr',
      {},
      el('td', {}, el('code', {}, `0x${addr.toString(16)}`)),
      el('td', {}, w.time ? el('button', { class: 'link', onclick: () => jump(w.time - 1) }, `cycle ${w.time - 1}`) : 'loaded'),
      el('td', {}, lanes(elements(memoryType, [recording.bytes(w.value)]))),
    ),
  );
  box.replaceChildren(
    el(
      'div',
      { class: 'controls' },
      pick('Slice', 'slice', shown.map(s => [s, `MEM[${s}]`]), slice, v => (slice = Number(v))),
      pick('Bytes as', 'memory-type', ['i8', 'u8', 'hex'].map(t => [t, t]), memoryType, v => (memoryType = v)),
      el('span', { class: 'quiet' }, `after cycle ${cycle.toLocaleString('en')}`),
    ),
    rows.length
      ? el('div', { class: 'wide' }, el('table', {}, el('thead', {}, el('tr', {}, ...['Address', 'Written', 'Lanes'].map(h => el('th', {}, h)))), el('tbody', {}, ...rows)))
      : el('p', { class: 'quiet' }, `Nothing is in MEM[${slice}] yet.`),
    ...(words.length > most ? [el('p', { class: 'quiet' }, `The first ${most} of ${words.length} words.`)] : []),
  );
}

function showInstructions() {
  const box = $('pane-isa');
  if (box.childElementCount) return;
  const table = el('tbody');
  const fill = q => {
    const found = reference.instructions.filter(i => `${i.assembly} ${i.name} ${i.about}`.toLowerCase().includes(q.trim().toLowerCase()));
    table.replaceChildren(
      ...found.map(i => el('tr', {}, el('td', {}, el('code', {}, i.assembly)), el('td', {}, el('b', {}, i.name), el('br'), i.about))),
      ...(found.length ? [] : [el('tr', {}, el('td', { class: 'quiet' }, 'No instruction matches.'))]),
    );
  };
  box.append(
    el('div', { class: 'controls' }, el('input', { type: 'search', id: 'isa-search', placeholder: 'Search the instruction set', 'aria-label': 'Search the instruction set', oninput: e => fill(e.target.value) })),
    el('div', { class: 'wide' }, el('table', {}, table)),
  );
  fill('');
}

/** Under the editor: what is known about the line the caret is on. */
function showHint(place, n) {
  const box = $('hint');
  const editor = editors[PLACES[place]];
  if (place !== 'program') {
    box.textContent = place === 'data' ? 'name = type values · show words as type · expect words = type values. The Help tab has examples.' : '';
    return;
  }
  const m = /^\s*([\w.[\]]+)\s*:\s*([a-z_0-9]+)/.exec(editor.line(n));
  const i = m && reference.instructions.find(x => x.assembly.split(/[ .{]/)[0] === m[2]);
  const ran = recording?.lineCycle.get(n);
  if (!i) {
    box.textContent = 'Put the caret on an instruction to see what it does. Select a line number to go to the cycle it executes in.';
    return;
  }
  box.replaceChildren(el('code', {}, i.assembly), ` ${i.about}`, ran === undefined ? '' : ` Executes first in cycle ${ran.toLocaleString('en')}.`);
}

// ---- projects

function load(project, how = {}) {
  sim?.stop();
  edition++;
  last.ms = 0;
  editors.ots.value = project.source;
  editors.data.value = project.data;
  setConfig(project.config ?? null);
  if (config !== null) editors.config.value = config;
  if (!how.example) $('example').value = '';
  select($('tab-ots'));
  if (!how.keep) keepDraft();
  return run();
}

function keepDraft() {
  try {
    const draft = JSON.stringify({ source: editors.ots.value, data: editors.data.value, config, example: $('example').value });
    if (draft.length < 2_000_000) localStorage.setItem(DRAFT, draft);
    else localStorage.removeItem(DRAFT);
  } catch {
    // no storage: the draft lasts as long as the page
  }
}

async function loadExample(id) {
  const x = catalogue.find(e => e.id === id);
  if (!x) return;
  const [source, other] = await Promise.all([text(`examples/${x.source}`), files.bytes(`examples/${x.data ?? x.case}`)]);
  if (x.data) return load({ source, data: new TextDecoder().decode(other) }, { example: true });
  sim.stop();
  const { summary } = await sim.call('open', { kind: 'case' }, [other, new TextEncoder().encode(source)]);
  if (!summary.ok) throw new Error(summary.error.message);
  return load(summary, { example: true });
}

async function openFiles(list) {
  const read = async f => ({ name: f.name, bytes: new Uint8Array(await f.arrayBuffer()) });
  const all = await Promise.all([...list].map(read));
  const of = end => all.filter(f => f.name.endsWith(end));
  const decode = f => new TextDecoder().decode(f.bytes);
  const open = async (kind, ...parts) => {
    sim.stop();
    const { summary } = await sim.call('open', { kind }, parts);
    if (!summary.ok) throw new Error(say(summary.error));
    return summary;
  };
  const [elf] = of('.elf');
  const [ots] = of('.ots');
  const [caseFile] = of('.case.json');
  const weights = of('.safetensors');
  const sheets = of('.txt');
  const profile = all.find(f => f.name.endsWith('.json') && f !== caseFile);
  const next = { source: editors.ots.value, data: editors.data.value, config };
  if (elf) Object.assign(next, { config: null }, await open('object', elf.bytes, ...weights.map(w => w.bytes)));
  else if (caseFile) {
    if (!ots) throw new Error('Open the case together with its .ots program.');
    Object.assign(next, { config: null }, await open('case', caseFile.bytes, ots.bytes));
  } else {
    if (ots) Object.assign(next, { source: decode(ots), data: '', config: null });
    if (sheets.length) next.data = sheets.map(decode).join('\n');
    for (const w of weights) next.data = `${(await open('weights', w.bytes)).data}${next.data}`;
  }
  if (profile) next.config = decode(profile);
  if (!(elf || ots || weights.length || sheets.length || profile)) {
    throw new Error('Nothing to open: .ots, .elf, .safetensors, .case.json, .json and .txt files are read.');
  }
  await load(next);
}

async function save(kind) {
  const name = /^; *[\w/]*?(\w+):/.exec(editors.ots.value)?.[1] ?? 'program';
  if (kind === 'ots') return download(`${name}.ots`, editors.ots.value, 'text/plain');
  if (kind === 'data') return download(`${name}.txt`, editors.data.value, 'text/plain');
  sim.stop();
  const elf = kind === 'elf';
  const reply = await sim.call(elf ? 'object' : 'run', request({ trace: true }));
  if (!reply.summary.ok) return refused(reply.summary);
  if (elf) return download(`${name}.elf`, reply.output);
  if (kind === 'input') return download(`${name}.input.txt`, reply.input, 'text/plain');
  return download(`${name}.trace.txt`, reply.output, 'text/plain');
}

async function share() {
  const packed = await pack({ source: editors.ots.value, data: editors.data.value, ...(config === null ? {} : { config }) });
  const url = `${location.origin}${location.pathname}#p=${packed}`;
  if (url.length > 60_000) throw new Error('This project is too large for a link. Save the program and the data sheet instead.');
  history.replaceState(null, '', url);
  try {
    await navigator.clipboard.writeText(url);
    toast('The link is copied. It holds the program and its data.');
  } catch {
    toast('The address of this page now holds the program and its data. Copy it to share.');
  }
}

async function opening() {
  const packed = /^#p=(.+)$/.exec(location.hash)?.[1];
  if (packed) {
    try {
      return await load(await unpack(packed), { keep: true });
    } catch {
      toast('The link is damaged, so the first example is shown.');
    }
  }
  try {
    const d = JSON.parse(localStorage.getItem(DRAFT));
    if (d?.source) {
      $('example').value = catalogue.some(x => x.id === d.example) ? d.example : '';
      return await load({ source: String(d.source), data: String(d.data ?? ''), config: typeof d.config === 'string' ? d.config : null }, { example: true });
    }
  } catch {
    // no storage or no draft
  }
  $('example').value = catalogue[0].id;
  return loadExample(catalogue[0].id);
}

// ---- wiring

/** Report what goes wrong in an action instead of losing it. */
const act = f => async (...a) => {
  try {
    await f(...a);
  } catch (e) {
    if (!(e instanceof Stopped)) toast(e.message);
  }
};

editors.ots.onchange = editors.data.onchange = () => changed();
editors.config.onchange = () => {
  setConfig(editors.config.value);
  changed();
};
editors.ots.oncaret = n => showHint('program', n);
editors.data.oncaret = n => showHint('data', n);
editors.config.oncaret = n => showHint('profile', n);
editors.ots.online = n => {
  const t = recording?.lineCycle.get(n);
  if (t === undefined) editors.ots.reveal(n, true);
  else jump(t);
};

$('run').onclick = act(() => {
  if ($('run').textContent === 'Stop') sim.stop();
  else return run();
});
$('example').onchange = act(e => loadExample(e.target.value));
$('open').onclick = () => $('files').click();
$('files').onchange = act(async e => {
  const chosen = [...e.target.files];
  e.target.value = '';
  if (chosen.length) await openFiles(chosen);
});
$('share').onclick = act(share);
$('save').addEventListener(
  'click',
  act(async e => {
    const kind = e.target.closest('[data-save]')?.dataset.save;
    if (!kind) return;
    $('save').open = false;
    await save(kind);
  }),
);
document.addEventListener('click', e => {
  if (!$('save').contains(e.target)) $('save').open = false;
});
document.addEventListener('keydown', e => {
  if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
    e.preventDefault();
    act(run)();
  }
  if (e.key === 'Escape') $('save').open = false;
});

$('play').onclick = () => (playing ? (pause(), chip.draw()) : play());
$('first').onclick = () => jump(0);
$('end').onclick = () => jump(recording?.last ?? 0);
$('back').onclick = () => recording && jump(recording.nextEvent(cycle, -1));
$('next').onclick = () => recording && jump(recording.nextEvent(cycle, 1));
$('scrub').oninput = e => jump(Number(e.target.value));
$('cycle').onchange = e => jump(Math.round(Number(e.target.value)) || 0);
$('cycle').onblur = () => ($('cycle').value = cycle);
$('zoom-in').onclick = () => timeline.zoom(1.6);
$('zoom-out').onclick = () => timeline.zoom(1 / 1.6);
$('zoom-fit').onclick = () => timeline.fit();
$('timeline').addEventListener('keydown', e => {
  const step = { ArrowRight: 1, ArrowLeft: -1 }[e.key];
  if (step) {
    e.preventDefault();
    jump(cycle + step);
  }
});

timeline.oncycle = jump;
timeline.onhover = (h, e) => {
  if (!h) return tip(null);
  const rec = recording;
  if (h.kind === 'exec') {
    const x = rec.exec;
    tip(`${rec.queueName.get(x.queue[h.index])}, cycle ${x.cycle[h.index].toLocaleString('en')}\n${rec.texts[x.text[h.index]]}`, e);
  } else {
    const x = rec.waits;
    tip(`${rec.queueName.get(x.queue[h.index])} waits (${rec.reasons[x.reason[h.index]]})\ncycles ${x.from[h.index]} to ${x.to[h.index]}`, e);
  }
};
chip.onhover = (h, e) => {
  $('chip').style.cursor = h ? 'pointer' : '';
  if (!h) return tip(null);
  if (h.kind === 'queue') {
    const now = recording?.executing(cycle).filter(i => recording.exec.queue[i] === h.queue.id) ?? [];
    tip([h.queue.name, ...now.map(i => recording.texts[recording.exec.text[i]])].join('\n'), e);
  } else {
    const v = elements('i8', [recording.bytes(h.value)]);
    tip(`${'EW'[h.row]}:${h.stream}, written in cycle ${h.born}\ni8 ${v.slice(0, 8).join(' ')}${v.length > 8 ? ' …' : ''}`, e);
  }
};
chip.onpick = h => {
  pause();
  if (h.kind === 'value') {
    picked = chip.picked = h;
    showVector();
    chip.draw();
  } else if (h.queue.id < 88) {
    slice = h.queue.id;
    select($('tab-memory'));
  } else {
    const list = recording?.queueExec.get(h.queue.id) ?? [];
    const next = list[lowerBound(list, cycle + 1, i => recording.exec.cycle[i])] ?? list[0];
    if (next === undefined) toast(`${h.queue.name} executes nothing in this program.`);
    else goto(recording.exec.cycle[next]);
  }
};

let over = 0;
addEventListener('dragenter', e => {
  if (!e.dataTransfer?.types.includes('Files')) return;
  over++;
  $('drop').hidden = false;
});
addEventListener('dragover', e => e.preventDefault());
addEventListener('dragleave', () => {
  over = Math.max(0, over - 1);
  $('drop').hidden = over === 0;
});
addEventListener(
  'drop',
  act(async e => {
    e.preventDefault();
    over = 0;
    $('drop').hidden = true;
    if (e.dataTransfer.files.length) await openFiles(e.dataTransfer.files);
  }),
);
matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
  chip.draw();
  timeline.draw();
});
addEventListener('hashchange', act(async () => {
  const packed = /^#p=(.+)$/.exec(location.hash)?.[1];
  if (packed) await load(await unpack(packed), { keep: true });
}));

try {
  const [wasm, list, known] = await Promise.all([files.bytes('tsp_iss_web.wasm'), text('examples/index.json'), text('reference.json')]);
  sim = await Simulator.load(wasm, files.worker());
  reference = JSON.parse(known);
  catalogue = JSON.parse(list);
  const groups = Map.groupBy ? Map.groupBy(catalogue, x => x.group) : catalogue.reduce((m, x) => m.set(x.group, [...(m.get(x.group) ?? []), x]), new Map());
  $('example').append(
    el('option', { value: '', disabled: true, hidden: true }, 'Your program'),
    ...[...groups].map(([name, xs]) => {
      const g = el('optgroup', { label: name });
      g.append(...xs.map(x => el('option', { value: x.id }, x.title)));
      return g;
    }),
  );
  showHint('program', 1);
  await act(opening)();
} catch (e) {
  status('The simulator could not be loaded', e.message, true);
}
