// The silicon under the floorplan: a picture in the style of a die shot, computed from the machine profile. Every memory slice,
// matrix plane, vector ALU and superlane of the profile is in it at its place along the streams. What the profile does not
// say, such as the wiring inside a unit, is texture. No such chip has been made.

/** The metal and oxide colours of the units, from the lit corner to the far one. */
const FILMS = {
  MEM: [[28, 150, 150], [70, 92, 196], [176, 84, 156]],
  VXM: [[196, 172, 84], [74, 146, 104], [36, 104, 122]],
  SXM: [[190, 104, 70], [136, 66, 112], [84, 66, 150]],
  MXM: [[214, 160, 82], [196, 92, 106], [116, 76, 164]],
};

/** A number in 0..1 that looks random and is the same every time. */
function hash(a, b) {
  let h = Math.imul(a | 0, 374761393) + Math.imul(b | 0, 668265263);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

/** Smooth noise: `hash` between whole numbers. */
function cloud(x, y) {
  const [i, j] = [Math.floor(x), Math.floor(y)];
  const ease = t => t * t * (3 - 2 * t);
  const [u, v] = [ease(x - i), ease(y - j)];
  const top = hash(i, j) * (1 - u) + hash(i + 1, j) * u;
  return top * (1 - v) + (hash(i, j + 1) * (1 - u) + hash(i + 1, j + 1) * u) * v;
}

/** How bright the structures of each unit are at (u, v) from its corner, in CSS pixels; `k` tells the units of one kind apart. */
const STRUCTURES = {
  // arrays of cells in macros, with their sense amplifiers across the middle and wiring between them
  MEM(u, v, { slice, macro }) {
    const s = Math.floor(u / slice);
    const m = Math.floor(v / macro);
    const [a, b] = [u - s * slice, (v - m * macro) / macro];
    if (a < Math.min(0.8, slice / 5)) return 0.3;
    if (b < 0.07) return 0.34 + 0.5 * hash(s * 7 + Math.floor(a), m);
    if (Math.abs(b - 0.53) < 0.035) return 1.4;
    return 0.8 + 0.16 * hash(s, m) + (Math.floor(v * 2) % 2 ? 0.07 : -0.04) + (Math.floor(b * 8) % 2 ? 0.06 : 0);
  },
  // two planes of multipliers, a dense and even grid
  MXM(u, v, { width, height }) {
    if (Math.abs(u - width / 2) < 1.5) return 0.25;
    if (Math.abs(v - height / 2) < 2) return 0.4 + 0.6 * hash(Math.floor(u / 2), 3);
    const [a, b] = [u % 3.5, v % 3.5];
    if (a < 0.9 || b < 0.9) return u % 28 < 0.9 || v % 28 < 0.9 ? 0.28 : 0.55;
    return 1.05 + 0.22 * hash(Math.floor(u / 3.5), Math.floor(v / 3.5));
  },
  // sixteen ALUs in four columns, each a sea of standard cells
  VXM(u, v, { width, height }) {
    const [cw, ch] = [width / 4, height / 8];
    const [c, r] = [Math.floor(u / cw), Math.floor(v / ch)];
    if (u - c * cw < 1 || v - r * ch < 1.2) return 0.22;
    const row = Math.floor(v / 1.5);
    const run = 2 + Math.floor(5 * hash(row, c));
    const block = hash(c * 5 + Math.floor((u - c * cw) / 5), r * 9 + Math.floor((v - r * ch) / 9));
    return 0.5 + 0.55 * hash(Math.floor(u / run), row) + 0.35 * (block > 0.7);
  },
  // the permuters: wires that cross
  SXM(u, v) {
    const down = hash(Math.floor(u / 1.2), Math.floor(v / 46 + 3 * hash(Math.floor(u / 1.2), 1)));
    const over = hash(Math.floor(u / 34 + 2 * hash(Math.floor(v / 1.4), 5)), Math.floor(v / 1.4) + 900);
    return 0.42 + 0.5 * Math.max(down * down, over > 0.72 ? over : 0) + (v % 40 < 1.2 ? 0.35 : 0);
  },
};

/**
 * The picture for a box of `w` by `h` CSS pixels at `scale`. `parts` are the blocks with their edges {name, x0, x1}, `step` is
 * the width of a register, and `body` the heights {top, bottom} between which the streams run, `superlanes` how many rows
 * the chip has. The frame around the blocks is `frame` = {x, y, w, h}.
 */
export function dieShot({ w, h, scale, parts, step, body, frame, superlanes }) {
  const [W, H] = [Math.round(w * scale), Math.round(h * scale)];
  const canvas = document.createElement('canvas');
  canvas.width = W;
  canvas.height = H;
  const g = canvas.getContext('2d');
  const image = g.createImageData(W, H);
  const out = image.data;
  const height = body.bottom - body.top;
  const rows = superlanes > 4 ? superlanes : 12;
  const right = frame.x + frame.w;
  const bottom = frame.y + frame.h;
  const ring = parts[0].x0 - frame.x;
  let part = 0;
  // one column after the other: a column stays in one block
  for (let i = 0; i < W; i++) {
    const x = (i + 0.5) / scale;
    if (x < frame.x || x >= right) continue;
    while (part + 1 < parts.length && x >= parts[part].x1) part++;
    const p = parts[part];
    const kind = p.name.slice(0, 3);
    const film = FILMS[kind];
    const u = x - p.x0;
    const sizes = { width: p.x1 - p.x0, height, slice: step / 4, macro: height / rows };
    const edge = Math.min(u, p.x1 - x);
    for (let j = 0; j < H; j++) {
      const y = (j + 0.5) / scale;
      if (y < frame.y || y >= bottom) continue;
      const o = 4 * (j * W + i);
      const [fx, fy] = [(x - frame.x) / frame.w, (y - frame.y) / frame.h];
      const rim = Math.min(x - frame.x, right - x, y - frame.y, bottom - y);
      let r, gr, b, lit;
      if (rim < ring) {
        // the seal ring and the bond pads
        const along = rim === y - frame.y || rim === bottom - y ? x : y;
        const pad = rim > ring * 0.36 && rim < ring * 0.82 && along % 7 < 4.4;
        [r, gr, b] = pad ? [214, 178, 112] : [52, 50, 60];
        lit = pad ? 0.72 + 0.3 * hash(Math.floor(along / 7), rim === x - frame.x ? 1 : 2) : rim < 1.2 ? 1.6 : 0.55;
      } else {
        // the hue drifts as the thickness of the oxide does
        let t = 2 * Math.min(1, Math.max(0, 0.4 * fx + 0.35 * fy + 0.9 * (cloud(x / 130, y / 110) - 0.5) + 0.12));
        if (kind === 'MXM' || kind === 'SXM') t = 2 * Math.min(1, Math.max(0, 0.75 * fy + 0.5 * (cloud(x / 60 + 40, y / 80) - 0.5) + 0.12));
        const k = t < 1 ? 0 : 1;
        const f = t - k;
        [r, gr, b] = [0, 1, 2].map(c => film[k][c] * (1 - f) + film[k + 1][c] * f);
        if (edge < 1.4) lit = 0.16;
        else if (y < body.top) {
          // the instruction control above the units: dark logic
          const row = Math.floor(y / 1.5);
          lit = 0.16 + 0.22 * hash(Math.floor(u / (2 + (row % 4))), row);
        } else if (y >= body.bottom) lit = 0.2 + 0.3 * hash(Math.floor(x / 2), Math.floor(y / 2));
        else {
          lit = STRUCTURES[kind](u, y - body.top, sizes);
          if (superlanes > 4 && (y - body.top) % (height / rows) < 0.8) lit *= 0.4;
        }
      }
      // light from the upper left, and a sheen across the die
      const sheen = Math.exp(-(((fx - 0.55 * fy - 0.3) / 0.16) ** 2)) + 0.6 * Math.exp(-(((fx - 0.55 * fy - 0.62) / 0.05) ** 2));
      const light = (0.76 - 0.15 * (fx + fy) + 0.3 * sheen) * lit * (0.95 + 0.1 * hash(i, j));
      const white = 20 * sheen * Math.min(1, lit);
      out[o] = r * light + white;
      out[o + 1] = gr * light + white;
      out[o + 2] = b * light + white + 5;
      out[o + 3] = 255;
    }
  }
  g.putImageData(image, 0, 0);
  return canvas;
}

/** A soft spot of light in a colour, to be drawn at any size. */
export function glow(colour) {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 64;
  const g = canvas.getContext('2d');
  const fade = g.createRadialGradient(32, 32, 0, 32, 32, 32);
  fade.addColorStop(0, colour);
  fade.addColorStop(1, 'transparent');
  g.globalAlpha = 0.75;
  g.fillStyle = fade;
  g.fillRect(0, 0, 64, 64);
  return canvas;
}
