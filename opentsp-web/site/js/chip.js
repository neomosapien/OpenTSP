// The chip as a floorplan on a picture of its die: a cell per instruction queue, and under them the units, crossed by the two
// rows of streams with every value in the register it is in at the cycle shown. A unit at work lights up.
import { dieShot, glow } from './die.js';
import { lowerBound } from './recording.js';
import { cross, surface } from './util.js';

const HEAD = 112;
const GAP = 24;
/** The room for the numbers of the streams, and the pads around the units. */
const SIDE = 24;
const MARGIN = 6;
const RING = 10;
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

/** The colours on the die. It is dark in both themes. */
const DIE = { ink: '#ffffff', soft: '#a9a7ae', dark: '#0a0a0c', cell: 'rgba(12, 12, 15, .72)', edge: 'rgba(255, 255, 255, .26)', wait: '#a9a7ae', signal: '#ff3b52', streams: ['#7cc7ff', '#ffb04d'] };

/** What each kind of unit does, for the reader who points at it. */
const ABOUT = {
  MXM: 'Matrix unit: holds weights and multiplies them with vectors.',
  SXM: 'Switch unit: moves and rearranges lanes, and links chips.',
  MEM: 'Memory: 44 slices of SRAM on each side of the chip.',
  VXM: 'Vector unit: 16 ALUs that work on every lane at once.',
};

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
  #die = null;
  #rebuild = 0;
  #glows = null;
  #layout = null;
  #hits = [];

  constructor(canvas) {
    this.canvas = canvas;
    this.machine = null;
    this.recording = null;
    this.cycle = 0;
    this.part = 0;
    /** While a run plays fast: how much each queue did of late, 0 to 1. Otherwise null. */
    this.heat = null;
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

  /** The run went on over the cycles `from` to `to` at once: what worked in them glows, and fades later. */
  warm(from, to) {
    this.heat ??= new Map();
    for (const [q, x] of this.heat) x < 0.06 ? this.heat.delete(q) : this.heat.set(q, x * 0.84);
    const { cycle, queue } = this.recording.exec;
    const worked = new Map();
    for (let i = lowerBound(cycle, from); i < cycle.length && cycle[i] <= to; i++) worked.set(queue[i], (worked.get(queue[i]) ?? 0) + 1);
    // by the share of the cycles; the root lets a little work be seen
    for (const [q, x] of worked) this.heat.set(q, Math.max(this.heat.get(q) ?? 0, Math.min(1, Math.sqrt(x / (to - from + 1)))));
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
    if (best || !this.#layout) return best;
    const b = this.#layout.parts.find(p => x >= p.x0 && x < p.x1);
    return b && y > MARGIN && y < box.height - MARGIN ? { kind: 'unit', name: b.name, about: ABOUT[b.name.slice(0, 3)] } : null;
  }

  #place(w, h) {
    const n = this.machine.registers;
    const left = SIDE + RING;
    const step = (w - left - RING - MARGIN) / n;
    const x = p => left + (p + 0.5) * step;
    const lane = Math.max(3, (h - HEAD - 2 * GAP - RING - MARGIN - 6) / (2 * STREAMS));
    const y = (row, s) => HEAD + GAP + (row === 0 ? 0 : STREAMS * lane + GAP) + s * lane;
    const cells = new Map();
    const parts = blocks(this.machine).map(b => {
      const x0 = x(b.from - 0.5) + step / 2;
      const x1 = x(b.to - 0.5) + step / 2;
      const top = 38;
      const bottom = HEAD - 6;
      const inner = x1 - x0 - 6;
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
        // the place of the slice among the four of its station
        const slice = isMem ? (west ? 3 - r : r) : null;
        cells.set(q.id, { x: x0 + 3 + c * cw, y: top + r * ch, w: cw - 1.5, h: ch - 1.5, queue: q, slice, block: b.name });
      });
      return { ...b, x0, x1 };
    });
    return { w, h, x, y, step, lane, cells, parts };
  }

  /** The picture of the die for the layout. While the box changes its size the old one is stretched. */
  #silicon(l) {
    const scale = Math.min(2, window.devicePixelRatio || 1);
    const key = [l.w, l.h, scale, this.machine.profile].join();
    if (this.#die?.key === key) return this.#die.picture;
    const make = () => {
      const { w, h, parts, step } = l;
      const frame = { x: SIDE, y: MARGIN, w: w - SIDE - MARGIN, h: h - 2 * MARGIN };
      const body = { top: HEAD, bottom: h - MARGIN - RING - 2 };
      this.#die = { key, picture: dieShot({ w, h, scale, parts, step, body, frame, superlanes: this.machine.superlanes }), profile: this.machine.profile };
    };
    clearTimeout(this.#rebuild);
    if (this.#die?.profile === this.machine.profile) {
      this.#rebuild = setTimeout(() => {
        make();
        this.draw();
      }, 150);
    } else make();
    return this.#die.picture;
  }

  draw() {
    if (!this.canvas.clientWidth) return;
    const { g, w, h } = surface(this.canvas);
    if (!this.machine) return;
    const l = (this.#layout ??= this.#place(w, h));
    const n = this.machine.registers;
    const font = getComputedStyle(this.canvas).fontFamily;
    this.#glows ??= DIE.streams.map(glow);
    this.#hits = [];

    const rec = this.recording;
    const busy = new Map(this.heat);
    if (!this.heat) for (const i of rec?.executing(this.cycle) ?? []) busy.set(rec.exec.queue[i], 1);
    const waiting = rec ? rec.waiting(this.cycle) : new Map();
    const wrong = new Set((rec?.summary.recording.diagnostics ?? []).filter(d => d.cycle === this.cycle).map(d => d.queue));

    const die = this.#silicon(l);
    g.drawImage(die, 0, 0, w, h);
    const low = h - MARGIN - RING - 2;
    // a run dims the silicon, so that what works stands out
    if (rec) {
      g.fillStyle = 'rgba(6, 6, 9, .42)';
      g.fillRect(l.parts[0].x0, HEAD, l.parts.at(-1).x1 - l.parts[0].x0, low - HEAD);
    }

    // the units at work, lit: a slice of the memory by itself, the others as a whole
    const light = (x, y, wide, high, much) => {
      const [kx, ky] = [die.width / w, die.height / h];
      g.globalAlpha = much;
      g.drawImage(die, x * kx, y * ky, wide * kx, high * ky, x, y, wide, high);
    };
    g.globalCompositeOperation = 'lighter';
    const blocksLit = new Map();
    const stations = new Map();
    for (const [id, much] of busy) {
      const cell = l.cells.get(id);
      if (!cell) continue;
      if (cell.slice === null) blocksLit.set(cell.block, Math.max(much, blocksLit.get(cell.block) ?? 0));
      const { read, write } = cell.queue;
      for (const row of [0, 1]) {
        for (const gap of new Set([read[row], write[row]])) {
          if (gap === null) continue;
          const x = l.x(position(row, gap, n)) - l.step / 2;
          const y = l.y(row, 0) - 3;
          const high = STREAMS * l.lane + 6;
          // many queues can share a station
          if (cell.slice === null) stations.set(`${x} ${y}`, Math.max(much, stations.get(`${x} ${y}`) ?? 0));
          else {
            const wide = l.step / 4;
            light(x + cell.slice * wide, y, wide, high, much);
            g.globalAlpha = 1;
            g.fillStyle = `rgba(255, 255, 255, ${0.16 * much})`;
            g.fillRect(x + cell.slice * wide, y, wide, high);
          }
        }
      }
    }
    for (const [at, much] of stations) {
      const [x, y] = at.split(' ').map(Number);
      g.globalAlpha = 1;
      g.fillStyle = `rgba(255, 255, 255, ${0.22 * much})`;
      g.fillRect(x, y, l.step, STREAMS * l.lane + 6);
    }
    for (const b of l.parts) if (blocksLit.has(b.name)) light(b.x0, HEAD, b.x1 - b.x0, low - HEAD, blocksLit.get(b.name));
    g.globalAlpha = 1;
    g.globalCompositeOperation = 'source-over';

    g.textBaseline = 'alphabetic';
    g.textAlign = 'center';
    for (const b of l.parts) {
      g.fillStyle = DIE.ink;
      g.font = `600 ${w < 480 ? 10 : 12}px ${font}`;
      const wide = g.measureText(b.name).width < b.x1 - b.x0 - 4;
      g.fillText(wide ? b.name : b.name.slice(0, 3), (b.x0 + b.x1) / 2, 31, b.x1 - b.x0 - 2);
    }
    for (const [id, cell] of l.cells) {
      const much = busy.get(id) ?? 0;
      const box = [cell.x, cell.y, cell.w, cell.h];
      g.fillStyle = wrong.has(id) ? DIE.signal : DIE.cell;
      g.fillRect(...box);
      if (wrong.has(id)) cross(g, cell.x + cell.w / 2, cell.y + cell.h / 2, Math.min(cell.w, cell.h) / 2 - 3, DIE.ink);
      else {
        g.strokeStyle = DIE.edge;
        g.lineWidth = 0.75;
        g.strokeRect(cell.x + 0.4, cell.y + 0.4, cell.w - 0.8, cell.h - 0.8);
        if (much) {
          g.globalAlpha = much;
          g.fillStyle = DIE.ink;
          g.fillRect(...box);
          g.globalAlpha = 1;
        } else if (waiting.has(id)) {
          g.fillStyle = DIE.wait;
          g.fillRect(cell.x, cell.y + cell.h - 3, cell.w, 3);
        }
      }
      this.#hits.push({ ...cell, kind: 'queue' });
    }

    // the streams
    for (const row of [0, 1]) {
      const y0 = l.y(row, 0);
      const words = row ? '← W streams run west' : 'E streams run east →';
      g.font = `600 12px ${font}`;
      g.textAlign = 'left';
      const wide = g.measureText(words).width;
      g.fillStyle = 'rgba(6, 6, 9, .72)';
      g.fillRect(l.parts[0].x0, y0 - 20, wide + 14, 16);
      g.fillStyle = DIE.streams[row];
      g.fillText(words, l.parts[0].x0 + 7, y0 - 8);
      g.font = `10px ${font}`;
      g.textAlign = 'right';
      for (let s = 0; s < STREAMS; s += 8) {
        const y = l.y(row, s) + l.lane / 2;
        g.fillStyle = DIE.soft;
        g.fillText(String(s), SIDE - 5, y + 3.5);
        g.fillStyle = 'rgba(255, 255, 255, .2)';
        g.fillRect(l.x(-0.5), Math.round(y), n * l.step, 0.75);
      }
    }
    if (!rec) return;

    const size = Math.max(2.5, l.lane - 1.4);
    const pill = v => {
      const dir = v.row === 0 ? 1 : -1;
      const x = l.x(position(v.row, v.gap, n) + dir * this.part) - l.step * 0.42;
      const y = l.y(v.row, v.stream) + (l.lane - size) / 2;
      const box = { x, y, w: l.step * 0.84, h: size };
      this.#hits.push({ ...box, kind: 'value', ...v });
      return box;
    };
    const flowing = [...rec.flowing(this.cycle)].map(v => [v, pill(v)]);
    g.globalCompositeOperation = 'lighter';
    for (const [v, b] of flowing) g.drawImage(this.#glows[v.row], b.x - b.w * 0.7, b.y - 7, b.w * 2.4, b.h + 14);
    g.globalCompositeOperation = 'source-over';
    for (const [v, b] of flowing) {
      g.fillStyle = DIE.streams[v.row];
      g.fillRect(b.x, b.y, b.w, b.h);
      if (this.picked && this.picked.value === v.value) {
        g.strokeStyle = DIE.ink;
        g.lineWidth = 2;
        g.strokeRect(b.x - 2, b.y - 2, b.w + 4, b.h + 4);
      }
    }
    for (const v of rec.written(this.cycle)) {
      const b = pill(v);
      g.strokeStyle = DIE.streams[v.row];
      g.lineWidth = 1.5;
      g.fillStyle = DIE.dark;
      g.fillRect(b.x, b.y, b.w, b.h);
      g.strokeRect(b.x, b.y, b.w, b.h);
    }
  }
}
