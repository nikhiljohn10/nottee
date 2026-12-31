// The panel "Split into several meetings" under the waveform of a recorded
// meeting. The owner chooses the places (on the waveform, at the playhead or
// among those nottee offers) and says for each part whether it stays a meeting
// and what it is called. Nothing happens before "Split" is pressed; what
// happens then is in server/split.js.

import { showWork, endWork } from './bar.js';

const QUIET_S = 180;     // both tracks quiet for this long: offered as a place
const REJOINED_S = 60;   // enough when the call was joined again right after it
const SHORTEST_S = 1;

let ctx;
let r;                   // readerTools
let plan = null;         // { id, parts: [{ start, end, keep, title }], minutesTo, node }
let busy = false;

export function init(context, tools) { ctx = context; r = tools; }

const el = (...args) => ctx.h(...args);
const button = (text, onclick, title, cls = 'btn small') => el('button', { class: cls, type: 'button', text, title, onclick });

// The stretches between two meetings: the call was left and joined again, or
// nobody said anything for a long time. Not the ones at the very ends.
function offered() {
  const total = r.totalSeconds();
  const again = r.view().joinedAgain || [];
  return (r.quietSpans(REJOINED_S, 0) || [])
    .map((s) => ({ ...s, rejoined: again.some((t) => t > s.start && t < s.end + 5) }))
    .filter((s) => s.start > 1 && s.end < total - 1 && (s.rejoined || s.end - s.start >= QUIET_S));
}

/* ---------- the parts ---------- */

const borders = () => (plan ? plan.parts.slice(1).map((p) => p.start) : []);
export const marks = (id) => (plan && plan.id === id ? borders() : []);

function freshTitle() {
  const { title } = r.view();
  const taken = new Set(plan.parts.map((p) => p.title));
  for (let n = 2; ; n += 1) if (!taken.has(`${title} (${n})`)) return `${title} (${n})`;
}

// Another border, on the grid the sound can be cut at. Answers whether there
// is one now.
function addBorder(seconds) {
  const t = Math.round(seconds * 50) / 50;
  const at = plan.parts.findIndex((p) => t >= p.start && t < p.end);
  if (at < 0) return false;
  const part = plan.parts[at];
  if (t - part.start < SHORTEST_S || part.end - t < SHORTEST_S) return borders().some((b) => Math.abs(b - t) < SHORTEST_S);
  plan.parts.splice(at + 1, 0, { start: t, end: part.end, keep: true, title: freshTitle() });
  part.end = t;
  if (plan.minutesTo > at) plan.minutesTo += 1;
  return true;
}

function removeBorder(index) {
  const [gone] = plan.parts.splice(index, 1);
  const before = plan.parts[index - 1];
  before.end = gone.end;
  before.keep = before.keep || gone.keep;
  if (plan.minutesTo >= index) plan.minutesTo -= 1;
}

function begin() {
  const view = r.view();
  if (view.noSplit) { ctx.toast(view.noSplit); return false; }
  if (r.trimDirty()) { ctx.toast('Save the trim or discard it first. Then the recording can be split.'); return false; }
  if (!plan || plan.id !== view.id) plan = { id: view.id, parts: [{ start: 0, end: r.totalSeconds(), keep: true, title: view.title }], minutesTo: 0, node: el('section', { class: 'panel split-panel', id: 'split-panel', 'aria-labelledby': 'split-title' }) };
  return true;
}

// With no time given the panel only opens. One time is a border there; two
// are the edges of a part that becomes a meeting of its own.
export function open(...times) {
  if (busy || !begin()) return;
  const done = times.map(addBorder);
  if (times.length && !done.some(Boolean)) ctx.toast('Both sides of a border need at least one second.');
  r.redraw().then(() => { const { node } = plan || {}; if (node) node.scrollIntoView({ block: 'nearest' }); });
}

function close() {
  plan = null;
  r.redraw();
}

export const isOpen = (id) => Boolean(plan && plan.id === id);

/* ---------- the panel ---------- */

const changed = () => { draw(); r.redrawWave(); };

function firstWords(part) {
  const line = r.view().lines.find((l) => (l.start + l.end) / 2 >= part.start && l.start < part.end && l.text.trim());
  if (!line) return 'Nobody speaks in this part.';
  return `${line.speaker}: ${line.text.length > 90 ? `${line.text.slice(0, 89)}…` : line.text}`;
}

function partRow(part, index) {
  const name = el('input', { type: 'text', maxlength: '200', 'data-typing': `split-${part.start}`, value: part.title, 'aria-label': `Name of part ${index + 1}`, disabled: !part.keep });
  name.addEventListener('input', () => { part.title = name.value; });
  const keep = el('input', { type: 'checkbox', checked: part.keep });
  keep.addEventListener('change', () => { part.keep = keep.checked; changed(); });
  const clock = (t) => ctx.clock(new Date(Date.parse(r.view().audio.startedAt || r.view().startedAt) + t * 1000).toISOString(), false);
  return el('li', { class: `split-part${part.keep ? '' : ' off'}` },
    el('label', { class: 'split-keep' }, keep, ` Part ${index + 1}: keep as a meeting`),
    name,
    el('p', { class: 'hint' }, `${r.stamp(part.start)} to ${r.stamp(part.end)}, ${r.duration(part.end - part.start)}, from ${clock(part.start)}. `, el('span', { class: 'split-words', text: firstWords(part) })),
    el('div', { class: 'split-tools' },
      button('Hear its start', () => r.seek(part.start, true)),
      index > 0 && button('Remove this border', () => { removeBorder(index); changed(); }, 'Join this part with the one before it')));
}

export function draw() {
  if (!plan) return null;
  const { node, parts } = plan;
  const view = r.view();
  const kept = parts.filter((p) => p.keep);
  const places = offered().filter((s) => !borders().some((b) => b >= s.start - 1 && b <= s.end + 1));
  const minutes = view.minutes || view.minutesDraft;
  if (!(parts[plan.minutesTo] && parts[plan.minutesTo].keep)) plan.minutesTo = parts.findIndex((p) => p.keep);
  const which = el('select', { id: 'split-minutes' }, parts.map((p, i) => p.keep && el('option', { value: String(i), text: `Part ${i + 1}`, selected: i === plan.minutesTo })));
  which.addEventListener('change', () => { plan.minutesTo = Number(which.value); });
  const go = button(kept.length > 1 ? `Split into ${kept.length} meetings` : 'Keep only this part', split, '', 'btn primary');
  go.id = 'split-go';
  go.disabled = busy || parts.length < 2 || !kept.length;
  node.replaceChildren(...[
    el('h2', { id: 'split-title', text: 'Split into several meetings' }),
    el('p', { class: 'hint', text: 'Each part becomes a meeting with its own sound, text, names, checks and highlights. Nothing is transcribed again and no sound quality is lost. The whole recording moves to the trash folder, and you can put it back together from there.' }),
    places.length > 0 && el('div', { class: 'split-offers' }, el('p', { text: 'Places nottee found:' }), places.map((s) => button(`${r.stamp(s.start)}: ${s.rejoined ? 'the call was left and joined again' : 'nobody spoke'}, ${r.duration(s.end - s.start)}`, () => {
      // Both ends of the quiet stretch, so that it is in neither meeting.
      addBorder(s.start + 1);
      addBorder(s.end - 1);
      const gap = parts.find((p) => p.start > s.start && p.end < s.end);
      if (gap) gap.keep = false;
      changed();
    }, 'Split here and leave the quiet part out'))),
    parts.length < 2 && el('p', { text: 'Choose where one meeting ends and the next begins: right-click the waveform, or move the playhead there and press the button.' }),
    el('div', { class: 'split-tools' }, button('Split at the playhead', () => { if (addBorder(r.currentTime())) changed(); else ctx.toast('Move the playhead to where the next meeting begins.'); })),
    parts.length > 1 && el('ol', { class: 'split-list' }, parts.map(partRow)),
    minutes && parts.length > 1 && el('div', { class: 'field' }, el('label', { for: 'split-minutes', text: 'The minutes go to' }), which),
    (view.versions || []).length > 1 && el('p', { class: 'hint', text: 'The parts get the text that is shown now. The texts by other models stay with the whole recording in the trash folder.' }),
    parts.some((p) => !p.keep) && el('p', { class: 'hint', text: 'A part you do not keep is only in the whole recording in the trash folder.' }),
    view.drive && view.drive.link && el('p', { class: 'hint', text: 'The transcript that is already in Google Drive stays there as it is.' }),
    el('div', { class: 'formrow' }, go, button('Cancel', close, '', 'btn')),
  ].filter(Boolean));
  return node;
}

async function split() {
  const { id, parts, minutesTo } = plan;
  busy = true;
  showWork('split', { text: 'Splitting the recording', moving: true });
  // The page lets go of the sound: Windows moves no file that is being read.
  r.leaveReader();
  ctx.main.replaceChildren(el('div', { class: 'page doc' }, el('h1', { text: 'Splitting the recording' }), el('p', { class: 'lede', text: 'This takes a few seconds for each hour. The whole recording stays until every part is complete.' })));
  const here = window.location.hash;
  try {
    const answer = await ctx.api(`/api/v2/meetings/${id}/split`, { method: 'POST', body: { borders: parts.slice(1).map((p) => p.start), parts: parts.map(({ keep, title }) => ({ keep, title })), minutesTo } });
    plan = null;
    ctx.toast(`Made ${ctx.plural(answer.ids.length, 'meeting')} of the recording.`);
    if (window.location.hash === here) window.location.hash = `#/m/${answer.ids[0]}`;
  } catch (err) {
    ctx.toast(err.message);
    if (window.location.hash === here) { await r.show(id); if (r.view()) open(); }
  } finally {
    busy = false;
    endWork('split');
  }
}

/* ---------- the way back ---------- */

export function originNote(view) {
  const from = view.splitFrom;
  if (!from) return null;
  return el('p', { class: 'banner', id: 'split-origin' },
    el('span', { text: `This is a part of the recording “${from.title || 'Meeting'}”, split on ${new Date(from.at).toLocaleDateString()}. ` }),
    from.there && el('span', {}, button('Put the recording back together', () => joinAgain(view), 'The whole recording comes back and its parts move to the trash folder')));
}

async function joinAgain(view) {
  const { title, parts } = view.splitFrom;
  if (!window.confirm(`Put “${title}” back together?\n\nThe recording comes back as it was before it was split. Its ${ctx.plural(parts, 'part')} move to the trash folder, with everything you changed in them since.`)) return;
  const here = window.location.hash;
  r.leaveReader();
  showWork('split', { text: 'Putting the recording back together', moving: true });
  try {
    const answer = await ctx.api(`/api/v2/meetings/${view.id}/join-again`, { method: 'POST', body: {} });
    ctx.toast('The recording is whole again.');
    if (window.location.hash === here) window.location.hash = `#/m/${answer.id}`;
  } catch (err) {
    ctx.toast(err.message);
    if (window.location.hash === here) await r.show(view.id);
  } finally { endWork('split'); }
}
