// The page: it holds a program and its data sheet, asks the simulator to check and run them, and lists results and problems.
import { Editor } from './editor.js';
import { Simulator, Stopped } from './sim.js';
import { $, el, plural } from './util.js';

const LANES_SHOWN = 64;
const PROBLEMS_SHOWN = 200;

/** Where the page's files come from; the one-file build brings its own. */
const files = globalThis.OPENTSP_FILES ?? {
  worker: () => new URL('./worker.js', import.meta.url),
  bytes: async path => {
    const r = await fetch(new URL(`../${path}`, import.meta.url));
    if (!r.ok) throw new Error(`${path}: ${r.status} ${r.statusText}`);
    return new Uint8Array(await r.arrayBuffer());
  },
};
const text = async path => new TextDecoder().decode(await files.bytes(path));

/** The diagnostics a first program meets, in plain words. The specification's text of every code comes after it. */
const PLAIN = {
  'OTS-E-TIM-001': 'The instruction read a stream, but no value was passing its unit in that cycle. It runs too early or too late, or nothing was sent.',
  'OTS-E-DIR-001': 'The value moves away from this unit. Its writer has to be on the other side, or the stream has to run in the other direction (E or W).',
  'OTS-E-SRF-002': 'Two instructions put a value in the same place of one stream in the same cycle.',
  'OTS-E-MEM-001': 'A memory slice cannot read and write in the same bank in one cycle.',
};

const editors = {
  program: new Editor($('pane-ots'), { language: 'ots', label: 'Program', id: 'source' }),
  data: new Editor($('pane-data'), { language: 'data', label: 'Data sheet', id: 'sheet' }),
};
const TABS = { program: 'tab-ots', data: 'tab-data' };
const NAMES = { program: 'program', data: 'data sheet' };

let sim = null;
let reference = { diagnostics: {}, lints: {} };
let catalogue = [];
/** The example as it was loaded, to know whether the text was edited. */
let loaded = { source: '', data: '' };
let running = false;
/** Counts edits and runs: an answer to an older text is dropped. */
let edition = 0;
let typing = 0;

function status(line, detail = '', kind = '') {
  $('status').replaceChildren(line, ...(detail ? [el('small', {}, detail)] : []));
  $('status').className = kind;
}

const READY = ['Ready to run', 'Press Run, or Ctrl+Enter. The simulator works in this tab; nothing is sent to a server.'];

function busy(on) {
  running = on;
  $('run').textContent = on ? 'Stop' : 'Run';
}

// ---- tabs

function select(tab) {
  for (const t of document.querySelectorAll('[role=tab]')) {
    const on = t === tab;
    t.setAttribute('aria-selected', on);
    t.tabIndex = on ? 0 : -1;
    $(t.getAttribute('aria-controls')).hidden = !on;
  }
}

function showLine(place, line) {
  select($(TABS[place]));
  editors[place].reveal(line, true);
}

const lineLink = (place, line) => el('button', { class: 'link', onclick: () => showLine(place, line) }, `${place === 'data' ? 'data, ' : ''}line ${line}`);

// ---- problems

/** The problems of a reply as {kind, place, line, code, message, more, where}. */
function problemsOf(summary) {
  const official = code => reference.diagnostics[code] ?? reference.lints[code] ?? '';
  const refusal = (p, kind) => ({ kind, place: p.place, line: p.line, code: p.code, message: p.message });
  const queues = new Map(summary.machine?.queues.map(q => [q.id, q.name]));
  const event = kind => d => ({
    kind,
    place: 'program',
    line: d.line,
    code: d.code,
    message: PLAIN[d.code] ?? official(d.code),
    more: PLAIN[d.code] && official(d.code),
    where: `cycle ${d.cycle.toLocaleString('en')}, ${queues.get(d.queue) ?? 'CU'}`,
  });
  return [
    ...(summary.ok ? [] : [refusal(summary.error, 'error')]),
    ...(summary.recording?.diagnostics ?? []).map(event('error')),
    ...summary.warnings.map(w => refusal(w, 'warning')),
    ...(summary.recording?.lints ?? []).map(event('warning')),
  ];
}

function showProblems(problems) {
  for (const [place, editor] of Object.entries(editors)) {
    editor.mark(
      problems.filter(p => p.place === place && p.line).map(p => ({ line: p.line, kind: p.kind, text: [p.code, p.message].filter(Boolean).join(': ') })),
    );
  }
  $('problems').hidden = !problems.length;
  $('problem-list').replaceChildren(
    ...problems.slice(0, PROBLEMS_SHOWN).map(p =>
      el(
        'li',
        { class: p.kind },
        el('p', { class: 'where' }, p.line ? lineLink(p.place, p.line) : null, p.where && el('span', {}, p.where), p.code && el('code', {}, p.code)),
        el('p', {}, p.message),
        p.more && el('p', { class: 'quiet' }, `In the specification: ${p.more}.`),
      ),
    ),
    ...(problems.length > PROBLEMS_SHOWN ? [el('li', { class: 'quiet' }, `The first ${PROBLEMS_SHOWN} of ${problems.length.toLocaleString('en')}.`)] : []),
  );
}

// ---- results

/** The values of a word, lane 0 first; lanes that differ from `other` are marked. */
function lanes(label, values, other = null) {
  const box = el('div', { class: 'lanes' });
  const fill = n =>
    box.replaceChildren(
      ...(label ? [el('b', {}, label)] : []),
      ...values.slice(0, n).map((v, k) => el('span', { title: `lane ${k}`, class: other && other[k] !== v ? 'wrong' : null }, v)),
      ...(n < values.length ? [el('button', { class: 'link', onclick: () => fill(values.length) }, `all ${values.length} lanes`)] : []),
    );
  fill(LANES_SHOWN);
  return box;
}

function showResults(s) {
  const wrong = r => r.ok === false;
  const words = [...s.results.filter(wrong), ...s.results.filter(r => !wrong(r))].map(r =>
    el(
      'div',
      { class: 'result' },
      el(
        'h3',
        {},
        el('button', { class: 'link', title: `data sheet, line ${r.line}`, onclick: () => showLine('data', r.line) }, el('code', {}, r.target)),
        el('small', {}, r.type),
        r.ok === undefined ? null : r.ok ? el('span', { class: 'ok' }, '✓ as expected') : el('span', { class: 'no' }, `✗ differs, first in lane ${r.first_wrong}`),
      ),
      ...(wrong(r) ? [lanes('got', r.values, r.expected), lanes('expected', r.expected)] : [lanes('', r.values)]),
    ),
  );
  const sent = s.egress.map(e =>
    el('div', { class: 'result' }, el('h3', {}, 'Vector sent to the host', el('small', {}, `hex, cycle ${e.cycle.toLocaleString('en')}`)), lanes('', e.hex.match(/../g) ?? [])),
  );
  const none = el('p', { class: 'quiet' }, 'The data sheet asks for no words. Add a line such as ', el('code', {}, 'show 44:0x9 as i8'), ' on the Data tab to see one here.');
  $('results').hidden = false;
  $('results').classList.remove('stale');
  $('result-list').replaceChildren(...(words.length + sent.length ? [...words, ...sent] : [none]));
}

// ---- checking and running

const request = () => ({ source: editors.program.value, data: editors.data.value });

function refused(summary) {
  const p = summary.error;
  status(`The ${NAMES[p.place] ?? p.place} has a mistake${p.line ? ` in line ${p.line}` : ''}`, 'Nothing was run.', 'bad');
  showProblems(problemsOf(summary));
  $('results').hidden = true;
}

function finished(s, ms) {
  showProblems(problemsOf(s));
  showResults(s);
  const ran = `Ran ${plural(s.last_cycle === null ? 0 : s.last_cycle + 1, 'cycle')}`;
  const n = s.diagnostic_count;
  const met = s.expectations_met;
  let head;
  if (s.error) head = `The run ended early: ${s.error.message}`;
  else if (n) head = `${ran} with ${plural(n, 'problem')}${met === null ? '' : met ? '; the results are as expected' : '; a result is not the expected one'}`;
  else head = `${ran}${met === null ? '' : met ? '. Every result is as expected' : '. A result is not the expected one'}`;
  const detail = [
    `${s.machine.profile} machine, ${s.machine.vlanes} lanes`,
    plural(s.recording.counts.executed, 'instruction'),
    `simulated in ${ms < 1000 ? `${Math.max(1, Math.round(ms))} ms` : `${(ms / 1000).toFixed(1)} s`}`,
  ];
  status(head, detail.join(' · '), s.error || n || met === false ? 'bad' : met ? 'good' : '');
}

/** Call the simulator for the text as it is now. Returns null when an edit or a stop made the answer useless. */
async function ask(op, progress) {
  sim.stop();
  const mine = ++edition;
  try {
    const { summary } = await sim.call(op, request(), [], c => mine === edition && progress?.(c));
    return mine === edition ? summary : null;
  } catch (e) {
    if (mine !== edition || e instanceof Stopped) return null;
    showProblems([]);
    $('results').hidden = true;
    status('The simulator failed', e.message, 'bad');
    return null;
  } finally {
    if (mine === edition) busy(false);
  }
}

async function run() {
  if (!sim) return;
  clearTimeout(typing);
  $('notice').hidden = true;
  const began = performance.now();
  const slow = setTimeout(() => status('Running…'), 250);
  busy(true);
  const s = await ask('run', c => status('Running…', `cycle ${c.toLocaleString('en')}`));
  clearTimeout(slow);
  if (!s) return;
  if (s.ok) finished(s, performance.now() - began);
  else refused(s);
}

function stop() {
  edition++;
  sim.stop();
  busy(false);
  $('results').hidden = true;
  status('Stopped', 'Press Run to start again.');
}

/** After an edit: look for mistakes, and say that the results are those of the earlier text. */
async function check() {
  const s = await ask('check');
  if (!s) return;
  if (!s.ok) return refused(s);
  showProblems(problemsOf(s));
  if ($('results').hidden) status(...READY);
  else status('Edited since the last run', 'Press Run to see what the program does now.');
}

function changed() {
  edition++; // an answer on its way is about the older text
  if (running) {
    sim.stop();
    busy(false);
    status('Stopped', 'The program was edited during the run.');
  }
  $('results').classList.add('stale');
  clearTimeout(typing);
  typing = setTimeout(() => sim && check(), 350);
}

// ---- examples

function load(project) {
  clearTimeout(typing);
  edition++;
  sim.stop();
  busy(false);
  loaded = { source: project.source, data: project.data };
  editors.program.value = project.source;
  editors.data.value = project.data;
  select($('tab-ots'));
  showProblems([]);
  $('results').hidden = true;
  status(...READY);
}

/** Load an example. Edits it replaces can be brought back. */
async function loadExample(id) {
  const x = catalogue.find(e => e.id === id);
  const before = request();
  const edited = before.source !== loaded.source || before.data !== loaded.data;
  const [source, other] = await Promise.all([text(`examples/${x.source}`), files.bytes(`examples/${x.data ?? x.case}`)]);
  let project = { source, data: x.data && new TextDecoder().decode(other) };
  if (x.case) {
    sim.stop();
    const { summary } = await sim.call('open', { kind: 'case' }, [other, new TextEncoder().encode(source)]);
    if (!summary.ok) throw new Error(summary.error.message);
    project = summary;
  }
  if ($('example').value !== id) return; // another one was chosen meanwhile
  load(project);
  $('notice').hidden = !edited;
  if (edited) {
    const back = () => {
      load(before);
      loaded = { source: null, data: null }; // it is not an example's text
      $('example').value = '';
      $('notice').hidden = true;
    };
    $('notice').replaceChildren('The example replaced your edited program. ', el('button', { onclick: back }, 'Bring it back'));
  }
}

// ---- wiring

const act = f => async (...a) => {
  try {
    await f(...a);
  } catch (e) {
    if (!(e instanceof Stopped)) status('That did not work', e.message, 'bad');
  }
};

for (const editor of Object.values(editors)) editor.onchange = changed;
editors.program.online = n => editors.program.reveal(n, true);
editors.data.online = n => editors.data.reveal(n, true);

const tabs = [...document.querySelectorAll('[role=tab]')];
for (const t of tabs) {
  t.addEventListener('click', () => select(t));
  t.addEventListener('keydown', e => {
    if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
    const other = tabs[1 - tabs.indexOf(t)];
    other.focus();
    select(other);
  });
}

$('run').onclick = () => (running ? stop() : run());
$('example').onchange = act(e => loadExample(e.target.value));
document.addEventListener('keydown', e => {
  if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
    e.preventDefault();
    run();
  }
});

try {
  const [wasm, list, known] = await Promise.all([files.bytes('tsp_iss_web.wasm'), text('examples/index.json'), text('reference.json')]);
  const ready = await Simulator.load(wasm, files.worker());
  reference = JSON.parse(known);
  catalogue = JSON.parse(list);
  $('example').append(
    el('option', { value: '', disabled: true, hidden: true }, 'Your program'),
    ...[...new Set(catalogue.map(x => x.group))].map(name =>
      el('optgroup', { label: name }, ...catalogue.filter(x => x.group === name).map(x => el('option', { value: x.id }, x.title))),
    ),
  );
  $('example').value = catalogue[0].id;
  sim = ready;
  await loadExample(catalogue[0].id);
  $('example').disabled = $('run').disabled = false;
} catch (e) {
  status('The simulator could not be loaded', e.message, 'bad');
}
