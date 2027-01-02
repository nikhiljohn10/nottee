// nottee web GUI. Plain modules, no build step.
// Everything that came out of a meeting is inserted with textContent, never as HTML.
//
// This file is the frame: the list, search, the plain reader for a meeting
// that has only Meet's captions, and Settings. Everything for recording
// is in v2.js and reaches this file only through the hooks marked "v2 hook".

import * as v2 from './v2.js';
import * as actions from './actions.js';
import * as connect from './connect.js';
import * as aiApps from './ai-apps.js';
import * as updates from './updates.js';
import { makeBar, showWork, endWork } from './bar.js';
import { drawn } from './frame.js';
import * as appearance from './appearance.js';
import * as menu from './menu.js';
import * as colors from './colors.js';
import * as readerMenus from './reader-menus.js';
import * as meet from './meet.js';
import * as find from './find.js';
import * as importer from './import.js';
import * as split from './split.js';
import * as mute from './mute.js';
import * as words from './words.js';
import { init as initMinutes, minutesSection } from './minutes.js';


const state = {
  meetings: [], query: '', settings: null, status: null, paths: null, currentId: '',
  // Counts what was put on the page. A page that waited for the hub takes a
  // number when it starts and gives up when a newer one was taken meanwhile,
  // so a slow answer never replaces the page that was asked for after it.
  turn: 0,
  // True while the title of a meeting is being renamed. It is read from the
  // page and not kept as a flag: a title that is taken off the page while it
  // is being edited gets no blur event in every browser, and a flag would
  // then stay set and stop every later refresh.
  get editing() {
    const at = document.activeElement;
    return Boolean(at && at.isContentEditable && main.contains(at));
  },
};
const main = document.getElementById('main');
const listEl = document.getElementById('list');
const searchEl = document.getElementById('search');
const hubLine = document.getElementById('hub-line');
const toastEl = document.getElementById('toast');

function h(tag, attrs = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs || {})) {
    if (value === false || value == null) continue;
    if (key === 'class') el.className = value;
    else if (key === 'text') el.textContent = value;
    else if (key.startsWith('on')) el.addEventListener(key.slice(2), value);
    else if (key === 'style') Object.entries(value).forEach(([k, v]) => el.style.setProperty(k, v));
    else el.setAttribute(key, value === true ? '' : value);
  }
  for (const kid of kids.flat()) if (kid != null && kid !== false) el.append(kid);
  return el;
}

// The hub answers only to a page that nottee opened (the app's window, or a
// browser it started): see "the hub's key" in server/index.js.
let locked = false;
function showLocked() {
  if (locked) return;
  locked = true;
  // Over the whole page: whatever the page was about to draw stays below.
  document.body.append(h('div', { class: 'locked-note', role: 'alert' },
    h('h1', { class: 'title', text: 'Open this page through nottee' }),
    h('p', { text: 'nottee shows your meetings only to a page it opened itself, so that another program or another user of this computer cannot read them.' }),
    h('p', { text: 'Open nottee from its icon next to the clock, or from the Start menu. If you use nottee in this browser (started with "npm start" or start-nottee.cmd), start it again: it opens this browser with a one-time address and remembers it from then on.' }),
  ));
}

async function api(path, options = {}) {
  const init = { ...options, headers: { ...(options.headers || {}) } };
  if (options.body !== undefined) {
    init.body = JSON.stringify(options.body);
    init.headers['Content-Type'] = 'application/json';
  }
  const res = await fetch(path, init);
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && data.locked) showLocked();
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

let toastTimer;
// `offer`: { text, run }, a button in the message, such as Undo.
function toast(message, offer) {
  toastEl.replaceChildren(document.createTextNode(message), ...(offer ? [h('button', { class: 'linkish', type: 'button', text: offer.text, onclick: () => { toastEl.classList.remove('show'); offer.run(); } })] : []));
  toastEl.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toastEl.classList.remove('show'), offer ? 8000 : 3200);
}

const pad = (n) => String(n).padStart(2, '0');
const clock = (iso, seconds = true) => {
  const d = new Date(iso);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}${seconds ? `:${pad(d.getSeconds())}` : ''}`;
};
const dayLabel = (iso) => {
  const d = new Date(iso);
  const today = new Date();
  const days = Math.round((new Date(today.getFullYear(), today.getMonth(), today.getDate()) - new Date(d.getFullYear(), d.getMonth(), d.getDate())) / 86400000);
  if (days === 0) return 'Today';
  if (days === 1) return 'Yesterday';
  return d.toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'long', year: d.getFullYear() === today.getFullYear() ? undefined : 'numeric' });
};
const plural = (n, word) => `${n.toLocaleString()} ${word}${n === 1 ? '' : 's'}`;

function highlight(text, query) {
  const q = (query || '').trim();
  if (!q) return [document.createTextNode(text)];
  const out = [];
  const lower = text.toLowerCase();
  const needle = q.toLowerCase();
  let from = 0;
  for (let at = lower.indexOf(needle); at !== -1; at = lower.indexOf(needle, from)) {
    if (at > from) out.push(document.createTextNode(text.slice(from, at)));
    out.push(h('mark', { text: text.slice(at, at + q.length) }));
    from = at + q.length;
  }
  out.push(document.createTextNode(text.slice(from)));
  return out;
}

/* ---------- meeting list ---------- */

// Only the list that was asked for last is used: an older answer that comes
// in late is dropped. Whoever waits for an older one waits for the newest.
let listTurn = 0;
let listNewest = null;
function loadList() {
  const q = state.query.trim();
  const turn = ++listTurn;
  const mine = (async () => {
    const data = await api(`/api/meetings${q ? `?q=${encodeURIComponent(q)}` : ''}`);
    if (turn !== listTurn) return listNewest;
    state.meetings = data.meetings;
    renderList();
    return undefined;
  })();
  listNewest = mine;
  return mine;
}

// Several meetings at once. `picking.ids` holds what is chosen; the mode ends
// with "Done", with Esc, or when nothing is left.
const picking = { on: false, ids: new Set(), last: '' };
const livePick = (m) => m.status === 'live';
const picks = () => state.meetings.filter((m) => picking.ids.has(m.id));

function setPicking(on) {
  picking.on = on;
  if (!on) { picking.ids.clear(); picking.last = ''; }
  renderList();
}

// A click in the list: with Ctrl one more, with Shift everything up to here.
function pickMeeting(id, range) {
  const shown = state.meetings.map((m) => m.id);
  const from = shown.indexOf(picking.last);
  if (range && from !== -1) {
    const to = shown.indexOf(id);
    for (const one of shown.slice(Math.min(from, to), Math.max(from, to) + 1)) picking.ids.add(one);
  } else if (!picking.ids.delete(id)) picking.ids.add(id);
  picking.last = id;
  picking.on = true;
  renderList();
  const node = [...listEl.querySelectorAll('.item')].find((one) => one.dataset.id === id);
  if (node) node.focus({ preventScroll: true });
}

listEl.addEventListener('click', (event) => {
  const item = event.target.closest('.item');
  if (!item || !(picking.on || event.ctrlKey || event.metaKey || event.shiftKey)) return;
  event.preventDefault();
  pickMeeting(item.dataset.id, event.shiftKey);
});
document.addEventListener('keydown', (event) => {
  if (event.key !== 'Escape' || !picking.on || !event.target.closest || !event.target.closest('.rail')) return;
  event.stopPropagation();
  setPicking(false);
}, true);

const TEXT_FILES = [['md', 'Markdown (.md)'], ['txt', 'Plain text (.txt)'], ['srt', 'Subtitles (.srt)'], ['json', 'Raw data (.json)']];

async function exportPicked(kind) {
  const ids = picks().map((m) => m.id);
  try {
    const answer = await fetch('/api/meetings/export', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ids, format: kind }) });
    if (!answer.ok) throw new Error((await answer.json()).error);
    const address = URL.createObjectURL(await answer.blob());
    h('a', { href: address, download: 'nottee meetings.zip' }).click();
    setTimeout(() => URL.revokeObjectURL(address), 60000);
    toast(`${plural(ids.length, 'meeting')} exported in one ZIP file.`);
  } catch (err) { toast(err.message); }
}

async function deletePicked() {
  const chosen = picks();
  const going = chosen.filter((m) => !livePick(m));
  const left = chosen.length - going.length;
  if (!going.length) { toast('That meeting is still going on.'); return; }
  const some = going.slice(0, 5).map((m) => `“${m.title}”`).join('\n');
  if (!window.confirm(`Delete ${plural(going.length, 'meeting')}?\n\n${some}${going.length > 5 ? `\nand ${going.length - 5} more` : ''}\n\nThey move to the trash folder inside your nottee data folder.${left ? ' A meeting that is still going on is left out.' : ''}`)) return;
  let done = 0;
  let problem = '';
  for (const m of going) {
    try { await api(`/api/meetings/${m.id}`, { method: 'DELETE' }); done += 1; } catch (err) { problem = err.message; }
  }
  toast(problem ? `${done} of ${going.length} deleted. ${problem}` : `${plural(done, 'meeting')} deleted`);
  const gone = going.some((m) => m.id === state.currentId);
  setPicking(false);
  await loadList();
  if (gone) await showHome();
}

function renderListTools() {
  const box = document.getElementById('list-tools');
  // Only what is still in the list counts as chosen.
  for (const id of [...picking.ids]) if (!state.meetings.some((m) => m.id === id)) picking.ids.delete(id);
  const n = picking.ids.size;
  if (!picking.on) {
    box.replaceChildren(
      h('a', { class: 'linkish small', href: '#/import', title: 'Make a meeting of a sound or video file', text: 'Import a file' }),
      ...(state.meetings.length > 1 ? [h('button', { class: 'linkish small', type: 'button', id: 'pick-start', title: 'Export or delete several meetings together (Ctrl+click or Shift+click in the list)', text: 'Select several', onclick: () => setPicking(true) })] : []));
    return;
  }
  const save = h('select', { class: 'btn small', 'aria-label': 'Download the chosen meetings', disabled: !n }, h('option', { value: '', text: 'Download' }), TEXT_FILES.map(([value, text]) => h('option', { value, text })));
  save.addEventListener('change', () => { const kind = save.value; save.value = ''; if (kind) exportPicked(kind); });
  box.replaceChildren(
    h('strong', { role: 'status', text: n ? `${n} selected` : 'Choose in the list' }),
    h('span', { class: 'list-acts' },
      n < state.meetings.length && h('button', { class: 'btn small', type: 'button', text: 'All', title: 'Select every meeting in the list', onclick: () => { for (const m of state.meetings) picking.ids.add(m.id); renderList(); } }),
      save,
      h('button', { class: 'btn small danger', type: 'button', text: 'Delete', disabled: !n, onclick: deletePicked }),
      h('button', { class: 'btn small', type: 'button', text: 'Done', title: 'Back to the list (Esc)', onclick: () => setPicking(false) })));
}

function renderList() {
  renderListTools();
  listEl.classList.toggle('picking', picking.on);
  listEl.replaceChildren();
  if (!state.meetings.length) {
    listEl.append(h('p', { class: 'empty-list', text: state.query ? `Nothing said in any meeting matches “${state.query}”.` : 'No transcripts yet. Join a Google Meet with the extension installed and it shows up here.' }));
    return;
  }
  let lastDay = '';
  for (const m of state.meetings) {
    const day = dayLabel(m.startedAt);
    if (day !== lastDay) {
      listEl.append(h('h2', { class: 'day', text: day }));
      lastDay = day;
    }
    const firstHit = m.hits && m.hits[0];
    const href = `#/m/${m.id}${firstHit ? `/${firstHit.seq}` : ''}`;
    const meta = v2.listMeta(m) || (m.status === 'live'
      ? `Live since ${clock(m.startedAt, false)}, ${plural(m.entryCount, 'line')} so far`
      : `${clock(m.startedAt, false)}, ${plural(m.minutes, 'minute')}, ${plural(m.speakers.length, 'speaker')}`);
    const chosen = picking.ids.has(m.id);
    listEl.append(h('a', { class: `item${chosen ? ' chosen' : ''}`, 'data-id': m.id, href, 'aria-current': m.id === state.currentId ? 'true' : null },
      picking.on && h('span', { class: 'visually-hidden', text: chosen ? 'Selected: ' : 'Not selected: ' }),
      h('div', { class: 'item-title' }, h('span', {}, highlight(m.title, state.query)), m.status === 'live' && h('span', { class: 'livedot', title: 'In progress' })),
      h('div', { class: 'item-meta', text: meta }),
      m.minutesState === 'draft' && h('div', { class: 'item-wait', text: 'Draft minutes to check' }),
      (m.hits || []).slice(0, 2).map((hit) => h('div', { class: 'item-hit' }, h('b', { text: `${hit.speaker}: ` }), highlight(hit.snippet, state.query))),
    ));
  }
}

function renderHubLine() {
  const s = state.status;
  if (!s) return;
  const seen = Object.entries(s.extensions || {});
  hubLine.classList.toggle('warn', Boolean(s.mirrorError || s.unpairedPush || !s.pairedExtensions));
  if (s.mirrorError) hubLine.textContent = s.mirrorError;
  // Never silently: a meeting that an unpaired extension tried to hand over
  // is not being recorded.
  else if (s.unpairedPush) hubLine.textContent = 'A browser that is not connected tried to hand over a meeting. That meeting is NOT recorded. Click the nottee button in that browser and press Connect.';
  else if (!s.pairedExtensions) hubLine.textContent = 'No browser is connected to nottee yet, so no meeting is recorded. See Settings.';
  else if (s.live) hubLine.textContent = `Capturing ${plural(s.live, 'meeting')} right now.`;
  else if (seen.length) hubLine.textContent = `Extension connected (${seen.map(([name]) => name).join(', ')}). Waiting for your next meeting.`;
  else hubLine.textContent = 'No browser extension has checked in yet.';
  updates.renderLine();
}

/* ---------- reader ---------- */

// The title of a meeting, renamed by clicking it. Shared with the v2 reader.
function editableTitle(id, text) {
  const title = h('h1', { class: 'title', title: 'Click to rename', text, tabindex: '0' });
  const startEdit = () => {
    if (title.isContentEditable) return;
    title.contentEditable = 'true';
    title.focus();
    document.getSelection().selectAllChildren(title);
  };
  title.addEventListener('click', startEdit);
  title.addEventListener('keydown', (event) => {
    if (!title.isContentEditable && event.key === 'Enter') { event.preventDefault(); startEdit(); return; }
    if (event.key === 'Enter') { event.preventDefault(); title.blur(); }
    if (event.key === 'Escape') { title.textContent = text; title.blur(); }
  });
  title.addEventListener('blur', async () => {
    if (!title.isContentEditable) return;
    title.contentEditable = 'false';
    const next = title.textContent.replace(/\s+/g, ' ').trim();
    title.textContent = next || text;
    if (!next || next === text) return;
    try {
      await api(`/api/meetings/${id}`, { method: 'PATCH', body: { title: next } });
      toast('Renamed');
    } catch (err) { toast(err.message); }
  });
  return title;
}

// Copy, download, folder, Drive, meeting link, delete. Shared with the v2 reader.
function meetingActions(id, titleText, meeting, copyText, rerender) {
  const drive = state.settings && state.settings.drive;
  const exportSelect = h('select', { class: 'btn', 'aria-label': 'Download transcript', onchange: (event) => {
    const kind = event.target.value;
    event.target.selectedIndex = 0;
    if (kind) window.location.href = `/api/meetings/${id}/export?format=${kind}`;
  } },
    h('option', { value: '', text: 'Download' }),
    h('option', { value: 'md', text: 'Markdown (.md)' }),
    h('option', { value: 'txt', text: 'Plain text (.txt)' }),
    h('option', { value: 'srt', text: 'Subtitles (.srt)' }),
    h('option', { value: 'json', text: 'Raw data (.json)' }),
  );
  return [
    h('button', { class: 'btn primary', text: 'Copy transcript', onclick: async () => {
      try { await navigator.clipboard.writeText(copyText()); toast('Copied transcript'); } catch { toast('Copying is blocked in this browser. Use Download instead.'); }
    } }),
    exportSelect,
    h('button', { class: 'btn', text: 'Show in folder', onclick: async () => { try { await api('/api/open-folder', { method: 'POST', body: {} }); } catch (err) { toast(err.message); } } }),
    drive && drive.connected && h('button', { class: 'btn', text: meeting.drive && meeting.drive.fileId ? 'Update in Google Drive' : 'Send to Google Drive', onclick: async (event) => {
      event.target.disabled = true;
      try { await api(`/api/meetings/${id}/drive`, { method: 'POST', body: {} }); toast('Sent to Google Drive'); rerender(); } catch (err) { toast(err.message); event.target.disabled = false; }
    } }),
    meeting.drive && meeting.drive.link && h('a', { class: 'btn', href: meeting.drive.link, target: '_blank', rel: 'noopener', text: 'Open in Google Drive' }),
    /^https:\/\//i.test(meeting.url || '') && h('a', { class: 'btn', href: meeting.url, target: '_blank', rel: 'noopener', text: 'Open meeting link' }),
    h('button', { class: 'btn danger', text: 'Delete', onclick: () => deleteMeeting(id, titleText) }),
  ];
}

async function deleteMeeting(id, titleText) {
  if (!window.confirm(`Delete “${titleText}”? It moves to the trash folder inside your nottee data folder.`)) return;
  try {
    await api(`/api/meetings/${id}`, { method: 'DELETE' });
    toast('Deleted');
    // The list first, so that the home page does not open the meeting that was just deleted.
    await loadList();
    if (id === state.currentId) await showHome();
  } catch (err) { toast(err.message); }
}

async function renderReader(id, focusSeq) {
  const turn = ++state.turn;
  // v2 hook: meetings that were recorded get the recording reader.
  const isRecorded = await v2.handlesMeeting(id);
  if (turn !== state.turn) return;
  if (isRecorded) { await v2.renderReader(id, focusSeq); return; }
  v2.leaveReader();
  let data;
  try {
    data = await api(`/api/meetings/${id}`);
  } catch (err) {
    if (turn !== state.turn) return;
    main.replaceChildren(h('div', { class: 'page doc' }, h('h1', { text: 'This transcript is gone' }), h('p', { class: 'lede', text: err.message })));
    return;
  }
  if (turn !== state.turn) return; // another page was opened while this one loaded
  const { meeting, speakerNames } = data;
  const entries = meeting.entries.filter((e) => e.text.trim());
  const nameOf = (e) => speakerNames[e.speaker] || e.speaker;
  const voices = new Map();
  for (const e of entries) {
    const name = nameOf(e);
    if (!voices.has(name)) voices.set(name, { name, raw: e.speaker, words: 0, color: colors.speaker(voices.size) });
    voices.get(name).words += e.text.split(/\s+/).filter(Boolean).length;
  }
  const totalWords = [...voices.values()].reduce((sum, v) => sum + v.words, 0);

  const title = editableTitle(id, data.title);

  const live = meeting.status === 'live';
  const end = meeting.endedAt || meeting.updatedAt || meeting.startedAt;
  const minutes = Math.max(0, Math.round((Date.parse(end) - Date.parse(meeting.startedAt)) / 60000));
  const facts = h('p', { class: 'facts' },
    live && h('span', { class: 'is-live', text: 'In progress. ' }),
    `${new Date(meeting.startedAt).toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' })}, ${clock(meeting.startedAt, false)}${live ? '' : ` to ${clock(end, false)}`}. `,
    `${plural(minutes, 'minute')}, ${plural(voices.size, 'speaker')}, ${plural(totalWords, 'word')}.`,
  );

  const actions = h('div', { class: 'actions' },
    meetingActions(id, data.title, meeting, () => entries.map((e) => `${nameOf(e)}: ${e.text.trim()}`).join('\n\n'), () => renderReader(id)));

  // The same three parts as for a recorded meeting (meet.js). There is no
  // recording here, so the centre shows why, and who spoke when.
  const top = [h('div', { class: 'title-row' }, title), facts, actions];
  if (meeting.drive && meeting.drive.error) top.push(h('p', { class: 'facts is-live', text: `Google Drive upload failed: ${meeting.drive.error}` }));
  top.push(v2.captionsNote(meeting)); // v2 hook
  const below = [];
  if (entries.length) below.push(airtime());
  if (entries.length && !live) below.push(minutesSection(id, meeting, data.title));

  function airtime() {
    const t0 = Date.parse(meeting.startedAt);
    const span = Math.max(1000, Date.parse(end) - t0, ...entries.map((e) => Date.parse(e.end || e.at) - t0));
    const bar = h('div', { class: 'airtime-bar' });
    for (const e of entries) {
      const voice = voices.get(nameOf(e));
      const from = Math.max(0, Date.parse(e.at) - t0);
      const length = Math.max(1500, Date.parse(e.end || e.at) - Date.parse(e.at));
      bar.append(h('button', {
        type: 'button',
        style: { '--c': voice.color, left: `${(from / span) * 100}%`, width: `${Math.min(100, (length / span) * 100)}%` },
        'aria-label': `${voice.name} at ${clock(e.at)}`,
        title: `${voice.name}, ${clock(e.at)}`,
        onclick: () => jumpTo(e.seq),
      }));
    }
    const legend = h('ul', { class: 'voices', 'aria-label': 'Speakers. Select one to rename.' });
    for (const voice of voices.values()) {
      legend.append(h('li', { 'data-voice': voice.name }, h('button', { type: 'button', title: 'Rename this speaker', onclick: () => renameSpeaker(id, meeting, voice) },
        h('span', { class: 'swatch', style: { '--c': voice.color } }),
        h('span', { class: 'voice-name', text: voice.name }),
        h('span', { class: 'voice-share', text: `${Math.round((voice.words / Math.max(1, totalWords)) * 100)}%` }),
      )));
    }
    return h('section', { class: 'airtime', 'aria-label': 'Who spoke when' }, bar,
      h('div', { class: 'airtime-ends' }, h('span', { text: clock(meeting.startedAt, false) }), h('span', { text: live ? 'now' : clock(end, false) })), legend);
  }

  function script() {
    const t0 = Date.parse(meeting.startedAt);
    return h('section', { class: 'script', 'aria-label': 'Captions' }, entries.map((e) => {
      const voice = voices.get(nameOf(e));
      const offset = Math.max(0, Math.round((Date.parse(e.at) - t0) / 1000));
      return h('div', { class: 'line', id: `l${e.seq}`, style: { '--c': voice.color } },
        h('time', { datetime: e.at, title: `${Math.floor(offset / 60)} min ${offset % 60} s into the meeting`, text: clock(e.at) }),
        h('div', {}, h('div', { class: 'who', text: voice.name }), h('p', {}, highlight(e.text.trim(), state.query))));
    }));
  }

  const same = state.currentId === id;
  if (!same) state.tab = '';
  const texts = { ...data.texts, why: { ...data.texts.why, captions: live
    ? 'Waiting for the first words. Captions must be on in the Meet tab; nottee switches them on for you when it can.'
    : 'No captions were captured for this meeting. Captions have to be switched on in Meet for nottee to hear anything.' } };
  // While nothing was said yet, the tab that waits for the captions is the one to show.
  const text = () => meet.textPanel({ texts, tab: entries.length ? meet.tabOf(texts, state.tab) : state.tab || 'captions', body: script, pick: (tab) => { state.tab = tab; meet.setText(text()); } });

  const stick = same && live && meet.atEnd();
  const places = same ? meet.keepScroll() : null;
  state.currentId = id;
  state.plain = { id, meeting, entries, nameOf, voices };
  find.use({ id, tab: () => 'captions', lines: (tab) => (tab === 'captions' ? entries.map((e) => ({ text: e.text })) : []) });
  main.replaceChildren(meet.frame({ top, below, text: text() }));
  meet.place();
  find.painted();
  if (focusSeq != null) jumpTo(focusSeq);
  else if (places) {
    meet.putScroll(places);
    if (stick) meet.toEnd();
  } else main.scrollTop = 0;
}

// Shows one line of the captions of a meeting that was not recorded.
function jumpTo(seq) {
  if (meet.folded()) meet.fold(false);
  const tab = document.getElementById('text-tab-captions');
  if (tab && tab.getAttribute('aria-selected') !== 'true') tab.click();
  const line = document.getElementById(`l${seq}`);
  if (!line) return;
  line.scrollIntoView({ block: 'center', behavior: appearance.lessMotion() ? 'auto' : 'smooth' });
  line.classList.add('flash');
  setTimeout(() => line.classList.remove('flash'), 1800);
}

async function renameSpeaker(id, meeting, voice) {
  const next = window.prompt(`Show “${voice.raw}” as:`, voice.name);
  if (next == null) return;
  const aliases = { ...(meeting.speakerAliases || {}) };
  if (next.trim() && next.trim() !== voice.raw) aliases[voice.raw] = next.trim();
  else delete aliases[voice.raw];
  try {
    await api(`/api/meetings/${id}`, { method: 'PATCH', body: { speakerAliases: aliases } });
    renderReader(id);
  } catch (err) { toast(err.message); }
}

/* ---------- the parts of Settings that change by themselves ---------- */

const GUIDE = 'https://nottee.nikz.in/guide/index.html#extension';
const STORES = [
  ['Chrome or Brave', 'https://chromewebstore.google.com/detail/blobjoldhbdfnabdhljghmmimnhnkglk'],
  ['Edge', 'https://microsoftedge.microsoft.com/addons/detail/obooobmhjaajmhdkjkeagghkmfmphbdp'],
  ['Firefox', 'https://addons.mozilla.org/firefox/addon/nottee/'],
];

// How to get the extension into a browser: each has it in its own store. The
// guide shows the steps, also for loading it by hand from the folder.
// The edition from the Microsoft Store: browsers cannot find its connector, so
// they are connected with a code.
const fromStore = () => Boolean(state.paths && state.paths.store);
const addExtension = () => h('div', {}, h('div', { class: 'formrow' },
  ...STORES.map(([name, href]) => h('a', { class: 'btn', href, target: '_blank', rel: 'noopener', text: `Add it to ${name}` })),
  h('a', { class: 'btn', href: GUIDE, target: '_blank', rel: 'noopener', text: 'Show the steps' }),
  !fromStore() && h('button', { class: 'btn', type: 'button', text: 'Open the extension folder', onclick: async () => {
    try { await api('/api/open-folder', { method: 'POST', body: { what: 'extension' } }); } catch (err) { toast(err.message); }
  } })),
  h('p', { class: 'hint', text: 'Each opens in your usual browser. To add it to another one, open the page there.' }));

const finishNow = () => v2.finishCard({ // v2 hook
  connected: (state.paired || []).length > 0,
  browserStep: () => [h('p', { text: fromStore()
    ? 'Add the nottee extension to the browser you use for Google Meet. Then open Settings, Connections, press “Show a code”, and paste the code into the extension.'
    : 'Add the nottee extension to the browser you use for Google Meet. nottee then asks whether to connect it; press Connect.' }), addExtension()],
});

// nottee takes meetings only from an extension the owner connected (see
// "paired extensions" in server/index.js). The code is the way without the
// connector: nottee started from its source folder.
function browsersBody() {
  const list = state.paired || [];
  const code = state.pairCode && new Date(state.pairCode.expiresAt) > new Date() ? state.pairCode.code : '';
  return [
    list.length
      ? h('ul', { class: 'browsers' }, list.map((item) => h('li', { class: 'browser' },
        h('p', {}, h('strong', { text: connect.browserLabel(item.name) }), ': ', h('span', { class: 'seen ok', text: `connected on ${new Date(item.pairedAt).toLocaleDateString()}${item.lastSeen ? `, last meeting on ${new Date(item.lastSeen).toLocaleDateString()}` : ''}` })),
        h('div', { class: 'formrow' }, h('button', { class: 'btn', type: 'button', text: 'Disconnect', onclick: async () => {
          if (!window.confirm(`Disconnect ${connect.browserLabel(item.name)}? Meetings from that browser are no longer recorded until it is connected again.`)) return;
          try { await api(`/api/pair/${item.id}`, { method: 'DELETE' }); await loadSettings(); redrawSettings(); } catch (err) { toast(err.message); }
        } })))))
      : h('p', { class: 'banner warn', text: 'No browser is connected. Until one is, Google Meet calls are not recorded.' }),
    h('p', { text: fromStore()
      ? 'To connect a browser, add the nottee extension to it. Then show a code here, click the nottee button in the browser, and paste the code there.'
      : 'To connect a browser, add the nottee extension to it. nottee then asks; press Connect. If the question does not come, click the nottee button in the browser.' }),
    addExtension(),
    h('details', { open: Boolean(code) || fromStore() }, h('summary', { text: fromStore() ? 'Pairing code' : 'Use a pairing code instead' }),
      h('p', { class: 'hint', text: `${fromStore() ? '' : 'Only needed when nottee was started without its installer. '}In the browser, click the nottee button and paste the code there. It works once, for ten minutes.` }),
      h('div', { class: 'formrow' },
        code && h('span', { class: 'path', id: 'pair-code', text: code }),
        code && h('button', { class: 'btn', type: 'button', text: 'Copy', onclick: async () => { try { await navigator.clipboard.writeText(code); toast('Copied'); } catch { toast('Select the code and copy it by hand.'); } } }),
        !code && h('button', { class: 'btn', type: 'button', text: 'Show a code', onclick: async () => {
          try { state.pairCode = await api('/api/pair/code', { method: 'POST', body: {} }); redrawSettings(); } catch (err) { toast(err.message); }
        } }))),
  ].filter(Boolean);
}

// These parts follow what the hub reports. They are drawn on their own, so
// that nothing typed into a form of the page is lost, and the keyboard stays
// where it is.
// The folded parts that are open, by their title, so that drawing a part again
// does not close what the owner opened.
const openParts = (box) => [...box.querySelectorAll('details[open] > summary')].map((node) => node.textContent);
const reopen = (box, titles) => { for (const node of box.querySelectorAll('details > summary')) if (titles.includes(node.textContent)) node.parentElement.open = true; };

function redrawSettings() {
  const fill = (id, body) => {
    const box = document.getElementById(id);
    if (!box) return;
    const held = box.contains(document.activeElement) ? document.activeElement : null;
    if (held && held.tagName === 'SELECT') return;
    const open = openParts(box);
    box.replaceChildren(...body());
    reopen(box, open);
    if (held) {
      const again = held.id ? document.getElementById(held.id) : [...box.querySelectorAll('button, a, summary')].find((node) => node.textContent === held.textContent);
      if (again) again.focus();
    }
  };
  fill('finish-box', finishNow);
  fill('devices-box', v2.deviceControls); // v2 hook
  fill('browsers-box', browsersBody);
  fill('ai-box', aiApps.body);
  fill('engine-box', v2.engineControls); // v2 hook
  fill('models-box', v2.modelsLine); // v2 hook
  updates.redraw();
  markTabs();
}

// The home page while there is no meeting yet.
function renderWelcome() {
  state.turn += 1;
  main.replaceChildren(h('div', { class: 'page doc', 'data-page': 'welcome' },
    h('h1', { text: 'Welcome to nottee' }),
    h('div', { id: 'finish-box' }, finishNow()),
    h('p', { class: 'lede', text: 'Join a Google Meet call and nottee records it. The captions appear here while people talk, and the transcript follows when you leave.' }),
    h('p', {}, 'For any other call press ', h('strong', { text: 'Record now' }), ' at the top left. For a recording you already have, ', h('a', { href: '#/import', text: 'import the file' }), '. Microphone, language and everything else is in ', h('a', { href: '#/settings', text: 'Settings' }), '.'),
  ));
}

/* ---------- settings ---------- */

// Five tabs. All of them are on the page and only one is shown, so changing
// tabs loses nothing that was typed. The address names the tab
// (#/settings/files), so a link can lead to the right one.
const TABS = [['recording', 'Recording'], ['connections', 'Connections'], ['files', 'Files and backup'], ['engine', 'Engine and updates'], ['appearance', 'Appearance']];
let tab = 'recording';

function showTab(next, focus) {
  tab = TABS.some(([id]) => id === next) ? next : 'recording';
  for (const [id] of TABS) {
    const button = document.getElementById(`tab-${id}`);
    if (!button) return;
    button.setAttribute('aria-selected', String(id === tab));
    button.tabIndex = id === tab ? 0 : -1;
    document.getElementById(`panel-${id}`).hidden = id !== tab;
    if (id === tab) {
      if (focus) button.focus();
      button.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    }
  }
}

// A click changes the address without a new entry in the history: Back
// leaves Settings instead of walking through the tabs.
function pickTab(id, focus) {
  window.history.replaceState(null, '', `#/settings/${id}`);
  showTab(id, focus);
}

function tabBar() {
  const move = (event) => {
    const at = TABS.findIndex(([id]) => id === tab);
    const to = { ArrowRight: at + 1, ArrowLeft: at - 1, Home: 0, End: TABS.length - 1 }[event.key];
    if (to === undefined) return;
    event.preventDefault();
    pickTab(TABS[(to + TABS.length) % TABS.length][0], true);
  };
  return h('div', { class: 'tabs', role: 'tablist', 'aria-label': 'Settings', onkeydown: move }, TABS.map(([id, name]) => h('button', {
    id: `tab-${id}`, class: 'tab', type: 'button', role: 'tab', 'aria-controls': `panel-${id}`, onclick: () => pickTab(id),
  }, name, h('span', { class: 'tab-mark' }))));
}

// The mark on a tab: "!" when something in it waits for the owner, a dot when
// something was typed there and not saved.
function markTabs() {
  if (!showing('settings')) return;
  const waits = { connections: !(state.paired || []).length, engine: v2.engineNeedsYou() || updates.needsYou() }; // v2 hook
  const typed = [...typedSettings().keys()];
  for (const [id] of TABS) {
    const mark = document.querySelector(`#tab-${id} .tab-mark`);
    const unsaved = typed.some((field) => document.getElementById(field).closest(`#panel-${id}`));
    mark.className = `tab-mark${waits[id] ? ' waits' : unsaved ? ' unsaved' : ''}`;
    mark.replaceChildren(waits[id] ? '!' : '', h('span', { class: 'visually-hidden', text: `${waits[id] ? ' needs your attention' : ''}${unsaved ? ' not saved yet' : ''}` }));
  }
}

// What was typed into the Settings page and not saved yet, by field id. The
// page is built anew after every save; without this, saving one form would
// throw away what was typed into the others. `saved` is the form that was
// just stored: its fields show the stored values again.
function typedSettings(saved) {
  const typed = new Map();
  const page = main.querySelector('[data-page="settings"]');
  if (!page) return typed;
  for (const field of page.querySelectorAll('form input[id], form select[id]')) {
    if (saved && saved.contains(field)) continue;
    if (field.type === 'checkbox') { if (field.checked !== field.defaultChecked) typed.set(field.id, field.checked); }
    else if (field.tagName === 'SELECT') { if ([...field.options].some((o) => o.selected !== o.defaultSelected)) typed.set(field.id, field.value); }
    else if (field.value !== field.defaultValue) typed.set(field.id, field.value);
  }
  return typed;
}

function renderSettings(saved) {
  const s = state.settings;
  const p = state.paths || {};
  if (!s) return;
  state.turn += 1;
  const typed = typedSettings(saved);
  const field = (id, label, hint, input) => h('div', { class: 'field' }, h('label', { for: id, text: label }), input, hint && h('small', { text: hint }));
  const text = (id, value, extra = {}) => h('input', { id, type: 'text', value: value || '', spellcheck: 'false', ...extra });

  // `recording` goes to the recording part's own settings.
  const save = async (form, body, message = 'Saved', recording = null) => {
    try {
      await api('/api/settings', { method: 'PUT', body });
      if (recording) await v2.saveSettings(recording); // v2 hook
      await loadSettings();
      toast(message);
      // Only when the Settings page is still the page on screen.
      if (form.isConnected) renderSettings(form);
    } catch (err) { toast(err.message); }
  };

  // One form for each tab that has fields to save.
  const spoken = v2.recordingFields(); // v2 hook
  const recordingForm = h('form', { onsubmit: (event) => {
    event.preventDefault();
    save(event.target, {
      myName: event.target.querySelector('#myName').value,
      staleMinutes: Number(event.target.querySelector('#stale').value),
    }, 'Saved recording settings', spoken && spoken.values());
  } },
    h('div', { class: 'fields' },
      field('myName', 'Your name', 'Written instead of “You”.', text('myName', s.myName)),
      spoken && spoken.main),
      spoken && spoken.second,
    h('details', {}, h('summary', { text: 'More choices' }),
      spoken && spoken.more,
      field('stale', 'Close a meeting after this many silent minutes', 'For when the browser crashes during a meeting.', h('input', { id: 'stale', type: 'number', min: '1', max: '240', value: String(s.staleMinutes) }))),
    h('div', { class: 'formrow' }, h('button', { class: 'btn primary', type: 'submit', text: 'Save recording settings' })),
  );

  const audio = v2.audioFields(); // v2 hook
  const filesForm = h('form', { onsubmit: (event) => {
    event.preventDefault();
    save(event.target, {
      mirrorDir: event.target.querySelector('#mirrorDir').value,
      dataDir: event.target.querySelector('#dataDir').value,
    }, 'Saved file settings', audio && audio.values());
  } },
    h('div', { class: 'fields' },
      field('dataDir', 'Data folder', 'Your meetings, transcripts and recordings.', text('dataDir', s.dataDir)),
      field('mirrorDir', 'Also copy finished transcripts to', 'Optional. For example a folder that Google Drive, OneDrive or Dropbox syncs.', text('mirrorDir', s.mirrorDir, { placeholder: 'G:\\My Drive\\nottee' }))),
    audio && audio.main,
    h('div', { class: 'formrow' }, h('button', { class: 'btn primary', type: 'submit', text: 'Save file settings' })),
  );

  const d = s.drive;
  const driveForm = h('form', { onsubmit: (event) => {
    event.preventDefault();
    const f = event.target;
    save(f, { drive: {
      clientId: f.querySelector('#clientId').value,
      clientSecret: f.querySelector('#clientSecret').value,
      folderName: f.querySelector('#folderName').value,
      format: f.querySelector('#driveFormat').value,
      autoUpload: f.querySelector('#autoUpload').checked,
    } }, 'Saved Google Drive settings');
  } },
    h('ol', {},
      h('li', {}, 'In ', h('a', { href: 'https://console.cloud.google.com/apis/library/drive.googleapis.com', target: '_blank', rel: 'noopener', text: 'Google Cloud Console' }), ', create a project and enable the Google Drive API.'),
      h('li', { text: 'Under Credentials, create an OAuth client ID of type “Desktop app”. Add yourself as a test user on the consent screen.' }),
      h('li', { text: 'Paste the client ID and secret here, save, then connect.' }),
    ),
    field('clientId', 'OAuth client ID', '', text('clientId', d.clientId)),
    field('clientSecret', 'OAuth client secret', d.hasClientSecret ? 'A secret is saved. Leave empty to keep it.' : '', h('input', { id: 'clientSecret', type: 'password', autocomplete: 'off', value: '' })),
    field('folderName', 'Drive folder name', '', text('folderName', d.folderName)),
    field('driveFormat', 'Upload as', '', h('select', { id: 'driveFormat' },
      h('option', { value: 'md', text: 'Markdown file', selected: d.format === 'md' }),
      h('option', { value: 'gdoc', text: 'Google Doc', selected: d.format === 'gdoc' }))),
    h('label', { class: 'check' }, h('input', { id: 'autoUpload', type: 'checkbox', checked: d.autoUpload }), 'Upload every meeting when it ends'),
    h('div', { class: 'formrow' },
      h('button', { class: 'btn primary', type: 'submit', text: 'Save Google Drive settings' }),
      !d.connected && h('button', { class: 'btn', type: 'button', disabled: !d.clientId, text: 'Connect Google Drive', onclick: async () => {
        try { const { url } = await api('/api/drive/connect', { method: 'POST', body: {} }); window.location.href = url; } catch (err) { toast(err.message); }
      } }),
      d.connected && h('button', { class: 'btn danger', type: 'button', text: 'Disconnect Google Drive', onclick: async () => {
        try { await api('/api/drive/disconnect', { method: 'POST', body: {} }); await loadSettings(); toast('Disconnected Google Drive'); if (showing('settings')) renderSettings(); } catch (err) { toast(err.message); }
      } }),
    ),
  );

  const folded = (title, ...body) => h('details', { class: 'fold' }, h('summary', { class: 'btn', text: title }), h('div', {}, body));
  const panel = (id, ...body) => h('section', { id: `panel-${id}`, class: 'tab-panel', role: 'tabpanel', 'aria-labelledby': `tab-${id}`, hidden: true }, body);
  const snippet = JSON.stringify({ mcpServers: { nottee: p.mcpServer } }, null, 2);
  const before = main.querySelector('[data-page="settings"]');
  const open = before ? openParts(before) : [];
  main.replaceChildren(h('div', { class: 'page doc', 'data-page': 'settings', oninput: markTabs, onchange: markTabs },
    h('h1', { text: 'Settings' }),
    h('div', { id: 'finish-box' }, finishNow()),
    tabBar(),
    panel('recording',
      h('h2', { text: 'Sound' }),
      h('div', { id: 'devices-box' }, v2.deviceControls()), // v2 hook
      h('h2', { text: 'Transcript' }),
      recordingForm),
    panel('connections',
      h('h2', { text: 'Browsers' }),
      h('div', { id: 'browsers-box' }, browsersBody()),
      h('h2', { text: 'Google Drive' }),
      h('p', { class: d.connected ? 'seen ok' : 'seen', text: d.connected ? 'Connected. Finished transcripts are uploaded to your Drive.' : 'Not connected. Optional: a copy folder under “Files and backup” is easier if you use Google Drive for desktop.' }),
      folded(d.connected ? 'Change Google Drive' : 'Set up Google Drive', driveForm),
      h('h2', { text: 'AI apps' }),
      h('p', { class: 'seen', text: 'Optional. Lets Claude or another AI app list, search and read your transcripts, and draft minutes. What an app reads is sent to the company whose AI it uses.' }),
      h('div', { id: 'ai-box' }, aiApps.body()),
      folded('Another app',
        h('p', { text: 'For any other app that can use a local MCP server: add this block to its MCP settings, then restart the app.' }),
        h('pre', { text: snippet }),
        h('div', { class: 'formrow' }, h('button', { class: 'btn', type: 'button', text: 'Copy config', onclick: async () => { try { await navigator.clipboard.writeText(snippet); toast('Copied config'); } catch { toast('Select the text and copy it by hand.'); } } })))),
    panel('files', h('h2', { text: 'Files' }), filesForm, backupSection()),
    panel('engine', v2.engineSection(), updates.versionSection()), // v2 hook
    panel('appearance', ...appearance.section()),
  ));
  reopen(main, open);
  for (const [id, value] of typed) {
    const field = document.getElementById(id);
    if (!field || !main.contains(field)) continue;
    if (field.type === 'checkbox') field.checked = value;
    else field.value = value;
    // The hint under a list follows its choice.
    if (field.tagName === 'SELECT') field.dispatchEvent(new Event('change'));
  }
  showTab(tab);
  markTabs();
  if (!before) aiApps.look();
  // What the backup folder holds is read on its own, so the page shows up at once.
  if (!backupUi.info && !backupUi.loading) refreshBackup();
}

/* ---------- Settings: backup and restore ---------- */

// Backup and restore run only when a button here is pressed. Each press
// first asks the hub for its three checks (settings format, dependencies,
// requirements) and shows them; the run starts only from that list.
const backupUi = { info: null, loading: false, action: '', check: null, progress: null };

async function refreshBackup() {
  backupUi.loading = true;
  try { backupUi.info = await api('/api/backup'); } catch { backupUi.info = null; }
  backupUi.loading = false;
  if (backupUi.info && backupUi.info.job.running) backupUi.action = backupUi.info.job.action;
  drawBackup();
}

function drawBackup() {
  const box = document.getElementById('backup-box');
  if (box) box.replaceChildren(...backupBody());
}

function backupSection() {
  return h('section', { class: 'backup', 'aria-label': 'Backup and restore' },
    h('h2', { text: 'Backup and restore' }),
    h('p', { text: 'Runs only when you press a button here. The backup holds your voiceprints and, if you connected it, the access to your Google Drive: keep it somewhere only you can reach.' }),
    h('form', { class: 'backup-folder', onsubmit: async (event) => {
      event.preventDefault();
      try {
        await api('/api/settings', { method: 'PUT', body: { backupDir: event.target.querySelector('#backupDir').value } });
        await loadSettings();
        const kept = event.target.querySelector('#backupDir');
        kept.defaultValue = kept.value;
        markTabs();
        backupUi.check = null;
        toast('Saved the backup folder');
        await refreshBackup();
      } catch (err) { toast(err.message); }
    } },
      h('div', { class: 'field' }, h('label', { for: 'backupDir', text: 'Backup folder' }),
        h('input', { id: 'backupDir', type: 'text', spellcheck: 'false', value: (state.settings.backup && state.settings.backup.dir) || '', placeholder: 'E:\\Backups' }),
        h('small', { text: 'Best on another drive than the data folder.' })),
      h('div', { class: 'formrow' }, h('button', { class: 'btn', type: 'submit', text: 'Save backup folder' }))),
    h('div', { id: 'backup-box', class: 'backup-box' }, backupBody()),
    h('details', {}, h('summary', { text: 'What is in a backup?' }),
      h('p', { class: 'hint', text: 'Your settings and everything in the data folder: meetings, transcripts, recordings, and the people nottee knows with their voiceprints. It goes into a folder "nottee-backup" inside the one you choose. The models are not included; they can be downloaded again.' })));
}

function backupBody() {
  const info = backupUi.info;
  if (!info) return [h('p', { class: 'seen', text: backupUi.loading ? 'Looking at the backup folder…' : 'The backup folder could not be looked at.' })];
  const out = [];
  const b = info.backup;
  if (!b.set) out.push(h('p', { class: 'seen', text: 'No backup folder is set yet.' }));
  else if (b.error) out.push(h('p', { class: 'banner warn', text: b.error }));
  else if (!b.found) out.push(h('p', { class: 'seen', text: `There is no backup in ${b.folder} yet.` }));
  else out.push(h('p', { class: 'seen ok', text: `${b.folder} holds a backup from ${new Date(b.updatedAt).toLocaleString()}: ${plural(b.meetings, 'meeting')} (${b.recorded} recorded), ${b.size}, made by nottee ${b.app || '?'}${b.computer ? ` on ${b.computer}` : ''}.` }));

  const job = info.job;
  if (job.running) {
    const p = backupUi.progress || job.progress;
    out.push(makeBar('backup', backupState(job.action, p)), h('p', { class: 'hint', text: 'Leave nottee running until this has finished.' }));
    return out;
  }
  if (job.endedAt && !backupUi.check) {
    if (job.error) out.push(h('p', { class: 'banner warn', role: 'alert', text: `The ${job.action} did not finish: ${job.error} Nothing was erased; run it again when the cause is gone.` }));
    else if (job.result) out.push(...resultLines(job.result));
  }

  const start = async (action) => {
    backupUi.action = action;
    backupUi.check = null;
    try { backupUi.check = await api('/api/backup/check', { method: 'POST', body: { action } }); } catch (err) { toast(err.message); }
    drawBackup();
  };
  out.push(h('div', { class: 'formrow' },
    h('button', { class: 'btn', type: 'button', text: 'Check and back up', disabled: !b.set, onclick: () => start('backup') }),
    h('button', { class: 'btn', type: 'button', text: 'Check and restore', disabled: !b.set, onclick: () => start('restore') })));

  const check = backupUi.check;
  if (check) {
    const action = backupUi.action;
    const titles = { settings: 'Settings and version', dependencies: 'Dependencies', requirements: 'Requirements' };
    const marks = { ok: 'ok', warn: 'note', block: 'stops it' };
    const panel = h('div', { class: 'backup-checks' }, h('h3', { text: action === 'backup' ? 'Checks before the backup' : 'Checks before the restore' }));
    for (const group of ['settings', 'dependencies', 'requirements']) {
      const items = check.checks.filter((c) => c.group === group);
      if (!items.length) continue;
      panel.append(h('h4', { text: titles[group] }), h('ul', {}, items.map((c) => h('li', { class: `check-${c.level}` }, h('strong', { text: `${marks[c.level]}: ` }), c.text))));
    }
    const s = check.summary;
    if (check.ok) {
      panel.append(h('p', { text: action === 'backup'
        ? `The backup would copy ${plural(s.copyFiles, 'file')} (${s.copySize}); ${plural(s.unchanged, 'file')} ${s.unchanged === 1 ? 'is' : 'are'} already up to date.`
        : `The restore would copy ${plural(s.copyFiles, 'file')} (${s.copySize}) from the backup of ${new Date(s.backupFrom).toLocaleString()}; ${plural(s.unchanged, 'file')} ${s.unchanged === 1 ? 'is' : 'are'} already the same. Meetings that are only on this computer stay. The settings are replaced by the backup's.` }));
    } else {
      panel.append(h('p', { class: 'banner warn', role: 'alert', text: `The ${action} cannot run until the points marked "stops it" are solved. Nothing was changed.` }));
    }
    panel.append(h('div', { class: 'formrow' },
      h('button', { class: 'btn primary', type: 'button', disabled: !check.ok, text: action === 'backup' ? 'Back up now' : 'Restore now', onclick: async () => {
        if (action === 'restore' && !window.confirm(`Restore from the backup of ${new Date(s.backupFrom).toLocaleString()}?\n\nThe settings of this computer are replaced by the backup's, including a connection to Google Drive: restore only a backup you made yourself. ${s.replaced ? `${plural(s.replaced, 'file')} that differ are replaced by the backup's copy. ` : ''}What is replaced is moved to the trash folder inside the data folder, not erased.`)) return;
        try {
          await api('/api/backup/run', { method: 'POST', body: { action, confirmed: true } });
          backupUi.check = null;
          backupUi.progress = null;
          await refreshBackup();
        } catch (err) { toast(err.message); await start(action); }
      } }),
      h('button', { class: 'btn', type: 'button', text: 'Cancel', onclick: () => { backupUi.check = null; drawBackup(); } })));
    out.push(panel);
  }
  return out;
}

function backupState(action, p) {
  const verb = action === 'backup' ? 'Backing up' : 'Restoring';
  if (!p || !p.bytesTotal) return { text: verb, moving: true };
  const mb = (n) => `${Math.round(n / 1048576)} MB`;
  return { text: `${verb}: ${mb(p.bytes)} of ${mb(p.bytesTotal)}`, fraction: p.bytes / p.bytesTotal };
}

function resultLines(r) {
  const at = new Date(r.at).toLocaleString();
  const lines = [];
  if (r.action === 'backup') {
    lines.push(h('p', { class: 'seen ok', text: `Backup finished ${at}: ${plural(r.copied, 'file')} copied, ${r.unchanged} already up to date, ${plural(r.meetings, 'meeting')} in the backup.` }));
    if (r.removed) lines.push(h('p', { class: 'seen', text: `${plural(r.removed, 'file')} no longer in the data folder ${r.removed === 1 ? 'was' : 'were'} moved to ${r.removedTo}.` }));
  } else {
    lines.push(h('p', { class: 'seen ok', text: `Restore finished ${at}: ${plural(r.copied, 'file')} copied, ${r.unchanged} already the same${r.settingsRestored ? ', settings restored' : ''}.` }));
    if (r.replacedTo) lines.push(h('p', { class: 'seen', text: `What was replaced, and the settings as they were, are in ${r.replacedTo}.` }));
    for (const note of r.notes || []) lines.push(h('p', { class: 'banner warn', text: note }));
  }
  return lines;
}

function onBackupEvent(event) {
  if (event.type === 'backup:progress') {
    backupUi.progress = event;
    showWork('backup', backupState(event.action, event));
    if (backupUi.info && !backupUi.info.job.running) refreshBackup();
  } else if (event.type === 'backup:done') {
    backupUi.progress = null;
    endWork('backup');
    refreshBackup();
  }
}

async function loadSettings() {
  const data = await api('/api/settings');
  state.settings = data.settings;
  state.status = data.status;
  state.paths = data.paths;
  state.updates = data.updates || null;
  state.paired = data.paired || [];
  appearance.use(data.settings.appearance);
  renderHubLine();
  await v2.refresh(); // v2 hook: the recording bar
}

/* ---------- routing ---------- */

async function route() {
  const hash = window.location.hash.replace(/^#\/?/, '');
  const [section, id, seq] = hash.split('/');
  document.body.classList.toggle('reading', Boolean(section));
  for (const link of document.querySelectorAll('[data-nav]')) {
    if (link.dataset.nav === section) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  }
  if (section !== 'm' && section) v2.leaveReader();
  // The Setup page is part of Settings since 1.9.0; old links still work.
  if (section === 'setup') { window.location.replace('#/settings'); return; }
  if (section === 'settings') { state.currentId = ''; tab = id; renderSettings(); }
  else if (section === 'actions') { state.currentId = ''; await actions.renderActions(); }
  else if (section === 'import') { state.currentId = ''; importer.renderImport(); }
  else if (section === 'people') { state.currentId = ''; await v2.renderPeople(); } // v2 hook
  else if (section === 'm' && id) await renderReader(id, seq != null && seq !== '' ? Number(seq) : null);
  else if (state.meetings.length && !state.query) { await renderReader(state.meetings[0].id); }
  else { v2.leaveReader(); state.currentId = ''; renderWelcome(); } // v2 hook: a recording that was playing stops with its reader
  renderList();
}

// Show the home page, also when the address already is the home page (then
// no hashchange comes and the page has to be drawn here).
async function showHome() {
  if (window.location.hash.replace(/^#\/?/, '')) window.location.hash = '#/';
  else await route();
}

let searchTimer;
searchEl.addEventListener('input', () => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(async () => {
    state.query = searchEl.value;
    try { await loadList(); } catch (err) { toast(err.message); }
  }, 180);
});

window.addEventListener('hashchange', () => { route().catch((err) => toast(err.message)); });

// Hub events are gathered for a third of a second and then handled together.
// Every meeting that changed in that time is remembered, not only the last.
let refreshTimer;
let pending = { changed: new Set(), deleted: new Set(), reloaded: false };
function scheduleRefresh(event) {
  if (event.type === 'reloaded') pending.reloaded = true;
  else if (event.type === 'deleted') pending.deleted.add(event.id);
  else if (event.id) { pending.changed.add(event.id); pending.deleted.delete(event.id); }
  clearTimeout(refreshTimer);
  refreshTimer = setTimeout(async () => {
    const batch = pending;
    pending = { changed: new Set(), deleted: new Set(), reloaded: false };
    try {
      await Promise.all([loadList(), loadSettings()]);
      const section = window.location.hash.replace(/^#\/?/, '').split('/')[0];
      if (batch.deleted.has(state.currentId)) { await showHome(); return; }
      if (state.editing) return;
      if (batch.reloaded) { await route(); return; }
      if (state.currentId && batch.changed.has(state.currentId)) {
        const id = state.currentId;
        if (await v2.handlesMeeting(id)) await v2.meetingChanged(id); // v2 hook
        else await renderReader(id);
      }
      else if (!section && !state.currentId) await route();
      else if (section === 'actions' && showing('actions')) await actions.renderActions(true);
      else redrawSettings();
    } catch { /* hub is restarting; the next event catches up */ }
  }, 350);
}

function listen() {
  const source = new EventSource('/api/events');
  source.onmessage = (message) => {
    try {
      const event = JSON.parse(message.data);
      // v2 hook: levels and progress arrive several times a second and must
      // not reload the lists.
      if (typeof event.type === 'string' && event.type.startsWith('v2:')) v2.onEvent(event);
      else if (typeof event.type === 'string' && event.type.startsWith('backup:')) onBackupEvent(event);
      else if (event.type === 'update') {
        // The check for a newer version has an answer.
        api('/api/settings').then((data) => { state.updates = data.updates || null; updates.changed(); }).catch(() => {});
      }
      else if (event.type === 'pair-request') connect.check();
      else if (event.type === 'paired') {
        // A browser was paired, a pairing was removed, or an unpaired one tried.
        const before = (state.paired || []).length;
        loadSettings().then(() => {
          // The code was used: it is worth nothing any more.
          if ((state.paired || []).length > before) {
            state.pairCode = null;
            toast(`${connect.browserLabel(state.paired[state.paired.length - 1].name)} is connected.`);
          }
          redrawSettings();
        }).catch(() => {});
      }
      else scheduleRefresh(event);
    } catch { /* ignore malformed frame */ }
  };
  source.onerror = () => {
    hubLine.classList.add('warn');
    hubLine.textContent = 'Lost contact with the nottee hub. Is it still running?';
    v2.onHub(false); // v2 hook
  };
  source.onopen = () => { connect.check(); if (state.status) renderHubLine(); v2.onHub(true); /* v2 hook */ };
}

// v2 asks for Settings to be drawn again after something it started
// has finished. That may be seconds later: it is done only when that page is
// still the one on screen, so it never lands on top of another page.
const showing = (page) => Boolean(main.querySelector(`[data-page="${page}"]`));
const context = { h, api, toast, state, main, plural, clock, markTabs, reload: () => loadSettings() };
actions.init(context);
connect.init(context);
updates.init(context);
initMinutes(context);
appearance.init(context);

/* ---------- menus of the right mouse button ---------- */

// The menus of a recorded meeting's page are in reader-menus.js. Here are
// those of the other places, and the general menu for the rest. The browser's
// own menu never shows. The list of all menus is in docs/PLAN-2.0.md.

const go = (hash) => { window.location.hash = hash; };

// What can be done with text that is marked under the pointer; empty when none is.
function markedItems(target) {
  const marked = menu.markedText(target);
  if (!marked) return [];
  const short = marked.replace(/\s+/g, ' ').slice(0, 80);
  return [
    { text: 'Copy the marked text', key: 'Ctrl+C', run: async () => {
      try { await navigator.clipboard.writeText(marked); toast('Copied'); } catch { toast('Could not copy. Press Ctrl+C.'); }
    } },
    { text: `Search the meetings for “${short.length > 28 ? `${short.slice(0, 27)}…` : short}”`, run: () => {
      searchEl.value = short;
      searchEl.dispatchEvent(new Event('input'));
      searchEl.focus();
    } },
    '-',
  ];
}

function generalMenu(target) {
  const { theme } = appearance.current();
  return [
    ...markedItems(target),
    { text: 'Theme', items: appearance.themes().map(([id, text]) => ({ text, checked: theme === id, run: () => appearance.choose({ theme: id }) })) },
    { text: 'Appearance', run: () => go('#/settings/appearance') },
    '-',
    { text: 'Settings', run: () => go('#/settings') },
    { text: 'Updates', run: () => go('#/settings/engine') },
  ];
}

// A meeting in the list at the left.
function listMenu(node) {
  const m = state.meetings.find((one) => one.id === node.dataset.id);
  if (!m) return null;
  if (picking.ids.size > 1 && picking.ids.has(m.id)) {
    return [
      { text: `Download the text of ${picking.ids.size} meetings`, items: TEXT_FILES.map(([kind, text]) => ({ text, run: () => exportPicked(kind) })) },
      { text: 'Select nothing', key: 'Esc', run: () => setPicking(false) },
      '-',
      { text: `Delete ${picking.ids.size} meetings`, danger: true, run: deletePicked },
    ];
  }
  const phase = (m.v2 && m.v2.state) || '';
  const busy = m.status === 'live' || phase === 'recording' ? 'The meeting is still going on.' : '';
  const silent = busy || (!m.v2 || phase === 'not-recorded' ? 'This meeting was not recorded.' : '');
  return [
    { text: 'Open', key: 'Enter', run: () => go(node.getAttribute('href')) },
    { text: 'Rename', run: async () => {
      const title = (window.prompt('Name of the meeting:', m.title) || '').replace(/\s+/g, ' ').trim();
      if (!title || title === m.title) return;
      try { await api(`/api/meetings/${m.id}`, { method: 'PATCH', body: { title } }); toast('Renamed'); } catch (err) { toast(err.message); }
    } },
    '-',
    { text: picking.ids.has(m.id) ? 'Take it out of the selection' : 'Select it with others', key: 'Ctrl+click', run: () => pickMeeting(m.id) },
    { text: 'Download the text', items: TEXT_FILES
      .map(([kind, text]) => ({ text, run: () => { window.location.href = `/api/meetings/${m.id}/export?format=${kind}`; } })) },
    { text: 'Export the audio', off: silent, items: [['mp3', 'MP3'], ['flac', 'FLAC, lossless']].map(([kind, text]) => ({ text, run: () => v2.exportMeeting(m.id, kind) })) },
    { text: 'Transcribe again', off: silent || (phase === 'transcribing' || phase === 'recorded' ? 'It is being transcribed.' : ''), run: () => v2.askTranscribe(m.id) },
    '-',
    { text: 'Delete', danger: true, run: () => deleteMeeting(m.id, m.title) },
  ];
}

// A caption, or a speaker, of a meeting that was not recorded.
function captionMenu(node, event) {
  const { plain } = state;
  if (v2.readerTools.view() || !plain || plain.id !== state.currentId) return null;
  const e = plain.entries.find((one) => `l${one.seq}` === node.id);
  if (!e) return null;
  const name = plain.nameOf(e);
  const said = e.text.trim();
  return [
    ...markedItems(event.target),
    { text: 'Copy the text', run: () => readerMenus.copy(said, 'Copied') },
    { text: 'Copy with time and name', run: () => readerMenus.copy(`${clock(e.at)} ${name}: ${said}`, 'Copied') },
    '-',
    { text: `Rename ${name}`, run: () => renameSpeaker(plain.id, plain.meeting, plain.voices.get(name)) },
  ];
}
function voiceMenu(node) {
  const voice = state.plain && state.plain.voices.get(node.dataset.voice);
  return voice ? [{ text: `Rename ${voice.name}`, run: () => renameSpeaker(state.plain.id, state.plain.meeting, voice) }] : null;
}

// The title of a meeting. While it is being typed it is a text field.
function titleMenu(node, event) {
  if (node.isContentEditable) return null;
  return [...markedItems(event.target),
    { text: 'Rename', key: 'Enter', run: () => node.click() },
    { text: 'Copy the title', run: () => readerMenus.copy(node.textContent, 'Copied') }];
}

// A person in People: the controls of their row.
function personMenu(row) {
  const name = row.querySelector('input[type="text"]');
  const [listen] = row.querySelectorAll('.formrow .btn');
  const join = row.querySelector('.formrow select');
  const others = join ? [...join.options].filter((o) => o.value) : [];
  return [
    { text: 'Rename', run: () => { name.focus(); name.select(); } },
    { text: listen.textContent, run: () => listen.click() },
    { text: 'Same person as', off: others.length ? '' : 'There is nobody else.', items: others.map((o) => ({ text: o.text, run: () => { join.value = o.value; join.dispatchEvent(new Event('change')); } })) },
    '-',
    { text: 'Delete the person and the voiceprint', danger: true, run: () => row.querySelector('.formrow .danger').click() },
  ];
}

// A marked line on the Actions page.
function actionMenu(row, event) {
  const tick = row.querySelector('input[type="checkbox"]');
  const said = [...row.querySelectorAll('p')].map((p) => p.textContent).join('\n');
  return [
    ...markedItems(event.target),
    tick && { text: 'Done', on: tick.checked, run: () => tick.click() },
    { text: 'Open the meeting at this line', run: () => go(row.querySelector('.tstamp').getAttribute('href')) },
    { text: 'Copy', run: () => readerMenus.copy(said, 'Copied') },
  ];
}

Object.assign(context, { markedItems });
menu.init();
menu.menuFor('#list .item', listMenu);
menu.menuFor('.script .line', captionMenu);
menu.menuFor('.voices > li', voiceMenu);
menu.menuFor('h1.title', titleMenu);
menu.menuFor('.people .person', personMenu);
menu.menuFor('.act-list > li', actionMenu);
readerMenus.init(context, v2.readerTools);
split.init(context, v2.readerTools);
mute.init(context, v2.readerTools);
words.init(context, v2.readerTools);
// Another set of colours: the open meeting is drawn with it.
let painted = colors.inUse();
window.addEventListener('nottee-look', () => {
  if (painted === colors.inUse()) return;
  painted = colors.inUse();
  if (meet.shown() && !state.editing) { if (v2.readerTools.view()) v2.renderReader(state.currentId, null, true); else renderReader(state.currentId); }
  else if (showing('actions') || showing('people')) route();
});
meet.init(context);
context.unfold = () => { if (meet.folded()) meet.fold(false); };
find.init(context);
importer.init(context);
menu.menuFor('input, textarea, [contenteditable]', (node) => (menu.isTextField(node) ? menu.textFieldMenu(node, toast) : null));
menu.menuFor('body', (node, event) => generalMenu(event.target instanceof Element ? event.target : node));
aiApps.init({ h, api, toast, redrawSettings });
v2.init({ minutesSection, h, api, toast, state, main, plural, clock, highlight, editableTitle, meetingActions, rerenderSettings: (saved) => { if (showing('settings')) renderSettings(saved); }, redrawSettings });

(async function start() {
  try {
    await Promise.all([loadList(), loadSettings()]);
    updates.greet();
    // A page that cannot be drawn must not keep the live updates away.
    await route().catch((err) => toast(err.message));
    drawn();
    listen();
  } catch (err) {
    main.replaceChildren(h('div', { class: 'page doc' }, h('h1', { text: 'nottee cannot reach its hub' }), h('p', { class: 'lede', text: err.message })));
    drawn();
  }
})();
