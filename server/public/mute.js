// "Mute": the selected part of a recording is silent when it is played and in an
// export. The time stays, and so does the recording. The panel asks whose sound
// it is, and whether the words go too; what happens then is in server/give.js.

let ctx;
let r;            // readerTools
let now = null;   // { id, a, b, track, words, node }

export function init(context, tools) { ctx = context; r = tools; }

const el = (...args) => ctx.h(...args);
export const isOpen = (id) => Boolean(now && now.id === id);

const mutes = () => (r.view() && r.view().mutes) || [];
export const mutedAt = (t) => mutes().find((m) => t >= m.start && t < m.end) || null;
export const isMuted = (track, t) => mutes().some((m) => (m.track === 'both' || m.track === track) && t >= m.start && t < m.end);
const mutedIn = (a, b) => mutes().filter((m) => m.end > a + 0.01 && m.start < b - 0.01);

// The button and the menu: what is muted in the selection comes back; else the
// panel opens.
export async function toggle() {
  const spans = r.picked();
  if (spans.length !== 1) { ctx.toast('Drag over the part of the waveform that should be silent.'); return; }
  const [{ a, b }] = spans;
  if (mutedIn(a, b).length) { await unmute(a, b); return; }
  const { audio } = r.view();
  const both = Boolean(audio.mic && audio.system);
  const hear = r.reader.hear;
  now = { id: r.reader.id, a, b, track: !both ? (audio.mic ? 'mic' : 'system') : hear, words: true, both, node: el('section', { class: 'panel mute-panel', id: 'mute-panel', 'aria-labelledby': 'mute-h' }) };
  await r.redraw();
  if (now) { now.node.scrollIntoView({ block: 'nearest' }); const go = document.getElementById('mute-go'); if (go) go.focus({ preventScroll: true }); }
}

function close() { now = null; r.redraw(); }

// The selection moved while the panel is open.
export function follow(spans) {
  if (!now) return;
  if (now.id !== r.reader.id) { now = null; return; }
  if (spans.length !== 1 || (spans[0].a === now.a && spans[0].b === now.b)) return;
  Object.assign(now, { a: spans[0].a, b: spans[0].b });
  draw();
}

export function draw() {
  if (!now) return null;
  const { node } = now;
  const track = el('select', { class: 'btn', id: 'mute-track' },
    [['both', 'Everybody'], ['system', 'Only the others'], ['mic', 'Only you']].map(([value, text]) => el('option', { value, text, selected: value === now.track })));
  track.addEventListener('change', () => { now.track = track.value; });
  const words = el('input', { type: 'checkbox', id: 'mute-words', checked: now.words });
  words.addEventListener('change', () => { now.words = words.checked; });
  node.replaceChildren(...[
    el('h2', { id: 'mute-h', text: `Mute ${r.fine(now.a)} to ${r.fine(now.b)}` }),
    now.both && el('div', { class: 'field' }, el('label', { for: 'mute-track', text: 'Whose sound' }), track,
      el('small', { text: 'The others are in one track: when two of them speak at once, both are muted.' })),
    el('label', { class: 'check' }, words, 'Leave its words out of the transcript too'),
    el('p', { class: 'hint', text: 'A line whose text you corrected goes as a whole when a part of it is muted.' }),
    el('p', { class: 'hint', text: 'The part is silent when you play or export it. It is not erased: the recording on this computer and in your backups still has it.' }),
    el('div', { class: 'formrow' },
      el('button', { class: 'btn primary', type: 'button', id: 'mute-go', text: 'Mute', onclick: mute }),
      el('button', { class: 'btn', type: 'button', text: 'Cancel', onclick: close })),
  ].filter(Boolean));
  return node;
}

async function send(body, done) {
  const { id } = r.reader;
  try {
    await ctx.api(`/api/v2/meetings/${id}/mute`, { method: 'POST', body });
    now = null;
    if (r.reader.id !== id) return;
    await r.changed();
    ctx.toast(done, { text: 'Undo', run: r.undoDeed });
  } catch (err) { ctx.toast(err.message); }
}

const mute = () => send({ on: true, start: now.a, end: now.b, track: now.track, words: now.words }, !now.words ? 'Muted.' : r.view().whisper ? 'Muted, and its words left the transcript.' : 'Muted. Its words stay out of the transcript too.');
export const unmute = (a, b) => send({ on: false, start: a, end: b }, 'The sound is back.');
