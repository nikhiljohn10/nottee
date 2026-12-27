// nottee web GUI. Plain modules, no build step.
// Everything that came out of a meeting is inserted with textContent, never as HTML.
//
// This file is the frame: the list, search, the plain reader for a meeting
// that has only Meet's captions, Setup and Settings. Everything for recording
// is in v2.js and reaches this file only through the hooks marked "v2 hook".

import * as v2 from './v2.js';
import * as actions from './actions.js';
import * as connect from './connect.js';
import { init as initMinutes, minutesSection } from './minutes.js';

const VOICE_COLORS = ['#2b4cd9', '#c2357e', '#0e8f86', '#d9691e', '#7a4bd1', '#6e8b1c', '#d13b3b', '#3d7fb8'];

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
const updateLine = document.getElementById('update-line');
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
function toast(message) {
  toastEl.textContent = message;
  toastEl.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toastEl.classList.remove('show'), 3200);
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
const ago = (iso) => {
  const mins = Math.round((Date.now() - Date.parse(iso)) / 60000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${plural(mins, 'minute')} ago`;
  if (mins < 1440) return `${plural(Math.round(mins / 60), 'hour')} ago`;
  return `${plural(Math.round(mins / 1440), 'day')} ago`;
};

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

function renderList() {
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
    listEl.append(h('a', { class: 'item', href, 'aria-current': m.id === state.currentId ? 'true' : null },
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
  else if (!s.pairedExtensions) hubLine.textContent = 'No browser is connected to nottee yet, so no meeting is recorded. See the Setup page.';
  else if (s.live) hubLine.textContent = `Capturing ${plural(s.live, 'meeting')} right now.`;
  else if (seen.length) hubLine.textContent = `Extension connected (${seen.map(([name]) => name).join(', ')}). Waiting for your next meeting.`;
  else hubLine.textContent = 'No browser extension has checked in yet.';
  // Only when the owner switched the check on in Settings.
  const update = state.updates && state.updates.available;
  updateLine.hidden = !update;
  updateLine.replaceChildren(...(update ? [`nottee ${update.version} is out. `, h('a', { href: update.url, target: '_blank', rel: 'noopener', text: 'See what is new and download it' })] : []));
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
    h('button', { class: 'btn danger', text: 'Delete', onclick: async () => {
      if (!window.confirm(`Delete “${titleText}”? It moves to the trash folder inside your nottee data folder.`)) return;
      try {
        await api(`/api/meetings/${id}`, { method: 'DELETE' });
        toast('Deleted');
        // The list first, so that the home page does not open the meeting that was just deleted.
        await loadList();
        await showHome();
      } catch (err) { toast(err.message); }
    } }),
  ];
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
    main.replaceChildren(h('div', { class: 'page doc' }, h('a', { class: 'back', href: '#/', text: 'All meetings' }), h('h1', { text: 'This transcript is gone' }), h('p', { class: 'lede', text: err.message })));
    return;
  }
  if (turn !== state.turn) return; // another page was opened while this one loaded
  const { meeting, speakerNames } = data;
  const entries = meeting.entries.filter((e) => e.text.trim());
  const nameOf = (e) => speakerNames[e.speaker] || e.speaker;
  const voices = new Map();
  for (const e of entries) {
    const name = nameOf(e);
    if (!voices.has(name)) voices.set(name, { name, raw: e.speaker, words: 0, color: VOICE_COLORS[voices.size % VOICE_COLORS.length] });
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

  const page = h('div', { class: 'page' }, h('a', { class: 'back', href: '#/', text: 'All meetings' }), h('div', { class: 'title-row' }, title), facts, actions);
  if (meeting.drive && meeting.drive.error) page.append(h('p', { class: 'facts is-live', text: `Google Drive upload failed: ${meeting.drive.error}` }));
  const recorded = v2.captionsNote(meeting); // v2 hook
  if (recorded) page.append(recorded);
  if (entries.length && !live) page.append(minutesSection(id, meeting, data.title));

  if (entries.length) {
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
      legend.append(h('li', {}, h('button', { type: 'button', title: 'Rename this speaker', onclick: () => renameSpeaker(id, meeting, voice) },
        h('span', { class: 'swatch', style: { '--c': voice.color } }),
        h('span', { class: 'voice-name', text: voice.name }),
        h('span', { class: 'voice-share', text: `${Math.round((voice.words / Math.max(1, totalWords)) * 100)}%` }),
      )));
    }
    page.append(h('section', { class: 'airtime', 'aria-label': 'Who spoke when' }, bar,
      h('div', { class: 'airtime-ends' }, h('span', { text: clock(meeting.startedAt, false) }), h('span', { text: live ? 'now' : clock(end, false) })), legend));

    const script = h('section', { class: 'script', 'aria-label': 'Transcript' });
    for (const e of entries) {
      const voice = voices.get(nameOf(e));
      const offset = Math.max(0, Math.round((Date.parse(e.at) - t0) / 1000));
      script.append(h('div', { class: 'line', id: `l${e.seq}`, style: { '--c': voice.color } },
        h('time', { datetime: e.at, title: `${Math.floor(offset / 60)} min ${offset % 60} s into the meeting`, text: clock(e.at) }),
        h('div', {}, h('div', { class: 'who', text: voice.name }), h('p', {}, highlight(e.text.trim(), state.query))),
      ));
    }
    page.append(script);
  } else {
    page.append(h('p', { class: 'no-captions', style: { 'margin-top': '2rem' }, text: live
      ? 'Waiting for the first words. Captions must be on in the Meet tab; nottee switches them on for you when it can.'
      : 'No captions were captured for this meeting. Captions have to be switched on in Meet for nottee to hear anything.' }));
  }

  const stick = main.scrollHeight - main.scrollTop - main.clientHeight < 140 && state.currentId === id && live;
  const keep = state.currentId === id ? main.scrollTop : 0;
  state.currentId = id;
  main.replaceChildren(page);
  if (focusSeq != null) jumpTo(focusSeq);
  else main.scrollTop = stick ? main.scrollHeight : keep;
}

function jumpTo(seq) {
  const line = document.getElementById(`l${seq}`);
  if (!line) return;
  line.scrollIntoView({ block: 'center', behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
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

/* ---------- setup ---------- */

function renderSetup() {
  state.turn += 1;
  const p = state.paths || {};
  const seen = (state.status && state.status.extensions) || {};
  const seenLine = (keys, label) => {
    const hit = keys.map((k) => seen[k]).find(Boolean);
    return h('p', { class: `seen${hit ? ' ok' : ''}`, text: hit ? `${label} extension checked in ${ago(hit.lastSeen)} (version ${hit.version}).` : `${label} extension has not checked in yet.` });
  };
  // The browsers found on this computer, each with a button that opens its
  // extensions page. nottee cannot press "Load unpacked" for the owner.
  const copy = async (text, what) => {
    try { await navigator.clipboard.writeText(text); toast(`Copied the ${what}. Paste it into the folder box.`); } catch { toast('Copying is blocked here. Select the path below and copy it by hand.'); }
  };
  const found = state.browsers || [];
  const browserItem = (b) => {
    const firefox = b.family === 'firefox';
    const pick = firefox ? (p.firefoxManifest || 'extension/firefox/manifest.json') : (p.chromium || 'extension/chromium');
    const status = b.seen ? `connected, last heard from ${ago(b.seen.lastSeen)} (extension version ${b.seen.version})`
      : b.tellsApart ? 'extension not connected yet' : 'installed; nottee cannot tell this browser apart from Chrome';
    return h('li', { class: 'browser' },
      h('p', {}, h('strong', { text: b.name }), ': ', h('span', { class: `seen${b.seen ? ' ok' : ''}`, text: status })),
      h('div', { class: 'formrow' },
        h('button', { class: 'btn', type: 'button', text: `Open ${b.name}'s extensions page`, onclick: async () => {
          try { await api(`/api/setup/browsers/${b.id}/open`, { method: 'POST', body: {} }); toast(`${b.name} opens at ${b.page}`); } catch (err) { toast(err.message); }
        } }),
        h('button', { class: 'btn', type: 'button', text: firefox ? 'Copy the file to pick' : 'Copy the folder to pick', onclick: () => copy(pick, firefox ? 'file path' : 'folder path') })),
      h('p', { class: 'facts' }, firefox
        ? 'In the page that opens: Load Temporary Add-on, then paste the file path. Firefox forgets it when it closes.'
        : 'In the page that opens: switch on Developer mode (top right), choose Load unpacked, and paste the folder path.'));
  };
  const browsersBlock = [
    h('h2', { text: 'Browsers on this computer' }),
    found.length ? h('ul', { class: 'browsers' }, found.map(browserItem)) : h('p', { class: 'seen', text: 'No browser was found in the usual places. The steps below work in any of them.' }),
    h('p', { class: 'facts', text: 'nottee cannot add its extension to a browser by itself. Chrome, Edge and Firefox allow that only for extensions from their own stores, and nottee is not in them. The buttons open the right page; the last clicks are yours.' }),
  ];
  // nottee takes meetings only from an extension the owner connected (see
  // "paired extensions" in server/index.js). The code is the way without the
  // connector: nottee started from its source folder.
  const pairedList = state.paired || [];
  const pairBlock = [
    h('h2', { text: 'Connect the browser to nottee' }),
    h('p', { text: 'After you add the extension, nottee asks "Connect Chrome to nottee?". Press Connect, once for each browser. If the question does not come, click the nottee button in the browser and press Connect there. Until then the browser hands over nothing.' }),
    pairedList.length
      ? h('ul', { class: 'browsers' }, pairedList.map((item) => h('li', { class: 'browser' },
        h('p', {}, h('strong', { text: connect.browserLabel(item.name) }), ': ', h('span', { class: 'seen ok', text: `connected on ${new Date(item.pairedAt).toLocaleDateString()}${item.lastSeen ? `, last meeting handed over on ${new Date(item.lastSeen).toLocaleDateString()}` : ''}` })),
        h('div', { class: 'formrow' }, h('button', { class: 'btn', type: 'button', text: 'Disconnect', onclick: async () => {
          if (!window.confirm(`Disconnect ${connect.browserLabel(item.name)}? Meetings from that browser are no longer recorded until it is connected again.`)) return;
          try { await api(`/api/pair/${item.id}`, { method: 'DELETE' }); await loadSettings(); renderSetup(); } catch (err) { toast(err.message); }
        } })))))
      : h('p', { class: 'banner warn', text: 'No browser is connected yet. Until one is, meetings are not recorded.' }),
    h('div', { class: 'formrow' }, h('button', { class: 'btn', type: 'button', text: 'Use a pairing code instead', onclick: async () => {
      try { state.pairCode = await api('/api/pair/code', { method: 'POST', body: {} }); renderSetup(); } catch (err) { toast(err.message); }
    } })),
    // (spread: the page builder takes lists one level deep)
    ...(state.pairCode && new Date(state.pairCode.expiresAt) > new Date() ? [
      h('p', { text: 'Copy this code. In the browser, click the nottee button in the toolbar and paste it under "Pairing code". It works once, for ten minutes.' }),
      h('div', { class: 'formrow' },
        h('span', { class: 'path', id: 'pair-code', text: state.pairCode.code }),
        h('button', { class: 'btn', type: 'button', text: 'Copy the code', onclick: () => copy(state.pairCode.code, 'pairing code') })),
    ] : []),
  ];
  main.replaceChildren(h('div', { class: 'page doc', 'data-page': 'setup' },
    h('a', { class: 'back', href: '#/', text: 'All meetings' }),
    h('h1', { text: 'Setup' }),
    h('p', { class: 'lede', text: 'nottee has three parts. This hub keeps your transcripts. A small browser extension tells it when a Google Meet starts and ends and hands over the live captions. The recording engine records the meeting and writes the transcript on this computer. Nothing leaves your computer unless you connect Google Drive.' }),

    browsersBlock,
    pairBlock,

    h('h2', { text: 'By hand: Chrome, Edge and Brave' }),
    h('ol', {},
      h('li', {}, 'Open ', h('code', { text: 'chrome://extensions' }), ' (in Edge: ', h('code', { text: 'edge://extensions' }), ', in Brave: ', h('code', { text: 'brave://extensions' }), ').'),
      h('li', { text: 'Switch on Developer mode, top right.' }),
      h('li', {}, 'Choose Load unpacked and pick this folder: ', h('span', { class: 'path', text: p.chromium || 'extension/chromium' })),
      h('li', { text: 'Pin nottee to the toolbar so you can see its status.' }),
    ),
    seenLine(['chrome', 'brave', 'edge', 'chromium'], 'Chrome or Brave'),

    h('h2', { text: 'By hand: Firefox' }),
    h('ol', {},
      h('li', {}, 'Open ', h('code', { text: 'about:debugging#/runtime/this-firefox' }), '.'),
      h('li', {}, 'Choose Load Temporary Add-on and pick ', h('span', { class: 'path', text: p.firefoxManifest || 'extension/firefox/manifest.json' })),
      h('li', { text: 'Click the nottee toolbar button once and grant access if it asks.' }),
    ),
    h('p', { text: 'Firefox forgets temporary add-ons when it restarts. The README explains how to make the install permanent.' }),
    seenLine(['firefox'], 'Firefox'),

    h('h2', { text: 'Then just join a meeting' }),
    h('p', { text: 'When you join a Google Meet, nottee switches captions on, shows a small “nottee is capturing” note in the tab, and starts recording. The captions appear in this window while people talk. When you leave, the recording is transcribed and saved as a Markdown file.' }),
    h('p', {}, 'Transcripts are stored in ', h('span', { class: 'path', text: (state.status && state.status.transcriptsDir) || '' })),
    v2.setupSection(), // v2 hook
  ));
}

/* ---------- settings ---------- */

// What was typed into the Settings page and not saved yet, by field id. The
// page is built anew after every save; without this, saving one form would
// throw away what was typed into the others. `saved` is the form that was
// just stored: its fields show the stored values again.
function typedSettings(saved) {
  const typed = new Map();
  const page = main.querySelector('[data-page="settings"]');
  if (!page) return typed;
  for (const field of page.querySelectorAll('input[id], select[id]')) {
    if (saved && saved.contains(field)) continue;
    if (field.type === 'checkbox') { if (field.checked !== field.defaultChecked) typed.set(field.id, field.checked); }
    else if (field.tagName === 'SELECT') { if ([...field.options].some((o) => o.selected !== o.defaultSelected)) typed.set(field.id, field.value); }
    else if (field.value !== field.defaultValue) typed.set(field.id, field.value);
  }
  return typed;
}

// What the last check for a newer version found, for the Settings page.
function updateState() {
  const u = state.updates;
  if (!u || !u.enabled) return u ? `This is nottee ${u.current}.` : '';
  if (u.error) return `This is nottee ${u.current}. The last check failed: ${u.error}.`;
  if (u.available) return `This is nottee ${u.current}. Version ${u.available.version} is out.`;
  return u.checkedAt ? `This is nottee ${u.current}, the newest version (checked ${ago(u.checkedAt)}).` : `This is nottee ${u.current}. Checking…`;
}

function renderSettings(saved) {
  const s = state.settings;
  const p = state.paths || {};
  if (!s) return;
  state.turn += 1;
  const typed = typedSettings(saved);
  const field = (id, label, hint, input) => h('div', { class: 'field' }, h('label', { for: id, text: label }), input, hint && h('small', { text: hint }));
  const text = (id, value, extra = {}) => h('input', { id, type: 'text', value: value || '', spellcheck: 'false', ...extra });

  const save = async (form, body, message = 'Saved') => {
    try {
      await api('/api/settings', { method: 'PUT', body });
      await loadSettings();
      toast(message);
      // Only when the Settings page is still the page on screen.
      if (form.isConnected) renderSettings(form);
    } catch (err) { toast(err.message); }
  };

  const general = h('form', { onsubmit: (event) => {
    event.preventDefault();
    save(event.target, {
      myName: event.target.querySelector('#myName').value,
      mirrorDir: event.target.querySelector('#mirrorDir').value,
      dataDir: event.target.querySelector('#dataDir').value,
      staleMinutes: Number(event.target.querySelector('#stale').value),
      checkUpdates: event.target.querySelector('#checkUpdates').checked,
    });
  } },
    field('myName', 'Your name', 'Meet labels your own captions “You”. nottee writes this name instead.', text('myName', s.myName)),
    field('mirrorDir', 'Also copy finished transcripts to', 'Optional. Point this at a Google Drive for desktop, OneDrive or Dropbox folder and every transcript syncs to the cloud with no further setup.', text('mirrorDir', s.mirrorDir, { placeholder: 'G:\\My Drive\\nottee' })),
    field('dataDir', 'Data folder', 'Where nottee keeps its records and Markdown transcripts.', text('dataDir', s.dataDir)),
    field('stale', 'Close a meeting after this many silent minutes', 'A safety net for when the browser crashes mid-meeting.', h('input', { id: 'stale', type: 'number', min: '1', max: '240', value: String(s.staleMinutes) })),
    h('div', { class: 'field' },
      h('label', { class: 'check' }, h('input', { id: 'checkUpdates', type: 'checkbox', checked: Boolean(s.updates && s.updates.check) }), 'Tell me when a newer nottee is out'),
      h('small', { text: 'Asks GitHub once a day for the newest version number. Nothing about you or your meetings is sent, and nothing is downloaded or installed.' }),
      h('small', { id: 'update-state', text: updateState() })),
    h('div', { class: 'formrow' }, h('button', { class: 'btn primary', type: 'submit', text: 'Save settings' })),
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
    h('p', { text: d.connected ? 'Connected. Finished transcripts are uploaded to your Drive.' : 'Not connected. This is optional: the mirror folder above is the easier route if you already run Google Drive for desktop.' }),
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

  const snippet = JSON.stringify({ mcpServers: { nottee: { command: p.node || 'node', args: [p.mcp || 'mcp/server.js'] } } }, null, 2);
  main.replaceChildren(h('div', { class: 'page doc', 'data-page': 'settings' },
    h('a', { class: 'back', href: '#/', text: 'All meetings' }),
    h('h1', { text: 'Settings' }),
    general,
    h('h2', { text: 'Google Drive' }),
    driveForm,
    h('h2', { text: 'Claude' }),
    h('p', { text: 'Let Claude list, search and read your transcripts. In the Claude desktop app open Settings, Developer, Edit Config, and add this block to claude_desktop_config.json, then restart Claude:' }),
    h('pre', { text: snippet }),
    h('div', { class: 'formrow' }, h('button', { class: 'btn', type: 'button', text: 'Copy config', onclick: async () => { try { await navigator.clipboard.writeText(snippet); toast('Copied config'); } catch { toast('Select the text and copy it by hand.'); } } })),
    v2.settingsSection(), // v2 hook
    backupSection(),
  ));
  for (const [id, value] of typed) {
    const field = document.getElementById(id);
    if (!field || !main.contains(field)) continue;
    if (field.type === 'checkbox') field.checked = value;
    else field.value = value;
    // The hint under a list follows its choice.
    if (field.tagName === 'SELECT') field.dispatchEvent(new Event('change'));
  }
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
    h('p', { text: 'A backup copies your settings and everything in the data folder to a folder you choose: meetings, transcripts, recordings, and the people nottee knows with their voiceprints. Nothing is backed up or restored by itself; it happens only when you press a button here.' }),
    h('p', { class: 'facts', text: 'The backup holds your voiceprints and, if you connected it, the access to your Google Drive. Keep it somewhere only you can reach. The models are not included; they can be downloaded again.' }),
    h('form', { onsubmit: async (event) => {
      event.preventDefault();
      try {
        await api('/api/settings', { method: 'PUT', body: { backupDir: event.target.querySelector('#backupDir').value } });
        await loadSettings();
        backupUi.check = null;
        toast('Saved the backup folder');
        await refreshBackup();
      } catch (err) { toast(err.message); }
    } },
      h('div', { class: 'field' }, h('label', { for: 'backupDir', text: 'Backup folder' }),
        h('input', { id: 'backupDir', type: 'text', spellcheck: 'false', value: (state.settings.backup && state.settings.backup.dir) || '', placeholder: 'E:\\Backups' }),
        h('small', { text: 'Best on another drive than the data folder. nottee makes a folder "nottee-backup" inside it.' })),
      h('div', { class: 'formrow' }, h('button', { class: 'btn', type: 'submit', text: 'Save backup folder' }))),
    h('div', { id: 'backup-box', class: 'backup-box' }, backupBody()));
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
    out.push(h('p', { class: 'banner', id: 'backup-progress', role: 'status', text: progressText(job.action, p) }),
      h('progress', { id: 'backup-bar', max: '1', value: String(p && p.bytesTotal ? p.bytes / p.bytesTotal : 0) }));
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

function progressText(action, p) {
  const verb = action === 'backup' ? 'Backing up' : 'Restoring';
  if (!p) return `${verb}…`;
  const mb = (n) => `${Math.round(n / 1048576)} MB`;
  return `${verb}: ${p.done} of ${plural(p.total, 'file')} (${mb(p.bytes)} of ${mb(p.bytesTotal)}). Leave nottee running until it has finished.`;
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
    const line = document.getElementById('backup-progress');
    const bar = document.getElementById('backup-bar');
    if (line) line.textContent = progressText(event.action, event);
    if (bar) bar.value = event.bytesTotal ? event.bytes / event.bytesTotal : 0;
    if (!line && backupUi.info && !backupUi.info.job.running) refreshBackup();
  } else if (event.type === 'backup:done') {
    backupUi.progress = null;
    refreshBackup();
  }
}

async function loadSettings() {
  const data = await api('/api/settings');
  state.settings = data.settings;
  state.status = data.status;
  state.paths = data.paths;
  state.updates = data.updates || null;
  state.browsers = data.browsers || [];
  state.paired = data.paired || [];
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
  if (section === 'setup') { state.currentId = ''; renderSetup(); }
  else if (section === 'settings') { state.currentId = ''; renderSettings(); }
  else if (section === 'actions') { state.currentId = ''; await actions.renderActions(); }
  else if (section === 'people') { state.currentId = ''; await v2.renderPeople(); } // v2 hook
  else if (section === 'm' && id) await renderReader(id, seq != null && seq !== '' ? Number(seq) : null);
  else if (state.meetings.length && !state.query) { await renderReader(state.meetings[0].id); }
  else { v2.leaveReader(); state.currentId = ''; renderSetup(); } // v2 hook: a recording that was playing stops with its reader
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
      else if (section === 'setup' && !v2.busy()) renderSetup();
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
        loadSettings().then(() => { const line = document.getElementById('update-state'); if (line) line.textContent = updateState(); }).catch(() => {});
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
          if (showing('setup')) renderSetup();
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

// v2 asks for Setup or Settings to be drawn again after something it started
// has finished. That may be seconds later: it is done only when that page is
// still the one on screen, so it never lands on top of another page.
const showing = (page) => Boolean(main.querySelector(`[data-page="${page}"]`));
const context = { h, api, toast, state, main, plural };
actions.init(context);
connect.init(context);
initMinutes(context);
v2.init({ minutesSection, h, api, toast, state, main, plural, clock, highlight, editableTitle, meetingActions, rerenderSettings: (saved) => { if (showing('settings')) renderSettings(saved); }, rerenderSetup: () => { if (showing('setup')) renderSetup(); } });

(async function start() {
  try {
    await Promise.all([loadList(), loadSettings()]);
    // A page that cannot be drawn must not keep the live updates away.
    await route().catch((err) => toast(err.message));
    listen();
  } catch (err) {
    main.replaceChildren(h('div', { class: 'page doc' }, h('h1', { text: 'nottee cannot reach its hub' }), h('p', { class: 'lede', text: err.message })));
  }
})();
