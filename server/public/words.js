// "Edit transcript": the recording zoomed in, with every word under its sound
// and one track for each speaker. The owner selects words and moves them up or
// down to whoever said them; a word never moves sideways. Where somebody speaks
// and Whisper wrote nothing, words can be added: from what a second listen heard,
// or typed. Words can also be given to nobody: they are silent, stay in their
// place, faint, and nobody else reads them. A word stays on the track it was recorded
// on (`own`: the microphone), whoever said it. Nothing is stored before Save, which sends all of it at once
// (server/give.js).
//
// It takes the place of the waveform in the reader. The words on the screen
// are elements, so that they can glide from track to track; only those in view
// exist. The sound is drawn on a canvas. Playing stays the reader's work.

import * as colors from './colors.js';

const RULER = 22;
const WAVE = 84;
const BOTH = 112;            // ... with the microphone above the computer's sound
const GAP = 8;
const LABELS = 120;          // pixels for a second from which the words can be read
const NARROW = 12;           // ... and the least and the most that is offered
const WIDE = 700;
const START = 190;
const NEAR = 22;             // how far a word may lie beside its sound
const PAD = 12;              // room at both sides of a text
const SPACE = 2;
const BAR = 4;               // one bar of the sound, with the space after it
const FAR = 6000;            // how far elements may lie from the origin of their layer

let ctx;
let r;                       // readerTools
const open = new Map();      // meeting id -> the state of its editor, kept while another page is shown
let S = null;                // the one on the screen

export function init(context, tools) {
  ctx = context;
  r = tools;
  window.addEventListener('nottee-look', () => { if (shown()) { paintLanes(); layout(); } });
}

const el = (...args) => ctx.h(...args);
const clamp = (v, low, high) => Math.max(low, Math.min(high, v));
const shown = () => Boolean(S && S.root.isConnected);
const calm = () => document.documentElement.dataset.motion === 'less';
export const isOpen = (id) => open.has(id);
export const unsaved = () => [...open.values()].some(dirty);
const movedWords = (s) => s.words.filter((w) => !w.added && !w.silent && w.lane !== w.was);
const addedWords = (s) => s.words.filter((w) => w.added && !w.silent);
const hushedWords = (s) => s.words.filter((w) => !w.added && w.silent && !w.wasSilent);
const backWords = (s) => s.words.filter((w) => !w.added && !w.silent && w.wasSilent && w.lane === w.was);
const changed = (w) => (w.added ? !w.silent : w.silent !== w.wasSilent || (!w.silent && w.lane !== w.was));
const dirty = (s) => s.words.some(changed);

/* ---------- opening and closing ---------- */

// `span`: what to show and select at once, { a, b } in seconds.
export async function start(span) {
  const { id } = r.reader;
  if (open.has(id)) return;
  let lines;
  let gaps;
  try { ({ lines, gaps } = await ctx.api(`/api/v2/meetings/${id}/words`)); } catch (err) { ctx.toast(err.message); return; }
  if (r.reader.id !== id || open.has(id)) return;
  r.stopPlayback();
  r.clearSelection();
  const state = { id, words: [], lanes: [], sel: new Set(), span: null, anchor: -1, undo: [], redo: [], nodes: new Map(), gapNodes: new Map(), gaps: [], add: null, solo: '', spans: null, groups: 0, pps: START, left: 0, base: 0, aim: null, drag: null, busy: false, play: r.currentTime(), fresh: true };
  open.set(id, state);
  S = state;
  take(lines, gaps);
  build();
  const at = span ? (span.a + span.b) / 2 : r.currentTime();
  state.wanted = { at, span };
  await r.redraw();
  if (S === state && shown()) state.stage.focus({ preventScroll: true });
}

export function close(force = false) {
  if (!S || S.busy) return;
  if (!force && dirty(S) && !window.confirm(`Close without saving? This is lost: ${changes(S)}.`)) return;
  leave();
  r.redraw();
}

function leave() {
  cancelAnimationFrame(S.frame);
  S.sizes.disconnect();
  open.delete(S.id);
  S = null;
  r.clearSelection();
}

const signature = (view) => view.lines.map((l) => `${l.seq}:${l.start}:${l.mine ? 'own' : l.cluster}`).join();

const changes = (s) => [[movedWords(s).length, 'moved'], [addedWords(s).length, 'added'], [hushedWords(s).length, 'silenced'], [backWords(s).length, 'given back']].filter(([n]) => n).map(([n, what], i) => `${i ? n : ctx.plural(n, 'word')} ${what}`).join(', ');

function take(lines, gaps) {
  const view = r.view();
  S.sign = signature(view);
  S.words = lines.flatMap((line) => line.words.map(([text, a, b], i) => {
    const lane = line.mine ? 'own' : line.cluster == null ? 'none' : `c:${line.cluster}`;
    return { seq: line.seq, first: line.start, last: line.end, i, text, a, b: Math.max(a, b), own: line.own, origin: line.origin, was: lane, lane, silent: line.silent, wasSilent: line.silent };
  })).sort((x, y) => x.a - y.a || x.b - y.b);
  S.gaps = gaps;
  S.add = null;
  S.undo = [];
  S.redo = [];
  forget();
}

// The words are other words now: nothing on the screen belongs to one any more.
function forget() {
  S.sel.clear();
  S.span = null;
  S.anchor = -1;
  S.spoken = [-1, -1];
  for (const nodes of [S.nodes, S.gapNodes]) {
    for (const node of nodes.values()) node.remove();
    nodes.clear();
  }
  S.fontMeasured = '';
  S.measured = 0;
  S.overBars = null;
}

/* ---------- the tracks ---------- */

// Your own first, then everybody in the meeting, then the new ones: there is
// always one more to put somebody new on.
function lanesNow() {
  const view = r.view();
  const lanes = [];
  if (hasMic() || S.words.some((w) => w.lane === 'own' || w.was === 'own')) lanes.push({ key: 'own', name: view.selfName || 'You', color: colors.self(), own: true });
  for (const c of view.clusters) lanes.push({ key: `c:${c.id}`, name: c.name, color: r.clusterColor(view, c), cluster: c.id });
  if (S.words.some((w) => w.was === 'none')) lanes.push({ key: 'none', name: 'Nobody yet', color: '#888888' });
  const used = new Set(S.words.map((w) => w.lane));
  let n = 1;
  while (used.has(`new:${n}`)) n += 1;
  const most = Math.max(n, ...[...used].filter((k) => k.startsWith('new:')).map((k) => Number(k.slice(4))));
  for (let i = 1; i <= most; i += 1) {
    const key = `new:${i}`;
    lanes.push({ key, name: used.has(key) ? `New speaker${most > 1 && i > 1 ? ` ${i}` : ''}` : 'New speaker', color: colors.speaker(view.clusters.length + i - 1), fresh: true, empty: !used.has(key) });
  }
  // `digit`: the key that gives words to this track; '' when the keys have run out.
  let key = 0;
  for (const lane of lanes) {
    if (lane.own) lane.digit = '0';
    else if (lane.key !== 'none') { key += 1; lane.digit = key <= 9 ? String(key) : ''; }
  }
  return lanes;
}

// The microphone has a sound of its own in the picture, above that of the computer.
const hasMic = () => Boolean((r.view().audio || {}).mic);
const hasBoth = () => { const { peaks } = r.reader; return Boolean(hasMic() && peaks && peaks.mic && peaks.mic.length && peaks.system && peaks.system.length); };
const waveHigh = () => (hasBoth() ? BOTH : WAVE);
const laneTop = (index) => RULER + waveHigh() + GAP + index * S.high;
const laneOf = (word) => S.lanes.findIndex((l) => l.key === word.lane);
// The text on a colour, light or dark, whichever can be read.
function onColor(hex) {
  const [red, green, blue] = [1, 3, 5].map((i) => (parseInt(hex.slice(i, i + 2), 16) / 255) ** 2.2);
  return 0.2126 * red + 0.7152 * green + 0.0722 * blue > 0.32 ? '#10141c' : '#ffffff';
}

function paintLanes() {
  S.lanes = lanesNow();
  S.high = S.lanes.length > 7 ? 38 : 46;
  const seconds = new Map();
  for (const w of S.words) seconds.set(w.lane, (seconds.get(w.lane) || 0) + 1);
  S.spans = null;
  if (S.solo && !S.words.some((w) => w.lane === S.solo && !w.silent)) S.solo = '';
  S.names.classList.toggle('alone', Boolean(S.solo));
  // The name plays this speaker alone; the number gives them the selected words.
  S.names.replaceChildren(...S.lanes.map((lane, i) => {
    const name = lane.own ? 'you' : lane.name;
    const on = S.solo === lane.key;
    return el('div', { class: `we-name${lane.fresh && lane.empty ? ' empty' : ''}${on ? ' on' : ''}`, 'data-lane': lane.key, style: { top: `${laneTop(i)}px`, height: `${S.high}px`, '--c': lane.color } },
      el('button', { class: 'we-hear', type: 'button', disabled: !S.words.some((w) => w.lane === lane.key && !w.silent), 'aria-pressed': String(on), title: on ? 'Hear everybody again' : `Hear only ${name}: playing skips everything else`, onclick: () => hearOnly(lane.key) },
        el('span', { class: 'we-swatch' }), el('span', { class: 'we-label', text: lane.name })),
      lane.digit !== undefined && el('button', { class: 'we-give', type: 'button', title: `Give the selected words to ${lane.fresh && lane.empty ? 'a new speaker' : name}${lane.digit ? ` (${lane.digit})` : ''}`, 'aria-label': `Give the selected words to ${name}`, text: lane.digit || '•', onclick: () => { moveTo(lane.key); S.stage.focus({ preventScroll: true }); } }));
  }));
  if (hasBoth()) {
    const half = waveHigh() / 2;
    S.names.append(...[['Microphone', 'What your microphone heard. Drag here to select its words only.'], ['Computer', 'What the computer played: the others. Drag here to select its words only.']].map(([text, title], i) => el('span', { class: 'we-source', title, style: { top: `${RULER + i * half}px`, height: `${half}px` }, text })));
  }
  S.rows.replaceChildren(...S.lanes.map((lane, i) => el('div', { class: `we-row${lane.fresh && lane.empty ? ' empty' : ''}`, 'data-lane': lane.key, style: { top: `${laneTop(i)}px`, height: `${S.high}px`, '--c': lane.color } })));
  S.stage.classList.toggle('alone', Boolean(S.solo));
  const tall = laneTop(S.lanes.length) + 6;
  S.stage.style.height = `${tall}px`;
  S.names.style.height = `${tall}px`;
  S.overBars = null;
}

/* ---------- one speaker alone ---------- */

function hearOnly(key) {
  S.solo = S.solo === key ? '' : key;
  paintLanes();
  for (const i of S.nodes.keys()) dress(i);
  paint();
  tell();
  r.applyHear();
  S.stage.focus({ preventScroll: true });
}

// When that speaker talks, as the tracks are now, also before it is saved. The
// words of one line belong together: Whisper gives many of them no time.
function soloSpans() {
  if (S.spans) return S.spans;
  // Of every line, and so of one track only.
  const out = [];
  const lines = new Map();
  for (const w of S.words) if (!w.silent) { const key = `${w.seq}:${w.added || ''}`; if (!lines.has(key)) lines.set(key, []); lines.get(key).push(w); }
  const whole = new Map();
  for (const w of S.words) if (w.seq !== null) whole.set(w.seq, Math.max(whole.get(w.seq) || 0, w.i));
  for (const list of lines.values()) {
    list.sort((a, b) => a.i - b.i);
    let run = null;
    for (const w of list) {
      if (w.lane !== S.solo) { run = null; continue; }
      if (!run) { run = { a: w.i === 0 && !w.added ? Math.min(w.first, w.a) : w.a, b: w.b, track: w.own ? 'mic' : 'system' }; out.push(run); }
      run.b = Math.max(run.b, w.b, w.last && w.i === whole.get(w.seq) ? w.last : 0);
    }
  }
  out.sort((a, b) => a.a - b.a);
  S.spans = [];
  for (const one of out) {
    const last = S.spans.findLast((s) => s.track === one.track);
    if (last && one.a <= last.b + 0.4) last.b = Math.max(last.b, one.b);
    else S.spans.push({ ...one });
  }
  return S.spans;
}

const alone = (id) => (S && S.id === id && S.solo ? S : null);
// For the reader while it plays: which track is heard, and where to jump to when
// that speaker is silent now (null: play on).
export function soloTrack(id, now) {
  if (!alone(id)) return '';
  const spans = soloSpans();
  const here = new Set(spans.filter((s) => now >= s.a - 0.12 && now < s.b + 0.15).map((s) => s.track));
  return here.size === 2 ? 'both' : [...here][0] || (spans[0] || {}).track || 'both';
}
export function skipTo(id, now) {
  if (!alone(id)) return null;
  const spans = soloSpans();
  if (spans.some((s) => now >= s.a - 0.12 && now < s.b + 0.15)) return null;
  const next = spans.find((s) => s.a - 0.12 > now);
  return next ? Math.max(0, next.a - 0.1) : r.totalSeconds();
}

/* ---------- building ---------- */

function build() {
  const button = (id, text, title, onclick, cls = 'btn small') => el('button', { class: cls, id, type: 'button', title, text, onclick });
  S.canvas = el('canvas', { class: 'we-sound', 'aria-hidden': 'true' });
  S.rows = el('div', { class: 'we-rows' });
  S.layer = el('div', { class: 'we-layer' });
  S.head = el('div', { class: 'we-head-line', 'aria-hidden': 'true' });
  S.names = el('div', { class: 'we-names' });
  S.over = el('canvas', { class: 'we-over', 'aria-hidden': 'true', title: 'The whole recording. Drag to move through it.' });
  S.stage = el('div', { class: 'we-stage', tabindex: '0', role: 'group', 'aria-label': 'The words, one track for each speaker. Left and right choose a word, with Shift more of them; up and down or a number give them to another speaker; Space plays them.' },
    S.rows, S.canvas, S.layer, S.head);
  S.said = el('span', { class: 'we-said', role: 'status' });
  S.count = el('span', { class: 'we-count' });
  S.controls = el('div', { class: 'wave-controls' });
  S.compose = el('div', { class: 'we-add', hidden: true });
  S.root = el('section', { class: 'we', id: 'word-editor', 'aria-label': 'Edit transcript' },
    el('div', { class: 'we-bar' },
      el('h2', { text: 'Edit transcript' }), S.count,
      el('span', { class: 'we-acts' },
        button('we-gap', '', 'Somebody speaks there, and no words were written. Goes to the next such part (G)', nextGap),
        button('we-silence', 'Silence', 'The selected words belong to nobody: they leave the transcript, the search and every export (Delete). The sound stays.', silence),
        button('we-undo', 'Undo', 'Undo (Ctrl+Z)', () => step('undo', 'redo')),
        button('we-redo', 'Redo', 'Redo (Ctrl+Y)', () => step('redo', 'undo')),
        button('we-cancel', 'Close', 'Leave this view (Esc)', () => close()),
        button('we-save', 'Save', 'Cut the lines and give the moved words to their speakers (Ctrl+S)', save, 'btn small primary'))),
    el('div', { class: 'we-box' }, S.names, S.stage),
    S.over,
    S.compose,
    S.controls,
    el('p', { class: 'we-hint' }, S.said));
  S.stage.addEventListener('pointerdown', down);
  S.stage.addEventListener('dblclick', wholeLine);
  S.stage.addEventListener('wheel', wheel, { passive: false });
  S.over.addEventListener('pointerdown', overDown);
  S.sizes = new ResizeObserver(() => { if (shown()) layout(); });
  S.sizes.observe(S.stage);
  paintLanes();
}

// The editor for the page that is being built; it is the same element every
// time, so that nothing jumps when the page is drawn again.
export function panel(view) {
  S = open.get(view.id);
  const same = S.sign === signature(view);
  S.controls.replaceChildren(...r.playControls(view),
    el('button', { class: 'btn small', type: 'button', id: 'we-words', text: 'Add words', title: 'Write what is said in the selected part, or let Whisper listen to it again (A)', onclick: () => compose() }), el('span', { class: 'we-zoom' },
    el('button', { class: 'btn small', type: 'button', id: 'we-out', text: '−', title: 'Zoom out (−, or Ctrl + mouse wheel)', 'aria-label': 'Zoom out', onclick: () => zoom(1 / 1.6) }),
    el('button', { class: 'btn small', type: 'button', id: 'we-in', text: '+', title: 'Zoom in (+, or Ctrl + mouse wheel)', 'aria-label': 'Zoom in', onclick: () => zoom(1.6) })));
  if (!same && !S.busy) again(S);
  else paintLanes(); // a name may be another one now
  window.requestAnimationFrame(() => { if (shown()) layout(); });
  return S.root;
}

// The lines changed under the editor (sorted anew, a line moved elsewhere).
async function again(state) {
  const lost = dirty(state);
  try {
    const { lines, gaps } = await ctx.api(`/api/v2/meetings/${state.id}/words`);
    if (S !== state) return;
    take(lines, gaps);
    drawCompose();
    paintLanes();
    layout();
    if (lost) ctx.toast('The lines of this meeting changed, so what was not saved here is gone.');
  } catch (err) {
    if (S !== state) return;
    ctx.toast(err.message);
    close(true);
  }
}

/* ---------- where everything is ---------- */

const width = () => S.wide || 1;
const lastLeft = () => Math.max(0, r.totalSeconds() - (width() / S.pps) * 0.6);
const xOf = (t) => (t - S.left) * S.pps;
const timeAt = (clientX) => clamp(S.left + (clientX - S.canvas.getBoundingClientRect().left) / S.pps, 0, r.totalSeconds());

// A word lies on its sound. In quick talk the texts are wider than the sounds:
// then a word may lie up to NEAR pixels beside its sound and is written smaller,
// so that the words after it are not pushed away (measured on two podcasts on
// 31 December 2026: without this a word lay up to 5 seconds off, with it 0.2). A word that
// Whisper gave no time (many are, in a translation) may use the free room after
// it. All tracks count, so that a word keeps its place on every one of them.
function measure() {
  const labels = S.pps >= LABELS;
  if (labels && S.font !== S.fontMeasured) {
    const g = document.createElement('canvas').getContext('2d');
    g.font = S.font;
    for (const w of S.words) w.text$ = g.measureText(w.text).width;
    S.fontMeasured = S.font;
  }
  const { pps } = S;
  // What was said at the same time on the other track takes no room from a word.
  if (labels) for (const own of [false, true]) lay(S.words.filter((w) => w.own === own), pps);
  else for (const w of S.words) Object.assign(w, { x: w.a * pps, w: Math.max(2, (w.b - w.a) * pps - 1), fit: 1 });
  S.measured = pps;
  S.stage.classList.toggle('far', !labels);
}

function lay(mine, pps) {
  let limit = Infinity;
  for (let i = mine.length - 1; i >= 0; i -= 1) {
    const w = mine[i];
    const x = w.a * pps;
    w.latest = Math.max(x - NEAR, Math.min(x + (w.b - w.a < 0.06 ? 1.5 * pps : NEAR), limit));
    limit = w.latest - (w.text$ + PAD) * 0.62 - SPACE;
  }
  let end = -1e9;
  mine.forEach((w, i) => {
    const x = w.a * pps;
    w.x = Math.max(Math.min(x, w.latest), end + SPACE);
    const most = (i + 1 < mine.length ? mine[i + 1].latest : Infinity) - SPACE - w.x;
    w.w = Math.max(3, Math.min(Math.max(w.text$ + PAD, x + (w.b - w.a) * pps - SPACE - w.x), most));
    w.fit = Math.min(1, (w.w - 4) / w.text$);
    end = w.x + w.w;
  });
}

function layout() {
  if (!shown()) return;
  S.wide = S.stage.clientWidth;
  if (!S.wide) return;
  const style = getComputedStyle(S.stage);
  S.font = `${style.fontSize} ${style.getPropertyValue('--read')}`;
  if (S.wanted) {
    let { at } = S.wanted;
    const { span } = S.wanted;
    S.wanted = null;
    // Nobody speaks at the playhead: begin where somebody does.
    const half = S.wide / S.pps / 2;
    const mine = S.words.some((w) => !w.own) ? S.words.filter((w) => !w.own) : S.words;
    if (!span && mine.length && !mine.some((w) => w.b > at - half && w.a < at + half)) at = (mine.find((w) => w.a > at) || mine[mine.length - 1]).a + half * 0.8;
    if (span) S.pps = clamp((S.wide * 0.7) / Math.max(0.5, span.b - span.a), LABELS, START * 1.4);
    S.left = clamp(at - S.wide / S.pps / 2, 0, lastLeft());
    if (span) select(S.words.map((w, i) => i).filter((i) => inTime(S.words[i], span.a, span.b)));
  }
  S.left = clamp(S.left, 0, lastLeft());
  measure();
  place(true);
  paint();
  tell();
}

// Puts the words that are in view on the screen and takes the others away.
function place(all) {
  if (S.measured !== S.pps) { measure(); all = true; }
  const from = S.left * S.pps - 300;
  const to = from + S.wide + 600;
  if (Math.abs(S.left - S.base) * S.pps > FAR) { S.base = S.left; all = true; }
  const origin = S.base * S.pps;
  S.layer.style.transform = `translate3d(${origin - S.left * S.pps}px,0,0)`;
  placeGaps(origin, from, to);
  let low = 0;
  let high = S.words.length;
  while (low < high) { const mid = (low + high) >> 1; if (S.words[mid].x < from - 2000) low = mid + 1; else high = mid; }
  const seen = new Set();
  for (let i = low; i < S.words.length; i += 1) {
    const w = S.words[i];
    if (w.x > to) break;
    if (w.x + w.w < from) continue;
    seen.add(i);
    let node = S.nodes.get(i);
    const made = !node;
    if (made) {
      node = el('span', { class: `we-word${w.own ? ' mic' : ''}`, 'data-word': String(i) }, el('span', { text: w.text }));
      S.nodes.set(i, node);
      S.layer.append(node);
      dress(i, node);
    }
    if (all || made) {
      node.style.width = `${w.w}px`;
      node.style.setProperty('--fit', Math.max(0.5, w.fit).toFixed(3));
      node.classList.toggle('tight', w.fit < 0.8);
      node.classList.toggle('tiny', w.fit < 0.5);
      put(i, node, origin);
    }
  }
  for (const [i, node] of S.nodes) if (!seen.has(i) && !(S.drag && S.drag.kind === 'move' && S.sel.has(i))) { node.remove(); S.nodes.delete(i); }
}

// The parts where somebody speaks and nothing is written: a frame on the sound.
const openGaps = () => S.gaps.filter((g) => !S.words.some((w) => w.added && !w.silent && w.a < g.end && w.b > g.start));
function placeGaps(origin, from, to) {
  const seen = new Set();
  for (const gap of openGaps()) {
    const [x0, x1] = [gap.start * S.pps, gap.end * S.pps];
    if (x1 < from || x0 > to) continue;
    seen.add(gap);
    let node = S.gapNodes.get(gap);
    if (!node) {
      node = el('span', { class: `we-gap${gap.options.length ? ' heard' : ''}`, title: gap.options.length ? 'Nothing is written here. A second listen heard something: click to see it.' : 'Somebody speaks here, and nothing is written. Click to add the words.' }, el('span', { text: gap.options.length ? '?' : '+' }));
      S.gapNodes.set(gap, node);
      S.layer.append(node);
    }
    node.style.width = `${Math.max(6, x1 - x0)}px`;
    node.style.transform = `translate3d(${x0 - origin}px,0,0)`;
    node.classList.toggle('on', Boolean(S.add && S.add.gap === gap));
  }
  for (const [gap, node] of S.gapNodes) if (!seen.has(gap)) { node.remove(); S.gapNodes.delete(gap); }
}

function put(i, node = S.nodes.get(i), origin = S.base * S.pps) {
  if (!node) return;
  const w = S.words[i];
  const lifted = S.drag && S.drag.kind === 'move' && S.sel.has(i);
  node.style.transform = `translate3d(${w.x - origin}px,${laneTop(Math.max(0, laneOf(w))) + 6 + (lifted ? S.drag.dy : 0)}px,0)`;
}

function dress(i, node = S.nodes.get(i)) {
  if (!node) return;
  const w = S.words[i];
  const lane = S.lanes[laneOf(w)];
  const color = lane ? lane.color : '#888888';
  node.style.setProperty('--c', color);
  node.style.setProperty('--on', onColor(color));
  node.style.height = `${S.high - 12}px`;
  node.classList.toggle('on', S.sel.has(i));
  node.classList.toggle('moved', !w.silent && w.lane !== w.was);
  node.classList.toggle('silent', w.silent);
  node.classList.toggle('aside', Boolean(S.solo) && w.lane !== S.solo);
  node.classList.toggle('found', w.origin === 'second');
  node.classList.toggle('typed', Boolean(w.added) || w.origin === 'added');
  // Said at a microphone that is not theirs.
  const other = w.lane !== 'none' && w.own !== (w.lane === 'own');
  node.classList.toggle('other', other);
  node.title = w.silent ? 'Silent: not in the transcript. Give it to a speaker, or press Silence again, to bring it back.' : '';
  if (!w.silent && (w.added || w.origin)) node.title = w.added || w.origin === 'added' ? 'You added this.' : 'Heard in the second pass.';
  if (!node.title && other) node.title = w.own ? 'From your microphone.' : 'From the computer\'s sound.';
}

/* ---------- drawing the sound ---------- */

function paint() {
  const wave = waveHigh();
  const high = RULER + wave;
  const g = r.sizeCanvas(S.canvas, S.wide, high);
  const style = getComputedStyle(document.documentElement);
  const color = (name) => style.getPropertyValue(name).trim();
  const [line, faint, action] = ['--line', '--muted', '--action'].map(color);
  const span = S.wide / S.pps;

  // What is selected: a soft band behind the sound.
  const sel = selected();
  if (sel) {
    const [x0, x1] = [xOf(sel.a), xOf(sel.b)];
    g.fillStyle = action;
    g.globalAlpha = 0.16;
    g.beginPath();
    const half = hasBoth() && sel.track ? wave / 2 : wave;
    g.roundRect(x0 - 2, RULER + 2 + (sel.track === 'system' ? wave - half : 0), Math.max(3, x1 - x0) + 4, half - 2, 6);
    g.fill();
    g.globalAlpha = 1;
  }

  const step = r.rulerStep(span, S.wide);
  g.font = '11px "Segoe UI", system-ui, sans-serif';
  g.textBaseline = 'middle';
  for (let k = Math.ceil(S.left / step); k * step <= S.left + span; k += 1) {
    const x = Math.round(xOf(k * step));
    g.fillStyle = line;
    g.fillRect(x, 6, 1, RULER - 8);
    g.fillStyle = faint;
    g.fillText(step < 1 ? r.fine(k * step) : r.stamp(k * step), x + 5, RULER / 2 + 1);
  }

  const { peaks } = r.reader;
  const has = ['mic', 'system'].filter((t) => peaks && peaks[t] && peaks[t].length);
  // Without the microphone's sound, or with it alone, there is one picture.
  const rows = hasBoth() ? has : has.slice(-1);
  rows.forEach((track, i) => bars(g, track, rows.length > 1, RULER + (wave / rows.length) * (i + 0.5) + 1, wave / rows.length, faint));
  paintOver();
  headline();
}

// The sound of one track, in the colours of who speaks on it.
function bars(g, track, one, middle, tall$, faint) {
  const { peaks } = r.reader;
  const data = peaks[track];
  const span = S.wide / S.pps;
  const words = one ? S.words.filter((w) => w.own === (track === 'mic')) : S.words;
  // A bar belongs to a moment, not to a place on the screen: so it moves with
  // the sound and does not flicker.
  const each = BAR / S.pps;
  const level = (t) => {
    const at = t * peaks.perSecond;
    const i = Math.floor(at);
    if (each * peaks.perSecond > 1) { let most = 0; for (let k = i; k < at + each * peaks.perSecond && k < data.length; k += 1) most = Math.max(most, data[k]); return most; }
    const part = (1 - Math.cos((at - i) * Math.PI)) / 2;
    return (data[i] || 0) * (1 - part) + (data[i + 1] || 0) * part;
  };
  let w = firstAt(S.left - 1, words);
  for (let k = Math.floor(S.left / each); k * each < S.left + span; k += 1) {
    const t = k * each;
    while (w < words.length - 1 && words[w].b < t && words[w + 1].a <= t) w += 1;
    const word = words[w];
    const said = word && !word.silent && t + each > word.a && t < word.b + 0.04;
    const lane = said && (!S.solo || word.lane === S.solo) && S.lanes[laneOf(word)];
    const tall = Math.max(2, Math.sqrt(level(t) / 255) * (tall$ - (one ? 8 : 14)));
    g.fillStyle = lane ? lane.color : faint;
    g.globalAlpha = lane ? 1 : 0.35;
    g.beginPath();
    g.roundRect(xOf(t), middle - tall / 2, BAR - 1, tall, 1.5);
    g.fill();
  }
  g.globalAlpha = 1;
}

function firstAt(t, words) {
  let low = 0;
  let high = words.length;
  while (low < high) { const mid = (low + high) >> 1; if (words[mid].a < t) low = mid + 1; else high = mid; }
  return Math.max(0, low - 1);
}

// The whole recording, in the colours of who speaks, and the part in view.
function paintOver() {
  const wide = S.over.parentElement.clientWidth;
  const high = 30;
  const total = r.totalSeconds();
  const g = r.sizeCanvas(S.over, wide, high);
  if (!total || !wide) return;
  const style = getComputedStyle(document.documentElement);
  const { peaks } = r.reader;
  const key = `${wide}:${style.getPropertyValue('--muted')}:${Boolean(peaks)}`;
  if (!S.overBars || S.overBars.key !== key) {
    const bars = document.createElement('canvas');
    const b = r.sizeCanvas(bars, wide, high);
    const all = ['system', 'mic'].map((k) => peaks && peaks[k]).filter((d) => d && d.length);
    const count = Math.floor(wide / 3);
    const color = new Array(count).fill('');
    // Where two talk at once, the colour is that of the computer's sound.
    for (const w of [...S.words.filter((x) => !x.own), ...S.words.filter((x) => x.own)]) {
      const lane = S.lanes[laneOf(w)];
      for (let i = Math.floor((w.a / total) * count); i <= (w.b / total) * count && i < count; i += 1) if (!w.own || !color[i]) color[i] = lane ? lane.color : '';
    }
    for (let i = 0; i < count; i += 1) {
      let most = 0;
      for (const data of all) for (let k = Math.floor((i / count) * total * peaks.perSecond); k < ((i + 1) / count) * total * peaks.perSecond && k < data.length; k += 1) most = Math.max(most, data[k]);
      const tall = Math.max(2, Math.sqrt(most / 255) * (high - 10));
      b.fillStyle = color[i] || style.getPropertyValue('--muted').trim();
      b.globalAlpha = color[i] ? 0.8 : 0.3;
      b.fillRect(i * 3, (high - tall) / 2, 2, tall);
    }
    S.overBars = { key, bars };
  }
  g.drawImage(S.overBars.bars, 0, 0, wide, high);
  const x0 = (S.left / total) * wide;
  const x1 = Math.min(wide, ((S.left + S.wide / S.pps) / total) * wide);
  g.fillStyle = style.getPropertyValue('--action').trim();
  g.globalAlpha = 0.16;
  g.beginPath();
  g.roundRect(x0, 1, Math.max(6, x1 - x0), high - 2, 5);
  g.fill();
  g.globalAlpha = 1;
  g.strokeStyle = g.fillStyle;
  g.lineWidth = 1.5;
  g.stroke();
}

function headline() {
  const x = xOf(S.play);
  S.head.style.transform = `translate3d(${x}px,0,0)`;
  S.head.hidden = x < -2 || x > S.wide + 2;
}

/* ---------- moving through the recording ---------- */

// Eases towards what was asked for: `left`, or a zoom that keeps one moment in
// its place. One loop for all of it, also while a drag waits at an edge.
function go(aim) {
  if (calm()) {
    Object.assign(S, aim.pps ? { pps: aim.pps, left: aim.t - aim.x / aim.pps } : { left: aim.left });
    S.left = clamp(S.left, 0, lastLeft());
    place();
    paint();
    return;
  }
  S.aim = aim;
  if (!S.frame) { S.then = window.performance.now(); S.frame = requestAnimationFrame(run); }
}

function run(now) {
  const state = S;
  if (!state) return;
  state.frame = 0;
  if (!shown()) { state.aim = null; return; }
  const part = 1 - Math.exp(-Math.min(60, now - state.then) / 75);
  state.then = now;
  const { aim, drag } = state;
  let more = false;
  if (aim && aim.pps) {
    const close = Math.abs(Math.log(aim.pps / state.pps)) < 0.004;
    state.pps = close ? aim.pps : state.pps * (aim.pps / state.pps) ** part;
    state.left = clamp(aim.t - aim.x / state.pps, 0, lastLeft());
    more = !close;
  } else if (aim) {
    const to = clamp(aim.left, 0, lastLeft());
    const close = Math.abs(to - state.left) * state.pps < 0.4;
    state.left = close ? to : state.left + (to - state.left) * part;
    more = !close;
  }
  if (!more) state.aim = null;
  // Selecting towards an edge: the recording comes along.
  if (drag && drag.kind === 'range' && drag.edge) {
    state.left = clamp(state.left + (drag.edge * 9) / state.pps, 0, lastLeft());
    range(drag.x);
    more = true;
  }
  place();
  paint();
  if (more && S === state) state.frame = requestAnimationFrame(run);
}

const aimedLeft = () => (S.aim && S.aim.left !== undefined ? S.aim.left : S.left);
function zoom(factor, x = S.wide / 2) {
  const from = S.aim && S.aim.pps ? S.aim.pps : S.pps;
  go({ pps: clamp(from * factor, Math.max(NARROW, S.wide / r.totalSeconds()), WIDE), t: S.left + x / S.pps, x });
}

function wheel(event) {
  event.preventDefault();
  const lines = event.deltaMode === 1 ? 24 : 1;
  if (event.ctrlKey) { zoom(Math.exp(-event.deltaY * lines * 0.0022), event.clientX - S.canvas.getBoundingClientRect().left); return; }
  const by = (Math.abs(event.deltaX) > Math.abs(event.deltaY) ? event.deltaX : event.deltaY) * lines;
  go({ left: clamp(aimedLeft() + by / S.pps, 0, lastLeft()) });
}

// The playhead moved (the reader calls this for every frame while it plays).
export function playhead(t) {
  if (!shown()) return;
  S.play = t;
  headline();
  // Two can talk at once: one of each track.
  S.spoken = [false, true].map((own, k) => {
    const at = S.words.findIndex((w) => t >= w.a - 0.02 && t < w.b && w.own === own);
    const was = S.nodes.get(S.spoken[k]);
    if (was && at !== S.spoken[k]) was.classList.remove('now');
    const node = S.nodes.get(at);
    if (node) node.classList.toggle('now', r.reader.playing);
    return at;
  });
  if (!r.reader.playing || S.drag) return;
  const x = xOf(t);
  if ((x > S.wide * 0.82 || x < 0) && !S.aim) go({ left: t - (S.wide / S.pps) * 0.18 });
}

function overDown(event) {
  if (event.button !== 0) return;
  event.preventDefault();
  const box = S.over.getBoundingClientRect();
  const to = (e) => go({ left: ((e.clientX - box.left) / box.width) * r.totalSeconds() - S.wide / S.pps / 2 });
  S.over.setPointerCapture(event.pointerId);
  to(event);
  const { over } = S;
  const end = () => over.removeEventListener('pointermove', to);
  S.over.addEventListener('pointermove', to);
  S.over.addEventListener('pointerup', end, { once: true });
  S.over.addEventListener('pointercancel', end, { once: true });
}

/* ---------- selecting ---------- */

const inTime = (w, a, b) => { const middle = (w.a + w.b) / 2; return middle >= a && middle <= b; };
function selected() {
  let [a, b] = [Infinity, -Infinity];
  const tracks = new Set();
  for (const i of S.sel) { a = Math.min(a, S.words[i].a); b = Math.max(b, S.words[i].b); tracks.add(S.words[i].own ? 'mic' : 'system'); }
  return b > -Infinity ? { a, b: Math.max(b, a + 0.12), track: tracks.size === 1 ? [...tracks][0] : '' } : S.span;
}

// `span`: the part of the recording that was dragged over, also without words in it,
// and on which track's sound ('' for both).
function select(list, span = null) {
  const next = new Set(list);
  const touched = [...S.sel, ...next].filter((i) => S.sel.has(i) !== next.has(i));
  if (!touched.length && !span && !S.span) return;
  S.span = span;
  S.sel = next;
  for (const i of touched) dress(i);
  // The reader plays its selection and stops at the end of it.
  r.reader.sel = selected();
  tell();
}

function between(from, to) {
  const lane = S.words[from].lane;
  const [low, high] = [Math.min(from, to), Math.max(from, to)];
  const alone = S.words[to].lane === lane;
  const out = [];
  for (let i = low; i <= high; i += 1) if ((!alone || S.words[i].lane === lane)) out.push(i);
  return out;
}

function tell() {
  const n = dirty(S);
  if (n) S.count.textContent = `${changes(S)}, not saved`;
  S.count.classList.toggle('on', n);
  const gaps = openGaps().length;
  const jump = S.root.querySelector('#we-gap');
  jump.hidden = !gaps;
  jump.textContent = `${ctx.plural(gaps, 'part')} without words`;
  const list = [...S.sel].sort((a, b) => a - b).map((i) => S.words[i].text);
  const words = list.length > 9 ? `${list.slice(0, 5).join(' ')} … ${list.slice(-2).join(' ')}` : list.join(' ');
  const only = S.solo && S.lanes.find((l) => l.key === S.solo);
  S.said.textContent = !list.length && only ? `Only ${only.own ? 'you are' : `${only.name} is`} heard; playing skips the rest. Click the name again to hear everybody.` : list.length
    ? `“${words}” Drag up or down to whoever said it, or press the number. Delete silences it, Space plays it.`
    : S.span ? 'No words are written here. Space plays it; “Add words” writes them or lets Whisper listen again.'
    : 'Drag across words, or across the waveform, to select them. Mouse wheel moves, Ctrl + wheel zooms.';
  const set = (id, off) => { const node = S.root.querySelector(`#${id}`); if (node) node.disabled = off; };
  set('we-undo', S.busy || !S.undo.length);
  set('we-redo', S.busy || !S.redo.length);
  set('we-save', S.busy || !n);
  set('we-cancel', S.busy);
  set('we-words', S.busy || !selected());
  set('we-silence', S.busy || !S.sel.size);
  S.root.querySelector('#we-silence').textContent = S.sel.size && [...S.sel].every((i) => S.words[i].silent) ? 'Not silent' : 'Silence';
  S.root.querySelector('#we-save').textContent = S.busy ? 'Saving…' : 'Save';
  S.root.querySelector('#we-cancel').textContent = n ? 'Cancel' : 'Close';
}

/* ---------- moving words ---------- */

function moveTo(key) {
  const lane = S.lanes.find((l) => l.key === key);
  if (!lane || lane.key === 'none' || S.busy) return;
  if (!S.sel.size) { ctx.toast('Select the words first: drag across them.'); return; }
  const moves = [...S.sel].map((i) => S.words[i]).filter((w) => w.lane !== key || w.silent).map((w) => [w, { lane: w.lane, silent: w.silent }, { lane: key, silent: false }]);
  if (!moves.length) return;
  S.undo.push({ moves });
  S.redo = [];
  apply({ moves }, true);
}

// The selected words are nobody's; pressed again, they are back where they were.
function silence() {
  if (S.busy) return;
  if (!S.sel.size) { ctx.toast('Select the words first: drag across them.'); return; }
  const list = [...S.sel].map((i) => S.words[i]);
  const quiet = !list.every((w) => w.silent);
  const moves = list.filter((w) => w.silent !== quiet).map((w) => [w, { lane: w.lane, silent: w.silent }, { lane: w.lane, silent: quiet }]);
  S.undo.push({ moves });
  S.redo = [];
  apply({ moves }, true);
}

function step(from, to) {
  if (S.busy || !S[from].length) return;
  const change = S[from].pop();
  S[to].push(change);
  apply(change, from === 'redo');
}

// Does a change, or takes it back.
function apply(change, forward) {
  if (change.add) {
    forget();
    if (forward) S.words = [...S.words, ...change.add].sort((x, y) => x.a - y.a || x.b - y.b);
    else S.words = S.words.filter((w) => !change.add.includes(w));
    paintLanes();
    layout();
    if (!forward) return;
    for (const w of change.add) {
      const node = S.nodes.get(S.words.indexOf(w));
      if (node) { node.classList.add('born'); setTimeout(() => node.classList.remove('born'), 500); }
    }
    return;
  }
  for (const [w, from, to] of change.moves) Object.assign(w, forward ? to : from);
  paintLanes();
  const moved = new Set(change.moves.map(([w]) => w));
  settle([...S.nodes.keys()].filter((i) => moved.has(S.words[i])));
}

// Lets the words glide to their tracks.
function settle(list) {
  const nodes = list.map((i) => S.nodes.get(i)).filter(Boolean);
  for (const node of nodes) node.classList.add('glide');
  for (const [i, node] of S.nodes) { dress(i, node); put(i, node); }
  setTimeout(() => { for (const node of nodes) node.classList.remove('glide'); }, 340);
  paint();
  tell();
}

function down(event) {
  if (event.button !== 0 || S.busy) return;
  const node = event.target.closest('.we-word');
  const i = node ? Number(node.dataset.word) : -1;
  S.stage.focus({ preventScroll: true });
  event.preventDefault();
  const word = i >= 0;
  if (word && event.shiftKey && S.anchor >= 0) { select(between(S.anchor, i)); paint(); return; }
  if (word && (event.ctrlKey || event.metaKey)) { const next = new Set(S.sel); if (!next.delete(i)) next.add(i); S.anchor = i; select(next); paint(); return; }
  S.drag = { kind: '', i: word ? i : -1, x0: event.clientX, y0: event.clientY, x: event.clientX, t: timeAt(event.clientX), track: soundAt(event.clientY), gap: gapAt(event.target), dy: 0, edge: 0 };
  S.stage.setPointerCapture(event.pointerId);
  S.stage.addEventListener('pointermove', drag);
  S.stage.addEventListener('pointerup', up);
  S.stage.addEventListener('pointercancel', up);
}

function drag(event) {
  const d = S && S.drag;
  if (!d) return;
  const [dx, dy] = [event.clientX - d.x0, event.clientY - d.y0];
  if (!d.kind) {
    if (Math.max(Math.abs(dx), Math.abs(dy)) < 5) return;
    // Up or down takes the words along; sideways selects.
    if (d.i >= 0 && Math.abs(dy) > Math.abs(dx)) {
      if (!S.sel.has(d.i)) { S.anchor = d.i; select([d.i]); }
      d.kind = 'move';
      S.stage.classList.add('moving');
      for (const i of S.sel) { const node = S.nodes.get(i); if (node) node.classList.add('lift'); }
      paint();
    } else {
      d.kind = 'range';
      if (d.i >= 0) S.anchor = d.i;
    }
  }
  if (d.kind === 'move') {
    const top = laneTop(0);
    const rows = [...S.sel].map((i) => laneOf(S.words[i]));
    d.dy = clamp(dy, top - laneTop(Math.min(...rows)) - 6, laneTop(S.lanes.length - 1) - laneTop(Math.max(...rows)) + 6);
    d.over = laneAt(event.clientY);
    for (const row of S.rows.children) row.classList.toggle('over', row.dataset.lane === d.over);
    for (const i of S.sel) put(i);
    return;
  }
  const box = S.canvas.getBoundingClientRect();
  d.x = event.clientX;
  d.edge = event.clientX < box.left + 28 ? -1 : event.clientX > box.right - 28 ? 1 : 0;
  range(d.x);
  paint();
  if (d.edge && !S.frame) { S.then = window.performance.now(); S.frame = requestAnimationFrame(run); }
}

// Which sound is at this height of the picture: a drag there takes its words only.
function soundAt(clientY) {
  const y = clientY - S.stage.getBoundingClientRect().top - RULER;
  return !hasBoth() || y < 0 || y >= BOTH ? '' : y < BOTH / 2 ? 'mic' : 'system';
}

// From where the drag began to here: the words of that track, or from the
// waveform everybody's whose sound it is.
function range(clientX) {
  const d = S.drag;
  const box = S.canvas.getBoundingClientRect();
  const x = clamp(clientX, box.left, box.right) - box.left + S.left * S.pps;
  if (d.i >= 0) {
    const { lane } = S.words[d.i];
    const from = S.words[d.i];
    const [low, high] = [Math.min(from.x, x), Math.max(from.x + from.w, x)];
    select(S.words.map((w, i) => i).filter((i) => { const w = S.words[i]; return w.lane === lane && w.x + w.w > low + 1 && w.x < high - 1; }));
  } else {
    const t = timeAt(clientX);
    const [a, b] = [Math.min(d.t, t), Math.max(d.t, t)];
    select(S.words.map((w, i) => i).filter((i) => inTime(S.words[i], a, b) && (!d.track || S.words[i].own === (d.track === 'mic'))), b - a > 0.05 ? { a, b, track: d.track } : null);
    S.anchor = Math.min(...S.sel);
    if (!S.sel.size) S.anchor = -1;
  }
}

const laneAt = (clientY) => {
  const y = clientY - S.stage.getBoundingClientRect().top;
  const lane = S.lanes[Math.floor((y - laneTop(0)) / S.high)];
  return lane && lane.key !== 'none' ? lane.key : '';
};

function up(event) {
  S.stage.removeEventListener('pointermove', drag);
  S.stage.removeEventListener('pointerup', up);
  S.stage.removeEventListener('pointercancel', up);
  const d = S.drag;
  S.drag = null;
  if (!d) return;
  if (d.kind === 'move') {
    S.stage.classList.remove('moving');
    const list = [...S.sel];
    for (const i of list) { const node = S.nodes.get(i); if (node) node.classList.remove('lift'); }
    for (const row of S.rows.children) row.classList.remove('over');
    const key = event.type === 'pointerup' ? d.over : '';
    if (key && list.some((i) => S.words[i].lane !== key)) moveTo(key);
    else settle(list);
    return;
  }
  if (d.kind === 'range') return;
  if (d.gap) { openGap(d.gap); return; }
  // A click: a word is selected and the playhead goes there.
  if (d.i >= 0) { S.anchor = d.i; select([d.i]); r.seek(S.words[d.i].a, r.reader.playing); } else { S.anchor = -1; select([]); r.seek(d.t, r.reader.playing); }
  paint();
}

// A double-click takes everything that speaker says in one go.
function wholeLine(event) {
  // The stage holds the pointer since it went down, so the event names the stage.
  const under = document.elementFromPoint(event.clientX, event.clientY);
  const node = under && under.closest('.we-word');
  if (!node) return;
  const at = Number(node.dataset.word);
  const { lane } = S.words[at];
  const words = S.words.map((w, i) => i).filter((i) => S.words[i].own === S.words[at].own);
  const middle = words.indexOf(at);
  const near = (a, b) => S.words[a].lane === lane && S.words[b].lane === lane && Math.abs(S.words[b].a - S.words[a].b) < 1;
  let [low, high] = [middle, middle];
  while (low > 0 && near(words[low - 1], words[low])) low -= 1;
  while (high < words.length - 1 && near(words[high], words[high + 1])) high += 1;
  S.anchor = words[low];
  select(words.slice(low, high + 1));
  paint();
}

/* ---------- adding words ---------- */

const gapAt = (target) => { const node = target.closest('.we-gap'); return node ? [...S.gapNodes].find(([, n]) => n === node)[0] : null; };

function openGap(gap) {
  S.anchor = -1;
  select([], { a: gap.start, b: gap.end, track: 'system' });
  r.seek(gap.start, false);
  compose(gap);
}

function nextGap() {
  const list = openGaps();
  if (!list.length || S.busy) return;
  const after = S.add && S.add.gap ? S.add.gap.start : S.left;
  const gap = list.find((g) => g.start > after + 0.01) || list[0];
  go({ left: (gap.start + gap.end) / 2 - S.wide / S.pps / 2 });
  openGap(gap);
}

// The panel for the selected part: what was heard there, or a text of one's own.
// Going to a part without words (`gap`) leaves the keyboard with the tracks, so that
// G goes on and Space plays; only "Add words" (A) puts the cursor into the field.
function compose(gap = null) {
  const sel = selected();
  if (!sel || S.busy) { if (!sel) ctx.toast('Drag over the part of the waveform where something is missing.'); return; }
  if (!gap && S.add && S.add.a === sel.a && S.add.b === sel.b) { S.compose.querySelector('input').focus({ preventScroll: true }); return; }
  const mic = sel.track === 'mic';
  const known = gap || (mic ? null : openGaps().find((g) => Math.min(g.end, sel.b) - Math.max(g.start, sel.a) > (g.end - g.start) / 2)) || null;
  // Who speaks: by the voice where that is known, else whoever spoke last.
  const before = S.words.filter((w) => w.lane !== 'own' && w.lane !== 'none' && w.a <= sel.a).at(-1);
  const lane = known && S.lanes.some((l) => l.key === `c:${known.cluster}`) ? `c:${known.cluster}` : mic ? 'own' : before ? before.lane : (S.lanes.find((l) => l.digit && !l.own) || S.lanes[0]).key;
  S.add = { gap: known, a: sel.a, b: sel.b, track: known ? 'system' : sel.track, lane, text: '', busy: '', note: '', options: (known ? known.options : []).map((o) => ({ ...o, by: ['second pass'] })) };
  if (S.add.options.length) S.add.note = S.add.options.length > 1 ? 'Two listens heard different things here. Play it before you choose.' : 'Heard once only. Play it before you add it.';
  drawCompose();
  paint();
  place();
  (gap ? S.stage : S.compose.querySelector('input')).focus({ preventScroll: true });
  S.compose.scrollIntoView({ block: 'nearest', behavior: calm() ? 'auto' : 'smooth' });
}

function shut() {
  S.add = null;
  drawCompose();
  place();
  S.stage.focus({ preventScroll: true });
}

function drawCompose() {
  const add = S.add;
  S.compose.hidden = !add;
  if (!add) { S.compose.replaceChildren(); return; }
  const focused = document.activeElement && document.activeElement.id === 'we-text';
  const input = el('input', { type: 'text', id: 'we-text', maxlength: '2000', autocomplete: 'off', 'aria-label': 'What is said here', placeholder: 'Type what is said here (A)' });
  input.value = add.text;
  const plus = el('button', { class: 'btn small primary', type: 'button', id: 'we-add', text: 'Add', title: 'Puts the words on the track (Enter)', disabled: !add.text.trim(), onclick: addWords });
  const mark = () => { for (const node of S.compose.querySelectorAll('.we-option')) node.setAttribute('aria-pressed', String(node.dataset.text === add.text)); };
  input.addEventListener('input', () => { add.text = input.value; plus.disabled = !add.text.trim(); mark(); });
  input.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') { event.preventDefault(); addWords(); }
    if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); shut(); }
  });
  S.compose.replaceChildren(...[
    el('div', { class: 'we-add-head' },
      el('strong', { text: `Words from ${r.fine(add.a)} to ${r.fine(add.b)}${hasBoth() ? soundOf(add) === 'mic' ? ', your microphone' : ', computer\'s sound' : ''}` }),
      el('button', { class: 'btn small', type: 'button', text: 'Play it', title: 'Plays this part', onclick: () => { r.reader.sel = { a: add.a, b: add.b }; r.stopPlayback(); r.seek(add.a, true); } }),
      el('button', { class: 'btn small', type: 'button', id: 'we-listen', text: add.busy ? 'Listening…' : 'Listen again', title: 'Whisper hears only this part once more', disabled: Boolean(add.busy), onclick: listenAgain }),
      el('button', { class: 'linkish small we-shut', type: 'button', text: 'Close', onclick: shut })),
    (add.busy || add.note) && el('p', { class: 'hint', role: 'status', text: add.busy || add.note }),
    add.options.length > 0 && el('div', { class: 'we-options' }, add.options.map((o) => el('button', { class: 'we-option', type: 'button', 'data-text': o.text, 'aria-pressed': String(o.text === add.text), onclick: () => { add.text = o.text; drawCompose(); S.compose.querySelector('input').focus(); } },
      el('span', { text: o.text }), el('small', { text: o.by.join(' and ') })))),
    el('div', { class: 'we-add-row' }, input, plus),
    el('div', { class: 'we-to', role: 'group', 'aria-label': 'Who says it' }, S.lanes.filter((l) => l.digit !== undefined).map((l) => el('button', { class: 'we-pick', type: 'button', style: { '--c': l.color }, 'aria-pressed': String(l.key === add.lane), onclick: () => { add.lane = l.key; drawCompose(); } }, el('span', { class: 'we-swatch' }), l.name))),
  ].filter(Boolean));
  if (focused) input.focus({ preventScroll: true });
}

// Whose sound the added words are in: what was dragged over, else by who says them.
const soundOf = (add) => add.track || (add.lane === 'own' || !(r.view().audio || {}).system ? 'mic' : 'system');

// Every model on this computer hears the part, the one that wrote this text first.
async function listenAgain() {
  const state = S;
  const add = state.add;
  const here = () => S === state && state.add === add;
  const same = (a, b) => a.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim() === b.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  r.stopPlayback();
  let heard = 0;
  let agreed = false;
  const models = r.whisperHere();
  for (const [i, model] of models.entries()) {
    add.busy = `Whisper ${model} is listening to this part${models.length > 1 ? ` (${i + 1} of ${models.length})` : ''}. Loading it takes a few seconds.`;
    if (here()) drawCompose();
    try {
      const answer = await ctx.api(`/api/v2/meetings/${state.id}/listen`, { method: 'POST', body: { start: add.a, end: add.b, model, track: soundOf(add) } });
      for (const option of answer.options) {
        heard += 1;
        const known = add.options.find((o) => same(o.text, option.text));
        if (!known) add.options.push({ ...option, by: [answer.model] });
        else if (!known.by.includes(answer.model)) { known.by.push(answer.model); agreed = true; }
      }
      agreed = agreed || answer.sure;
    } catch (err) {
      add.busy = '';
      add.note = err.message;
      if (here()) drawCompose();
      return;
    }
  }
  add.busy = '';
  add.note = !heard ? 'Whisper heard no words here. It may be music, laughter or noise.'
    : agreed ? 'Two listens heard nearly the same. Play it, then choose or correct the words.' : 'The answers differ. Play it before you choose.';
  if (here()) drawCompose();
}

// Typed words have no times of their own: they are spread over the part, a long
// word with more room than a short one.
function spread(text, a, b) {
  const list = text.trim().split(/\s+/);
  const all = list.reduce((sum, w) => sum + w.length + 1, 0);
  let at = a;
  return list.map((word) => { const start = at; at += ((b - a) * (word.length + 1)) / all; return [word, start, at]; });
}

function addWords() {
  const { add } = S;
  const text = add.text.replace(/\s+/g, ' ').trim();
  if (!text) return;
  const option = add.options.find((o) => o.text === text);
  const words = option ? option.words.map((w) => [w.word.trim(), w.start, w.end]) : spread(text, add.a, add.b);
  S.groups += 1;
  const list = words.map(([word, a, b], i) => ({ seq: null, first: 0, i, text: word, a, b: Math.max(a, b), own: soundOf(add) === 'mic', added: S.groups, was: null, lane: add.lane }));
  S.undo.push({ add: list });
  S.redo = [];
  S.add = null;
  drawCompose();
  apply({ add: list }, true);
  S.stage.focus({ preventScroll: true });
}

/* ---------- keys and the menu ---------- */

function choose(by, more) {
  const list = [...S.sel].sort((a, b) => a - b);
  // Along the words of one sound: the one of the word that is selected.
  const own = list.length ? S.words[S.anchor >= 0 ? S.anchor : list[0]].own : !S.words.some((w) => !w.own);
  const mine = S.words.map((w, i) => i).filter((i) => S.words[i].own === own);
  if (!mine.length) return;
  if (!list.length) { const at = mine.find((i) => S.words[i].b >= S.play) ?? mine[mine.length - 1]; S.anchor = at; S.tip = at; select([at]); show(at); return; }
  if (S.anchor < 0) S.anchor = list[0];
  // With Shift the end that is not the anchor moves.
  const tip = S.tip !== undefined && S.sel.has(S.tip) ? S.tip : by > 0 ? list[list.length - 1] : list[0];
  const next = mine[clamp(mine.indexOf(tip) + by, 0, mine.length - 1)];
  S.tip = next;
  if (more) select(mine.slice(Math.min(mine.indexOf(S.anchor), mine.indexOf(next)), Math.max(mine.indexOf(S.anchor), mine.indexOf(next)) + 1));
  else { S.anchor = next; select([next]); r.seek(S.words[next].a, r.reader.playing); }
  show(next);
}

function show(i) {
  const x = S.words[i].x - S.left * S.pps;
  if (x < 40 || x + S.words[i].w > S.wide - 40) go({ left: S.words[i].a - S.wide / S.pps / 2 });
  paint();
}

function up1(by) {
  const lanes = S.lanes.filter((l) => l.digit !== undefined);
  const list = [...S.sel];
  if (!list.length) return;
  const at = lanes.findIndex((l) => l.key === S.words[Math.min(...list)].lane);
  const next = lanes[at + by];
  if (next) moveTo(next.key);
}

export function playSelected() {
  const sel = selected();
  if (r.reader.playing) { r.stopPlayback(); return; }
  if (sel) r.seek(sel.a, false);
  r.togglePlay();
}

// Answers whether the key was meant for the editor.
export function key(event) {
  if (!shown() || S.id !== r.reader.id) return false;
  const k = event.key.length === 1 ? event.key.toLowerCase() : event.key;
  const done = (run) => { event.preventDefault(); if (run) run(); return true; };
  if (event.ctrlKey || event.metaKey) {
    if (k === 'z' && !event.shiftKey) return done(() => step('undo', 'redo'));
    if (k === 'y' || k === 'z') return done(() => step('redo', 'undo'));
    if (k === 's') return done(save);
    return false;
  }
  if (k === ' ') return done(() => (event.shiftKey && S.sel.size ? r.loopSelection() : playSelected()));
  if (k === 'Escape') return done(() => { if (S.add) shut(); else if (S.sel.size || S.span) { select([]); paint(); } else close(); });
  if (k === 'a') return done(() => compose());
  if (k === 'g') return done(nextGap);
  if (k === '+' || k === '=') return done(() => zoom(1.6));
  if (k === '-') return done(() => zoom(1 / 1.6));
  if (/^[0-9]$/.test(k)) { const lane = S.lanes.find((l) => l.digit === k); return done(lane && (() => { if (S.add && !S.sel.size) { S.add.lane = lane.key; drawCompose(); } else moveTo(lane.key); })); }
  if (k === 'ArrowLeft' || k === 'ArrowRight') return done(() => choose(k === 'ArrowRight' ? 1 : -1, event.shiftKey));
  if (k === 'ArrowUp' || k === 'ArrowDown') return done(() => up1(k === 'ArrowDown' ? 1 : -1));
  // Keys that belong to the trim, which is not on the screen now.
  if (k === 'Delete' || k === 'Backspace') return done(silence);
  return ['i', 'o', 's', ',', '.'].includes(k) ? done() : false;
}

// For the menu of the right mouse button (reader-menus.js).
export function menuAt(target) {
  const node = target.closest('.we-word');
  if (node && !S.sel.has(Number(node.dataset.word))) { S.anchor = Number(node.dataset.word); select([S.anchor]); paint(); }
  const some = S.sel.size ? '' : 'Select words first: drag across them.';
  const all = [...S.sel].map((i) => S.words[i].lane);
  return [
    { text: 'Play it', key: 'Space', off: some, run: () => { if (!r.reader.playing) playSelected(); } },
    { text: 'Play it in a loop', key: 'Shift+Space', off: some, run: r.loopSelection },
    '-',
    ...S.lanes.filter((l) => l.digit !== undefined).map((l) => ({ text: l.own ? 'Said by you' : l.fresh && l.empty ? 'Said by somebody new' : `Said by ${l.name}`, key: l.digit, off: some, checked: Boolean(all.length) && all.every((k) => k === l.key), run: () => moveTo(l.key) })),
    { text: S.sel.size && [...S.sel].every((i) => S.words[i].silent) ? 'Not silent' : 'Silence: said by nobody', key: 'Delete', off: some, run: silence },
    '-',
    { text: 'Add words here…', key: 'A', off: selected() ? '' : 'Drag over a part of the waveform first.', run: () => compose() },
    { text: 'Next part without words', key: 'G', off: openGaps().length ? '' : 'Every part has words.', run: nextGap },
    '-',
    { text: 'Zoom in', key: '+', run: () => zoom(1.6) },
    { text: 'Zoom out', key: '−', run: () => zoom(1 / 1.6) },
    '-',
    { text: 'Undo', key: 'Ctrl+Z', off: S.undo.length ? '' : 'Nothing was moved yet.', run: () => step('undo', 'redo') },
    { text: 'Save', key: 'Ctrl+S', off: dirty(S) ? '' : 'Nothing was moved yet.', run: save },
  ];
}

/* ---------- saving ---------- */

async function save() {
  const state = S;
  if (state.busy || !dirty(state)) return;
  const whoOf = (lane) => (lane.startsWith('c:') ? Number(lane.slice(2)) : lane === 'own' ? 'self' : lane);
  const lines = new Map();
  for (const w of state.words) if (!w.added && changed(w)) lines.set(w.seq, null);
  for (const seq of lines.keys()) {
    const mine = state.words.filter((w) => w.seq === seq && !w.added).sort((a, b) => a.i - b.i);
    lines.set(seq, { seq, start: mine[0].first, who: mine.map((w) => (!changed(w) ? null : w.silent ? 'silent' : w.lane === w.was ? 'said' : whoOf(w.lane))) });
  }
  // One line for each text that was added, cut where it was given to several people.
  const added = [];
  for (const w of addedWords(state).sort((a, b) => a.added - b.added || a.i - b.i)) {
    const last = added.at(-1);
    if (last && last.group === w.added && last.who === whoOf(w.lane)) last.words.push([w.text, w.a, w.b]);
    else added.push({ group: w.added, who: whoOf(w.lane), track: w.own ? 'mic' : 'system', words: [[w.text, w.a, w.b]] });
  }
  const said = changes(state);
  r.stopPlayback();
  state.busy = true;
  tell();
  try {
    const answer = await ctx.api(`/api/v2/meetings/${state.id}/words`, { method: 'POST', body: { lines: [...lines.values()], added: added.map(({ who, track, words }) => ({ who, track, words })) } });
    state.busy = false;
    const here = S === state && r.reader.id === state.id;
    if (S === state) leave(); else { state.sizes.disconnect(); open.delete(state.id); }
    if (here) await r.wordsSaved();
    ctx.toast(`Saved: ${said}.${answer.learned ? ' nottee learned the voices from it.' : ''}`, here ? { text: 'Undo', run: r.undoDeed } : undefined);
  } catch (err) {
    state.busy = false;
    if (S === state) tell();
    ctx.toast(err.message);
  }
}
