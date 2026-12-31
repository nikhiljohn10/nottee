// The page of a meeting, for both readers: the recording (or who spoke when)
// at the top of the centre, analysis and details under it, and the texts of
// the meeting in a panel at the right. The dividers between them are moved
// with the mouse or the arrow keys and kept in config.appearance.layout.
//
// This module holds the frame only: what is in each part is made by app.js
// and v2.js.

import * as appearance from './appearance.js';
import * as find from './find.js';
import { relayout } from './frame.js';

// In pixels at the normal text size; they grow with the size of the text.
const LOW = 760;         // a stacked page lower than this keeps only the play controls at the top
const STACK = 800;       // narrower than this, the text goes under the recording
const MIN_CENTRE = 440;
const MIN_TEXT = 280;
const MIN_BELOW = 130;   // what stays of the lower part, whatever the waveform takes
const TRACKS = [70, 900]; // the two tracks of the waveform together

let ctx;
let now = null; // the frame on the screen: { root, top, below, text, wave, drag }

export function init(context) { ctx = context; }

const el = (...args) => ctx.h(...args);
const clamp = (value, low, high) => Math.max(low, Math.min(high, value));
const scale = () => (parseFloat(getComputedStyle(document.documentElement).fontSize) || 16) / 16;
const chosen = () => ({ textWidth: 0, waveHeight: 0, textFolded: false, ...(appearance.current().layout || {}), ...((now && now.drag) || {}) });
const onScreen = () => Boolean(now && now.root.isConnected);
const stacked = () => onScreen() && now.root.classList.contains('stacked');
export const shown = onScreen;
export const folded = () => onScreen() && now.root.classList.contains('folded');

// `top`, `below`: lists of nodes. `text`: the panel's content (textPanel()).
// `wave`: { get, set } for the height of the two tracks, or null when the
// meeting has no recording.
// `wide`: the text is out of the way for now ("Edit transcript" shows every word
// itself); what the owner chose for the panel stays as it is.
export function frame({ top, below, text, wave = null, wide = false }) {
  if (now && now.sizes) now.sizes.disconnect();
  const parts = {
    top: el('div', { class: 'meet-top', id: 'meet-top' }, top),
    below: el('div', { class: 'meet-below', id: 'meet-below' }, below),
    text: el('aside', { class: 'meet-text', id: 'meet-text', 'aria-label': 'Text of the meeting' }, text),
  };
  const waveBar = wave && divider('wave');
  const textBar = divider('text');
  const root = el('div', { class: `meet${wave ? '' : ' no-wave'}${wide ? ' wide' : ''}` },
    el('div', { class: 'meet-centre', id: 'meet-centre' }, parts.top, waveBar, parts.below),
    textBar, parts.text,
    el('button', { class: 'meet-unfold', type: 'button', title: 'Show the text of the meeting', onclick: () => fold(false) }, el('span', { text: 'Show text' })));
  now = { root, ...parts, wave, waveBar, textBar, drag: null };
  now.sizes = new ResizeObserver(() => { if (now && now.root === root) place(); });
  now.sizes.observe(root);
  return root;
}

export function fold(yes) {
  appearance.choose({ layout: { textFolded: yes } });
  place();
  const next = onScreen() && now.root.querySelector(yes ? '.meet-unfold' : '.meet-fold');
  if (next) next.focus({ preventScroll: true });
}

// Gives every part its size. Sizes that were chosen in a larger window are
// kept in the settings and only used as far as they fit.
export function place() {
  if (!onScreen()) return;
  const { root, top, wave } = now;
  const width = root.clientWidth;
  if (!width) return;
  const k = scale();
  const want = chosen();
  const stack = width < STACK * k;
  root.classList.toggle('stacked', stack);
  root.classList.toggle('low', stack && ctx.main.clientHeight < LOW * k);
  root.classList.toggle('folded', !stack && (want.textFolded || root.classList.contains('wide')));
  window.requestAnimationFrame(relayout);
  const widest = Math.max(MIN_TEXT * k, width - MIN_CENTRE * k);
  const textWidth = Math.round(clamp(want.textWidth || width * 0.42, MIN_TEXT * k, widest));
  root.style.setProperty('--text-w', `${textWidth}px`);
  says(now.textBar, textWidth, MIN_TEXT * k, widest);
  if (!wave) return;
  const others = top.scrollHeight - wave.get(); // all of the top part except the two tracks
  const high = root.clientHeight - (parseFloat(getComputedStyle(root.firstElementChild).paddingTop) || 0); // without the window's buttons
  const room = stack ? TRACKS[1] : Math.max(TRACKS[0], high - others - MIN_BELOW * k);
  const own = stack ? 108 : clamp(high * 0.2, 108, 220);
  wave.set(Math.round(clamp(want.waveHeight || own, TRACKS[0], Math.min(TRACKS[1], room))));
  says(now.waveBar, wave.get(), TRACKS[0], Math.min(TRACKS[1], room));
}

function says(bar, value, low, high) {
  bar.setAttribute('aria-valuenow', String(Math.round(value)));
  bar.setAttribute('aria-valuemin', String(Math.round(low)));
  bar.setAttribute('aria-valuemax', String(Math.round(high)));
}

function divider(kind) {
  const across = kind === 'wave'; // lies flat, moves up and down
  const key = across ? 'waveHeight' : 'textWidth';
  const bar = el('div', {
    class: `meet-bar ${kind}`, role: 'separator', tabindex: '0', 'aria-orientation': across ? 'horizontal' : 'vertical',
    'aria-label': across ? 'Height of the waveform' : 'Width of the text', 'aria-controls': across ? 'meet-top' : 'meet-text',
    title: `Drag to make ${across ? 'the waveform' : 'the text'} larger or smaller. A double click sets it back.`,
  });
  const size = () => Number(bar.getAttribute('aria-valuenow'));
  const move = (to) => { now.drag = { [key]: Math.round(clamp(to, Number(bar.getAttribute('aria-valuemin')), Number(bar.getAttribute('aria-valuemax')))) }; place(); };
  const save = () => {
    const kept = now.drag;
    now.drag = null;
    if (kept) appearance.choose({ layout: kept });
  };
  const reset = () => { now.drag = null; appearance.choose({ layout: { [key]: 0 } }); place(); };
  let from = null;
  bar.addEventListener('pointerdown', (event) => {
    if (event.button !== 0) return;
    from = { at: across ? event.clientY : event.clientX, size: size() };
    bar.setPointerCapture(event.pointerId);
    event.preventDefault();
    bar.focus({ preventScroll: true });
  });
  bar.addEventListener('pointermove', (event) => {
    if (!from) return;
    const by = across ? event.clientY - from.at : from.at - event.clientX;
    if (by || now.drag) move(from.size + by);
  });
  const end = () => { if (from) { from = null; save(); } };
  bar.addEventListener('pointerup', end);
  bar.addEventListener('pointercancel', end);
  bar.addEventListener('dblclick', reset);
  // The arrow keys belong to the playhead everywhere else on this page.
  bar.addEventListener('keydown', (event) => {
    const step = { ArrowUp: across && -1, ArrowDown: across && 1, ArrowLeft: !across && 1, ArrowRight: !across && -1 }[event.key];
    if (event.key === 'Home') reset();
    else if (step) { move(size() + step * (event.shiftKey ? 64 : 16)); save(); }
    else return;
    event.preventDefault();
    event.stopPropagation();
  });
  return bar;
}

/* ---------- the texts ---------- */

export const TEXTS = [['final', 'Final'], ['transcribed', 'Transcribed'], ['captions', 'Captions']];
const ABOUT = {
  final: 'The transcript with your corrections, names and trim. Search, exports and Claude use this one.',
  transcribed: 'What Whisper wrote from the recording. Nothing you change shows here.',
  captions: 'What Google Meet showed during the call.',
};

// The tab to show: the one that was picked, otherwise the first text there is.
export const tabOf = (texts, picked) => picked || (texts && texts.has[0]) || 'final';

// What the text panel holds. `body` makes the nodes for a text that exists;
// a text that is missing says why.
export function textPanel({ texts, tab, pick, body, above = null }) {
  const move = (event) => {
    const at = TEXTS.findIndex(([id]) => id === tab);
    const to = { ArrowRight: at + 1, ArrowLeft: at - 1, Home: 0, End: TEXTS.length - 1 }[event.key];
    if (to === undefined) return;
    event.preventDefault();
    event.stopPropagation();
    pick(TEXTS[(to + TEXTS.length) % TEXTS.length][0]);
    const next = document.querySelector('.meet-tabs [aria-selected="true"]');
    if (next) next.focus();
  };
  return [
    el('div', { class: 'meet-text-head' },
      el('div', { class: 'tabs meet-tabs', role: 'tablist', 'aria-label': 'Which text', onkeydown: move }, TEXTS.map(([id, name]) => el('button', {
        class: `tab${texts.has.includes(id) ? '' : ' none'}`, id: `text-tab-${id}`, type: 'button', role: 'tab', 'aria-selected': String(id === tab), 'aria-controls': 'meet-text-body', tabindex: id === tab ? '0' : '-1', title: ABOUT[id], text: name, onclick: () => pick(id),
      }))),
      el('button', { class: 'linkish small', type: 'button', title: 'Find words in the texts of this meeting (Ctrl+F)', text: 'Find', onclick: () => find.show() }),
      el('button', { class: 'meet-fold linkish small', type: 'button', title: 'Hide the text and give the recording the whole width', text: 'Hide', onclick: () => fold(true) })),
    find.bar(),
    above || '',
    el('div', { class: 'meet-text-body', id: 'meet-text-body', role: 'tabpanel', 'aria-labelledby': `text-tab-${tab}`, tabindex: '-1' },
      texts.has.includes(tab) ? body() : el('p', { class: 'no-text', text: texts.why[tab] || 'This meeting does not have this text.' })),
  ];
}

// Only the text panel anew, for a change of tab.
export function setText(nodes) {
  if (onScreen()) now.text.replaceChildren(...nodes);
  find.painted();
}

/* ---------- scrolling ---------- */

const textBox = () => document.getElementById('meet-text-body');
const boxes = () => [ctx.main, now && now.top, now && now.below, textBox()];
// Where everything stands, for putting it back after the page was built anew.
export const keepScroll = () => (onScreen() ? boxes().map((box) => (box ? box.scrollTop : 0)) : null);
export function putScroll(kept) {
  if (!kept) return;
  place();
  boxes().forEach((box, i) => { if (box) box.scrollTop = kept[i]; });
}
// What scrolls the text: its panel, or the whole page when it is stacked.
const textScroller = () => (onScreen() && !stacked() ? textBox() : ctx.main);
export function atEnd() {
  const box = onScreen() && textScroller();
  return Boolean(box && box.scrollHeight - box.scrollTop - box.clientHeight < 140);
}
export function toEnd() {
  const box = textScroller();
  if (box) box.scrollTop = box.scrollHeight;
}
// Whether a line lies in the part of the text that is seen.
export function seen(node) {
  const box = textScroller();
  if (!box) return true;
  const line = node.getBoundingClientRect();
  const view = box.getBoundingClientRect();
  const stuck = stacked() ? document.querySelector(now.root.classList.contains('low') ? '.wave-controls' : '.wave-stick') : null;
  const covered = stuck ? stuck.getBoundingClientRect().height : 0;
  return line.bottom <= view.bottom - 40 && line.top >= view.top + covered + 20;
}
