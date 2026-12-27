// The Actions page: every line you marked in any meeting, on one list. Action
// items and questions can be ticked off. Marks are made in the reader (the ☆
// next to a line); this page only lists and ticks them.

let ctx;
const show = { kind: 'action', done: false };
const KINDS = [['action', 'Action items'], ['question', 'Questions'], ['decision', 'Decisions'], ['star', 'Highlights']];
const COLOR = { star: '#c98a00', decision: '#1b7a4a', action: '#d13b3b', question: '#7a4bd1' };
const canBeDone = (kind) => kind === 'action' || kind === 'question';

export function init(context) { ctx = context; }

const el = (...args) => ctx.h(...args);
const stamp = (seconds) => {
  const s = Math.max(0, Math.floor(seconds));
  const pad = (n) => String(n).padStart(2, '0');
  return s >= 3600 ? `${Math.floor(s / 3600)}:${pad(Math.floor((s % 3600) / 60))}:${pad(s % 60)}` : `${Math.floor(s / 60)}:${pad(s % 60)}`;
};

export async function renderActions(keepPosition = false) {
  const turn = ++ctx.state.turn;
  const { highlights } = await ctx.api('/api/v2/highlights');
  if (turn !== ctx.state.turn) return;
  const scroll = keepPosition ? ctx.main.scrollTop : 0;
  const redraw = () => renderActions(true).catch((err) => ctx.toast(err.message));
  const ofKind = highlights.filter((m) => m.kind === show.kind);
  const list = ofKind.filter((m) => show.done || !m.done);
  const hidden = ofKind.length - list.length;

  const tabs = el('div', { class: 'show-row', role: 'group', 'aria-label': 'What to list' }, KINDS.map(([kind, label]) => {
    const count = highlights.filter((m) => m.kind === kind && !m.done).length;
    return el('button', { class: `btn small${show.kind === kind ? ' on' : ''}`, type: 'button', 'aria-pressed': String(show.kind === kind), text: `${label} (${count})`, onclick: () => { show.kind = kind; redraw(); } });
  }));
  const page = el('div', { class: 'page', 'data-page': 'actions' },
    el('a', { class: 'back', href: '#/', text: 'All meetings' }),
    el('h1', { text: 'Actions' }),
    el('p', { class: 'lede', text: 'The lines you marked, from all recorded meetings. Mark one with the ☆ next to it in a transcript, or press H while listening.' }),
    tabs);
  if (canBeDone(show.kind) && ofKind.some((m) => m.done)) {
    page.append(el('label', { class: 'check' }, el('input', { type: 'checkbox', id: 'show-done', checked: show.done, onchange: (event) => { show.done = event.target.checked; redraw(); } }), 'Also show what is done'));
  }
  if (!list.length) page.append(el('p', { class: 'no-captions', text: hidden ? `Nothing open. ${ctx.plural(hidden, 'item')} done.` : 'Nothing is marked like this yet.' }));

  let last = '';
  let items = null;
  for (const mark of list) {
    if (mark.meeting !== last) {
      last = mark.meeting;
      items = el('ul', { class: 'act-list' });
      page.append(el('h2', { class: 'act-meeting' }, el('a', { href: `#/m/${mark.meeting}`, text: mark.title }), el('span', { text: new Date(mark.startedAt).toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'long', year: 'numeric' }) })), items);
    }
    const tick = canBeDone(mark.kind) && el('input', { type: 'checkbox', checked: Boolean(mark.done), 'aria-label': `Done: ${mark.note || mark.text}`, onchange: async (event) => {
      event.target.disabled = true;
      try { await ctx.api(`/api/v2/meetings/${mark.meeting}/highlights/done`, { method: 'POST', body: { key: mark.key, done: event.target.checked } }); } catch (err) { ctx.toast(err.message); }
      if (document.querySelector('[data-page="actions"]')) redraw();
    } });
    items.append(el('li', { class: mark.done ? 'done' : '', style: { '--hl': COLOR[mark.kind] } },
      tick || el('span'),
      el('div', {},
        mark.note && el('p', { class: 'act-note', text: mark.note }),
        el('p', { class: mark.note ? 'act-said' : '' }, mark.speaker && el('strong', { text: `${mark.speaker}: ` }), mark.text)),
      el('a', { class: 'tstamp', href: `#/m/${mark.meeting}${mark.seq != null ? `/${mark.seq}` : ''}`, title: 'Open this line in the meeting', text: stamp(mark.start) })));
  }
  ctx.main.replaceChildren(page);
  ctx.main.scrollTop = scroll;
}
