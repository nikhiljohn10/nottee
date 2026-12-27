'use strict';
// Makes nottee's loading animation, app/assets/loading-dark.gif and
// loading-light.gif: the bars of a voice settle into three written lines, the
// lines of nottee's icon, and start to speak again. Run it after a change:
//
//     node scripts/make-loading-gif.js
//
// Everything is drawn and encoded here, so nothing has to be installed.

const fs = require('node:fs');
const path = require('node:path');

const WIDTH = 200, HEIGHT = 88, SCALE = 2;           // shown at 200 x 88, drawn twice as large
const FRAMES = 88, DELAY = 3;                         // 3 hundredths of a second each: 2.64 s
const BARS = 9, BAR = 8;
const LINES = [[108, 14], [76, 9], [92, 9]];          // width and height, as in the icon
const THEMES = {
  dark: { paper: 0x12151c, lines: [0xffe14a, 0xf3f5f8, 0x7f8694] },
  light: { paper: 0xf3f5f8, lines: [0xffd52b, 0x1b2233, 0x8d95a5] },
};

const clamp = (x) => Math.max(0, Math.min(1, x));
const ease = (x) => { const t = clamp(x); return t < 0.5 ? 4 * t ** 3 : 1 - (-2 * t + 2) ** 3 / 2; };
const mix = (a, b, t) => a + (b - a) * t;
const rgb = (c) => [c >> 16, (c >> 8) & 255, c & 255];

// Bar number i at time t (0 to 1): where it is and how large. The loop starts
// and ends with the written lines, so a picture standing still shows those.
// Between a line and a bar everything is a dot for a moment: a part of a line
// shrinks to a dot, the dot moves to its place, and there it grows to a bar.
function bar(i, t) {
  const late = i * 0.007;
  const k = clamp((t - 0.12 - late) / 0.2) - clamp((t - 0.66 - late) / 0.22);
  const dot = ease(k / 0.4), move = ease((k - 0.25) / 0.5), voice = ease((k - 0.6) / 0.4);
  const swell = Math.sin(Math.PI * (i + 1) / (BARS + 1));
  const speak = 0.5 + 0.5 * Math.sin(2 * Math.PI * (t * 5 + i * 0.29)) * Math.cos(2 * Math.PI * (t * 2 - i * 0.17));
  const row = i % 3, part = Math.floor(i / 3);
  const [width, height] = LINES[row];
  const lap = part < 2 ? height : 0;                  // the parts of a line overlap, so no gap shows
  const w = mix(width / 3 + lap, BAR, dot);
  const h = mix(mix(height, BAR, dot), 12 + 56 * swell * speak, voice);
  const x = mix((WIDTH - LINES[0][0]) / 2 + part * width / 3, (WIDTH - BARS * BAR * 2 + BAR) / 2 + i * BAR * 2, move);
  const middle = mix([25, 46.5, 65.5][row], HEIGHT / 2, move);
  return { x, y: middle - h / 2, w, h, r: Math.min(w, h, 8) / 2, row };
}

function draw(t, theme) {
  const w = WIDTH * SCALE, h = HEIGHT * SCALE;
  const out = new Array(w * h);
  const bars = Array.from({ length: BARS }, (_, i) => bar(i, t));
  const paper = rgb(theme.paper), inks = theme.lines.map(rgb);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let c = paper;
      for (const b of bars) {
        const cx = Math.abs((x + 0.5) / SCALE - b.x - b.w / 2) - b.w / 2 + b.r;
        const cy = Math.abs((y + 0.5) / SCALE - b.y - b.h / 2) - b.h / 2 + b.r;
        const away = Math.hypot(Math.max(cx, 0), Math.max(cy, 0)) + Math.min(Math.max(cx, cy), 0) - b.r;
        const cover = Math.round(clamp(0.5 - away * SCALE) * 12) / 12;
        if (cover) c = c.map((v, k) => Math.round(mix(v, inks[b.row][k], cover)));
      }
      out[y * w + x] = (c[0] << 16) | (c[1] << 8) | c[2];
    }
  }
  return out;
}

// The compression of GIF (LZW), as the format describes it.
function pack(pixels) {
  const out = [];
  let bits = 0, held = 0, size = 9, next = 258, table = new Map();
  const put = (code) => { held |= code << bits; bits += size; while (bits >= 8) { out.push(held & 255); held >>= 8; bits -= 8; } };
  put(256);
  let run = pixels[0];
  for (let i = 1; i < pixels.length; i++) {
    const key = run * 256 + pixels[i];
    if (table.has(key)) { run = table.get(key); continue; }
    put(run);
    if (next === 4096) { put(256); table = new Map(); next = 258; size = 9; }
    else { if (next === 1 << size) size++; table.set(key, next++); }
    run = pixels[i];
  }
  put(run);
  put(257);
  if (bits) out.push(held & 255);
  return out;
}

function gif(theme) {
  const frames = Array.from({ length: FRAMES }, (_, i) => draw(i / FRAMES, theme));
  const count = new Map();
  for (const frame of frames) for (const c of frame) count.set(c, (count.get(c) || 0) + 1);
  const colours = [...count].sort((a, b) => b[1] - a[1]).slice(0, 256).map(([c]) => c);
  const index = new Map(colours.map((c, i) => [c, i]));
  const nearest = (c) => {
    const [r, g, b] = rgb(c);
    let best = 0, least = Infinity;
    colours.forEach((o, i) => { const [x, y, z] = rgb(o); const d = (r - x) ** 2 + (g - y) ** 2 + (b - z) ** 2; if (d < least) { least = d; best = i; } });
    index.set(c, best);
    return best;
  };
  const short = (n) => [n & 255, n >> 8];
  const out = [...Buffer.from('GIF89a'), ...short(WIDTH * SCALE), ...short(HEIGHT * SCALE), 0xf7, 0, 0];
  for (let i = 0; i < 256; i++) out.push(...rgb(colours[i] || 0));
  out.push(0x21, 0xff, 11, ...Buffer.from('NETSCAPE2.0'), 3, 1, 0, 0, 0);   // again and again
  for (const frame of frames) {
    out.push(0x21, 0xf9, 4, 4, ...short(DELAY), 0, 0, 0x2c, 0, 0, 0, 0, ...short(WIDTH * SCALE), ...short(HEIGHT * SCALE), 0, 8);
    const data = pack(frame.map((c) => (index.has(c) ? index.get(c) : nearest(c))));
    for (let i = 0; i < data.length; i += 255) { const part = data.slice(i, i + 255); out.push(part.length); for (const byte of part) out.push(byte); }
    out.push(0);
  }
  out.push(0x3b);
  return Buffer.from(out);
}

for (const [name, theme] of Object.entries(THEMES)) {
  const file = path.join(__dirname, '..', 'app', 'assets', `loading-${name}.gif`);
  const data = gif(theme);
  fs.writeFileSync(file, data);
  console.log(`${path.relative(process.cwd(), file)}  ${Math.round(data.length / 1024)} KB`);
}
