// The chip as a floorplan: a cell per instruction queue, and under the units the two rows of streams with every value in
// the register it is in at the cycle shown.
import { cross, palette, surface } from './util.js';

const HEAD = 104;
const GAP = 22;
const STREAMS = 32;
const BLOCKS = [
  [/^MXM_W/, 'MXM W'],
  [/^(SXM|C2C)_W/, 'SXM W'],
  [/^MEM_W/, 'MEM W'],
  [/^VXM/, 'VXM'],
  [/^MEM_E/, 'MEM E'],
  [/^(SXM|C2C)_E/, 'SXM E'],
  [/^MXM_E/, 'MXM E'],
];

/** Where a gap of a row is, counted in registers from the west edge. */
export const position = (row, gap, registers) => (row === 0 ? gap : registers - 1 - gap);

/** The blocks of the floorplan: name, the registers it spans, its queues. */
export function blocks(machine) {
  const n = machine.registers;
  const found = BLOCKS.map(([re, name]) => {
    const queues = machine.queues.filter(q => re.test(q.unit));
    const at = queues.flatMap(q =>
      [q.read, q.write].flatMap(([e, w]) => [e === null ? null : position(0, e, n), w === null ? null : position(1, w, n)]),
    );
    const known = at.filter(x => x !== null);
    return { name, queues, lo: Math.min(...known), hi: Math.max(...known) };
  }).filter(b => b.queues.length && b.lo <= b.hi);
  found.sort((a, b) => a.lo + a.hi - b.lo - b.hi);
  // neighbours share the space between them
  found.forEach((b, k) => {
    b.from = k ? found[k - 1].to : -0.5;
    b.to = k + 1 < found.length ? (b.hi + found[k + 1].lo) / 2 : n - 0.5;
  });
  return found;
}

export class Chip {
  #layout = null;
  #hits = [];

  constructor(canvas) {
    this.canvas = canvas;
    this.machine = null;
    this.recording = null;
    this.cycle = 0;
    this.part = 0;
    this.picked = null;
    this.onpick = () => {};
    this.onhover = () => {};
    this.resized = new ResizeObserver(() => {
      this.#layout = null;
      this.draw();
    });
    this.resized.observe(canvas);
    canvas.addEventListener('pointermove', e => this.onhover(this.#hit(e), e));
    canvas.addEventListener('pointerleave', e => this.onhover(null, e));
    canvas.addEventListener('click', e => {
      const h = this.#hit(e);
      if (h) this.onpick(h);
    });
  }

  show(machine, recording) {
    this.machine = machine;
    this.recording = recording;
    this.#layout = null;
  }

  #hit(e) {
    const box = this.canvas.getBoundingClientRect();
    const x = e.clientX - box.left;
    const y = e.clientY - box.top;
    // the last drawn is on top; a little slack makes a value of five pixels a target for a finger
    const near = h => Math.max(h.x - x, x - h.x - h.w, 0) + Math.max(h.y - y, y - h.y - h.h, 0);
    let best = null;
    let d = 5;
    for (const h of this.#hits) {
      const k = near(h);
      if (k < d) [best, d] = [h, k];
    }
    return best;
  }

  #place(w, h) {
    const n = this.machine.registers;
    const left = 30;
    const step = (w - left - 6) / n;
    const x = p => left + (p + 0.5) * step;
    const lane = Math.max(3, (h - HEAD - 2 * GAP - 4) / (2 * STREAMS));
    const y = (row, s) => HEAD + GAP + (row === 0 ? 0 : STREAMS * lane + GAP) + s * lane;
    const cells = new Map();
    const parts = blocks(this.machine).map(b => {
      const x0 = x(b.from - 0.5) + step / 2;
      const x1 = x(b.to - 0.5) + step / 2;
      const top = 20;
      const bottom = HEAD - 4;
      const inner = x1 - x0 - 4;
      const isMem = b.name.startsWith('MEM');
      const west = b.name.endsWith('W');
      const count = b.queues.length;
      let rows = 4;
      if (!isMem) {
        rows = 1;
        while (rows < 8 && inner / Math.ceil(count / rows) < 11) rows++;
      }
      const cols = Math.ceil(count / rows);
      const cw = inner / cols;
      const ch = Math.min(18, (bottom - top) / rows);
      b.queues.forEach((q, k) => {
        // MEM slices stand in columns of four that share their stations, the lowest slice next to the VXM
        let c = Math.floor(k / rows);
        if (isMem && west) c = cols - 1 - c;
        const r = k % rows;
        cells.set(q.id, { x: x0 + 2 + c * cw, y: top + r * ch, w: cw - 1.5, h: ch - 1.5, queue: q });
      });
      return { ...b, x0, x1 };
    });
    return { w, h, x, y, step, lane, cells, parts };
  }

  draw() {
    if (!this.canvas.clientWidth) return;
    const { g, w, h } = surface(this.canvas);
    if (!this.machine) return;
    const l = (this.#layout ??= this.#place(w, h));
    const c = palette(this.canvas.parentElement);
    const n = this.machine.registers;
    const font = getComputedStyle(this.canvas).fontFamily;
    this.#hits = [];

    const rec = this.recording;
    const busy = rec ? new Set(rec.executing(this.cycle).map(i => rec.exec.queue[i])) : new Set();
    const waiting = rec ? rec.waiting(this.cycle) : new Map();
    const wrong = new Set((rec?.summary.recording.diagnostics ?? []).filter(d => d.cycle === this.cycle).map(d => d.queue));

    // the units, as bands that the streams pass under
    g.textBaseline = 'alphabetic';
    l.parts.forEach((b, k) => {
      if (k % 2) {
        g.fillStyle = c.panel;
        g.fillRect(b.x0, 0, b.x1 - b.x0, h);
      }
      g.fillStyle = c.ink;
      g.font = `700 ${w < 480 ? 10 : 12}px ${font}`;
      g.textAlign = 'center';
      const wide = g.measureText(b.name).width < b.x1 - b.x0 - 2;
      g.fillText(wide ? b.name : b.name.slice(0, 3), (b.x0 + b.x1) / 2, 13, b.x1 - b.x0);
    });
    for (const [id, cell] of l.cells) {
      const on = busy.has(id);
      g.fillStyle = wrong.has(id) ? c.signal : on ? c.ink : c.line;
      g.fillRect(cell.x, cell.y, cell.w, cell.h);
      if (wrong.has(id)) cross(g, cell.x + cell.w / 2, cell.y + cell.h / 2, Math.min(cell.w, cell.h) / 2 - 3, c['on-signal']);
      else if (!on && waiting.has(id)) {
        g.fillStyle = c.wait;
        g.fillRect(cell.x, cell.y + cell.h - 3, cell.w, 3);
      }
      this.#hits.push({ ...cell, kind: 'queue' });
    }

    // the stations of the units at work
    g.fillStyle = c.line;
    for (const id of busy) {
      const q = l.cells.get(id)?.queue;
      if (!q) continue;
      for (const row of [0, 1]) {
        for (const gap of new Set([q.read[row], q.write[row]])) {
          if (gap === null) continue;
          g.fillRect(l.x(position(row, gap, n)) - l.step / 2, l.y(row, 0) - 3, l.step, STREAMS * l.lane + 6);
        }
      }
    }

    // the streams
    g.font = `11px ${font}`;
    for (const row of [0, 1]) {
      g.fillStyle = row ? c.west : c.east;
      g.fillRect(4, l.y(row, 0) - 14, 10, 6);
      g.fillStyle = c.ink;
      g.textAlign = 'left';
      g.font = `700 12px ${font}`;
      g.fillText(row ? '← W streams run west' : 'E streams run east →', 20, l.y(row, 0) - 7);
      g.font = `10px ${font}`;
      g.textAlign = 'right';
      for (let s = 0; s < STREAMS; s++) {
        const y = l.y(row, s) + l.lane / 2;
        if (s % 8 === 0) {
          g.fillStyle = c.soft;
          g.fillText(String(s), 24, y + 3.5);
        }
        g.fillStyle = s % 8 === 0 ? c.faint : c.line;
        g.fillRect(l.x(-0.5), Math.round(y), n * l.step, 1);
      }
    }
    if (!rec) return;

    const size = Math.max(2.5, l.lane - 1.2);
    const pill = (v, moved) => {
      const dir = v.row === 0 ? 1 : -1;
      const x = l.x(position(v.row, v.gap, n) + (moved ? dir * this.part : 0)) - l.step * 0.42;
      const y = l.y(v.row, v.stream) + (l.lane - size) / 2;
      const box = { x, y, w: l.step * 0.84, h: size };
      this.#hits.push({ ...box, kind: 'value', ...v });
      return box;
    };
    for (const v of rec.flowing(this.cycle)) {
      const b = pill(v, true);
      g.fillStyle = v.row ? c.west : c.east;
      g.fillRect(b.x, b.y, b.w, b.h);
      if (this.picked && this.picked.value === v.value) {
        g.strokeStyle = c.ink;
        g.lineWidth = 2;
        g.strokeRect(b.x - 2, b.y - 2, b.w + 4, b.h + 4);
      }
    }
    for (const v of rec.written(this.cycle)) {
      const b = pill(v, true);
      g.strokeStyle = v.row ? c.west : c.east;
      g.lineWidth = 1.5;
      g.fillStyle = c.paper;
      g.fillRect(b.x, b.y, b.w, b.h);
      g.strokeRect(b.x, b.y, b.w, b.h);
    }
  }
}
