// "Find in this meeting" (Ctrl+F), for both readers. The words are marked in
// the text that is open, counted on each of the three tabs, and shown on the
// waveform. Only what is on the page is looked at; nothing is stored.
//
// A reader calls use() with what it shows; meet.js puts bar() at the top of
// the text and calls painted() whenever the text was drawn anew.

const h = (...args) => ctx.h(...args);
const PAINT = typeof Highlight === 'function' && CSS.highlights;
const MOST = 5000;   // hits that are marked; more help nobody

let ctx;
let source = null;   // { id, lines(tab) -> [{ start, text }], tab(), changed(), show(start) }
let open = false;
let query = '';
let at = 0;          // which hit is the current one
let hits = [];       // the hits of the open tab, in order: { range, start }
let hadFocus = false;
let box = null;

const input = () => box && box.querySelector('input');
const wanted = () => (open ? query.trim().toLowerCase() : '');

export function init(context) {
  ctx = context;
  document.addEventListener('keydown', (event) => {
    const key = event.key.toLowerCase();
    if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && key === 'f') {
      event.preventDefault();
      if (document.getElementById('meet-text')) show();
      else { const search = document.getElementById('search'); search.focus(); search.select(); }
    } else if (key === 'f3' && open && document.getElementById('meet-text')) {
      event.preventDefault();
      step(event.shiftKey ? -1 : 1);
    }
  });
}

export function use(next) {
  if (!source || !next || source.id !== next.id) { open = false; query = ''; at = 0; hits = []; }
  source = next;
}

export function show(words) {
  const marked = words || String(window.getSelection() || '').trim();
  const first = !open;
  open = true;
  if (words || (first && marked && marked.length < 80 && !marked.includes('\n'))) { query = marked; at = 0; }
  else if (first && !query) query = ctx.state.query.trim();
  if (ctx.unfold) ctx.unfold();
  bar();
  painted();
  if (hits.length) go();
  input().focus();
  input().select();
}

export function close() {
  open = false;
  hits = [];
  if (box) box.hidden = true;
  painted();
}

// The field and its buttons. The same node every time, so that what is typed
// stays while the text under it is drawn anew.
export function bar() {
  if (!box) {
    const field = h('input', { type: 'search', placeholder: 'Find in this meeting', 'aria-label': 'Find in this meeting', autocomplete: 'off', spellcheck: 'false' });
    field.addEventListener('input', () => { query = field.value; at = 0; painted(); if (hits.length) go(); });
    field.addEventListener('keydown', (event) => {
      event.stopPropagation();   // the keys of the reader
      if (event.key === 'Enter') { event.preventDefault(); step(event.shiftKey ? -1 : 1); }
      else if (event.key === 'Escape') { event.preventDefault(); close(); const text = document.getElementById('meet-text-body'); if (text) text.focus({ preventScroll: true }); }
      // Not stopped: pressing it again marks what is typed.
      else if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'f') { event.preventDefault(); field.select(); }
      else if (event.key === 'F3') { event.preventDefault(); step(event.shiftKey ? -1 : 1); }
    });
    box = h('div', { class: 'find', role: 'search' }, field,
      h('span', { class: 'find-count', role: 'status' }),
      h('button', { class: 'btn small', type: 'button', title: 'The one before (Shift+Enter)', 'aria-label': 'The one before', text: '↑', onclick: () => step(-1) }),
      h('button', { class: 'btn small', type: 'button', title: 'The next one (Enter)', 'aria-label': 'The next one', text: '↓', onclick: () => step(1) }),
      h('button', { class: 'linkish small', type: 'button', title: 'Close (Esc)', text: 'Close', onclick: close }));
  }
  hadFocus = document.activeElement === input();
  if (input().value !== query) input().value = query;
  box.hidden = !open;
  return box;
}

function count(text, words) {
  let n = 0;
  const all = String(text).toLowerCase();
  for (let i = all.indexOf(words); i !== -1; i = all.indexOf(words, i + words.length)) n += 1;
  return n;
}

// The hits in the text on the page. A line can be several nodes, because the
// search of the list marks words too.
function collect(words) {
  const found = [];
  for (const p of document.querySelectorAll('#meet-text-body .line > div > p:not(.alt)')) {
    const nodes = [];
    const walk = document.createTreeWalker(p, NodeFilter.SHOW_TEXT);
    let all = '';
    while (walk.nextNode()) { nodes.push({ node: walk.currentNode, from: all.length }); all += walk.currentNode.data; }
    const low = all.toLowerCase();
    if (low.length !== all.length) continue;   // letters that change their length: the places would be wrong
    const line = p.closest('.line');
    for (let i = low.indexOf(words); i !== -1 && found.length < MOST; i = low.indexOf(words, i + words.length)) {
      const place = (offset, end) => {
        const one = nodes.findLast((n) => (end ? n.from < offset : n.from <= offset));
        return [one.node, offset - one.from];
      };
      const range = new Range();
      range.setStart(...place(i, false));
      range.setEnd(...place(i + words.length, true));
      found.push({ range, line });
    }
  }
  return found;
}

// The text was drawn anew, or something else is looked for.
export function painted() {
  if (!ctx) return;
  const words = wanted();
  hits = words ? collect(words) : [];
  if (at >= hits.length) at = 0;
  if (PAINT) {
    if (hits.length) CSS.highlights.set('find', new Highlight(...hits.map((hit) => hit.range)));
    else CSS.highlights.delete('find');
  }
  if (source) for (const tab of ['final', 'transcribed', 'captions']) {
    const button = document.getElementById(`text-tab-${tab}`);
    if (!button) continue;
    const n = words ? source.lines(tab).reduce((sum, line) => sum + count(line.text, words), 0) : 0;
    if (words) button.dataset.hits = String(n);
    else delete button.dataset.hits;
  }
  current();
  if (hadFocus && open && box.isConnected && document.activeElement !== input()) input().focus({ preventScroll: true });
  hadFocus = false;
  if (source && source.changed) source.changed();
}

function current() {
  if (box) {
    box.querySelector('.find-count').textContent = wanted() ? (hits.length ? `${at + 1} of ${hits.length}` : 'Not in this text') : '';
    for (const button of box.querySelectorAll('.btn')) button.disabled = !hits.length;
  }
  if (!PAINT) return;
  if (hits[at]) CSS.highlights.set('find-now', new Highlight(hits[at].range));
  else CSS.highlights.delete('find-now');
}

function go() {
  current();
  const hit = hits[at];
  if (!hit) return;
  hit.line.scrollIntoView({ block: 'center', behavior: 'auto' });
  const start = hit.line.dataset.start === undefined ? null : Number(hit.line.dataset.start);
  if (source && source.show) source.show(start, hit.line);
}

function step(by) {
  if (!hits.length) return;
  at = (at + by + hits.length) % hits.length;
  go();
}

// Where the hits are, for the waveform: times in seconds. The current one is `now`.
export function times() {
  const words = wanted();
  if (!words || !source) return [];
  const now = hits[at] && hits[at].line.id;
  return source.lines(source.tab()).filter((line) => Number.isFinite(line.start) && String(line.text).toLowerCase().includes(words)).map((line) => ({ t: line.start, now: line.id === now }));
}
