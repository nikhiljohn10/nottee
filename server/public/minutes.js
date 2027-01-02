// The minutes of a meeting, in both readers: the draft Claude (or you) wrote,
// the box to change it in, and what was approved. The text is shown with
// textContent only, never as HTML.

let ctx;
const typing = new Map(); // meeting id -> { text, base }: typed and not stored yet
const open = new Map();   // meeting id -> whether the part is folded out

export function init(context) { ctx = context; }

const el = (...args) => ctx.h(...args);
const when = (iso) => (iso ? new Date(iso).toLocaleString(undefined, { day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit' }) : '');

// **bold** inside a line; everything else is plain text.
const inline = (text) => text.split(/(\*\*[^*]+\*\*)/).filter(Boolean)
  .map((part) => (/^\*\*[^*]+\*\*$/.test(part) ? el('strong', { text: part.slice(2, -2) }) : document.createTextNode(part)));

// The small part of Markdown that minutes use: headings, lists, paragraphs.
// Anything else is shown as it was written.
function asPage(text) {
  const box = el('div', { class: 'min-text' });
  let list = null;
  let para = null;
  for (const raw of text.split('\n')) {
    const line = raw.trimEnd();
    const heading = /^#{1,6}\s+(.+)$/.exec(line);
    const item = /^(\s*)(?:[-*+]|\d+[.)])\s+(.+)$/.exec(line);
    if (!line.trim()) { para = null; list = null; continue; }
    if (heading) { box.append(el('h3', {}, inline(heading[1]))); para = null; list = null; continue; }
    if (item) {
      const kind = /^\s*\d/.test(line) ? 'ol' : 'ul';
      if (!list || list.tagName.toLowerCase() !== kind) { list = el(kind); box.append(list); }
      list.append(el('li', { style: { 'margin-left': `${Math.min(4, Math.floor(item[1].length / 2)) * 1.2}rem` } }, inline(item[2])));
      para = null;
      continue;
    }
    list = null;
    if (para) para.append(el('br'));
    else { para = el('p'); box.append(para); }
    para.append(...inline(line));
  }
  return box;
}

export function minutesSection(id, meeting, title) {
  const section = el('section', { class: 'minutes', id: 'minutes', 'aria-label': 'Minutes' });
  const data = { minutes: meeting.minutes || null, minutesDraft: meeting.minutesDraft || null };
  const draw = () => section.replaceChildren(body(id, data, title, draw));
  draw();
  return section;
}

function body(id, data, title, draw) {
  const { minutes, minutesDraft: draft } = data;
  const edit = typing.get(id);

  // Store it, then show what the hub answered. `path` '' approves, '/draft' keeps a draft.
  const store = async (path, text, message) => {
    try {
      const answer = await ctx.api(`/api/meetings/${id}/minutes${path}`, { method: 'PUT', body: { text } });
      data.minutes = answer.minutes;
      data.minutesDraft = answer.minutesDraft;
      typing.delete(id);
      ctx.toast(message);
      draw();
    } catch (err) { ctx.toast(err.message); }
  };
  const button = (text, onclick, cls = 'btn small', titleText = null) => el('button', { type: 'button', class: cls, text, title: titleText, onclick });
  const start = (text) => { typing.set(id, { text, base: draft ? draft.at : '' }); open.set(id, true); draw(); };
  const copy = async (text, said) => { try { await navigator.clipboard.writeText(text); ctx.toast(said); } catch { ctx.toast('Copying is blocked in this browser.'); } };
  const askClaude = () => button('Copy a request for Claude', () => copy(
    `Please draft the minutes of my meeting “${title}” from nottee (meeting id: ${id}). Read it with get_transcript, then store the draft with save_minutes_draft so that I can edit and approve it in nottee.`,
    'Copied. Paste it into Claude; the draft then appears here.'), 'btn small', 'Claude needs the nottee connection from the Settings page. It reads this transcript to write the draft.');

  const kids = [];
  if (edit) {
    const box = el('textarea', { class: 'min-edit', rows: '16', 'aria-label': 'Minutes, as Markdown', 'data-typing': `minutes:${id}`, maxlength: '60000' });
    box.value = edit.text;
    box.addEventListener('input', () => { edit.text = box.value; });
    if (draft && draft.at !== edit.base) kids.push(el('p', { class: 'banner warn', text: 'A newer draft arrived while you were typing. Saving replaces it with your text; Cancel shows it.' }));
    kids.push(box, el('div', { class: 'min-row' },
      button('Approve and save', () => {
        if (!box.value.trim()) { ctx.toast('There is no text to approve.'); return; }
        store('', box.value, 'Minutes approved. They are in the transcript file now.');
      }, 'btn small primary'),
      button('Keep as draft', () => {
        if (!box.value.trim()) { ctx.toast('There is no text to keep.'); return; }
        store('/draft', box.value, 'Draft saved');
      }),
      button('Cancel', () => {
        const stored = draft ? draft.text : minutes ? minutes.text : '';
        if (edit.text.trim() !== stored && edit.text.trim() && !window.confirm('Throw away what you typed?')) return;
        typing.delete(id);
        draw();
      }),
      el('small', { text: 'Markdown: # for a heading, - for a list, **bold**.' })));
  } else {
    if (draft) {
      kids.push(el('p', { class: 'min-note', text: `Draft${draft.from === 'claude' ? ` by ${draft.by || 'Claude'}` : ''}${draft.edited && draft.from === 'claude' ? ', edited by you' : ''}, ${when(draft.at)}. Check it against the transcript. It is not in the transcript file until you approve it.${minutes ? ' Approving it replaces the minutes below.' : ''}` }),
        asPage(draft.text),
        el('div', { class: 'min-row' },
          button('Approve', () => store('', draft.text, 'Minutes approved. They are in the transcript file now.'), 'btn small primary'),
          button('Edit', () => start(draft.text)),
          button('Copy draft', () => copy(draft.text, 'Copied the draft')),
          button('Discard draft', () => { if (window.confirm('Discard this draft? It cannot be brought back.')) store('/draft', '', 'Draft discarded'); }, 'btn small danger')));
    }
    if (minutes) {
      kids.push(el('p', { class: 'min-note', text: `Approved ${when(minutes.approvedAt)}.` }), asPage(minutes.text),
        el('div', { class: 'min-row' },
          button('Copy minutes', () => copy(minutes.text, 'Copied minutes')),
          !draft && button('Edit', () => start(minutes.text)),
          button('Remove', () => { if (window.confirm('Remove the approved minutes of this meeting? They cannot be brought back.')) store('', '', 'Minutes removed'); }, 'btn small danger')));
    }
    if (!draft && !minutes) kids.push(el('p', { class: 'min-note', text: 'No minutes yet. Write them here, or ask Claude for a draft, which you then check and approve.' }));
    if (!draft) kids.push(el('div', { class: 'min-row' }, !minutes && button('Write minutes', () => start('')), askClaude()));
  }

  const state = edit ? 'editing' : draft ? 'draft to check' : minutes ? 'approved' : 'none yet';
  const unfold = open.has(id) ? open.get(id) : Boolean(edit || draft);
  const box = el('details', { open: unfold }, el('summary', {}, el('h2', { text: 'Minutes' }), el('span', { class: `min-state${draft && !edit ? ' wait' : ''}`, text: state })), kids);
  box.addEventListener('toggle', () => { if (box.isConnected) open.set(id, box.open); });
  return box;
}
