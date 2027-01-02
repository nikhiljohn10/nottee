// nottee web GUI, recording: the recording bar, the waveform reader with
// speaker labelling, the People page, and the recording parts of
// Settings.
//
// app.js calls into this module through a handful of hooks and passes its
// helpers to init().
// Everything that came out of a meeting is inserted with textContent.

import { makeBar, moveBars, showWork, endWork } from './bar.js';
import * as meet from './meet.js';
import * as find from './find.js';
import * as colors from './colors.js';
import * as split from './split.js';
import * as mute from './mute.js';
import * as editor from './words.js';
import * as models from './models.js';

const LANGUAGES = [['auto', 'Detect automatically (mixed languages)'], ['en', 'English'], ['ml', 'Malayalam'], ['hi', 'Hindi'], ['ta', 'Tamil'], ['ar', 'Arabic'], ['fr', 'French'], ['de', 'German'], ['es', 'Spanish']];
const RETENTION = [
  ['compress', 'Keep all compressed', 'After a meeting is labelled its audio is converted to a small file (about 15 MB per hour) and kept.'],
  ['lossless', 'Keep all lossless', 'Nothing is converted or deleted (about 115 MB per hour).'],
  ['30d', 'Delete after 30 days', 'Audio is deleted 30 days after the meeting is labelled. The transcript stays.'],
  ['7d', 'Delete after 7 days', 'Audio is deleted 7 days after the meeting is labelled. The transcript stays.'],
];

let ctx;
let status = null;          // answer of /api/v2/status
let levels = null;          // latest recorder status pushed by the hub
const jobs = new Map();     // meeting id -> { progress, step, state }
// Playback speeds, slowest first. J and L step through them.
const RATES = [0.5, 0.75, 1, 1.25, 1.5, 1.75, 2];
// The kinds of highlight a line can get, and the colour of each.
const HIGHLIGHTS = [['star', 'Highlight'], ['decision', 'Decision'], ['action', 'Action item'], ['question', 'Question']];
const hlLabel = (kind) => (HIGHLIGHTS.find(([value]) => value === kind) || HIGHLIGHTS[0])[1];
// The speed chosen last is used again; it is a preference, not meeting data.
const storedRate = () => {
  try {
    const rate = Number(window.localStorage.getItem('nottee.rate'));
    return RATES.includes(rate) ? rate : 1;
  } catch {
    return 1;
  }
};
const reader = {
  id: '', view: null, peaks: null, audio: {}, playing: false, span: 0, left: 0, sel: null, cuts: [], savedCuts: '[]', undo: [], redo: [], redoDeeds: [], undoing: false, drafts: new Map(), drag: null, hideCut: false, hear: 'both', current: -1, editing: null, raf: 0, showOriginal: false, canvas: null, keyHandler: null, both: true, hasAudio: false,
  // Playback: the speed, and whether silences are skipped.
  rate: storedRate(), skipSilence: false, quiet: null,
  // Editing: whether edges snap, the edge the nudge keys move, and a selection made of several parts.
  snap: true, snapAt: null, edge: null, multi: null, anchorLine: null,
  // Speakers: who speaks when, whether their lanes are shown, who is heard alone and who is skipped.
  speakers: [], lanes: true, solo: null, skipped: new Set(),
  // Checking the lines one after the other.
  reviewing: false,
  // The text panel: the tab that was picked ('' while none was) and the one shown.
  tab: '', shownTab: 'final',
};
const setup = { devices: null, meters: false, test: null, testing: false, mirror: false, reached: 0 };
const people = { samples: new Map(), open: '' };

const recbar = () => document.getElementById('recbar');

export function init(context) {
  ctx = context;
  // The waveform is drawn with the page's colours: draw it again when the
  // theme changes.
  window.addEventListener('nottee-look', () => drawWave());
  models.init(context, () => status, refresh);
}

// Called by app.js whenever it reloads its settings.
export async function refresh() {
  try {
    status = await ctx.api('/api/v2/status');
  } catch {
    status = null;
  }
  if (status && status.cleaning) showWork('clean', cleanState());
  else endWork('clean');
  jobs.clear();
  for (const job of (status && status.jobs) || []) jobs.set(job.id, job);
  if (status && status.recording && status.recording.status) levels = status.recording.status;
  else if (status && status.monitor) levels = status.monitor;
  else levels = null;
  // The browser tab says so while a recording runs.
  document.title = status && status.recording ? '● REC nottee' : 'nottee';
  renderRecbar();
}

export function busy() {
  return setup.meters || setup.testing || Boolean(status && status.setup && status.setup.running);
}

/* ---------- small helpers ---------- */

const el = (...args) => ctx.h(...args);
const stamp = (seconds) => {
  const s = Math.max(0, Math.floor(seconds));
  const hrs = Math.floor(s / 3600);
  const pad = (n) => String(n).padStart(2, '0');
  return `${hrs ? `${hrs}:` : ''}${hrs ? pad(Math.floor((s % 3600) / 60)) : Math.floor(s / 60)}:${pad(s % 60)}`;
};
const duration = (seconds) => {
  const s = Math.round(seconds);
  if (s < 60) return `${s} s`;
  return `${Math.floor(s / 60)} min ${s % 60} s`;
};
const megabytes = (bytes) => (bytes >= 1e9 ? `${(bytes / 1e9).toFixed(2)} GB` : `${Math.round(bytes / 1e6)} MB`);
const percent = (value) => `${Math.round(value * 100)}%`;

function meterBar(label, track) {
  const node = el('div', { class: 'meter' },
    el('span', { class: 'meter-label', text: label }),
    el('span', { class: 'meter-track' }, el('span', { class: 'meter-fill' })),
    el('span', { class: 'meter-state' }),
  );
  fillMeter(node, track);
  return node;
}

// Put a new level into a meter that is already on the page.
function fillMeter(node, track) {
  const db = track ? track.levelDb : -120;
  const width = Math.max(0, Math.min(1, (db + 60) / 60)) * 100;
  const state = track ? track.state : 'absent';
  node.className = `meter ${state}`;
  node.querySelector('.meter-fill').style.width = `${width}%`;
  node.querySelector('.meter-state').textContent = state === 'ok' ? '' : state === 'silent' ? 'silent' : state === 'lost' ? 'lost' : state === 'off' ? 'off' : 'none';
}

/* ---------- recording bar in the rail ---------- */

const jobText = (job) => (job.state === 'queued' ? 'Waiting to transcribe' : `${job.step || 'Transcribing'} ${percent(job.progress || 0)}`);

// Levels arrive about once a second while a recording runs. The bar is built
// anew only when what it consists of changes (another state, another
// warning, another transcription). Otherwise the time, the meters and the
// progress are written into what is there, so that "Stop recording" keeps
// the keyboard focus and a click on it is never lost in a rebuild.
function renderRecbar() {
  const bar = recbar();
  if (!bar) return;
  if (!status) { bar.hidden = true; bar.replaceChildren(); bar.removeAttribute('data-shape'); return; }
  bar.hidden = false;
  const engine = status.engine;
  const rec = engine.installed && engine.state === 'ready' ? status.recording : null;
  const live = rec ? (levels && levels.mode === 'recording' ? levels : rec.status) : null;
  const waiting = [...jobs].filter(([, job]) => job.state === 'running' || job.state === 'queued');
  const shape = JSON.stringify([engine.installed, engine.state, engine.error, engine.standIn,
    rec ? [rec.meetingId, rec.title, rec.manual] : null,
    live ? (live.warnings || []).map((warning) => warning.text) : null,
    waiting.map(([id]) => id)]);
  if (bar.getAttribute('data-shape') === shape) {
    const time = bar.querySelector('.rec-time');
    if (time) time.textContent = live ? stamp(live.elapsedS) : '';
    const meters = bar.querySelectorAll('.meter');
    if (live && meters.length === 2) {
      fillMeter(meters[0], live.tracks && live.tracks.mic);
      fillMeter(meters[1], live.tracks && live.tracks.system);
    }
    const rows = bar.querySelectorAll('.rec-job');
    waiting.forEach(([, job], i) => {
      if (!rows[i]) return;
      rows[i].firstElementChild.textContent = jobText(job);
      rows[i].querySelector('.progress > span').style.width = percent(job.progress || 0);
    });
    return;
  }
  const kids = [];
  const more = () => el('a', { href: '#/settings/engine', text: 'See Settings.' });
  if (engine.state === 'setup') {
    kids.push(makeBar('setup', setupState()), el('p', { class: 'rec-note warn' }, 'Nothing is recorded until this has finished. ', more()));
  } else if (status.setup && status.setup.unfinished) {
    kids.push(el('p', { class: 'rec-note warn' }, 'The setup of the recording engine is not finished. Nothing is recorded until it is. ', more()));
  } else if (engine.state === 'missing' || !engine.installed) {
    kids.push(el('p', { class: 'rec-note warn' }, 'The recording engine is not installed. ', more()));
  } else if (engine.state === 'failed') {
    kids.push(el('p', { class: 'rec-note warn', text: engine.error || 'The recording engine stopped.' }));
  } else if (engine.state !== 'ready') {
    kids.push(makeBar('engine-start', { text: 'Starting the recording engine', moving: true }));
  } else if (rec) {
    kids.push(el('div', { class: 'rec-live' },
      el('span', { class: 'livedot' }),
      el('a', { class: 'rec-title', href: `#/m/${rec.meetingId}`, text: rec.title || 'Recording' }),
      el('span', { class: 'rec-time', text: live ? stamp(live.elapsedS) : '' }),
    ));
    if (live) {
      kids.push(meterBar('You', live.tracks && live.tracks.mic), meterBar('Others', live.tracks && live.tracks.system));
      for (const warning of live.warnings || []) kids.push(el('p', { class: 'rec-note warn', role: 'alert', text: warning.text }));
    }
    kids.push(el('div', { class: 'rec-actions' },
      el('button', { class: 'btn', type: 'button', text: 'Stop recording', onclick: stopRecording }),
      el('button', { class: 'btn', type: 'button', text: 'Mark this moment', title: 'It becomes a highlight in the transcript', onclick: markMoment }),
      // Only in the app: the strip it shows while a recording runs.
      window.chrome && window.chrome.webview && el('button', { class: 'btn', type: 'button', text: 'Small window', onclick: () => window.chrome.webview.postMessage({ mini: true }) }),
      !rec.manual && el('span', { class: 'rec-hint', text: 'Stops by itself when you leave the call.' })));
  } else {
    kids.push(el('div', { class: 'rec-actions' },
      el('button', { class: 'btn', type: 'button', text: 'Record now', title: 'Record a call that is not in Google Meet', onclick: startRecording }),
      el('span', { class: 'rec-hint', text: engine.standIn ? 'Test engine (stand-in models).' : 'Meet calls are recorded automatically.' })));
  }
  for (const [id, job] of waiting) {
    kids.push(el('a', { class: 'rec-job', href: `#/m/${id}` },
      el('span', { text: jobText(job) }),
      el('span', { class: 'progress' }, el('span', { style: { width: percent(job.progress || 0) } }))));
  }
  // When the bar does have to be built anew, the focus goes to the same button again.
  const held = bar.contains(document.activeElement) ? document.activeElement.textContent : null;
  bar.setAttribute('data-shape', shape);
  bar.replaceChildren(...kids);
  if (held != null) {
    const again = [...bar.querySelectorAll('button, a')].find((node) => node.textContent === held);
    if (again) again.focus();
  }
}

async function startRecording() {
  const title = window.prompt('Name this recording:', 'Call');
  if (title == null) return;
  try {
    const { id } = await ctx.api('/api/v2/record/start', { method: 'POST', body: { title } });
    window.location.hash = `#/m/${id}`;
  } catch (err) { ctx.toast(err.message); }
}

async function stopRecording() {
  try {
    await ctx.api('/api/v2/record/stop', { method: 'POST', body: {} });
    ctx.toast('Recording stopped. The transcript follows in a moment.');
  } catch (err) { ctx.toast(err.message); }
}

async function markMoment() {
  try { await ctx.api('/api/v2/record/mark', { method: 'POST', body: {} }); } catch (err) { ctx.toast(err.message); }
}

// Live events from the hub: levels and transcription progress.
export function onEvent(event) {
  if (event.type === 'v2:levels') {
    levels = event.status;
    if (status && status.recording && status.recording.status) status.recording.status = event.status;
    renderRecbar();
    updateSetupMeters();
    updateReaderLive();
  } else if (event.type === 'v2:job') {
    jobs.set(event.id, event);
    renderRecbar();
    if (reader.id === event.id) updateReaderJob(event);
  } else if (event.type === 'v2:clean') {
    const was = status && status.cleaning ? status.cleaning.id : '';
    if (status) status.cleaning = event.cleaning;
    if (event.cleaning) { showWork('clean', cleanState()); moveBars('clean', cleanState()); } else endWork('clean');
    if (event.done) ctx.toast('The echo was removed. You hear the cleaned copy now; “Original sound” is next to Play.');
    else if (event.error) ctx.toast(`The echo was not removed: ${event.error}`);
    if (reader.id && (event.id || was !== (event.cleaning || {}).id) && [event.id, was, (event.cleaning || {}).id].includes(reader.id)) renderReader(reader.id, null, true);
  } else if (event.type === 'v2:marked') {
    ctx.toast(`Marked ${stamp(event.t)}. It becomes a highlight in the transcript.`);
  } else if (event.type === 'v2:setup-progress') {
    if (status && status.setup) status.setup.progress = event.progress;
    setup.reached = event.progress.fraction;
    moveBars('setup', event.progress);
  } else if (event.type === 'v2:model-progress') {
    if (status && status.models && status.models.download) status.models.download.progress = event.progress;
    showWork('model', event.progress);
    moveBars('model', event.progress);
  } else if (event.type === 'v2:status') {
    refresh().then(() => {
      if (!status || !status.models || !status.models.download) endWork('model');
      models.redraw();
      ctx.redrawSettings();
    });
  }
}

// A meeting that was not recorded is read from Meet's captions. This is the
// note above them that says why there is no recording.
export function captionsNote(meeting) {
  if (!meeting || !meeting.v2 || meeting.v2.state !== 'not-recorded') return null;
  return el('p', { class: 'banner warn', style: { 'margin-top': '1.25rem' }, text: `${meeting.v2.error || 'This meeting was not recorded.'} What you can read are the captions Google Meet showed.` });
}

// One line under a meeting in the list.
export function listMeta(m) {
  if (!m.v2) return '';
  const job = jobs.get(m.id);
  const when = ctx.clock(m.startedAt, false);
  if (m.v2.state === 'recording') return `Recording since ${when}`;
  if (m.v2.state === 'transcribing' && m.v2.sorting) return `${when}, sorting the voices${job && job.progress ? ` ${percent(job.progress)}` : ''}`;
  if (m.v2.state === 'transcribing') return `${when}, transcribing${job && job.progress ? ` ${percent(job.progress)}` : ''}`;
  if (m.v2.state === 'recorded') return `${when}, recorded, waiting to be transcribed`;
  if (m.v2.state === 'error') return `${when}, transcription failed`;
  if (m.v2.state === 'not-recorded') return `${when}, not recorded (captions only)`;
  return '';
}

/* ---------- the recording reader ---------- */

// Recorded meetings get the recording reader. A meeting that was not
// recorded has only Meet's captions and is read in the plain reader.
// The list on the left holds only what matches the search, so a meeting that
// is not in it is asked for from the hub.
export async function handlesMeeting(id) {
  const recorded = (m) => Boolean(m.v2 && m.v2.state !== 'not-recorded');
  const summary = ctx.state.meetings.find((m) => m.id === id);
  if (summary) return recorded(summary);
  if (reader.id === id) return true;
  try {
    return recorded((await ctx.api(`/api/meetings/${id}`)).meeting);
  } catch {
    return false; // gone: the plain reader says so
  }
}

export function leaveReader() {
  stopPlayback();
  // A trim that was not saved is kept for when you open the meeting again.
  if (reader.id && trimDirty()) reader.drafts.set(reader.id, { cuts: reader.cuts, undo: reader.undo, redo: reader.redo });
  reader.cuts = [];
  reader.savedCuts = '[]';
  reader.undo = [];
  reader.redo = [];
  reader.redoDeeds = [];
  reader.sel = null;
  reader.multi = null;
  reader.edge = null;
  reader.snapAt = null;
  reader.anchorLine = null;
  reader.solo = null;
  reader.skipped = new Set();
  reader.speakers = [];
  reader.quiet = null;
  reader.reviewing = false;
  reader.drag = null;
  reader.loop = null;
  reader.heard = null;
  reader.stale = false;
  for (const audio of Object.values(reader.audio)) { audio.removeAttribute('src'); audio.load(); }
  reader.audio = {};
  // Without this, opening the same meeting again would find its audio "already loaded" and stay silent.
  reader.audioKey = '';
  reader.id = '';
  reader.view = null;
  reader.peaks = null;
  reader.editing = null;
  cancelAnimationFrame(reader.raf);
  if (reader.keyHandler) { document.removeEventListener('keydown', reader.keyHandler); reader.keyHandler = null; }
}

// Whether the name of a speaker is being typed. Read from the page and not
// kept as a flag set on focus and cleared on blur: a box that is taken off
// the page while it has the focus gets no blur event in every browser, and
// the flag would then stop every later refresh.
const namingSpeaker = () => {
  const input = document.getElementById('name-input');
  return Boolean(input && document.activeElement === input);
};

const typingLine = () => Boolean(reader.editing && reader.editing.kind === 'text' && ctx.main.querySelector('.text-form textarea'));

export async function meetingChanged(id) {
  if (ctx.state.editing || namingSpeaker() || reader.drag) return;
  // While the text of a line is being typed the page is left as it is; the
  // refresh follows when the box closes (afterTyping()).
  if (reader.id === id && typingLine()) { reader.stale = true; return; }
  await renderReader(id, null, true);
}

function afterTyping() {
  if (reader.stale && reader.id && !typingLine()) renderReader(reader.id, null, true);
}

// What is typed in the reader and not stored yet: the text of a line and the
// name of a speaker. Building the page anew must not lose it.
function typedInReader() {
  const kept = [];
  for (const field of ctx.main.querySelectorAll('[data-typing]')) {
    kept.push({ key: field.getAttribute('data-typing'), value: field.value, focused: document.activeElement === field, from: field.selectionStart, to: field.selectionEnd });
  }
  return kept;
}

function restoreTyped(kept) {
  for (const was of kept) {
    const field = [...ctx.main.querySelectorAll('[data-typing]')].find((node) => node.getAttribute('data-typing') === was.key);
    if (!field) continue;
    field.value = was.value;
    if (was.focused) {
      field.focus({ preventScroll: true });
      try { field.setSelectionRange(was.from, was.to); } catch { /* not a text box */ }
    }
  }
}

const sameLines = (a, b) => a.length === b.length && a.every((line, i) => line.seq === b[i].seq);

export async function renderReader(id, focusSeq, keepPosition = false) {
  // A newer page may be asked for while this one waits for the hub; then
  // this one gives up (see `turn` in app.js).
  const turn = ++ctx.state.turn;
  let view;
  try {
    view = await ctx.api(`/api/v2/meetings/${id}`);
  } catch (err) {
    if (turn !== ctx.state.turn) return;
    leaveReader(); // the reader leaves the screen, so its playback stops
    ctx.main.replaceChildren(el('div', { class: 'page doc' }, el('h1', { text: 'This meeting is gone' }), el('p', { class: 'lede', text: err.message })));
    return;
  }
  if (turn !== ctx.state.turn) return;
  const sameMeeting = reader.id === id;
  // Transcribed again: the lines are other lines, so nothing "was just heard".
  if (!sameMeeting || !reader.view || !sameLines(reader.view.lines, view.lines)) { reader.line = -1; reader.heard = null; }
  const position = sameMeeting ? currentTime() : 0;
  const wasPlaying = sameMeeting && reader.playing;
  const places = sameMeeting ? meet.keepScroll() : null;
  const atBottom = sameMeeting && meet.atEnd();
  if (!sameMeeting) { leaveReader(); reader.original = false; reader.span = 0; reader.left = 0; reader.showOriginal = false; reader.tab = ''; reader.current = -1; reader.line = -1; }
  // The trim being edited: an unsaved one stays, otherwise what is stored.
  const storedCuts = JSON.stringify(view.cuts || []);
  if (!sameMeeting && reader.drafts.has(id)) {
    Object.assign(reader, reader.drafts.get(id));
    reader.drafts.delete(id);
  } else if (!sameMeeting || !trimDirty()) {
    reader.cuts = JSON.parse(storedCuts);
  }
  reader.savedCuts = storedCuts;
  reader.id = id;
  reader.view = view;
  reader.speakers = speakersOf(view);
  // Someone heard alone or skipped may be gone after the speakers changed.
  if (reader.solo && !reader.speakers.some((s) => s.key === reader.solo)) reader.solo = null;
  for (const key of [...reader.skipped]) if (!reader.speakers.some((s) => s.key === key)) reader.skipped.delete(key);
  ctx.state.currentId = id;

  const hasAudio = Boolean(view.audio && (view.audio.mic || view.audio.system));
  // The copy without the echo is what is played, unless the owner chose the original.
  const clean = (hasAudio && !reader.original && view.audio.clean) || {};
  const audioKey = hasAudio ? `${view.audio.format || 'flac'}:${view.audio.durationMs}${clean.at ? `:${clean.at}` : ''}` : '';
  if (hasAudio && reader.audioKey !== `${id}:${audioKey}`) {
    for (const audio of Object.values(reader.audio)) { audio.pause(); audio.removeAttribute('src'); audio.load(); }
    reader.audio = {};
    reader.playing = false;
    for (const track of ['mic', 'system']) {
      if (!view.audio[track]) continue;
      const audio = new Audio();
      audio.preload = 'metadata';
      audio.src = `/api/v2/meetings/${id}/audio/${track}?v=${encodeURIComponent(audioKey)}${clean[track] ? '&sound=clean' : ''}`;
      audio.addEventListener('ended', () => {
        if (track !== masterTrack()) return;
        if (reader.loop && reader.playing) { const at = reader.loop.a; stopPlayback(); seek(at, true, true); } else stopPlayback();
      });
      reader.audio[track] = audio;
    }
    reader.audioKey = `${id}:${audioKey}`;
    reader.peaks = null;
    let peaks;
    try { peaks = await ctx.api(`/api/v2/meetings/${id}/peaks`); } catch { peaks = null; }
    if (turn !== ctx.state.turn) {
      // A newer page took over. If it shows this same recording, it gets the waveform.
      if (reader.id === id && reader.audioKey === `${id}:${audioKey}`) { reader.peaks = peaks; drawWave(); }
      return;
    }
    reader.peaks = peaks;
  } else if (!hasAudio) {
    reader.audio = {};
    reader.audioKey = '';
    reader.peaks = null;
  }

  if (reader.wanted === id && hasAudio) reader.editing = { kind: 'transcribe' };
  reader.wanted = '';
  const typed = typedInReader();
  find.use({ id, tab: () => reader.shownTab, lines: textLines, changed: () => drawWave(), show: showHit });
  ctx.main.replaceChildren(buildReader(view));
  meet.place();
  find.painted();
  restoreTyped(typed);
  reader.stale = false;
  reader.current = -1;
  reader.aim = undefined;
  markCutLines();
  markPicked();
  fillHighlights();
  updateReviewBar();
  updateTrimBar();
  drawWave();
  if (!reader.keyHandler) {
    reader.keyHandler = onKey;
    document.addEventListener('keydown', reader.keyHandler);
  }
  if (focusSeq != null) jumpToLine(focusSeq, true);
  else if (keepPosition) {
    // While live captions arrive, a reader at the bottom stays at the bottom.
    meet.putScroll(places);
    if (atBottom && view.captions && view.captions.length) meet.toEnd();
  } else ctx.main.scrollTop = 0;
  if (sameMeeting && position) {
    // Putting the playhead back is not a jump: the line just heard stays.
    const heard = reader.heard;
    seek(position, wasPlaying, true);
    reader.heard = heard;
    markCheckTarget();
  } else if (hasAudio) tick(true);
  markLoop();
}

function colorOf(view, line) {
  if (line.mine) return colors.self();
  if (line.personId) {
    const person = view.people.find((p) => p.id === line.personId);
    if (person) return colors.person(person.color);
  }
  const cluster = view.clusters.find((c) => c.id === line.cluster);
  return cluster ? colors.speaker(cluster.number - 1) : '#888';
}

function clusterColor(view, cluster) {
  return cluster.color ? colors.person(cluster.color) : colors.speaker(cluster.number - 1);
}

// "Remove echo", while it runs: one recording at a time.
const cleaningOf = (id) => (status && status.cleaning && status.cleaning.id === id ? status.cleaning : null);
const cleanState = () => ({ text: (status.cleaning && status.cleaning.step) || 'Removing the echo', fraction: (status.cleaning && status.cleaning.progress) || 0 });
async function cleanAct(id, path) {
  try {
    await ctx.api(`/api/v2/meetings/${id}/clean${path}`, { method: 'POST', body: {} });
    if (path === '/remove') ctx.toast('The cleaned copy was deleted. The original plays again.');
    if (path === '/stop') ctx.toast('Stopped. The recording is as it was.');
    await refresh();
    if (reader.id === id) await renderReader(id, null, true);
  } catch (err) { ctx.toast(err.message); }
}

// Everything one speaker says belongs to nobody: a television, a voice that is
// not part of the meeting.
async function silenceSpeaker(cluster) {
  const { id, view } = reader;
  const who = view.clusters.find((c) => c.id === cluster);
  try {
    const { lines } = await ctx.api(`/api/v2/meetings/${id}/words`);
    const mine = lines.filter((l) => l.cluster === cluster && !l.silent);
    if (!mine.length) { ctx.toast('No line is left of this speaker.'); return; }
    await ctx.api(`/api/v2/meetings/${id}/words`, { method: 'POST', body: { lines: mine.map((l) => ({ seq: l.seq, start: l.start, who: l.words.map(() => 'silent') })), added: [] } });
    if (reader.id !== id) return;
    didDeed();
    await renderReader(id, null, true);
    ctx.toast(`${who ? who.name : 'The speaker'} is silent: ${ctx.plural(mine.length, 'line')} left the transcript. “Edit transcript” still shows them.`, { text: 'Undo', run: undoDeed });
  } catch (err) { ctx.toast(err.message); }
}

function buildReader(view) {
  const id = view.id;
  const state = (view.v2 && view.v2.state) || '';
  const hasAudio = Boolean(view.audio && (view.audio.mic || view.audio.system));
  const seconds = view.audio && view.audio.durationMs ? view.audio.durationMs / 1000 : 0;
  const lines = view.lines;
  // Counts and "Copy transcript" follow the saved trim, like the exports do.
  const kept = lines.filter((l) => !l.cut);
  const words = kept.reduce((sum, l) => sum + l.text.split(/\s+/).filter(Boolean).length, 0);
  const trimmedAway = (view.cuts || []).reduce((sum, c) => sum + (c.end - c.start), 0);

  const facts = el('p', { class: 'facts' },
    state === 'recording' && el('span', { class: 'is-live', text: 'Recording. ' }),
    `${new Date(view.startedAt).toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' })}, ${ctx.clock(view.startedAt, false)}. `,
    seconds ? `${duration(seconds)} recorded${trimmedAway ? `, ${duration(seconds - trimmedAway)} after trimming` : ''}. ` : '',
    kept.length ? `${ctx.plural(kept.length, 'line')}, ${ctx.plural(words, 'word')}.` : '',
  );

  const copyText = () => kept.map((l) => `${l.speaker}: ${l.text}`).join('\n\n');
  const actions = el('div', { class: 'actions' },
    ctx.meetingActions(id, view.title, view, copyText, () => renderReader(id, null, true)),
    hasAudio && state !== 'recording' && state !== 'transcribing' && el('button', { class: 'btn', type: 'button', text: 'Transcribe again', onclick: () => { reader.editing = { kind: 'transcribe' }; renderReader(id, null, true); } }),
  );

  // "Remove echo" makes a second copy for listening; see server/clean.js.
  if (hasAudio && !view.audio.clean && !cleaningOf(id)) {
    actions.append(el('button', { class: 'btn', type: 'button', id: 'clean-start', text: 'Remove echo', disabled: Boolean(view.noClean),
      title: view.noClean || 'Makes a copy of the sound without the echo of your loudspeakers and with less of the rooms the others sit in. The original stays, and you can change between them next to Play.', onclick: () => cleanAct(id, '') }));
  }

  // The top of the centre: what the meeting is, what is going on with it, and its recording.
  const top = [el('div', { class: 'title-row' }, ctx.editableTitle(id, view.title)), facts, actions];
  if (state === 'recording') {
    top.push(el('div', { class: 'banner live', id: 'reader-live' }));
  } else if (state === 'transcribing' || state === 'recorded') {
    const job = view.job || jobs.get(id) || { progress: 0, step: 'Waiting to transcribe' };
    const box = el('div', { class: 'banner', id: 'reader-job' });
    fillJobBanner(box, id, job);
    top.push(box, view.v2.error && el('p', { class: 'banner warn', text: view.v2.error }));
  } else if (state === 'error') {
    top.push(el('p', { class: 'banner warn', role: 'alert', text: view.v2.stopped ? view.v2.error : `The transcription failed: ${view.v2.error}` }));
  } else if (state === 'not-recorded') {
    top.push(el('p', { class: 'banner warn', text: `${view.v2.error || 'This meeting was not recorded.'}` }));
  }
  if (cleaningOf(id)) {
    top.push(el('div', { class: 'banner', id: 'reader-clean' }, makeBar('clean', cleanState()),
      el('span', { class: 'inline-form' }, el('button', { class: 'btn small', type: 'button', text: 'Stop', title: 'The recording stays as it is.', onclick: () => cleanAct(id, '/stop') }))));
  }
  if (reader.editing && reader.editing.kind === 'transcribe') top.push(transcribeForm(view));
  const editing = hasAudio && editor.isOpen(id);
  if (editing) top.push(editor.panel(view));
  else if (hasAudio) top.push(...wavePanel(view, seconds));

  // Under it: anything that went wrong first, then who spoke, what was
  // found, the minutes and the details.
  const below = [];
  const notes = el('div', { class: 'notes' });
  const origin = split.originNote(view);
  if (origin) notes.append(origin);
  if (view.v2 && view.v2.error && state === 'done') notes.append(el('p', { class: 'banner warn', text: view.v2.error }));
  const warningText = {
    'mic-absent': 'Your microphone was NOT recorded in this meeting: no microphone could be opened.',
    'system-absent': 'The computer\'s sound was NOT recorded in this meeting: no output device could be opened.',
    'mic-lost': 'The microphone disappeared for part of this meeting.',
    'system-lost': 'The output device disappeared for part of this meeting.',
    'mic-silent': 'No sound came from the microphone in the first minute.',
    'system-silent': 'No sound came from the computer in the first minute.',
    'low-disk': 'The disk was nearly full during this recording.',
    'engine-lost': 'The recording engine stopped during this meeting; part of the audio may be missing.',
    'mic-failed': 'The microphone track could not be written to disk for part of this meeting.',
    'system-failed': 'The computer\'s sound could not be written to disk for part of this meeting.',
    'import-damaged': 'The imported file is damaged in places. The sound there may be missing.',
    'late-start': 'The beginning of this meeting was not recorded: the recording started part-way in.',
    'system-moved': 'The loudspeaker or headset was changed in Windows during this meeting. nottee followed the change; a moment around it may be missing.',
    'system-quiet': 'The computer\'s sound went quiet for a long stretch of this meeting. If people were talking then, the loudspeaker or headset may have been changed during the call.',
    'mic-unjoined':'Parts of the microphone recording could not be joined. They are kept in the meeting\'s audio folder.',
    'system-unjoined': 'Parts of the recording of the computer\'s sound could not be joined. They are kept in the meeting\'s audio folder.',
  };
  for (const code of (view.audio && view.audio.warnings) || []) {
    if (warningText[code]) notes.append(el('p', { class: 'banner warn', text: warningText[code] }));
  }
  for (const note of (view.v2 && view.v2.notes) || []) notes.append(el('p', { class: 'banner warn', text: note }));
  if (view.audio && view.audio.deletedAt) notes.append(el('p', { class: 'banner', text: `The audio of this meeting was deleted on ${new Date(view.audio.deletedAt).toLocaleDateString()} (${view.audio.deletedBy || 'retention setting'}). The transcript is kept.` }));
  if (notes.childElementCount) below.push(notes);
  if (hasAudio) below.push(el('div', { class: 'wave-now', id: 'wave-now', 'aria-live': 'off' }));
  if (hasAudio && split.isOpen(id)) below.push(split.draw());
  if (hasAudio && mute.isOpen(id)) below.push(mute.draw());
  if (view.clusters.length || lines.some((l) => l.mine)) below.push(speakerPanel(view));
  if (lines.length) below.push(analysisPanel(view));
  // The highlighted lines; filled by fillHighlights(), and hidden while there are none.
  if (view.whisper) below.push(el('section', { class: 'hlpanel', id: 'hl-panel', 'aria-label': 'Highlights', hidden: true }));
  if (view.whisper) below.push(ctx.minutesSection(id, view, view.title));
  below.push(detailsPanel(view, seconds));
  if (hasAudio) below.push(keyHelp());

  reader.hasAudio = hasAudio;
  return meet.frame({
    top, below, text: textPanel(view), wide: editing,
    wave: hasAudio && !editing ? { get: () => tracksHigh, set: setTracks } : null,
  });
}

/* ----- the three texts ----- */

function textPanel(view) {
  reader.shownTab = meet.tabOf(view.texts, reader.tab);
  return meet.textPanel({ texts: view.texts, tab: reader.shownTab, pick: pickText, above: reader.shownTab === 'captions' ? null : versionPicker(view), body: () => textBody(view, reader.shownTab) });
}

// Which model's text is shown, when more than one wrote a text of this meeting.
const versionName = (v) => `Whisper ${v.model}, ${v.task === 'translate' ? 'in English' : 'as spoken'}`;
function versionPicker(view) {
  if (!view.versions || view.versions.length < 2) return '';
  const ready = Boolean(view.v2 && ['done', 'error'].includes(view.v2.state));
  const list = [...view.versions].sort((a, b) => (versionName(a) < versionName(b) ? -1 : 1));
  const field = el('select', { class: 'btn small', id: 'which-version', disabled: !ready }, list.map((v) => el('option', { value: v.key, selected: Boolean(v.shown), text: `${versionName(v)} (${ctx.plural(v.lines, 'line')})` })));
  const shown = list.find((v) => v.shown).key;
  field.addEventListener('change', async () => {
    if (typingLine() && !window.confirm('The text you are typing is not saved. Leave it?')) { field.value = shown; return; }
    field.disabled = true;
    try {
      await ctx.api(`/api/v2/meetings/${view.id}/version`, { method: 'POST', body: { key: field.value } });
      reader.editing = null;
      if (reader.reviewing) stopReview();
      await renderReader(view.id, null, true);
      const again = document.getElementById('which-version');
      if (again) again.focus({ preventScroll: true });
    } catch (err) {
      field.value = shown;
      field.disabled = false;
      ctx.toast(err.message);
    }
  });
  return el('div', { class: 'which-version', title: 'Each text has its own speakers, names and checks. The text you choose is the one that is searched, exported and shared.' },
    el('label', { for: 'which-version', text: 'Text by' }), field);
}

// The lines of a text, for "Find in this meeting".
function textLines(tab) {
  const { view } = reader;
  if (!view) return [];
  if (tab === 'final') return view.lines.map((l) => ({ id: `l${l.seq}`, start: l.start, text: l.text }));
  if (tab === 'transcribed') {
    return reader.showOriginal && view.original.length
      ? view.original.map((l) => ({ id: `o${l.track}${l.start}`, start: l.start, text: l.text }))
      : view.lines.map((l) => ({ id: `t${l.seq}`, start: l.start, text: l.whisperText }));
  }
  return (view.captionLines || []).length ? view.captionLines.map((c) => ({ id: `c${c.seq}`, start: c.start, text: c.text })) : view.captions.map((c) => ({ text: c.text.trim() }));
}

// A line that was found, on a waveform that is zoomed in: turned to its place.
function showHit(start, node) {
  const line = node.id[0] === 'l' && reader.view.lines.find((l) => `l${l.seq}` === node.id);
  const t = line ? line.start : start;
  if (Number.isFinite(t) && windowSpan() < totalSeconds() && (t < reader.left || t > reader.left + windowSpan())) reader.left = t - windowSpan() / 3;
  drawWave();
}

// Another tab: only the text is drawn anew, so the recording plays on.
function pickText(tab) {
  if (typingLine() && tab !== 'final' && !window.confirm('The text you are typing is not saved. Leave it?')) return;
  if (reader.editing && ['text', 'move'].includes(reader.editing.kind)) reader.editing = null;
  if (reader.reviewing && tab !== 'final') stopReview();
  reader.tab = tab;
  drawText();
}

function drawText() {
  if (!reader.view) return;
  meet.setText(textPanel(reader.view));
  reader.current = -1;
  reader.aim = undefined;
  markCutLines();
  markPicked();
  markLoop();
  updateReviewBar();
  tick(true);
  const node = document.querySelector('.line.now');
  if (node) node.scrollIntoView({ block: 'center', behavior: 'auto' });
}

function textBody(view, tab) {
  const script = el('section', { class: 'script', 'aria-label': tab === 'final' ? 'Transcript' : tab === 'transcribed' ? 'Transcribed text' : 'Captions' });
  const { hasAudio } = reader;
  const captionLines = view.captionLines || [];
  if (tab === 'captions') {
    if (captionLines.length) for (const caption of captionLines) script.append(captionRow(view, caption, hasAudio));
    else script.append(...liveCaptions(view));
    return script;
  }
  if (tab === 'transcribed') {
    const spoken = reader.showOriginal && view.original.length > 0;
    if (view.original.length) {
      script.append(el('p', { class: 'script-head' }, el('button', { class: 'linkish', type: 'button', text: spoken ? 'Show the English text' : 'Show the text as spoken', onclick: () => { reader.showOriginal = !reader.showOriginal; drawText(); } })));
    }
    const row = (key, line, who, text, color) => el('div', { class: 'line', id: key, 'data-start': String(line.start), 'data-end': String(line.end), style: { '--c': color } },
      hasAudio ? lineSide(key, line.start, line.end) : el('time', { text: stamp(line.start) }),
      el('div', {}, el('div', { class: 'who' }, el('span', { text: who })), el('p', { text })));
    if (spoken) for (const line of view.original) script.append(row(`o${line.track}${line.start}`, line, line.track === 'mic' ? view.selfName : 'Others', line.text, line.track === 'mic' ? colors.self() : '#888'));
    else for (const line of view.lines) script.append(row(`t${line.seq}`, line, line.group || line.speaker, line.whisperText, colorOf(view, line)));
    return script;
  }
  if (!view.lines.length) {
    script.append(el('p', { class: 'no-text', text: 'Nothing was said in this recording.' }));
    return script;
  }
  script.append(el('div', { class: 'review-head' },
    el('p', { class: 'review-sum', id: 'review-sum', text: reviewSummary(view.review) }),
    hasAudio && view.review && view.review.total > 0 && el('button', { class: 'btn small', id: 'review-start', type: 'button', title: 'Plays the next line that is not checked yet, in a loop, and moves on when you have judged it', text: 'Check line by line', onclick: () => (reader.reviewing ? stopReview() : startReview()) }),
    captionLines.length > 0 && el('button', { class: `btn small${reader.both ? ' on' : ''}`, type: 'button', 'aria-pressed': String(reader.both), title: 'Under each line, the caption Meet showed at that moment', text: 'With captions', onclick: () => { reader.both = !reader.both; drawText(); } })));
  // Captions that fall between two lines of the transcript get a row of their own.
  const loose = reader.both ? captionLines.filter((c) => c.line == null) : [];
  let next = 0;
  for (const line of view.lines) {
    while (next < loose.length && loose[next].start < line.start) { script.append(captionRow(view, loose[next], hasAudio)); next += 1; }
    script.append(lineRow(view, line, hasAudio));
  }
  for (; next < loose.length; next += 1) script.append(captionRow(view, loose[next], hasAudio));
  return script;
}

// Meet's captions while there is no transcript yet: the live view.
function liveCaptions(view) {
  const names = [...new Set(view.captions.map((c) => c.speaker))];
  return view.captions.map((caption) => el('div', { class: 'line', style: { '--c': colors.speaker(names.indexOf(caption.speaker)) } },
    el('time', { datetime: caption.at, text: ctx.clock(caption.at) }),
    el('div', {}, el('div', { class: 'who', text: caption.speaker }), el('p', { text: caption.text.trim() }))));
}

/* ----- analysis and details ----- */

// Counted from what is stored for this meeting; nothing is sent anywhere.
function analysisPanel(view) {
  const total = totalSeconds();
  const figures = [];
  const figure = (name, value, title) => figures.push(el('div', { title: title || null }, el('dt', { text: name }), el('dd', { text: value })));
  if (view.review && view.review.total) figure('Checked by ear', `${view.review.checked} of ${view.review.total} lines`, reviewSummary(view.review));
  const marks = (view.highlights || []).filter((h) => !h.cut);
  figure('Highlights', marks.length ? HIGHLIGHTS.map(([kind, label]) => [label, marks.filter((m) => m.kind === kind).length]).filter(([, n]) => n).map(([label, n]) => `${label} ${n}`).join(', ') : 'none');
  if (view.overlaps) {
    const both = view.overlaps.reduce((sum, o) => sum + (o.end - o.start), 0);
    const count = view.lines.filter((l) => l.twoVoices > 0).length;
    figure('Two voices at once', both ? `${lengthOf(both)}, in ${ctx.plural(count, 'line')}` : 'none', 'Among the others, not between them and you. Those lines are marked in the text and under the waveform. nottee marks them; it cannot separate the voices.');
  }
  const quiet = quietSpans(2, 0);
  if (quiet && total) {
    const silent = quiet.reduce((sum, s) => sum + (s.end - s.start), 0);
    figure('Silence', `${lengthOf(silent)} (${percent(silent / total)})`, 'Where both tracks stay quiet for 2 seconds or longer.');
  }
  const gone = (view.cuts || []).reduce((sum, c) => sum + (c.end - c.start), 0);
  if (gone) figure('Trimmed away', `${lengthOf(gone)}, in ${ctx.plural(view.cuts.length, 'cut')}`);
  const strip = total > 0 && reader.speakers.length > 1 && el('div', { class: 'airtime-bar', 'aria-hidden': 'true' },
    reader.speakers.flatMap((who) => who.spans.map((part) => el('button', {
      type: 'button', tabindex: '-1', title: `${who.name}, ${stamp(part.a)}`,
      style: { '--c': who.color, left: `${(part.a / total) * 100}%`, width: `${Math.max(0.15, ((part.b - part.a) / total) * 100)}%` },
      onclick: () => { seek(part.a, reader.playing); const line = view.lines.find((l) => l.start === part.a && l.speaker === who.name); if (line) jumpToLine(line.seq, true); },
    }))));
  return el('section', { class: 'analysis', 'aria-label': 'Analysis' }, el('h2', { text: 'Analysis' }), strip, el('dl', { class: 'figures' }, figures));
}

function detailsPanel(view, seconds) {
  const rows = [];
  const row = (name, value) => { if (value) rows.push(el('dt', { text: name }), el('dd', {}, value)); };
  const audio = view.audio || {};
  const devices = audio.devices || {};
  const w = view.whisper;
  const day = new Date(view.startedAt);
  row('Date', `${day.toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' })}, ${ctx.clock(view.startedAt, false)}${view.endedAt ? ` to ${ctx.clock(view.endedAt, false)}` : ''}`);
  if (seconds) row('Recording', `${duration(seconds)}${audio.format ? `, ${audio.format === 'opus' ? 'compressed (Opus)' : 'lossless (FLAC)'}` : ''}`);
  if (audio.clean) {
    row('Without echo', [`a copy of ${[audio.clean.mic && 'your track', audio.clean.system && 'the others'].filter(Boolean).join(' and ')}, made on ${new Date(audio.clean.at).toLocaleDateString()} `,
      el('button', { class: 'linkish small', type: 'button', id: 'clean-remove', text: 'Delete the copy', title: 'Only the cleaned copy goes. The recording stays.', onclick: () => cleanAct(view.id, '/remove') })]);
  }
  if (audio.importedFrom) row('Imported from', audio.importedFrom);
  else if (audio.startedAt) row('Your track', audio.mic ? devices.mic || 'recorded' : 'not recorded');
  if (audio.startedAt && !audio.importedFrom) row('The others', audio.system ? devices.system || 'recorded' : 'not recorded');
  if (view.echo && view.echo.echo) row('Echo', `removed from your track${view.echo.droppedLines ? `, ${ctx.plural(view.echo.droppedLines, 'repeated line')} dropped` : ''}`);
  if (w) {
    row('Transcribed by', `Whisper ${w.model}, ${w.task === 'translate' ? 'written in English' : 'as spoken'}${w.device === 'cpu' ? ', on the processor' : ''}`);
    row('Language', w.detected ? `heard ${w.detected}` : '');
    // Names Whisper wrote almost like one on the owner's list, and how they are written now.
    const respelled = Object.entries(w.respelled || {});
    if (respelled.length) row('Names respelled', respelled.map(([from, to]) => `${from} to ${to}`).join(', '));
  }
  if (view.url) row('Meeting', view.url);
  return el('section', { class: 'details', 'aria-label': 'Details' }, el('h2', { text: 'Details' }), el('dl', { class: 'facts-list' }, rows));
}

function reviewSummary(review) {
  if (!review || !review.total) return '';
  if (!review.checked) return `No line checked by ear yet (${review.total} in all). Listen to a line, then say which text is closer: W for Whisper, M for Meet, E to type it yourself.`;
  return `Checked by ear: ${review.checked} of ${review.total} lines. Whisper closer: ${review.whisper}. Meet closer: ${review.captions}. Typed by you: ${review.edited}.`;
}

// A caption Meet showed, placed on the recording (about a second late).
function captionRow(view, caption, hasAudio) {
  return el('div', { class: 'line meet-row', id: `c${caption.seq}`, 'data-start': String(caption.start), 'data-end': String(caption.end), style: { '--c': caption.self ? colors.self() : '#888' } },
    hasAudio ? lineSide(`c${caption.seq}`, caption.start, caption.end) : el('time', { text: stamp(caption.start) }),
    el('div', {}, el('div', { class: 'who' }, el('span', { text: caption.speaker }), el('span', { class: 'tag', text: 'Meet caption' })), el('p', { text: caption.text })));
}

// Store the owner's verdict on one line and redraw just that line, so the
// audio keeps playing.
async function reviewLine(seq, choice, text) {
  const view = reader.view;
  if (!view) return;
  try {
    const answer = await ctx.api(`/api/v2/meetings/${view.id}/segments/${seq}/review`, { method: 'POST', body: { choice, text } });
    if (reader.view !== view) return;
    const index = view.lines.findIndex((l) => l.seq === seq);
    if (index >= 0 && answer.line) view.lines[index] = answer.line;
    view.review = answer.review;
    didDeed(answer.undo);
    if (reader.editing && reader.editing.kind === 'text' && reader.editing.seq === seq) reader.editing = null;
    redrawLine(seq);
    const sum = document.getElementById('review-sum');
    if (sum) sum.textContent = reviewSummary(view.review);
    updateReviewBar();
    afterTyping();
    // Checking line by line: a verdict moves on to the next line.
    if (reader.reviewing && choice !== 'none') reviewNext(seq);
  } catch (err) { ctx.toast(err.message); }
}

/* ----- checking line by line ----- */

// The owner checks the lines by ear to make training data. This mode takes
// the walking out of it: the next line that has no verdict plays in a loop,
// W, M or E judges it, and the line after it starts. X leaves a line for
// later, Esc ends the mode. Lines that are trimmed away are passed over.
function nextUnchecked(afterSeq) {
  const lines = (reader.view && reader.view.lines) || [];
  if (!lines.length) return null;
  let from = afterSeq == null ? lines.findIndex((l) => l.end > currentTime()) : lines.findIndex((l) => l.seq === afterSeq) + 1;
  if (from < 0) from = 0;
  for (let step = 0; step < lines.length; step += 1) {
    const line = lines[(from + step) % lines.length];
    if (line.review === null && !lineIsCut(line.start, line.end)) return line;
  }
  return null;
}

function reviewNext(afterSeq) {
  const line = nextUnchecked(afterSeq);
  if (!line) {
    reader.reviewing = false;
    stopPlayback();
    updateReviewBar();
    ctx.toast('Every line of this meeting is checked.');
    return;
  }
  reader.loop = null;
  playLoop(`l${line.seq}`, line.start, line.end);
  jumpToLine(line.seq);
  updateReviewBar();
}

function startReview() {
  if (!reader.view || !master()) return;
  reader.reviewing = true;
  reviewNext(null);
}

function stopReview() {
  reader.reviewing = false;
  stopPlayback();
  updateReviewBar();
}

function updateReviewBar() {
  const start = document.getElementById('review-start');
  if (start) start.textContent = reader.reviewing ? 'Stop checking' : 'Check line by line';
  const bar = document.getElementById('review-bar');
  if (!bar) return;
  bar.hidden = !reader.reviewing;
  if (!reader.reviewing || !reader.view) { bar.replaceChildren(); return; }
  const counts = reader.view.review || { checked: 0, total: 0 };
  bar.replaceChildren(
    el('strong', { text: 'Checking line by line. ' }),
    el('span', { text: `${counts.checked} of ${counts.total} lines checked. The line plays in a loop: W if Whisper is closer, M if Meet is closer, E to type it, X to leave it for later. ` }),
    el('button', { class: 'btn small', type: 'button', text: 'Stop (Esc)', onclick: stopReview }));
}

/* ----- highlights ----- */

// Mark a line as a highlight, a decision, an action item or a question, with
// a note; "none" takes the mark away. Only that line and the list are redrawn,
// so the audio keeps playing.
async function markLine(seq, kind, note = '') {
  const view = reader.view;
  if (!view) return;
  try {
    const answer = await ctx.api(`/api/v2/meetings/${view.id}/segments/${seq}/highlight`, { method: 'POST', body: { kind, note } });
    if (reader.view !== view) return;
    const index = view.lines.findIndex((l) => l.seq === seq);
    if (index >= 0 && answer.line) view.lines[index] = answer.line;
    view.highlights = answer.highlights || [];
    if (reader.editing && reader.editing.kind === 'note' && reader.editing.seq === seq) reader.editing = null;
    redrawLine(seq);
    fillHighlights();
    drawWave();
  } catch (err) { ctx.toast(err.message); }
}

function noteLine(seq) {
  const open = reader.editing && reader.editing.kind === 'note' && reader.editing.seq === seq;
  reader.editing = open ? null : { kind: 'note', seq };
  redrawLine(seq);
}

// Under a highlighted line: what kind it is, and its note.
function highlightRow(line) {
  const noting = reader.editing && reader.editing.kind === 'note' && reader.editing.seq === line.seq;
  const kind = el('select', { class: 'btn small', 'aria-label': 'Kind of highlight' },
    HIGHLIGHTS.map(([value, label]) => el('option', { value, text: label, selected: value === line.highlight.kind })));
  kind.addEventListener('change', () => markLine(line.seq, kind.value, line.highlight.note));
  const row = el('div', { class: 'hl-row', style: { '--hl': colors.mark(line.highlight.kind) } }, kind);
  if (noting) {
    const input = el('input', { class: 'hl-note-in', type: 'text', maxlength: '500', value: line.highlight.note, placeholder: 'Note', 'aria-label': 'Note for this highlight', 'data-typing': `note:${line.seq}`, autocomplete: 'off' });
    input.addEventListener('keydown', (event) => { if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); noteLine(line.seq); } });
    row.append(el('form', { class: 'inline-form', onsubmit: (event) => { event.preventDefault(); markLine(line.seq, line.highlight.kind, input.value); } },
      input,
      el('button', { class: 'btn small primary', type: 'submit', text: 'Save note' }),
      el('button', { class: 'btn small', type: 'button', text: 'Cancel', onclick: () => noteLine(line.seq) })));
  } else {
    if (line.highlight.note) row.append(el('span', { class: 'hl-note', text: line.highlight.note }));
    row.append(el('button', { class: 'linkish small', type: 'button', text: line.highlight.note ? 'change note' : 'add a note', onclick: () => noteLine(line.seq) }));
  }
  return row;
}

// The list of highlights above the transcript. A time plays from there.
function fillHighlights() {
  const box = document.getElementById('hl-panel');
  const view = reader.view;
  if (!box || !view) return;
  const list = view.highlights || [];
  box.hidden = !list.length;
  if (!list.length) { box.replaceChildren(); return; }
  box.replaceChildren(
    el('h2', { text: `Highlights (${list.length})` }),
    el('ul', { class: 'hl-list' }, list.map((mark) => el('li', { class: mark.cut ? 'cut' : '', style: { '--hl': colors.mark(mark.kind) } },
      master()
        ? el('button', { class: 'tstamp', type: 'button', title: 'Play from here', text: stamp(mark.start), onclick: () => { seek(mark.start, true); if (mark.seq != null) jumpToLine(mark.seq, true); } })
        : el('time', { text: stamp(mark.start) }),
      el('span', { class: 'tag hl-tag', text: hlLabel(mark.kind) }),
      el('span', { class: 'hl-text' }, mark.speaker && el('strong', { text: `${mark.speaker}: ` }), mark.text, mark.done && el('span', { class: 'tag', text: 'done' }), mark.cut && el('span', { class: 'tag', text: 'trimmed' })),
      mark.note && el('span', { class: 'hl-note', text: mark.note })))));
}

function redrawLine(seq) {
  const view = reader.view;
  const node = document.getElementById(`l${seq}`);
  const line = view && view.lines.find((l) => l.seq === seq);
  if (!node || !line) return;
  const wasNow = node.classList.contains('now');
  const fresh = lineRow(view, line, reader.hasAudio);
  if (wasNow) fresh.classList.add('now');
  if (node.classList.contains('aim')) fresh.classList.add('aim');
  node.replaceWith(fresh);
  find.painted();
  fresh.classList.toggle('cut', lineIsCut(line.start, line.end));
  markLoop();
  markPicked();
  const box = fresh.querySelector('textarea, .hl-note-in');
  if (box) box.focus();
}

function editLine(seq) {
  const previous = reader.editing && reader.editing.kind === 'text' ? reader.editing.seq : null;
  reader.editing = previous === seq ? null : { kind: 'text', seq };
  if (previous != null && previous !== seq) redrawLine(previous);
  redrawLine(seq);
  afterTyping();
}

const VERDICT = { whisper: 'checked: Whisper closer', captions: 'checked: Meet closer', edited: 'checked: typed by you' };

function reviewControls(view, line) {
  if (!view.whisper || line.review === undefined) return null;
  const button = (text, title, onclick) => el('button', { class: 'linkish small', type: 'button', title, text, onclick });
  if (line.review) {
    return el('div', { class: 'review done' },
      el('span', { class: 'tag ok', text: VERDICT[line.review.choice] || 'checked' }),
      button('change', 'Type the right text', () => editLine(line.seq)),
      button('undo', 'Mark this line as not checked', () => reviewLine(line.seq, 'none')));
  }
  return el('div', { class: 'review' },
    button('Whisper closer', 'The transcript line is what was said (W)', () => reviewLine(line.seq, 'whisper')),
    line.caption && button('Meet closer', 'Meet\'s caption is closer to what was said (M)', () => reviewLine(line.seq, 'captions')),
    button('edit', 'Type what was really said (E)', () => editLine(line.seq)));
}

function textForm(view, line) {
  const box = el('textarea', { rows: '3', 'aria-label': 'What was said', 'data-typing': `line:${line.seq}` });
  box.value = line.text;
  const save = () => reviewLine(line.seq, 'edited', box.value);
  box.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) { event.preventDefault(); save(); }
    if (event.key === 'Escape') { event.preventDefault(); editLine(line.seq); }
  });
  return el('div', { class: 'text-form' }, box,
    el('div', { class: 'inline-form' },
      el('button', { class: 'btn small primary', type: 'button', text: 'Save', title: 'Ctrl+Enter', onclick: save }),
      line.whisperText !== line.text && el('button', { class: 'btn small', type: 'button', text: 'Start from Whisper\'s text', onclick: () => { box.value = line.whisperText; box.focus(); } }),
      line.caption && el('button', { class: 'btn small', type: 'button', text: 'Start from Meet\'s text', onclick: () => { box.value = line.caption; box.focus(); } }),
      el('button', { class: 'btn small', type: 'button', text: 'Cancel', onclick: () => editLine(line.seq) })));
}

// A line that belongs to another speaker of the meeting, to a new one ('new') or to the owner ('self').
// `same`: it is right where it is, so nottee need not ask about it any more.
async function moveLine(seq, cluster, same = false) {
  const { id } = reader;
  try {
    await ctx.api(`/api/v2/meetings/${id}/segments/${seq}/move`, { method: 'POST', body: { cluster } });
    reader.editing = null;
    didDeed();
    await renderReader(id, null, true);
    if (reader.id === id && deedAt()) ctx.toast(same ? 'Noted: the speaker of this line is right.' : 'The line was moved.', { text: 'Undo', run: undoDeed });
  } catch (err) { ctx.toast(err.message); }
}

function lineRow(view, line, hasAudio) {
  const editing = reader.editing && reader.editing.kind === 'move' && reader.editing.seq === line.seq;
  const typing = reader.editing && reader.editing.kind === 'text' && reader.editing.seq === line.seq;
  const both = reader.both && (view.captionLines || []).length > 0;
  const who = el('div', { class: 'who' },
    el('span', { text: line.speaker }),
    line.labelSource === 'auto' && el('span', { class: 'tag', title: 'Recognised by voice. Confirm or correct it in the list of speakers.', text: `voice match ${percent(line.confidence)}` }),
    line.twoVoices > 0 && el('span', { class: 'tag two', title: `Two people talk at once for ${lengthOf(line.twoVoices)} of this line. The text may mix them or miss one of them, so this line is worth checking by ear.`, text: 'two voices' }),
    line.origin && el('span', { class: 'tag', title: line.origin === 'second' ? 'Whisper missed this at first. In the second pass it heard nearly the same words twice.' : 'You added this line in “Edit transcript”.', text: line.origin === 'second' ? 'second pass' : 'added' }),
    line.unsure && el('span', { class: 'tag two unsure', title: 'This line is short, and two people here sound nearly the same in it. Listen, then press “right” or “not them”.', text: 'speaker not sure' }),
    line.unsure && el('button', { class: 'linkish small answer', type: 'button', title: `${line.speaker} did say this`, text: 'right', onclick: () => moveLine(line.seq, line.cluster, true) }),
    el('button', { class: `linkish small${line.unsure ? ' answer' : ''}`, type: 'button', title: 'This line belongs to someone else', text: line.mine ? 'not me' : 'not them', onclick: () => { reader.editing = editing ? null : { kind: 'move', seq: line.seq }; renderReader(view.id, null, true); } }),
    // Shown only on a line that is trimmed away.
    hasAudio && el('button', { class: 'linkish small restore-line', type: 'button', title: 'Take this line out of the cuts. Nothing is saved until you press Save trim.', text: 'bring back', onclick: () => restoreSpan(line.start, line.end) }),
  );
  const body = el('div', {}, who, el('p', {}, ctx.highlight(line.text, ctx.state.query)));
  // What the other source said: Meet's caption, and Whisper's own text when
  // the line now reads differently.
  if (line.review && line.whisperText && line.whisperText !== line.text) body.append(el('p', { class: 'alt' }, el('span', { class: 'alt-src', text: 'Whisper ' }), line.whisperText));
  if (both && line.caption && line.caption !== line.text) body.append(el('p', { class: 'alt' }, el('span', { class: 'alt-src', text: 'Meet ' }), line.caption));
  if (line.highlight) body.append(highlightRow(line));
  if (typing) body.append(textForm(view, line));
  else { const controls = reviewControls(view, line); if (controls) body.append(controls); }
  if (editing) {
    const select = el('select', { class: 'btn', 'aria-label': 'Move this line to' },
      el('option', { value: '', text: 'Move this line to…' }),
      view.clusters.filter((c) => c.id !== line.cluster).map((c) => el('option', { value: String(c.id), text: c.name })),
      !line.mine && el('option', { value: 'self', text: `${view.selfName} (you)` }),
      el('option', { value: 'new', text: 'Someone not in the list (new speaker)' }));
    select.addEventListener('change', async () => {
      if (!select.value) return;
      await moveLine(line.seq, Number.isNaN(Number(select.value)) ? select.value : Number(select.value));
    });
    body.append(el('div', { class: 'inline-form' }, select, el('button', { class: 'btn', type: 'button', text: 'Cancel', onclick: () => { reader.editing = null; renderReader(view.id, null, true); } })));
  }
  return el('div', { class: `line${line.highlight ? ' marked' : ''}`, id: `l${line.seq}`, 'data-start': String(line.start), 'data-end': String(line.end), style: { '--c': colorOf(view, line), '--hl': line.highlight ? colors.mark(line.highlight.kind) : 'transparent' } },
    hasAudio ? lineSide(`l${line.seq}`, line.start, line.end, line) : el('time', { text: stamp(line.start) }),
    body);
}

// The left side of a line: its time (plays on from there) and a button that
// plays just this line, over and over, until it is pressed again. A line of
// the transcript also gets a button that selects it on the waveform and one
// that highlights it.
function lineSide(key, start, end, line) {
  const marked = Boolean(line && line.highlight);
  return el('div', { class: 'line-side' },
    el('button', { class: 'tstamp', type: 'button', title: 'Play on from here', text: stamp(start), onclick: () => seek(start, true) }),
    el('div', { class: 'line-tools' },
      el('button', { class: 'line-play', type: 'button', 'data-loop': key, 'aria-pressed': 'false', title: 'Play only this line, in a loop', 'aria-label': `Play only the line at ${stamp(start)}, in a loop`, text: '▶', onclick: () => playLoop(key, start, end) }),
      line && el('button', { class: 'line-play line-pick', type: 'button', title: 'Select this line on the waveform. Shift-click selects every line up to here, Ctrl-click adds or removes this line. Delete then trims what is selected.', 'aria-label': `Select the line at ${stamp(start)} on the waveform`, text: '▭', onclick: (event) => pickLine(line.seq, event) }),
      line && el('button', { class: `line-play line-star${marked ? ' on' : ''}`, type: 'button', 'aria-pressed': String(marked), title: marked ? 'Remove the highlight (H)' : 'Highlight this line (H)', 'aria-label': `${marked ? 'Remove the highlight from' : 'Highlight'} the line at ${stamp(start)}`, text: marked ? '★' : '☆', onclick: () => markLine(line.seq, marked ? 'none' : 'star') })));
}

function transcribeForm(view) {
  const options = view.whisperOptions || { language: 'auto', task: 'translate' };
  const language = el('select', { id: 're-language' }, LANGUAGES.map(([value, label]) => el('option', { value, text: label, selected: value === options.language })));
  const task = el('select', { id: 're-task' },
    el('option', { value: 'translate', text: 'Everything in English', selected: options.task === 'translate' }),
    el('option', { value: 'transcribe', text: 'As spoken, in the original languages', selected: options.task === 'transcribe' }));
  // Only a computer with more than one model has something to choose.
  const here = ((status && status.models && status.models.list) || []).filter((m) => m.there);
  const model = here.length > 1 && el('select', { id: 're-model' }, here.map((m) => el('option', { value: m.id, text: `Whisper ${m.id}`, selected: m.id === status.models.used })));
  // One text for each model and way of writing: the same again replaces it.
  const replaces = el('p', { class: 'hint', role: 'status' });
  const say = () => {
    const name = model ? model.value : status && status.models && status.models.used;
    const have = view.versions && view.versions.length ? view.versions : view.whisper ? [{ model: view.whisper.model, task: view.whisper.task }] : [];
    const same = have.find((v) => v.model === name && v.task === task.value);
    replaces.textContent = !have.length ? '' : same ? `This replaces the text by ${versionName(same)}.` : 'The text you have now is kept. You can change between them above the text.';
  };
  for (const one of [task, model]) if (one) one.addEventListener('change', say);
  say();
  return el('form', { class: 'panel', onsubmit: async (event) => {
    event.preventDefault();
    try {
      await ctx.api(`/api/v2/meetings/${view.id}/transcribe`, { method: 'POST', body: { language: language.value, task: task.value, model: model ? model.value : undefined } });
      reader.editing = null;
      ctx.toast('Transcribing again.');
      await renderReader(view.id, null, true);
    } catch (err) { ctx.toast(err.message); }
  } },
    el('h2', { text: 'Transcribe again' }),
    el('p', { class: 'hint', text: 'Runs Whisper on the recording once more. The speakers of the new text are worked out anew. Names you gave are kept where the same person speaks at the same time; look through the speakers afterwards. Lines you gave to a speaker stay theirs where the new text has a line in the same place; another model often has not.' }),
    replaces,
    el('div', { class: 'field' }, el('label', { for: 're-language', text: 'Language spoken' }), language),
    el('div', { class: 'field' }, el('label', { for: 're-task', text: 'Write the transcript' }), task),
    model && el('div', { class: 'field' }, el('label', { for: 're-model', text: 'Model, for this meeting' }), model),
    el('div', { class: 'formrow' }, el('button', { class: 'btn primary', type: 'submit', text: 'Transcribe again' }), el('button', { class: 'btn', type: 'button', text: 'Cancel', onclick: () => { reader.editing = null; renderReader(view.id, null, true); } })),
  );
}

/* ---------- waveform editor, trimming and playback ---------- */

// The waveform works like the one in an audio editor: a time ruler, zoom and
// an overview strip, a selection made by dragging, and cuts. A cut is only a
// pair of times; the recording itself is never changed. Cuts are edited here
// as a draft (with undo) and stored on the meeting by "Save trim".

const RULER = 20;       // height of the time ruler, CSS pixels
let tracksHigh = 108;   // height of the two tracks together; the page decides (setTracks())
const OVERVIEW = 26;    // height of the overview strip
const MIN_SPAN = 4;     // the closest zoom shows this many seconds

const clamp = (value, low, high) => Math.max(low, Math.min(high, value));
const round2 = (n) => Math.round(n * 100) / 100;
const fine = (seconds) => `${stamp(seconds)}.${Math.floor((Math.max(0, seconds) % 1) * 10)}`;
// A length of time; short ones to a tenth of a second.
const lengthOf = (seconds) => (seconds < 60 ? `${(Math.round(seconds * 10) / 10).toFixed(1)} s` : duration(seconds));
const copyCuts = (cuts) => cuts.map((c) => ({ start: c.start, end: c.end }));
const cutKey = (cut) => `${cut.start}:${cut.end}`;

// In time order, inside the recording, overlapping cuts joined (the hub does
// the same when it stores them).
function tidyCuts(list) {
  const total = totalSeconds();
  const spans = list
    .map((c) => ({ start: round2(clamp(Math.min(c.start, c.end), 0, total)), end: round2(clamp(Math.max(c.start, c.end), 0, total)) }))
    .filter((c) => c.end - c.start >= 0.05)
    .sort((a, b) => a.start - b.start);
  const out = [];
  for (const span of spans) {
    const last = out[out.length - 1];
    if (last && span.start <= last.end + 0.01) last.end = Math.max(last.end, span.end);
    else out.push(span);
  }
  return out;
}

const cutLength = (cuts) => cuts.reduce((sum, c) => sum + (c.end - c.start), 0);
const cutAt = (seconds) => reader.cuts.find((c) => seconds >= c.start && seconds < c.end - 0.02) || null;
const trimDirty = () => JSON.stringify(reader.cuts) !== reader.savedCuts;

// The same rule as the hub: a line is trimmed away when more than half of it
// lies inside cuts.
function lineIsCut(start, end) {
  if (!reader.cuts.length) return false;
  if (end - start < 0.02) return reader.cuts.some((c) => start >= c.start && start < c.end);
  let inside = 0;
  for (const c of reader.cuts) inside += Math.max(0, Math.min(c.end, end) - Math.max(c.start, start));
  return inside > (end - start) / 2;
}

function changeCuts(next) {
  remember(copyCuts(reader.cuts));
  reader.cuts = tidyCuts(next);
  afterCutsChanged();
}

function afterCutsChanged() {
  markCutLines();
  markPicked();
  tick(true); // redraws the waveform, the time and the trim bar
}

// Grey out the lines that the cuts remove, without rebuilding the page.
function markCutLines() {
  const view = reader.view;
  if (!view) return;
  let any = false;
  for (const line of view.lines) {
    const cut = lineIsCut(line.start, line.end);
    any = any || cut;
    const node = document.getElementById(`l${line.seq}`);
    if (node) node.classList.toggle('cut', cut);
  }
  for (const caption of view.captionLines || []) {
    const node = document.getElementById(`c${caption.seq}`);
    if (node) node.classList.toggle('cut', reader.shownTab === 'final' && lineIsCut(caption.start, caption.end));
  }
  const script = document.querySelector('.script');
  if (script) script.classList.toggle('hide-cut', Boolean(reader.hideCut));
  const toggle = document.getElementById('trim-hide');
  if (toggle) {
    toggle.hidden = !any;
    toggle.textContent = reader.hideCut ? 'Show the trimmed lines' : 'Hide the trimmed lines';
  }
}

/* ----- what is selected ----- */

// The selection is one stretch (`reader.sel`, made by dragging) or several
// (`reader.multi`: lines picked in the transcript, or everything one person
// said). Cut, Keep only and Restore work on all of it.
const validSel = () => (reader.sel && reader.sel.b - reader.sel.a >= 0.05 ? reader.sel : null);

function picked() {
  if (reader.multi && reader.multi.spans.length) return reader.multi.spans;
  const sel = validSel();
  return sel ? [sel] : [];
}

function clearSelection() {
  reader.sel = null;
  reader.multi = null;
  reader.playUntil = 0;
  endSelectionLoop();
}

// A loop of the selection ends when the selection is another one.
function endSelectionLoop() {
  const { loop } = reader;
  const sel = validSel();
  if (loop && loop.key === 'sel' && !(sel && sel.a === loop.of.a && sel.b === loop.of.b)) { reader.loop = null; markLoop(); }
}

// In time order, touching stretches joined.
function joinSpans(spans) {
  const out = [];
  for (const span of [...spans].sort((x, y) => x.a - y.a)) {
    const last = out[out.length - 1];
    if (last && span.a <= last.b + 0.01) last.b = Math.max(last.b, span.b);
    else out.push({ a: span.a, b: span.b });
  }
  return out;
}

// Mark the lines of the transcript that lie in the selection (the same rule
// as for cuts: more than half of the line), so that it is plain what Delete
// would trim.
function markPicked() {
  for (const node of document.querySelectorAll('.line.picked')) node.classList.remove('picked');
  for (const line of pickedLines()) {
    const node = document.getElementById(`l${line.seq}`);
    if (node) node.classList.add('picked');
  }
}

function pickedLines() {
  const spans = picked();
  if (!spans.length || !reader.view) return [];
  return reader.view.lines.filter((line) => {
    let inside = 0;
    for (const span of spans) inside += Math.max(0, Math.min(span.b, line.end) - Math.max(span.a, line.start));
    return inside > (line.end - line.start) / 2;
  });
}

// Select one stretch, given by its two ends.
function selectSpan(a, b) {
  reader.multi = null;
  reader.sel = { a: clamp(Math.min(a, b), 0, totalSeconds()), b: clamp(Math.max(a, b), 0, totalSeconds()) };
  reader.edge = { kind: 'sel', side: 'b' };
  reader.playUntil = 0;
  if (!reader.playing) seek(reader.sel.a, false);
  selectionChanged();
}

// Play the selection over and over, or pause that.
function loopSelection() {
  const sel = validSel();
  if (!sel) { ctx.toast(reader.multi ? 'Several parts are selected. Only one part can play in a loop.' : 'Drag over the waveform to select what to play in a loop.'); return; }
  playLoop('sel', sel.a, sel.b);
}

// The lines in the selection, each with its time and name.
async function copyPicked() {
  const lines = pickedLines();
  if (!lines.length) { ctx.toast('No line of the transcript lies in the selection.'); return; }
  try {
    await navigator.clipboard.writeText(lines.map((l) => `${stamp(l.start)} ${l.speaker}: ${l.text}`).join('\n'));
    ctx.toast(`Copied ${ctx.plural(lines.length, 'line')}`);
  } catch { ctx.toast('Copying is blocked in this browser.'); }
}

// The same mark on every line in the selection. A note that is there stays.
async function markPickedLines(kind) {
  const { view } = reader;
  const lines = pickedLines();
  if (lines.length > 10 && !window.confirm(kind === 'none' ? `Take the highlight away from ${lines.length} lines?` : `Mark ${lines.length} lines as “${hlLabel(kind)}”?`)) return;
  for (const line of lines) {
    if (reader.view !== view) return;
    if (kind !== 'none' || line.highlight) await markLine(line.seq, kind, line.highlight ? line.highlight.note : '');
  }
}

// After the selection changed by anything but a drag on the waveform.
function selectionChanged() {
  endSelectionLoop();
  markPicked();
  updateTrimBar();
  drawWave();
}

// Bring a moment into the part of the waveform that is shown.
function reveal(seconds) {
  const span = windowSpan();
  if (span >= totalSeconds() || (seconds >= reader.left && seconds <= reader.left + span)) return;
  setWindow(seconds - span * 0.2, span);
}

// A line picked in the transcript. A plain click selects that line, a click
// with Shift every line from the one picked before up to this one, a click
// with Ctrl adds the line to what is selected or takes it out again.
function pickLine(seq, event) {
  const view = reader.view;
  const lines = (view && view.lines) || [];
  const line = lines.find((l) => l.seq === seq);
  if (!line || !totalSeconds()) return;
  const own = { a: line.start, b: Math.max(line.end, line.start + 0.05) };
  if (event && event.shiftKey && reader.anchorLine != null && lines.some((l) => l.seq === reader.anchorLine)) {
    const from = lines.findIndex((l) => l.seq === reader.anchorLine);
    const to = lines.indexOf(line);
    const range = lines.slice(Math.min(from, to), Math.max(from, to) + 1);
    reader.multi = null;
    reader.sel = { a: Math.min(...range.map((l) => l.start)), b: Math.max(...range.map((l) => l.end)) };
  } else if (event && (event.ctrlKey || event.metaKey)) {
    const before = picked();
    const has = before.some((s) => Math.abs(s.a - own.a) < 0.01 && Math.abs(s.b - own.b) < 0.01);
    const spans = has ? before.filter((s) => !(Math.abs(s.a - own.a) < 0.01 && Math.abs(s.b - own.b) < 0.01)) : [...before, own];
    reader.sel = null;
    reader.multi = spans.length ? { spans: spans.map((s) => ({ a: s.a, b: s.b })).sort((x, y) => x.a - y.a), what: 'picked in the transcript' } : null;
    reader.anchorLine = seq;
  } else {
    reader.multi = null;
    reader.sel = own;
    reader.anchorLine = seq;
  }
  reader.playUntil = 0;
  reader.edge = reader.sel ? { kind: 'sel', side: 'b' } : null;
  // The playhead goes to the start of one stretch, so that Space plays it.
  if (reader.sel && !reader.playing) seek(reader.sel.a, false);
  if (reader.sel) reveal(reader.sel.a);
  selectionChanged();
}

function cutSelection() {
  const spans = picked();
  if (!spans.length) { ctx.toast('Drag over the waveform, or press the ▭ next to a line, to select what to cut.'); return; }
  clearSelection();
  changeCuts([...reader.cuts, ...spans.map((s) => ({ start: s.a, end: s.b }))]);
}

function keepOnlySelection() {
  const spans = joinSpans(picked());
  if (!spans.length) { ctx.toast('Drag over the part of the meeting you want to keep.'); return; }
  clearSelection();
  const next = [...reader.cuts];
  let at = 0;
  for (const span of spans) {
    if (span.a > at) next.push({ start: at, end: span.a });
    at = Math.max(at, span.b);
  }
  if (at < totalSeconds()) next.push({ start: at, end: totalSeconds() });
  changeCuts(next);
}

// The cuts without one stretch of time.
function cutsWithout(cuts, from, to) {
  const next = [];
  for (const c of cuts) {
    if (c.end <= from || c.start >= to) { next.push(c); continue; }
    if (c.start < from) next.push({ start: c.start, end: from });
    if (c.end > to) next.push({ start: to, end: c.end });
  }
  return next;
}

// Bring back whatever is cut inside the selection, or the cut under the playhead.
function restoreCut() {
  let spans = picked();
  if (!spans.length) {
    const cut = cutAt(currentTime());
    if (!cut) { ctx.toast('Click a cut (the hatched part) to choose what to bring back.'); return; }
    spans = [{ a: cut.start, b: cut.end }];
  }
  let next = reader.cuts;
  for (const span of spans) next = cutsWithout(next, span.a, span.b);
  changeCuts(next);
}

// Bring back one line that is trimmed away.
function restoreSpan(from, to) {
  changeCuts(cutsWithout(reader.cuts, from, to));
}

// Undo and redo go through the trim (kept here until it is saved) and through
// the names and lines (kept by the hub, server/undo.js) in the order in which
// they were done.
const timed = (cuts) => Object.assign(cuts, { at: Date.now() });
function remember(cuts) {
  reader.undo.push(timed(cuts));
  if (reader.undo.length > 200) reader.undo.shift();
  reader.redo = [];
  reader.redoDeeds = [];
}
const latest = (list) => (list.length ? list[list.length - 1].at : 0);
const deedAt = () => (reader.view && reader.view.undo ? reader.view.undo.at : 0);

async function undoLast() {
  if (deedAt() > latest(reader.undo)) { await undoDeed(); return; }
  if (!reader.undo.length) return;
  reader.redo.push(timed(copyCuts(reader.cuts)));
  reader.cuts = reader.undo.pop();
  afterCutsChanged();
}

async function redoLast() {
  if (latest(reader.redoDeeds) > latest(reader.redo)) {
    const deed = reader.redoDeeds.pop();
    const rest = [reader.redo, reader.redoDeeds];
    await deedAct(deed.path, deed.body, `Done again: ${deed.what}.`);
    [reader.redo, reader.redoDeeds] = rest;
    updateTrimBar();
    return;
  }
  if (!reader.redo.length) return;
  reader.undo.push(timed(copyCuts(reader.cuts)));
  reader.cuts = reader.redo.pop();
  afterCutsChanged();
}

async function undoDeed() {
  const { id } = reader;
  if (reader.undoing) return;
  reader.undoing = true;
  try {
    const done = await ctx.api(`/api/v2/meetings/${id}/undo`, { method: 'POST', body: {} });
    if (reader.id !== id) return;
    reader.redoDeeds.push({ ...done.redo, what: done.what, at: Date.now() });
    ctx.toast(`Undone: ${done.what}.`);
  } catch (err) { ctx.toast(err.message); } finally { reader.undoing = false; }
  if (reader.id === id) await renderReader(id, null, true);
}

// A change of a name or a line that is done again.
async function deedAct(path, body, message) {
  const { id } = reader;
  try {
    await ctx.api(`/api/v2/meetings/${id}/${path}`, { method: 'POST', body });
    ctx.toast(message);
  } catch (err) { ctx.toast(err.message); }
  if (reader.id === id) await renderReader(id, null, true);
}

// A new change of a name or a line: what was undone before cannot come back.
function didDeed(undo) {
  if (reader.view && undo !== undefined) reader.view.undo = undo;
  reader.redo = [];
  reader.redoDeeds = [];
  updateTrimBar();
}

function discardTrim() {
  if (!trimDirty()) return;
  remember(copyCuts(reader.cuts));
  reader.cuts = JSON.parse(reader.savedCuts || '[]');
  afterCutsChanged();
}

async function saveTrim() {
  const id = reader.id;
  if (!id || !trimDirty() || reader.savingTrim) return;
  reader.savingTrim = true;
  updateTrimBar();
  try {
    const answer = await ctx.api(`/api/v2/meetings/${id}/cuts`, { method: 'PUT', body: { cuts: reader.cuts } });
    if (reader.id === id) {
      reader.cuts = answer.cuts;
      reader.savedCuts = JSON.stringify(answer.cuts);
      reader.drafts.delete(id);
      ctx.toast(answer.cuts.length
        ? `Trim saved: ${lengthOf(answer.totalSeconds - answer.cutSeconds)} kept. The recording itself is unchanged.`
        : 'Trim removed: the whole recording is used again.');
    }
  } catch (err) {
    ctx.toast(err.message);
  } finally {
    reader.savingTrim = false;
    if (reader.id === id) afterCutsChanged();
  }
}

// Every stretch where both tracks stay quiet for at least `seconds`. `keep`
// seconds of the quiet are left on each side so that words are not clipped.
// Null when the recording has no waveform to search.
function quietSpans(seconds, keep) {
  const peaks = reader.peaks;
  const total = totalSeconds();
  if (!peaks || !total) return null;
  const perSecond = peaks.perSecond || 25;
  const tracks = ['mic', 'system'].map((t) => peaks[t]).filter((d) => d && d.length);
  if (!tracks.length) return null;
  // "Quiet" is relative to how loud each track gets: 4% of its loud level.
  const limits = tracks.map((data) => {
    const sorted = Array.from(data).sort((a, b) => a - b);
    return Math.max(2, Math.round(sorted[Math.floor(sorted.length * 0.95)] * 0.04));
  });
  const length = Math.max(...tracks.map((d) => d.length));
  const found = [];
  let from = -1;
  for (let i = 0; i <= length; i += 1) {
    const quiet = i < length && tracks.every((data, t) => (data[i] || 0) <= limits[t]);
    if (quiet && from < 0) from = i;
    if (!quiet && from >= 0) {
      const start = from / perSecond;
      const end = Math.min(total, i / perSecond);
      if (end - start >= seconds) found.push({ start: start === 0 ? 0 : start + keep, end: end >= total - 0.05 ? total : end - keep });
      from = -1;
    }
  }
  return found;
}

// The silences that "Skip silence" passes over while playing: 2 seconds or
// longer. Worked out once for a recording.
function quietForSkip() {
  if (!reader.quiet || reader.quiet.peaks !== reader.peaks) reader.quiet = { peaks: reader.peaks, spans: quietSpans(2, 0.4) || [] };
  return reader.quiet.spans;
}

// Mark every stretch where both tracks stay quiet for at least `seconds`.
function cutSilences(seconds) {
  const found = quietSpans(seconds, 0.5);
  if (!found) { ctx.toast('This recording has no waveform to search.'); return; }
  if (!found.length) { ctx.toast(`No silence of ${duration(seconds)} or longer was found.`); return; }
  const before = cutLength(reader.cuts);
  changeCuts([...reader.cuts, ...found]);
  ctx.toast(`${ctx.plural(found.length, 'silence')} marked, ${lengthOf(cutLength(reader.cuts) - before)} in all. Look them over, then press Save trim. Undo takes them back.`);
}

/* ----- the window on the recording (zoom and scroll) ----- */

const windowSpan = () => {
  const total = totalSeconds();
  return !reader.span || reader.span > total ? total : reader.span;
};

function setWindow(left, span) {
  const total = totalSeconds();
  const wide = clamp(span, Math.min(MIN_SPAN, total), total);
  reader.span = wide >= total ? 0 : wide;
  reader.left = clamp(left, 0, Math.max(0, total - wide));
  drawWave();
  updateTrimBar();
}

function zoomBy(factor, around) {
  const span = windowSpan();
  const total = totalSeconds();
  const now = currentTime();
  const centre = around != null ? around : (now >= reader.left && now <= reader.left + span ? now : reader.left + span / 2);
  const wide = clamp(span * factor, Math.min(MIN_SPAN, total), total);
  const share = span ? (centre - reader.left) / span : 0.5;
  setWindow(centre - share * wide, wide);
}

function zoomToSelection() {
  const spans = picked();
  if (!spans.length) return;
  const sel = { a: Math.min(...spans.map((s) => s.a)), b: Math.max(...spans.map((s) => s.b)) };
  const pad = (sel.b - sel.a) * 0.1;
  setWindow(sel.a - pad, sel.b - sel.a + pad * 2);
}

const timeAtX = (clientX) => {
  const box = reader.canvas.getBoundingClientRect();
  return clamp(reader.left + ((clientX - box.left) / box.width) * windowSpan(), 0, totalSeconds());
};

/* ----- building the panel ----- */

// Play, the time, what to hear and how fast: under the waveform and in the word editor.
function playControls(view) {
  const play = el('button', { class: 'btn primary', id: 'play', type: 'button', text: reader.playing ? 'Pause' : 'Play', onclick: () => togglePlay() });
  const hear = el('select', { class: 'btn', 'aria-label': 'Which track to hear' },
    el('option', { value: 'both', text: 'Hear both', selected: reader.hear === 'both' }),
    el('option', { value: 'mic', text: 'Hear only you', selected: reader.hear === 'mic', disabled: !view.audio.mic }),
    el('option', { value: 'system', text: 'Hear only the others', selected: reader.hear === 'system', disabled: !view.audio.system }));
  hear.addEventListener('change', () => { reader.hear = hear.value; applyHear(); });
  const which = view.audio.clean && el('select', { class: 'btn', id: 'which-sound', 'aria-label': 'Cleaned or original sound', title: 'The cleaned copy is for listening. The transcript is always made from the original, which is never changed.' },
    el('option', { value: 'clean', text: 'Without echo', selected: !reader.original }),
    el('option', { value: 'original', text: 'Original sound', selected: reader.original }));
  if (which) which.addEventListener('change', () => { reader.original = which.value === 'original'; renderReader(view.id, null, true); });
  const speed = el('select', { class: 'btn', id: 'speed', 'aria-label': 'Playback speed', title: 'Playback speed. J slower, L faster, K pause.' },
    RATES.map((rate) => el('option', { value: String(rate), text: `${rate}×${rate === 1 ? ' speed' : ''}`, selected: rate === reader.rate })));
  speed.addEventListener('change', () => setRate(Number(speed.value)));
  return [play, el('span', { class: 'wave-time', id: 'wave-time', text: `${stamp(currentTime())} / ${stamp(totalSeconds())}` }), hear, which, speed].filter(Boolean);
}

// "Edit transcript": at the selection, else at the playhead.
function editWords() {
  const spans = picked();
  editor.start(spans.length === 1 ? { a: spans[0].a, b: spans[0].b } : null);
}

function wavePanel(view, seconds) {
  const canvas = el('canvas', { class: 'wave', tabindex: '0', role: 'slider', 'aria-label': 'Recording. Click to move the playhead, drag to select, double-click to play from a point.', 'aria-valuemin': '0', 'aria-valuemax': String(Math.round(seconds)), 'aria-valuenow': '0' });
  const overview = el('canvas', { class: 'wave-over', 'aria-hidden': 'true', title: 'The whole meeting. Drag to move the part shown above.' });
  reader.canvas = canvas;
  reader.overview = overview;
  reader.overviewCache = null;
  wavePointer(canvas);
  overviewPointer(overview);

  const button = (id, text, title, onclick, cls = 'btn small') => el('button', { class: cls, id, type: 'button', title, text, onclick });
  const silence = el('select', { class: 'btn small', id: 'trim-silence', 'aria-label': 'Mark silences as cuts', title: 'Marks every stretch where both tracks stay quiet. Nothing is saved until you press Save trim.' },
    el('option', { value: '', text: 'Cut silences…' }),
    [3, 5, 10, 30, 60].map((s) => el('option', { value: String(s), text: `longer than ${duration(s)}` })));
  silence.addEventListener('change', () => { const s = Number(silence.value); silence.value = ''; if (s) cutSilences(s); });

  const tools = el('div', { class: 'trim-bar', role: 'toolbar', 'aria-label': 'Trim the recording' },
    el('span', { class: 'trim-group' },
      button('zoom-out', '−', 'Zoom out (minus key, or Ctrl + mouse wheel)', () => zoomBy(2)),
      button('zoom-in', '+', 'Zoom in (plus key, or Ctrl + mouse wheel)', () => zoomBy(0.5)),
      button('zoom-fit', 'Whole meeting', 'Show the whole meeting', () => setWindow(0, totalSeconds())),
      button('zoom-sel', 'Zoom to selection', 'Fill the view with the selection', zoomToSelection)),
    el('span', { class: 'trim-group' },
      button('trim-cut', 'Cut selection', 'Trim the selected part out of the meeting (Delete key)', cutSelection),
      button('trim-keep', 'Keep only selection', 'Trim away everything before and after the selection', keepOnlySelection),
      button('trim-restore', 'Restore', 'Bring back what is cut inside the selection. Click a cut to select it.', restoreCut),
      button('mute-sel', 'Mute…', 'The selected part is silent when it is played and exported; the time stays. What is muted comes back the same way.', mute.toggle),
      silence),
    el('span', { class: 'trim-group' },
      button('trim-undo', 'Undo', 'Undo (Ctrl+Z)', undoLast),
      button('trim-redo', 'Redo', 'Redo (Ctrl+Y)', redoLast)),
    view.whisper && el('span', { class: 'trim-group' },
      button('words-open', 'Edit transcript', 'Zooms in and shows every word under its sound, one track for each speaker: move words to whoever said them.', editWords)),
    el('span', { class: 'trim-group' }, exportMenu(),
      button('split-open', 'Split…', 'Make several meetings of this recording. With a selection: make the selected part a meeting of its own.', splitHere)),
    el('span', { class: 'trim-group trim-save' },
      button('trim-save', 'Save trim', 'Store the cuts with the meeting (Ctrl+S). The recording itself is not changed.', saveTrim, 'btn small primary'),
      button('trim-discard', 'Discard changes', 'Go back to the trim that is saved', discardTrim)),
  );

  // A button that stays pressed: `flip` changes the setting and answers its new state.
  const toggle = (id, text, title, on, flip) => {
    const node = el('button', { class: `btn small${on ? ' on' : ''}`, id, type: 'button', 'aria-pressed': String(on), title, text });
    node.addEventListener('click', () => { const now = flip(); node.classList.toggle('on', now); node.setAttribute('aria-pressed', String(now)); });
    return node;
  };

  // Two parts: the waveform with the play controls right under it, then the
  // tools to trim. When there is little room the tools are what scrolls out
  // of sight. In a narrow window, where the text scrolls under the
  // recording, the first part stays at the top.
  return [
    el('section', { class: 'wave-stick', 'aria-label': 'Recording' },
      el('div', { class: 'wave-box' },
        el('span', { class: 'wave-lane', style: { top: `${RULER + 2}px` }, text: view.selfName }),
        el('span', { class: 'wave-lane', id: 'lane-others', style: { top: `${RULER + tracksHigh / 2 + 2}px` }, text: 'Others' }),
        el('div', { id: 'lane-names' }, laneNames()),
        canvas),
      overview,
      el('div', { class: 'wave-controls' }, playControls(view),
        toggle('skip-silence', 'Skip silence', 'While playing, pass over every stretch where nobody speaks for 2 seconds or longer. Nothing is trimmed.', reader.skipSilence, () => { reader.skipSilence = !reader.skipSilence; return reader.skipSilence; }),
        toggle('snap', 'Snap', 'An edge you drag is drawn to where lines begin and end, to the edges of cuts and to the playhead (S). Hold Alt to drag freely.', reader.snap, () => { reader.snap = !reader.snap; return reader.snap; }),
        reader.speakers.length > 1 && toggle('lanes', 'Speaker lanes', 'Show when each person speaks, under the waveform', reader.lanes, () => { reader.lanes = !reader.lanes; redrawLanes(); return reader.lanes; }),
        el('p', { class: 'trim-status' },
          el('span', { id: 'trim-sel' }),
          el('span', { id: 'trim-sum' }),
          el('button', { class: 'linkish small', id: 'trim-hide', type: 'button', hidden: true, onclick: () => { reader.hideCut = !reader.hideCut; markCutLines(); } }))),
      el('div', { class: 'review-bar', id: 'review-bar', role: 'status', hidden: true }),
      el('div', { class: 'sp-chips', id: 'sp-chips', role: 'group', 'aria-label': 'Speakers: hear one alone, skip one, or select what one said' }, speakerChips()),
    ),
    el('div', { class: 'wavepanel' }, tools),
  ];
}

/* ----- export as an audio file ----- */

// What is left between two times when the cuts are taken out.
function spansWithout(cuts, from, to) {
  const kept = [];
  let at = from;
  for (const c of cuts) {
    if (c.end <= at || c.start >= to) continue;
    if (c.start > at) kept.push({ start: at, end: c.start });
    at = Math.max(at, c.end);
  }
  if (at < to) kept.push({ start: at, end: to });
  // An edge that lies on a cut leaves a sliver of a few milliseconds.
  return kept.filter((s) => s.end - s.start >= 0.05);
}

// What would be exported: the selection, or the whole meeting, without what
// is cut. A selection that lies inside a cut is taken as it is.
function exportSpans(what) {
  const without = (from, to) => spansWithout(reader.cuts, from, to);
  if (what === 'meeting') return without(0, totalSeconds());
  const spans = joinSpans(picked());
  const kept = spans.flatMap((s) => without(s.a, s.b));
  return kept.length ? kept : spans.map((s) => ({ start: s.a, end: s.b }));
}

// Make the file and hand it to the browser. Without `spans` it is the open
// meeting or its selection, with the tracks chosen next to Play.
async function exportAudio({ id = reader.id, what, kind, spans = exportSpans(what), track = reader.hear }) {
  if (!spans.length) { ctx.toast(what === 'selection' ? 'Select a part of the waveform first.' : 'Everything is cut: there is nothing to export.'); return; }
  showWork('export', { text: 'Making the audio file', moving: true });
  try {
    const made = await ctx.api(`/api/v2/meetings/${id}/clip`, { method: 'POST', body: { what, spans, track, format: kind, clean: !(id === reader.id && reader.original) } });
    const link = el('a', { href: made.url, download: made.name });
    document.body.append(link);
    link.click();
    link.remove();
    ctx.toast(`Exported ${lengthOf(made.seconds)}${track === 'both' ? '' : track === 'mic' ? ', only your track' : ', only the others'} (${made.bytes < 1e6 ? `${Math.max(1, Math.round(made.bytes / 1000))} kB` : megabytes(made.bytes)}).`);
  } catch (err) {
    ctx.toast(err.message);
  } finally {
    endWork('export');
  }
}

// The audio of a meeting in the list, without its saved cuts.
export async function exportMeeting(id, kind) {
  try {
    const { audio, cuts } = await ctx.api(`/api/v2/meetings/${id}`);
    const total = audio && (audio.mic || audio.system) && audio.durationMs ? audio.durationMs / 1000 : 0;
    if (!total) { ctx.toast('The audio of this meeting is no longer there.'); return; }
    await exportAudio({ id, what: 'meeting', kind, spans: spansWithout(cuts || [], 0, total), track: 'both' });
  } catch (err) { ctx.toast(err.message); }
}

// Open a meeting with the choices for transcribing it again.
export function askTranscribe(id) {
  reader.wanted = id;
  if (reader.id === id && meet.shown()) renderReader(id);
  else window.location.hash = `#/m/${id}`;
}

function exportMenu() {
  const menu = el('select', { class: 'btn small', id: 'export-audio', 'aria-label': 'Export audio as a file', title: 'Saves a new audio file with what you hear: the tracks chosen next to Play, without the cuts. The recording is not changed.' },
    el('option', { value: '', text: 'Export audio…' }),
    el('option', { value: 'meeting mp3', text: 'Meeting without the cuts (MP3)' }),
    el('option', { value: 'meeting flac', text: 'Meeting without the cuts (FLAC, lossless)' }),
    el('option', { value: 'selection mp3', text: 'Selection (MP3)', disabled: true }),
    el('option', { value: 'selection flac', text: 'Selection (FLAC, lossless)', disabled: true }));
  menu.addEventListener('change', async () => {
    const [what, kind] = menu.value.split(' ');
    menu.value = '';
    if (!what) return;
    menu.disabled = true;
    await exportAudio({ what, kind });
    menu.disabled = false;
  });
  return menu;
}

// The keys and mouse moves of the reader, folded away until asked for.
function keyHelp() {
  const rows = [
    ['Play', [
      ['Space', 'play and pause'],
      ['Shift + Space', 'play the selection in a loop'],
      ['J / L', 'slower / faster, from 0.5× to 2×'],
      ['K', 'pause; pressed again, back to normal speed'],
      ['← / →', 'move 5 seconds; with Shift 1 second'],
      ['↑ / ↓', 'the line before / after'],
      ['▶ next to a line', 'play only that line, in a loop'],
      ['Double-click', 'play from that point of the waveform'],
    ]],
    ['Select and trim', [
      ['Drag', 'select a stretch of the waveform'],
      ['Shift + Home / End', 'select from the start to the playhead / from the playhead to the end'],
      ['Ctrl+A', 'select everything, with the keyboard on the waveform'],
      ['Ctrl+C', 'copy the lines in the selection, with time and name'],
      ['I / O', 'start / end of the selection at the playhead'],
      [', / .', 'move the edge touched last by 0.1 second; with Shift 1 second'],
      ['▭ next to a line', 'select that line; Shift-click a range, Ctrl-click several'],
      ['Delete', 'trim what is selected'],
      ['S', 'snapping on and off; hold Alt while dragging to drag freely'],
      ['Ctrl+F', 'find words in this meeting'],
      ['Ctrl+Z / Ctrl+Y', 'undo / redo a trim, a name or a corrected line'],
      ['Ctrl+S', 'save the trim'],
      ['Esc', 'clear the selection'],
      ['Right click', 'everything that can be done with the place under the pointer'],
    ]],
    ['Zoom', [
      ['+ / −', 'zoom in / out'],
      ['Ctrl + wheel', 'zoom around the pointer'],
      ['Shift + wheel', 'scroll along the recording'],
    ]],
    ['Lines', [
      ['H', 'highlight the line with the bar at its left edge, or take the highlight away'],
      ['N', 'name the speaker of the line being played'],
      ['W / M / E', 'check that line: Whisper closer, Meet closer, type it yourself'],
      ['X', 'while checking line by line: leave this line for later'],
    ]],
  ];
  return el('details', { class: 'keys' },
    el('summary', { text: 'Keyboard and mouse' }),
    el('div', { class: 'keys-grid' }, rows.map(([title, keys]) => el('div', {},
      el('h3', { text: title }),
      el('dl', {}, keys.flatMap(([key, what]) => [el('dt', { text: key }), el('dd', { text: what })]))))),
    el('p', { class: 'hint', text: 'The line with the bar at its left edge is the one being played, or, for the first moment of a new line, the one just heard.' }));
}

/* ----- speakers: lanes, hearing one alone, skipping one ----- */

// Everyone who speaks in this meeting: the owner, then the others in the
// order they first speak, each with the stretches where they speak. Two speaker groups that carry the same
// person's name are one speaker here.
function speakersOf(view) {
  const found = new Map();
  for (const line of [...(view.lines || [])].sort((x, y) => x.start - y.start)) {
    const key = line.speakerKey || (line.track === 'mic' ? 'self' : `c:${line.cluster}`);
    let who = found.get(key);
    if (!who) {
      who = { key, name: line.speaker, color: colorOf(view, line), seconds: 0, spans: [], sounds: [] };
      found.set(key, who);
    }
    who.seconds += line.end - line.start;
    who.sounds.push({ a: line.start, b: line.end, track: line.track });
    const last = who.spans[who.spans.length - 1];
    if (last && line.start <= last.b + 0.3) last.b = Math.max(last.b, line.end);
    else who.spans.push({ a: line.start, b: line.end });
  }
  // The owner first, like the two tracks above the lanes.
  return [...found.values()].sort((x, y) => (y.key === 'self') - (x.key === 'self'));
}

// The lanes under the waveform: one thin row per speaker, when there is more
// than one speaker and the lanes are switched on.
function laneRows() {
  return reader.lanes && reader.speakers.length > 1 ? reader.speakers : [];
}
// Higher tracks give higher lanes; many speakers give thin ones.
const laneHeight = () => (laneRows().length > 8 ? 9 : tracksHigh >= 170 ? 18 : 14);
const lanesHeight = () => (laneRows().length ? laneRows().length * laneHeight() + 5 : 0);
const laneTop = (index) => RULER + tracksHigh + 4 + index * laneHeight();
const dimmed = (who) => (reader.solo ? reader.solo !== who.key : reader.skipped.has(who.key));

// The names at the left of the lanes. Left out when the rows are too thin to read.
function laneNames() {
  if (laneHeight() < 12) return [];
  return laneRows().map((who, index) => el('span', { class: 'lane-name', style: { top: `${laneTop(index)}px`, 'line-height': `${laneHeight()}px`, '--c': who.color }, text: who.name }));
}

// One chip per speaker: the name is a button that plays this person alone,
// "skip" passes over what they say, "select" selects everything they said.
function speakerChips() {
  if (reader.speakers.length < 2) return [];
  return reader.speakers.map((who) => {
    const alone = reader.solo === who.key;
    const skip = reader.skipped.has(who.key);
    return el('span', { class: `chip${alone ? ' alone' : ''}${skip ? ' skipped' : ''}`, 'data-key': who.key, style: { '--c': who.color } },
      el('button', { class: 'chip-name', type: 'button', 'aria-pressed': String(alone), title: alone ? 'Hear everyone again' : `Hear only ${who.name}: playback jumps over everything else`, onclick: () => soloSpeaker(who.key) },
        el('span', { class: 'swatch' }), el('span', { text: who.name }), el('span', { class: 'chip-time', text: duration(who.seconds) })),
      el('button', { class: 'chip-act', type: 'button', 'aria-pressed': String(skip), title: skip ? `Play what ${who.name} says again` : `Skip what ${who.name} says while playing`, text: skip ? 'skipped' : 'skip', onclick: () => skipSpeaker(who.key) }),
      el('button', { class: 'chip-act', type: 'button', title: `Select everything ${who.name} said, to trim it or to keep only it. People who talk at the same time are selected with it.`, text: 'select', onclick: () => selectSpeaker(who.key) }));
  });
}

function redrawLanes() {
  const chips = document.getElementById('sp-chips');
  if (chips) chips.replaceChildren(...speakerChips());
  const names = document.getElementById('lane-names');
  if (names) names.replaceChildren(...laneNames());
  applyHear();
  drawWave();
}

// The height the page gives the two tracks. The names at the left and the
// lanes follow it.
function setTracks(high) {
  if (high !== tracksHigh) {
    tracksHigh = high;
    const others = document.getElementById('lane-others');
    if (others) others.style.top = `${RULER + tracksHigh / 2 + 2}px`;
    const names = document.getElementById('lane-names');
    if (names) names.replaceChildren(...laneNames());
  }
  drawWave();
}

function soloSpeaker(key) {
  reader.solo = reader.solo === key ? null : key;
  reader.skipped.clear();
  redrawLanes();
}

function skipSpeaker(key) {
  if (reader.skipped.has(key)) reader.skipped.delete(key);
  else reader.skipped.add(key);
  reader.solo = null;
  redrawLanes();
}

function selectSpeaker(key) {
  const who = reader.speakers.find((s) => s.key === key);
  if (!who) return;
  reader.sel = null;
  reader.playUntil = 0;
  reader.edge = null;
  reader.multi = { spans: who.spans.map((s) => ({ a: s.a, b: s.b })), what: `everything ${who.name} said` };
  selectionChanged();
}

// Where playback jumps to from `now`, or null to play on. It jumps to the
// next line of the person heard alone, over the lines of a skipped person
// while nobody else speaks, and over a silence when "Skip silence" is on.
function skipTarget(now) {
  // "Edit transcript" has a choice of its own, by its tracks.
  if (editor.isOpen(reader.id)) {
    const to = editor.skipTo(reader.id, now);
    if (to != null || editor.soloTrack(reader.id, now)) return to;
  }
  const total = totalSeconds();
  const speakers = reader.speakers;
  if (reader.solo && !editor.isOpen(reader.id)) {
    const who = speakers.find((s) => s.key === reader.solo);
    if (who) {
      if (who.spans.some((s) => now >= s.a - 0.2 && now < s.b + 0.25)) return null;
      const next = who.spans.find((s) => s.a - 0.2 > now);
      return next ? Math.max(0, next.a - 0.15) : total;
    }
  }
  if (reader.skipped.size && !editor.isOpen(reader.id)) {
    const inside = (who) => who.spans.find((s) => now >= s.a && now < s.b - 0.05);
    const skippedNow = speakers.filter((s) => reader.skipped.has(s.key)).map(inside).filter(Boolean);
    const others = speakers.filter((s) => !reader.skipped.has(s.key));
    if (skippedNow.length && !others.some(inside)) {
      let to = Math.max(...skippedNow.map((s) => s.b));
      for (const who of others) for (const s of who.spans) if (s.a > now && s.a < to) to = s.a;
      if (to > now + 0.25) return to;
    }
  }
  if (reader.skipSilence) {
    const quiet = quietForSkip().find((s) => now >= s.start && now < s.end - 0.3);
    if (quiet) return quiet.end;
  }
  return null;
}

/* ----- snapping and nudging ----- */

// The time an edge that is being dragged lands on: a place nearby that edges
// are drawn to (where a line begins or ends, an edge of a cut or of the
// selection, the playhead, either end of the recording), or `t` itself.
// `skip` lists times that do not count: the edge's own old place.
function snapTime(t, skip = []) {
  reader.snapAt = null;
  if (!reader.snap || !reader.canvas) return t;
  const reach = (7 / Math.max(1, reader.canvas.getBoundingClientRect().width)) * windowSpan();
  let best = null;
  const offer = (at) => {
    if (skip.some((s) => Math.abs(s - at) < 0.005)) return;
    if (Math.abs(at - t) <= reach && (best == null || Math.abs(at - t) < Math.abs(best - t))) best = at;
  };
  offer(0);
  offer(totalSeconds());
  if (!reader.playing) offer(currentTime());
  for (const line of (reader.view && reader.view.lines) || []) { offer(line.start); offer(line.end); }
  for (const cut of reader.cuts) { offer(cut.start); offer(cut.end); }
  const sel = validSel();
  if (sel) { offer(sel.a); offer(sel.b); }
  if (best == null) return t;
  reader.snapAt = best;
  return best;
}

// Move the edge that was touched last by a small step: an edge of the
// selection, or an edge of a cut (which can be undone like any trim change).
function nudge(seconds) {
  const edge = reader.edge;
  const total = totalSeconds();
  if (!edge || !total) { ctx.toast('Drag an edge of the selection or of a cut first; then , and . move it.'); return; }
  if (edge.kind === 'cut') {
    const index = reader.cuts.findIndex((c) => Math.abs(c[edge.side] - edge.at) < 0.006);
    if (index < 0) { reader.edge = null; return; }
    const cut = reader.cuts[index];
    const before = reader.cuts[index - 1];
    const after = reader.cuts[index + 1];
    const at = edge.side === 'start'
      ? round2(clamp(cut.start + seconds, before ? before.end + 0.05 : 0, cut.end - 0.1))
      : round2(clamp(cut.end + seconds, cut.start + 0.1, after ? after.start - 0.05 : total));
    const next = copyCuts(reader.cuts);
    next[index][edge.side] = at;
    reader.edge = { kind: 'cut', side: edge.side, at };
    changeCuts(next);
    return;
  }
  const sel = validSel();
  if (!sel) { reader.edge = null; return; }
  reader.multi = null;
  reader.playUntil = 0;
  if (edge.side === 'a') reader.sel = { a: round2(clamp(sel.a + seconds, 0, sel.b - 0.1)), b: sel.b };
  else reader.sel = { a: sel.a, b: round2(clamp(sel.b + seconds, sel.a + 0.1, total)) };
  selectionChanged();
}

function updateTrimBar() {
  const spans = picked();
  const sel = spans.length ? spans : null;
  const dirty = trimDirty();
  const total = totalSeconds();
  const set = (id, disabled) => { const node = document.getElementById(id); if (node) node.disabled = disabled; };
  set('zoom-out', windowSpan() >= total);
  set('zoom-fit', windowSpan() >= total);
  set('zoom-in', windowSpan() <= Math.min(MIN_SPAN, total));
  set('zoom-sel', !sel);
  for (const option of document.querySelectorAll('#export-audio option[value^="selection"]')) option.disabled = !sel;
  set('trim-cut', !sel);
  set('mute-sel', spans.length !== 1);
  const muteButton = document.getElementById('mute-sel');
  if (muteButton) muteButton.textContent = spans.length === 1 && (reader.view.mutes || []).some((m) => m.end > spans[0].a + 0.01 && m.start < spans[0].b - 0.01) ? 'Bring sound back' : 'Mute…';
  mute.follow(spans);
  set('trim-keep', !sel);
  set('trim-restore', !(sel ? reader.cuts.some((c) => spans.some((s) => c.end > s.a && c.start < s.b)) : cutAt(currentTime())));
  set('trim-undo', !reader.undo.length && !deedAt());
  set('trim-redo', !reader.redo.length && !reader.redoDeeds.length);
  const undo = document.getElementById('trim-undo');
  if (undo) undo.title = `Undo ${deedAt() > latest(reader.undo) ? reader.view.undo.what : reader.undo.length ? 'the last trim change' : ''} (Ctrl+Z)`.replace('  ', ' ');
  set('trim-save', !dirty || Boolean(reader.savingTrim));
  set('trim-discard', !dirty);
  const selText = document.getElementById('trim-sel');
  if (selText) {
    const length = spans.reduce((sum, s) => sum + (s.b - s.a), 0);
    selText.textContent = !sel ? ''
      : reader.multi ? `Selected: ${ctx.plural(spans.length, 'part')}, ${lengthOf(length)} (${reader.multi.what}). Delete trims them. `
        : `Selection ${fine(spans[0].a)} to ${fine(spans[0].b)} (${lengthOf(length)}). `;
  }
  const sum = document.getElementById('trim-sum');
  if (sum) {
    const gone = cutLength(reader.cuts);
    const text = reader.cuts.length
      ? `Trimmed out: ${lengthOf(gone)} in ${ctx.plural(reader.cuts.length, 'cut')}. ${lengthOf(total - gone)} of ${lengthOf(total)} kept. `
      : (dirty ? 'No cuts: the whole recording is used. ' : '');
    sum.textContent = `${text}${dirty ? 'Not saved yet. ' : ''}`;
    sum.classList.toggle('unsaved', dirty);
  }
}

/* ----- mouse on the waveform ----- */

// What the pointer would grab at this position: an edge of the selection or
// an edge of a cut (to drag it), or nothing.
function edgeAt(clientX) {
  const box = reader.canvas.getBoundingClientRect();
  const span = windowSpan();
  const xOf = (t) => ((t - reader.left) / span) * box.width + box.left;
  const near = (t) => Math.abs(xOf(t) - clientX) <= 5;
  const sel = reader.sel;
  if (sel && sel.b - sel.a >= 0.05) {
    if (near(sel.a)) return { kind: 'sel', anchor: sel.b };
    if (near(sel.b)) return { kind: 'sel', anchor: sel.a };
  }
  for (let i = 0; i < reader.cuts.length; i += 1) {
    if (near(reader.cuts[i].end)) return { kind: 'cut', index: i, edge: 'end' };
    if (near(reader.cuts[i].start)) return { kind: 'cut', index: i, edge: 'start' };
  }
  return null;
}

// The speaker whose lane is at this height of the screen, or null.
function laneAt(clientY) {
  const rows = laneRows();
  if (!rows.length || !reader.canvas) return null;
  const y = clientY - reader.canvas.getBoundingClientRect().top;
  return rows[Math.floor((y - laneTop(0)) / laneHeight())] || null;
}

// The line said at time `t` by the speaker whose lane is at this height of
// the screen, or null when the pointer is not on a line in a lane.
function lineInLane(t, clientY) {
  const who = laneAt(clientY);
  if (!who) return null;
  return reader.view.lines.find((l) => (l.speakerKey || (l.track === 'mic' ? 'self' : `c:${l.cluster}`)) === who.key && t >= l.start && t <= l.end) || null;
}

function wavePointer(canvas) {
  canvas.addEventListener('pointerdown', (event) => {
    if (event.button !== 0 || !totalSeconds()) return;
    const t = timeAtX(event.clientX);
    const grabbed = edgeAt(event.clientX);
    reader.drag = grabbed
      ? { ...grabbed, x: event.clientX, y: event.clientY, moved: true, before: copyCuts(reader.cuts), own: grabbed.kind === 'cut' ? [reader.cuts[grabbed.index].start, reader.cuts[grabbed.index].end] : [reader.sel.a, reader.sel.b] }
      : { kind: 'new', x: event.clientX, y: event.clientY, anchor: t, moved: false, own: [] };
    canvas.setPointerCapture(event.pointerId);
    event.preventDefault();
    canvas.focus({ preventScroll: true });
  });
  canvas.addEventListener('pointermove', (event) => {
    const drag = reader.drag;
    if (!drag) {
      canvas.style.cursor = totalSeconds() && edgeAt(event.clientX) ? 'col-resize' : 'text';
      return;
    }
    // Dragging past either end of the view scrolls it.
    const box = canvas.getBoundingClientRect();
    const span = windowSpan();
    if (span < totalSeconds()) {
      if (event.clientX < box.left) reader.left = clamp(reader.left - span * 0.03, 0, totalSeconds() - span);
      if (event.clientX > box.right) reader.left = clamp(reader.left + span * 0.03, 0, totalSeconds() - span);
    }
    if (drag.kind === 'new' && !drag.moved && Math.abs(event.clientX - drag.x) < 4) return;
    // The start of a new selection snaps too, once it is clear that this is a drag.
    if (drag.kind === 'new' && !drag.moved && !event.altKey) drag.anchor = snapTime(drag.anchor);
    drag.moved = true;
    // The edge lands on a line's start or end, a cut's edge or the playhead
    // when one is near; Alt drags freely.
    const raw = timeAtX(event.clientX);
    const t = event.altKey ? raw : snapTime(raw, drag.kind === 'cut' ? drag.own : [drag.anchor, ...drag.own]);
    if (event.altKey) reader.snapAt = null;
    if (drag.kind === 'cut') {
      const cut = reader.cuts[drag.index];
      const before = reader.cuts[drag.index - 1];
      const after = reader.cuts[drag.index + 1];
      if (drag.edge === 'start') cut.start = round2(clamp(t, before ? before.end + 0.05 : 0, cut.end - 0.1));
      else cut.end = round2(clamp(t, cut.start + 0.1, after ? after.start - 0.05 : totalSeconds()));
      drag.changed = true;
      markCutLines();
    } else {
      reader.sel = { a: Math.min(drag.anchor, t), b: Math.max(drag.anchor, t) };
      reader.multi = null;
      reader.playUntil = 0;
    }
    updateTrimBar();
    drawWave();
  });
  const finish = (event) => {
    const drag = reader.drag;
    if (!drag) return;
    reader.drag = null;
    reader.snapAt = null;
    try { canvas.releasePointerCapture(event.pointerId); } catch { /* already released */ }
    if (drag.kind === 'cut') {
      // The edge that was dragged is the one the nudge keys move next.
      const cut = reader.cuts[drag.index];
      reader.edge = cut ? { kind: 'cut', side: drag.edge, at: cut[drag.edge] } : null;
      if (drag.changed) {
        remember(drag.before);
        reader.cuts = tidyCuts(reader.cuts);
      }
      afterCutsChanged();
    } else if (drag.kind === 'new' && !drag.moved) {
      // A plain click moves the playhead. On a cut it also selects the cut,
      // so that Restore is one click away. In a speaker's lane it selects
      // the line said there.
      const t = timeAtX(event.clientX);
      const said = lineInLane(t, event.clientY);
      const cut = said ? null : cutAt(t);
      reader.multi = null;
      reader.sel = said ? { a: said.start, b: Math.max(said.end, said.start + 0.05) } : cut ? { a: cut.start, b: cut.end } : null;
      reader.edge = reader.sel ? { kind: 'sel', side: 'b' } : null;
      if (said) reader.anchorLine = said.seq;
      reader.playUntil = 0;
      seek(said ? said.start : t, false);
      markPicked();
      updateTrimBar();
    } else {
      // A new or changed selection: the playhead goes to its start, so that
      // Space plays the selection.
      if (reader.sel && reader.sel.b - reader.sel.a < 0.05) reader.sel = null;
      // The side that was dragged is the one the nudge keys move next.
      reader.edge = reader.sel ? { kind: 'sel', side: Math.abs(reader.sel.a - drag.anchor) < 0.001 ? 'b' : 'a' } : null;
      endSelectionLoop();
      if (reader.sel && !reader.playing) seek(reader.sel.a, false);
      markPicked();
      updateTrimBar();
      drawWave();
    }
  };
  canvas.addEventListener('pointerup', finish);
  canvas.addEventListener('pointercancel', finish);
  canvas.addEventListener('dblclick', (event) => {
    if (!totalSeconds()) return;
    seek(timeAtX(event.clientX), true);
  });
  // Ctrl + wheel zooms around the pointer; Shift + wheel (or a sideways
  // wheel) scrolls. A plain wheel is left alone so the page still scrolls.
  canvas.addEventListener('wheel', (event) => {
    if (!totalSeconds()) return;
    if (event.ctrlKey || event.metaKey) {
      event.preventDefault();
      zoomBy(event.deltaY > 0 ? 1.25 : 0.8, timeAtX(event.clientX));
    } else if (event.shiftKey || Math.abs(event.deltaX) > Math.abs(event.deltaY)) {
      if (windowSpan() >= totalSeconds()) return;
      event.preventDefault();
      const delta = Math.abs(event.deltaX) > Math.abs(event.deltaY) ? event.deltaX : event.deltaY;
      setWindow(reader.left + Math.sign(delta) * windowSpan() * 0.1, windowSpan());
    }
  }, { passive: false });
}

function overviewPointer(canvas) {
  const go = (event) => {
    const total = totalSeconds();
    if (!total) return;
    const box = canvas.getBoundingClientRect();
    const t = clamp(((event.clientX - box.left) / box.width) * total, 0, total);
    const span = windowSpan();
    if (span >= total) seek(t, false);
    else setWindow(t - span / 2, span);
  };
  canvas.addEventListener('pointerdown', (event) => {
    if (event.button !== 0) return;
    reader.panning = true;
    canvas.setPointerCapture(event.pointerId);
    go(event);
  });
  canvas.addEventListener('pointermove', (event) => { if (reader.panning) go(event); });
  const stop = () => { reader.panning = false; };
  canvas.addEventListener('pointerup', stop);
  canvas.addEventListener('pointercancel', stop);
}

/* ----- playback ----- */

const totalSeconds = () => (reader.view && reader.view.audio && reader.view.audio.durationMs ? reader.view.audio.durationMs / 1000 : 0);
const masterTrack = () => (reader.audio.system ? 'system' : 'mic');
const master = () => reader.audio[masterTrack()];
const currentTime = () => (master() ? master().currentTime : 0);

// The track this person is on now; 'both' when they are on both.
function soundsAt(who, now) {
  const here = new Set(who.sounds.filter((s) => now >= s.a - 0.25 && now < s.b + 0.3).map((s) => s.track));
  return here.size === 2 ? 'both' : [...here][0] || who.sounds[0].track;
}

// Which track sounds: the one chosen, or, while one person is heard alone,
// the track that person is on.
function applyHear() {
  const editing = editor.isOpen(reader.id);
  const alone = !editing && reader.solo && reader.speakers.find((s) => s.key === reader.solo);
  const now = currentTime();
  const hear = (editing && editor.soloTrack(reader.id, now)) || (alone ? soundsAt(alone, now) : reader.hear);
  for (const [track, audio] of Object.entries(reader.audio)) {
    const quiet = (hear !== 'both' && hear !== track) || mute.isMuted(track, now);
    if (audio.muted !== quiet) audio.muted = quiet;
  }
}

function applyRate() {
  for (const audio of Object.values(reader.audio)) {
    audio.defaultPlaybackRate = reader.rate;
    audio.playbackRate = reader.rate;
  }
}

function setRate(rate) {
  reader.rate = RATES.includes(rate) ? rate : 1;
  try { window.localStorage.setItem('nottee.rate', String(reader.rate)); } catch { /* storage is off: the speed lasts until the page is closed */ }
  applyRate();
  const select = document.getElementById('speed');
  if (select) select.value = String(reader.rate);
}

// J and L: one step slower or faster.
function stepRate(by) {
  const index = RATES.indexOf(reader.rate);
  setRate(RATES[clamp((index < 0 ? RATES.indexOf(1) : index) + by, 0, RATES.length - 1)]);
}

// Playback skips the cuts. The exception is a cut you start playing inside
// of: that one is played to its end, so that you can hear what it removes.
function noteAudition(at) {
  const cut = cutAt(at);
  reader.audition = cut ? cutKey(cut) : '';
}

// Play one line over and over. Pressing the same button again pauses and
// resumes; moving the playhead anywhere else ends the loop.
function playLoop(key, start, end) {
  if (reader.loop && reader.loop.key === key) {
    togglePlay();
    return;
  }
  const total = totalSeconds();
  // A little room around a line; a selection is played exactly.
  const a = key === 'sel' ? start : Math.max(0, start - 0.15);
  const b = key === 'sel' ? end : Math.min(total, Math.max(end + 0.2, a + 0.4));
  // A loop of the selection keeps it on the waveform.
  if (key !== 'sel') reader.sel = null;
  reader.loop = { key, a, b, of: { a: start, b: end } };
  seek(a, true, true);
  markLoop();
}

// Show which line is looping, and whether it is playing.
function markLoop() {
  for (const button of document.querySelectorAll('.line-play[data-loop]')) {
    const on = Boolean(reader.loop && button.getAttribute('data-loop') === reader.loop.key);
    button.classList.toggle('on', on);
    button.setAttribute('aria-pressed', String(on));
    button.textContent = on && reader.playing ? '❚❚' : '▶';
    button.title = on ? (reader.playing ? 'Pause this loop (Space)' : 'Play this loop again (Space)') : 'Play only this line, in a loop';
  }
}

function seek(seconds, play, keepLoop = false) {
  reader.jumped = true; // tick() forgets the line "just heard"
  if (!keepLoop && reader.loop) { reader.loop = null; markLoop(); }
  const total = totalSeconds();
  const at = Math.max(0, Math.min(total ? total - 0.05 : seconds, seconds));
  for (const audio of Object.values(reader.audio)) {
    try { audio.currentTime = at; } catch { /* metadata not loaded yet */ }
  }
  noteAudition(at);
  if (play && !reader.playing) startPlayback();
  tick(true);
}

function startPlayback() {
  if (!master()) return;
  applyHear();
  applyRate();
  reader.playing = true;
  const at = currentTime();
  noteAudition(at);
  // With a selection, Space plays the selection and stops at its end.
  const sel = reader.sel;
  reader.playUntil = !reader.loop && !reader.multi && sel && sel.b - sel.a >= 0.05 && at >= sel.a - 0.05 && at < sel.b - 0.1 ? sel.b : 0;
  for (const audio of Object.values(reader.audio)) {
    if (Math.abs(audio.currentTime - at) > 0.05) audio.currentTime = at;
    audio.play().catch(() => {});
  }
  const button = document.getElementById('play');
  if (button) button.textContent = 'Pause';
  markLoop();
  cancelAnimationFrame(reader.raf);
  const loop = () => { tick(); if (reader.playing) reader.raf = requestAnimationFrame(loop); };
  reader.raf = requestAnimationFrame(loop);
}

function stopPlayback() {
  reader.playing = false;
  reader.playUntil = 0;
  for (const audio of Object.values(reader.audio)) audio.pause();
  cancelAnimationFrame(reader.raf);
  const button = document.getElementById('play');
  if (button) button.textContent = 'Play';
  markLoop();
}

function togglePlay() {
  if (reader.playing) stopPlayback();
  else startPlayback();
}

// Keep the two tracks together, skip the cuts, move the playhead, mark the
// line being said.
function tick(force) {
  let now = currentTime();
  const loop = reader.loop;
  if (reader.playing && loop && (now >= loop.b || now < loop.a - 0.5)) {
    // The end of the looped line: back to its start.
    for (const audio of Object.values(reader.audio)) audio.currentTime = loop.a;
    now = loop.a;
    noteAudition(now);
  } else if (reader.playing) {
    if (reader.playUntil && now >= reader.playUntil) {
      stopPlayback();
    } else {
      const cut = cutAt(now);
      if (!cut) reader.audition = '';
      else if (reader.audition !== cutKey(cut)) {
        if (cut.end >= totalSeconds() - 0.1) stopPlayback();
        else {
          for (const audio of Object.values(reader.audio)) audio.currentTime = cut.end;
          now = cut.end;
        }
      }
      // A person heard alone, a person skipped, a silence passed over. Not
      // inside a cut that is being listened to.
      const to = reader.playing && !cut ? skipTarget(now) : null;
      if (to != null) {
        if (to >= totalSeconds() - 0.1 || (reader.playUntil && to >= reader.playUntil)) stopPlayback();
        else {
          for (const audio of Object.values(reader.audio)) audio.currentTime = to;
          now = to;
        }
      }
    }
  }
  applyHear(); // a muted part begins or ends
  const other = masterTrack() === 'system' ? reader.audio.mic : null;
  if (other && reader.playing && Math.abs(other.currentTime - now) > 0.12) other.currentTime = now;
  const label = document.getElementById('wave-time');
  if (label) {
    const gone = cutLength(reader.cuts);
    label.textContent = `${stamp(now)} / ${stamp(totalSeconds())}${gone ? ` (${stamp(totalSeconds() - gone)} after trimming)` : ''}`;
  }
  drawWave(now);
  const lines = (reader.view && reader.view.lines) || [];
  let index = -1;
  for (let i = 0; i < lines.length; i += 1) {
    if (now >= lines[i].start - 0.05 && now <= lines[i].end + 0.25) { index = i; break; }
  }
  // The tab with Meet's captions marks the caption being said instead.
  const tab = reader.shownTab;
  const captions = (reader.view && reader.view.captionLines) || [];
  let spoken = -1;
  for (let i = 0; i < captions.length; i += 1) {
    if (now >= captions[i].start - 0.05 && now <= captions[i].end + 0.25) { spoken = i; break; }
  }
  // The line heard last is the one the playhead left by playing on. A jump
  // of the playhead, or a loop, forgets it. checkTarget() uses it.
  if (reader.jumped) reader.heard = null;
  else if (index !== reader.line && lines[reader.line]) reader.heard = reader.playing && !reader.loop ? lines[reader.line].seq : null;
  reader.jumped = false;
  const mark = `${index}:${spoken}`;
  if (mark !== reader.current || force) {
    for (const node of document.querySelectorAll('.line.now')) node.classList.remove('now');
    reader.current = mark;
    reader.line = index;
    const strip = document.getElementById('wave-now');
    if (strip) {
      const line = index >= 0 ? lines[index] : null;
      const meet = line ? line.caption : (spoken >= 0 ? captions[spoken].text : '');
      const said = [];
      if (line) said.push(el('p', {}, el('span', { class: 'alt-src', text: `${line.speaker} ` }), line.text));
      if (meet && (!line || meet !== line.text)) said.push(el('p', { class: 'alt' }, el('span', { class: 'alt-src', text: 'Meet ' }), meet));
      strip.replaceChildren(...said);
    }
    const seq = tab === 'captions' ? (captions[spoken] || {}).seq : (lines[index] || {}).seq;
    const node = seq == null ? null : document.getElementById(`${{ captions: 'c', transcribed: 't' }[tab] || 'l'}${seq}`);
    if (node) {
      node.classList.add('now');
      if (reader.playing && !meet.seen(node)) node.scrollIntoView({ block: 'center', behavior: 'auto' });
    }
    if (force) updateTrimBar();
  }
  markCheckTarget(now);
}

// Which line a press of W, M or E is about. Nobody can judge a line in the
// moment it begins: a key pressed during the first 0.7 seconds of a line is
// the (slightly late) verdict on the line heard before it. So:
// - a line playing in a loop: that line, wherever the playhead is in it;
// - playing on, less than 0.7 seconds into a line that was reached by
//   playing (not by a jump of the playhead): the line heard before it;
// - between two lines: the line heard last;
// - otherwise the line under the playhead.
// The line is marked on the page (markCheckTarget) before any key is pressed.
const REACTION_S = 0.7;
function checkTarget(now = currentTime()) {
  const lines = (reader.view && reader.view.lines) || [];
  const loop = reader.loop;
  if (loop && loop.key[0] === 'l') {
    const want = loop.key.slice(1);
    const looped = lines.findIndex((l) => String(l.seq) === want);
    if (looped >= 0) return looped;
  }
  const under = reader.line >= 0 && reader.line < lines.length ? reader.line : -1;
  const heard = reader.heard == null ? -1 : lines.findIndex((l) => l.seq === reader.heard);
  if (under < 0) return heard;
  if (heard >= 0 && reader.playing && !loop && now - lines[under].start < REACTION_S) return heard;
  return under;
}

// Show which line W, M and E would check right now: its row gets the class
// "aim" (a bar at its left edge, and its check buttons are shown).
function markCheckTarget(now = currentTime()) {
  const view = reader.view;
  const line = view && view.whisper && document.getElementById('review-sum') ? view.lines[checkTarget(now)] : null;
  const seq = line ? line.seq : null;
  if (seq === reader.aim) return;
  reader.aim = seq;
  for (const node of document.querySelectorAll('.line.aim')) node.classList.remove('aim');
  const node = seq == null ? null : document.getElementById(`l${seq}`);
  if (node) node.classList.add('aim');
}

/* ----- drawing ----- */

function sizeCanvas(canvas, cssWidth, cssHeight) {
  const ratio = Math.min(2, window.devicePixelRatio || 1);
  if (canvas.width !== Math.floor(cssWidth * ratio) || canvas.height !== Math.floor(cssHeight * ratio)) {
    canvas.width = Math.floor(cssWidth * ratio);
    canvas.height = Math.floor(cssHeight * ratio);
    canvas.style.width = `${cssWidth}px`;
    canvas.style.height = `${cssHeight}px`;
  }
  const g = canvas.getContext('2d');
  g.setTransform(ratio, 0, 0, ratio, 0, 0);
  g.clearRect(0, 0, cssWidth, cssHeight);
  return g;
}

// A step between ruler marks that leaves room for the labels.
function rulerStep(span, width) {
  const steps = [0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600];
  const wanted = (span / width) * 80;
  return steps.find((s) => s >= wanted) || 3600;
}

function drawWave(playhead = currentTime()) {
  if (editor.isOpen(reader.id)) { editor.playhead(playhead); return; }
  const canvas = reader.canvas;
  const view = reader.view;
  if (!canvas || !canvas.isConnected || !view) return;
  const total = totalSeconds();
  const holder = canvas.parentElement;
  const cssWidth = Math.max(200, Math.floor(holder.clientWidth));
  const rows = laneRows();
  const tall = tracksHigh + lanesHeight(); // the two tracks and the speakers' lanes
  const cssHeight = RULER + tall;
  const g = sizeCanvas(canvas, cssWidth, cssHeight);
  const style = getComputedStyle(document.documentElement);
  const colour = (name, fallback) => style.getPropertyValue(name).trim() || fallback;
  const muted = colour('--line', '#ccc');
  const ink = colour('--ink', '#000');
  const faint = colour('--muted', '#777');
  const surface = colour('--surface', '#fff');
  const action = colour('--action', '#2b4cd9');
  const live = colour('--live', '#d13b3b');
  const lane = tracksHigh / 2;
  g.fillStyle = muted;
  g.fillRect(0, RULER - 0.5, cssWidth, 1);
  g.fillRect(0, RULER + lane - 0.5, cssWidth, 1);
  if (!total) return;

  const span = windowSpan();
  // While playing, the view turns the page when the playhead leaves it.
  if (reader.playing && !reader.drag && !reader.panning && span < total && (playhead < reader.left || playhead > reader.left + span)) {
    reader.left = clamp(playhead - span * 0.05, 0, total - span);
  }
  reader.left = clamp(reader.left || 0, 0, Math.max(0, total - span));
  const left = reader.left;
  const xOf = (t) => ((t - left) / span) * cssWidth;

  // The time ruler.
  const step = rulerStep(span, cssWidth);
  g.font = '11px "Segoe UI", system-ui, sans-serif';
  g.textBaseline = 'middle';
  for (let t = Math.ceil(left / step) * step; t <= left + span + 0.001; t += step) {
    const x = Math.round(xOf(t));
    g.fillStyle = muted;
    g.fillRect(x, RULER - 7, 1, 7);
    g.fillStyle = faint;
    g.fillText(step < 1 ? fine(t) : stamp(t), x + 4, RULER / 2 - 1);
  }
  for (let t = Math.ceil(left / (step / 5)) * (step / 5); t <= left + span + 0.001; t += step / 5) {
    g.fillStyle = muted;
    g.fillRect(Math.round(xOf(t)), RULER - 3, 1, 3);
  }

  // The two tracks. Each pixel column takes the colour of the line said there.
  const peaks = reader.peaks;
  const perSecond = peaks ? peaks.perSecond : 25;
  const colourAt = (track) => {
    const columns = new Array(cssWidth).fill(null);
    for (const line of view.lines) {
      if (line.track !== track || line.end < left || line.start > left + span) continue;
      const from = Math.max(0, Math.floor(xOf(line.start)));
      const to = Math.min(cssWidth - 1, Math.ceil(xOf(line.end)));
      const shade = colorOf(view, line);
      for (let x = from; x <= to; x += 1) columns[x] = shade;
    }
    return columns;
  };
  const quiet = (view.mutes || []).filter((m) => m.end > left && m.start < left + span).map((m) => ({ ...m, x0: xOf(m.start), x1: xOf(m.end) }));
  ['mic', 'system'].forEach((track, laneIndex) => {
    const data = peaks && peaks[track];
    if (!data || !data.length) return;
    const colours = colourAt(track);
    const middle = RULER + laneIndex * lane + lane / 2;
    for (let x = 0; x < cssWidth; x += 1) {
      const from = Math.floor((left + (x / cssWidth) * span) * perSecond);
      const to = Math.max(from + 1, Math.floor((left + ((x + 1) / cssWidth) * span) * perSecond));
      let peak = 0;
      for (let i = from; i < to && i < data.length; i += 1) if (data[i] > peak) peak = data[i];
      const hushed = quiet.some((m) => (m.track === 'both' || m.track === track) && x >= m.x0 && x < m.x1);
      const height = hushed ? 1 : Math.max(1, Math.sqrt(peak / 255) * (lane - 8));
      g.fillStyle = (!hushed && colours[x]) || muted;
      g.fillRect(x, middle - height / 2, 1, height);
    }
  });

  // Muted parts: flat, with a word in them where there is room.
  for (const m of quiet) {
    const top = RULER + (m.track === 'system' ? lane : 0);
    const high = m.track === 'both' ? tracksHigh : lane;
    const [x0, x1] = [Math.max(0, m.x0), Math.min(cssWidth, m.x1)];
    g.fillStyle = faint;
    g.globalAlpha = 0.12;
    g.fillRect(x0, top, Math.max(1.5, x1 - x0), high);
    g.globalAlpha = 1;
    g.font = '600 11px "Segoe UI", system-ui, sans-serif';
    if (x1 - x0 > g.measureText('muted').width + 10) g.fillText('muted', (x0 + x1) / 2 - g.measureText('muted').width / 2, top + high / 2 - 9);
  }

  // Two voices at once on the others' track: a dark bar along the bottom of
  // that track.
  g.fillStyle = ink;
  for (const part of view.overlaps || []) {
    if (part.end < left || part.start > left + span) continue;
    const x0 = Math.max(0, xOf(part.start));
    g.fillRect(x0, RULER + tracksHigh - 5, Math.max(1.5, Math.min(cssWidth, xOf(part.end)) - x0), 4);
  }

  // The speakers' lanes: one thin row each, a block wherever that person
  // speaks. Someone who is not heard right now is drawn faint.
  if (rows.length) {
    const high = laneHeight();
    g.fillStyle = muted;
    g.fillRect(0, RULER + tracksHigh - 0.5, cssWidth, 1);
    rows.forEach((who, index) => {
      const y = laneTop(index);
      g.globalAlpha = dimmed(who) ? 0.22 : 1;
      g.fillStyle = who.color;
      for (const part of who.spans) {
        if (part.b < left || part.a > left + span) continue;
        const x0 = Math.max(0, xOf(part.a));
        const x1 = Math.min(cssWidth, xOf(part.b));
        g.fillRect(x0, y + 2, Math.max(1.5, x1 - x0), high - 4);
      }
    });
    g.globalAlpha = 1;
  }

  // Highlights: a small flag on the ruler, in the colour of its kind.
  for (const mark of view.highlights || []) {
    if (mark.start < left || mark.start > left + span) continue;
    const x = Math.round(xOf(mark.start));
    g.fillStyle = colors.mark(mark.kind);
    g.fillRect(x, RULER - 9, 1.5, 9);
    g.beginPath();
    g.moveTo(x, RULER - 9);
    g.lineTo(x + 7, RULER - 6);
    g.lineTo(x, RULER - 3);
    g.closePath();
    g.fill();
  }

  // What is looked for in the text: a mark at the foot of the ruler.
  for (const hit of find.times()) {
    if (hit.t < left || hit.t > left + span) continue;
    g.fillStyle = action;
    g.fillRect(Math.round(xOf(hit.t)) - (hit.now ? 2 : 1), RULER - (hit.now ? 14 : 6), hit.now ? 4 : 2.5, hit.now ? 14 : 6);
  }

  // Cuts: faded and hatched, with an edge you can drag.
  for (const cut of reader.cuts) {
    if (cut.end < left || cut.start > left + span) continue;
    const x0 = Math.max(-2, xOf(cut.start));
    const x1 = Math.min(cssWidth + 2, xOf(cut.end));
    g.globalAlpha = 0.72;
    g.fillStyle = surface;
    g.fillRect(x0, RULER, x1 - x0, tall);
    g.globalAlpha = 1;
    g.save();
    g.beginPath();
    g.rect(x0, RULER, x1 - x0, tall);
    g.clip();
    g.globalAlpha = 0.3;
    g.strokeStyle = live;
    g.lineWidth = 1;
    g.beginPath();
    for (let k = x0 - tall; k < x1; k += 9) { g.moveTo(k, RULER + tall); g.lineTo(k + tall, RULER); }
    g.stroke();
    g.restore();
    g.fillStyle = live;
    g.fillRect(x0, RULER - 4, x1 - x0, 4);
    g.fillRect(Math.round(x0), RULER, 1.5, tall);
    g.fillRect(Math.round(x1) - 1.5, RULER, 1.5, tall);
    // The edge the nudge keys move: a small handle on the ruler.
    if (reader.edge && reader.edge.kind === 'cut' && Math.abs(cut[reader.edge.side] - reader.edge.at) < 0.006) {
      const hx = Math.round(reader.edge.side === 'start' ? x0 : x1);
      g.fillRect(hx - 4, RULER - 11, 8, 8);
    }
    if (x1 - x0 > 86) {
      const label = `cut ${lengthOf(cut.end - cut.start)}`;
      g.font = '600 11px "Segoe UI", system-ui, sans-serif';
      const wide = g.measureText(label).width + 10;
      const lx = clamp((Math.max(0, x0) + Math.min(cssWidth, x1)) / 2 - wide / 2, x0 + 3, x1 - wide - 3);
      g.fillStyle = surface;
      g.fillRect(lx, RULER + lane - 9, wide, 18);
      g.fillStyle = live;
      g.fillText(label, lx + 5, RULER + lane);
    }
  }

  // Where the recording would be split.
  for (const t of split.marks(view.id)) {
    if (t < left || t > left + span) continue;
    const x = Math.round(xOf(t));
    g.fillStyle = ink;
    g.fillRect(x - 1, RULER - 12, 2, tall + 12);
    g.fillRect(x - 5, RULER - 12, 10, 4);
  }

  // The selection: one stretch with two edges, or several parts.
  for (const sel of picked()) {
    if (sel.b <= left || sel.a >= left + span) continue;
    const x0 = Math.max(0, xOf(sel.a));
    const x1 = Math.min(cssWidth, xOf(sel.b));
    g.globalAlpha = 0.2;
    g.fillStyle = action;
    g.fillRect(x0, 0, Math.max(1, x1 - x0), cssHeight);
    g.globalAlpha = 1;
    if (reader.multi) continue;
    g.fillStyle = action;
    g.fillRect(Math.round(xOf(sel.a)), 0, 1.5, cssHeight);
    g.fillRect(Math.round(xOf(sel.b)) - 1.5, 0, 1.5, cssHeight);
    // The edge the nudge keys move: a small handle at the top.
    if (reader.edge && reader.edge.kind === 'sel') {
      const hx = Math.round(xOf(reader.edge.side === 'a' ? sel.a : sel.b));
      g.fillRect(hx - 4, 0, 8, 8);
    }
  }

  // Where the edge being dragged has snapped to.
  if (reader.drag && reader.snapAt != null) {
    const x = Math.round(xOf(reader.snapAt));
    g.fillStyle = action;
    for (let y = 0; y < cssHeight; y += 6) g.fillRect(x - 0.5, y, 1.5, 3);
  }

  // The line that is playing in a loop.
  if (reader.loop && reader.loop.b > left && reader.loop.a < left + span) {
    const x0 = Math.max(0, xOf(reader.loop.a));
    const x1 = Math.min(cssWidth, xOf(reader.loop.b));
    g.fillStyle = ink;
    g.fillRect(x0, RULER - 3, Math.max(2, x1 - x0), 3);
    g.globalAlpha = 0.1;
    g.fillRect(x0, RULER, Math.max(2, x1 - x0), tall);
    g.globalAlpha = 1;
  }

  // The playhead.
  const x = Math.round(xOf(playhead));
  if (x >= -6 && x <= cssWidth + 6) {
    g.fillStyle = ink;
    g.fillRect(x, 0, 1.5, cssHeight);
    g.beginPath();
    g.moveTo(x - 5, 0);
    g.lineTo(x + 6.5, 0);
    g.lineTo(x + 0.75, 8);
    g.closePath();
    g.fill();
  }
  canvas.setAttribute('aria-valuenow', String(Math.round(playhead)));
  drawOverview(playhead, { muted, ink, surface, action, live });
}

// The whole meeting in one strip: where the cuts are and which part the
// waveform above shows.
function drawOverview(playhead, colours) {
  const canvas = reader.overview;
  if (!canvas || !canvas.isConnected) return;
  const total = totalSeconds();
  const cssWidth = Math.max(200, reader.canvas.parentElement.offsetWidth);
  const g = sizeCanvas(canvas, cssWidth, OVERVIEW);
  if (!total) return;
  const peaks = reader.peaks;
  // The bars never change for a recording, so they are drawn once and kept.
  const key = `${reader.id}:${cssWidth}:${colours.muted}:${peaks ? 1 : 0}`;
  if (!reader.overviewCache || reader.overviewCache.key !== key) {
    const store = document.createElement('canvas');
    store.width = cssWidth;
    store.height = OVERVIEW;
    const s = store.getContext('2d');
    s.fillStyle = colours.muted;
    const perSecond = peaks ? peaks.perSecond : 25;
    const tracks = peaks ? ['mic', 'system'].map((t) => peaks[t]).filter((d) => d && d.length) : [];
    for (let x = 0; x < cssWidth; x += 1) {
      const from = Math.floor((x / cssWidth) * total * perSecond);
      const to = Math.max(from + 1, Math.floor(((x + 1) / cssWidth) * total * perSecond));
      let peak = 0;
      for (const data of tracks) for (let i = from; i < to && i < data.length; i += 1) if (data[i] > peak) peak = data[i];
      const height = Math.max(1, Math.sqrt(peak / 255) * (OVERVIEW - 6));
      s.fillRect(x, (OVERVIEW - height) / 2, 1, height);
    }
    reader.overviewCache = { key, canvas: store };
  }
  g.drawImage(reader.overviewCache.canvas, 0, 0, cssWidth, OVERVIEW);
  const xOf = (t) => (t / total) * cssWidth;
  g.globalAlpha = 0.45;
  g.fillStyle = colours.live;
  for (const cut of reader.cuts) g.fillRect(xOf(cut.start), 0, Math.max(1, xOf(cut.end) - xOf(cut.start)), OVERVIEW);
  g.globalAlpha = 0.3;
  g.fillStyle = colours.action;
  for (const part of picked()) g.fillRect(xOf(part.a), 0, Math.max(1, xOf(part.b) - xOf(part.a)), OVERVIEW);
  g.globalAlpha = 1;
  // Highlights: a tick in the colour of its kind.
  for (const mark of (reader.view && reader.view.highlights) || []) {
    g.fillStyle = colors.mark(mark.kind);
    g.fillRect(Math.round(xOf(mark.start)) - 1, 0, 2.5, OVERVIEW);
  }
  const span = windowSpan();
  if (span < total) {
    const x0 = xOf(reader.left);
    const x1 = xOf(reader.left + span);
    g.globalAlpha = 0.55;
    g.fillStyle = colours.surface;
    g.fillRect(0, 0, x0, OVERVIEW);
    g.fillRect(x1, 0, cssWidth - x1, OVERVIEW);
    g.globalAlpha = 1;
    g.strokeStyle = colours.ink;
    g.lineWidth = 1.5;
    g.strokeRect(x0 + 0.75, 0.75, Math.max(3, x1 - x0 - 1.5), OVERVIEW - 1.5);
  }
  g.fillStyle = colours.ink;
  g.fillRect(Math.round(xOf(playhead)), 0, 1.5, OVERVIEW);
}

window.addEventListener('resize', () => drawWave());
// Some browsers press a focused button when Space is let go; in a recorded
// meeting Space belongs to play and pause.
document.addEventListener('keyup', (event) => {
  if (event.key === ' ' && reader.view && master() && event.target && event.target.tagName === 'BUTTON') event.preventDefault();
});
// Trim changes that were not saved would be lost with the page.
window.addEventListener('beforeunload', (event) => {
  if ((reader.id && trimDirty()) || reader.drafts.size || editor.unsaved()) { event.preventDefault(); event.returnValue = ''; }
});

// Shows a line of the final text, whichever tab is open.
function jumpToLine(seq, flash) {
  if (reader.shownTab !== 'final' && flash) pickText('final');
  if (flash && meet.folded()) meet.fold(false);
  const node = document.getElementById(`l${seq}`);
  if (!node) return;
  node.scrollIntoView({ block: 'center', behavior: 'auto' });
  if (flash) { node.classList.add('flash'); setTimeout(() => node.classList.remove('flash'), 1800); }
}

function onKey(event) {
  if (!reader.view || event.altKey) return;
  const target = event.target;
  if (target && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName))) return;
  if (editor.key(event)) return;
  const lines = reader.view.lines;
  const hasAudio = Boolean(master());
  const letter = event.key.toLowerCase();
  if (event.ctrlKey || event.metaKey) {
    // Trim editing: undo, redo, save.
    if (!meet.shown()) return;
    if (letter === 'z' && !event.shiftKey) { event.preventDefault(); undoLast(); return; }
    if (letter === 'y' || (letter === 'z' && event.shiftKey)) { event.preventDefault(); redoLast(); return; }
    if (!hasAudio || !reader.canvas || !reader.canvas.isConnected) return;
    if (letter === 's') { event.preventDefault(); if (trimDirty()) saveTrim(); }
    // Text that is marked on the page is copied by the browser.
    else if (letter === 'c' && picked().length && window.getSelection().isCollapsed) { event.preventDefault(); copyPicked(); }
    // With the keyboard on the waveform: the whole recording, not the page.
    else if (letter === 'a' && target === reader.canvas) { event.preventDefault(); selectSpan(0, totalSeconds()); }
    return;
  }
  if (hasAudio && (event.key === 'Delete' || event.key === 'Backspace') && picked().length) {
    event.preventDefault();
    cutSelection();
  } else if (hasAudio && event.key === 'Escape' && (reader.sel || reader.multi) && !reader.editing) {
    clearSelection();
    reader.edge = null;
    selectionChanged();
  } else if (event.key === 'Escape' && reader.reviewing && !reader.editing) {
    stopReview();
  } else if (hasAudio && (letter === 'i' || letter === 'o')) {
    // Mark the start (I) or the end (O) of the selection where the playhead is.
    event.preventDefault();
    const now = currentTime();
    const sel = reader.sel || { a: now, b: now };
    reader.sel = letter === 'i' ? { a: now, b: Math.max(now, sel.b) } : { a: Math.min(now, sel.a), b: now };
    reader.multi = null;
    reader.edge = { kind: 'sel', side: letter === 'i' ? 'a' : 'b' };
    reader.playUntil = 0;
    selectionChanged();
  } else if (hasAudio && (event.code === 'Comma' || event.code === 'Period')) {
    // Move the edge touched last: 0.1 second, with Shift 1 second.
    event.preventDefault();
    nudge((event.code === 'Period' ? 1 : -1) * (event.shiftKey ? 1 : 0.1));
  } else if (hasAudio && letter === 'l') {
    // L plays; pressed while playing, one step faster.
    event.preventDefault();
    if (reader.playing) stepRate(1);
    else startPlayback();
  } else if (hasAudio && letter === 'j') {
    // J: one step slower, and playing.
    event.preventDefault();
    stepRate(-1);
    if (!reader.playing) startPlayback();
  } else if (hasAudio && letter === 'k') {
    // K pauses; pressed while paused, back to normal speed.
    event.preventDefault();
    if (reader.playing) stopPlayback();
    else setRate(1);
  } else if (hasAudio && letter === 's') {
    event.preventDefault();
    const button = document.getElementById('snap');
    if (button) button.click();
    ctx.toast(reader.snap ? 'Snapping is on.' : 'Snapping is off.');
  } else if (letter === 'h' && reader.view.whisper) {
    // Highlight the line that is marked on the page, or take its highlight away.
    const line = lines[checkTarget()];
    if (!line) return;
    event.preventDefault();
    markLine(line.seq, line.highlight ? 'none' : 'star');
  } else if (letter === 'x' && reader.reviewing) {
    // Checking line by line: leave this line for later.
    event.preventDefault();
    const looped = reader.loop && reader.loop.key[0] === 'l' ? Number(reader.loop.key.slice(1)) : null;
    const line = looped == null ? lines[checkTarget()] : lines.find((l) => l.seq === looped);
    reviewNext(line ? line.seq : null);
  } else if (hasAudio && (event.key === '+' || event.key === '=' || event.key === '-')) {
    event.preventDefault();
    zoomBy(event.key === '-' ? 2 : 0.5);
  } else if (event.key === ' ' && hasAudio) {
    // Space always plays and pauses, also when a button has the focus
    // (Enter still presses the button).
    event.preventDefault();
    if (event.shiftKey) loopSelection();
    else togglePlay();
  } else if (hasAudio && event.shiftKey && (event.key === 'Home' || event.key === 'End')) {
    event.preventDefault();
    selectSpan(currentTime(), event.key === 'Home' ? 0 : totalSeconds());
  } else if ((event.key === 'ArrowLeft' || event.key === 'ArrowRight') && hasAudio) {
    event.preventDefault();
    seek(currentTime() + (event.key === 'ArrowRight' ? 1 : -1) * (event.shiftKey ? 1 : 5), reader.playing);
  } else if ((event.key === 'ArrowDown' || event.key === 'ArrowUp') && lines.length && hasAudio) {
    event.preventDefault();
    const now = currentTime();
    let index = lines.findIndex((l) => l.start > now + 0.05);
    if (event.key === 'ArrowUp') {
      const before = lines.map((l, i) => [l, i]).filter(([l]) => l.start < now - 0.6);
      index = before.length ? before[before.length - 1][1] : 0;
    } else if (index === -1) return;
    seek(lines[index].start, reader.playing);
    jumpToLine(lines[index].seq);
  } else if (event.key.toLowerCase() === 'n') {
    const line = lines[reader.line >= 0 ? reader.line : -1];
    if (line && line.cluster != null) {
      event.preventDefault();
      nameSpeaker(line.cluster);
    }
  } else if (['w', 'm', 'e'].includes(event.key.toLowerCase()) && reader.view.whisper && document.getElementById('review-sum')) {
    // Check the line that is marked on the page: see checkTarget().
    const line = lines[checkTarget()];
    if (!line) return;
    event.preventDefault();
    const key = event.key.toLowerCase();
    if (key === 'e') editLine(line.seq);
    else if (key === 'w') reviewLine(line.seq, 'whisper');
    else if (line.caption) reviewLine(line.seq, 'captions');
    else ctx.toast('Meet showed no caption for this line.');
  } else if (event.key === 'Escape' && reader.editing) {
    reader.editing = null;
    renderReader(reader.id, null, true);
  }
}

function updateReaderLive() {
  const box = document.getElementById('reader-live');
  if (!box || !levels || levels.meetingId !== reader.id) return;
  box.replaceChildren(
    el('span', { class: 'livedot' }),
    el('strong', { text: ` Recording, ${stamp(levels.elapsedS)}` }),
    meterBar('You', levels.tracks && levels.tracks.mic),
    meterBar('Others', levels.tracks && levels.tracks.system),
    (levels.warnings || []).map((w) => el('p', { class: 'rec-note warn', role: 'alert', text: w.text })),
    el('p', { class: 'hint', text: 'The transcript made from this recording appears here a little after the meeting ends.' }),
  );
}

// The progress of a transcription, a plain warning when it has stopped
// moving, and the two ways out: stop it, or start it again from the beginning.
function fillJobBanner(box, id, job) {
  const minutes = Math.floor((job.stalledS || 0) / 60);
  const act = (path, body, done) => async () => {
    try {
      await ctx.api(`/api/v2/meetings/${id}/${path}`, { method: 'POST', body });
      ctx.toast(done);
      await refresh();
      if (reader.id === id) await renderReader(id, null, true);
    } catch (err) { ctx.toast(err.message); }
  };
  box.classList.toggle('warn', hubLost || minutes >= 2);
  // Sorting the voices leaves the transcript as it is, so there is nothing to start again.
  const sorting = Boolean(reader.view && reader.view.id === id && reader.view.v2 && reader.view.v2.sorting);
  box.replaceChildren(...[
    el('span', { class: 'job-step', text: `${job.step || 'Transcribing'} ${percent(job.progress || 0)}` }),
    el('span', { class: 'progress' }, el('span', { style: { width: percent(job.progress || 0) } })),
    hubLost
      ? el('span', { role: 'alert', text: `nottee has stopped answering, so this number is not moving. Start nottee again; ${sorting ? 'the transcript is kept.' : 'the recording is kept and its transcription starts again by itself.'}` })
      : minutes >= 2 && el('span', { role: 'alert', text: sorting ? `No progress for ${minutes} minutes. You can stop it; the speakers then stay as they were.` : `No progress for ${minutes} minutes. If it stays like this, nottee stops this run and tries once more by itself; you can also restart it now. The recording is kept either way.` }),
    !hubLost && el('span', { class: 'inline-form' },
      !sorting && el('button', { class: 'btn small', type: 'button', title: 'End this run and transcribe the recording from the beginning', text: 'Restart transcription', onclick: act('transcribe', { restart: true }, 'Transcription started again from the beginning.') }),
      el('button', { class: 'btn small', type: 'button', title: sorting ? 'The speakers stay as they were.' : 'End this run. The recording is kept and can be transcribed later.', text: 'Stop', onclick: act('transcribe/stop', {}, sorting ? 'Stopped. The speakers are as they were.' : 'Transcription stopped. The recording is kept.') })),
  ].filter(Boolean));
}

function updateReaderJob(job) {
  const box = document.getElementById('reader-job');
  if (!box) return;
  // Leave the buttons alone while one of them has the keyboard focus.
  if (box.contains(document.activeElement) && document.activeElement.tagName === 'BUTTON') {
    const step = box.querySelector('.job-step');
    const bar = box.querySelector('.progress > span');
    if (step) step.textContent = `${job.step || 'Transcribing'} ${percent(job.progress || 0)}`;
    if (bar) bar.style.width = percent(job.progress || 0);
    return;
  }
  fillJobBanner(box, reader.id, job);
}

// app.js tells us when the page loses or regains the hub, so that a frozen
// percentage is not mistaken for a transcription that is still running.
let hubLost = false;
export function onHub(connected) {
  if (hubLost === !connected) return;
  hubLost = !connected;
  const box = document.getElementById('reader-job');
  if (box && reader.id) fillJobBanner(box, reader.id, jobs.get(reader.id) || (reader.view && reader.view.job) || { progress: 0, step: 'Transcribing' });
  if (connected && reader.id) renderReader(reader.id, null, true);
}

/* ---------- speakers of one meeting ---------- */

// An answer about a speaker of the open meeting: a name, a refusal, a join.
async function speakerAct(path, body, message) {
  const { id } = reader;
  try {
    await ctx.api(`/api/v2/meetings/${id}/${path}`, { method: 'POST', body });
    reader.editing = null;
    didDeed();
    // Whether the hub kept a way back is known once the meeting was read again.
    await renderReader(id, null, true);
    if (message) ctx.toast(message, path.startsWith('clusters/') && reader.id === id && deedAt() ? { text: 'Undo', run: undoDeed } : undefined);
  } catch (err) { ctx.toast(err.message); }
}

// Open the field for the name of a speaker, or close it (null).
async function nameSpeaker(cluster) {
  reader.editing = cluster == null ? null : { kind: 'name', cluster };
  await renderReader(reader.id, null, true);
  const input = document.getElementById('name-input');
  if (input) input.focus();
}

function speakerPanel(view) {
  const id = view.id;
  const act = speakerAct;
  const list = el('ul', { class: 'speakers' });
  const all = view.lines.reduce((sum, l) => sum + (l.end - l.start), 0);
  // How much of the talking was theirs.
  const share = (sec, color) => (all ? el('span', { class: 'sp-share', title: `${percent(sec / all)} of the talking`, style: { '--c': color } }, el('span', { style: { width: percent(sec / all) } })) : null);
  const ownSeconds = view.lines.filter((l) => l.mine).reduce((sum, l) => sum + (l.end - l.start), 0);
  if (view.lines.some((l) => l.mine)) {
    list.append(el('li', { 'data-self': '1' }, el('span', { class: 'swatch', style: { '--c': colors.self() } }), el('span', { class: 'sp-name', text: view.selfName }), el('span', { class: 'sp-meta', text: `you, ${duration(ownSeconds)}` }), share(ownSeconds, colors.self())));
  }
  for (const cluster of view.clusters) {
    const first = view.lines.find((l) => l.cluster === cluster.id);
    const spoken = view.lines.filter((l) => l.cluster === cluster.id).reduce((sum, l) => sum + (l.end - l.start), 0);
    if (!first && cluster.silent) continue; // "Edit transcript" still has them
    const editing = reader.editing && reader.editing.kind === 'name' && reader.editing.cluster === cluster.id;
    const row = el('li', { class: editing ? 'editing' : '', 'data-cluster': String(cluster.id) },
      el('span', { class: 'swatch', style: { '--c': clusterColor(view, cluster) } }),
      el('button', { class: 'sp-name linkish', type: 'button', title: 'Name this speaker', text: cluster.name, onclick: () => nameSpeaker(editing ? null : cluster.id) }),
      el('span', { class: 'sp-meta', text: `${duration(spoken || cluster.seconds)}${cluster.labelSource === 'auto' ? `, recognised by voice (${percent(cluster.confidence)})` : cluster.labelSource === 'caption' ? ', name from Meet, confirmed by you' : cluster.labelSource === 'manual' ? ', named by you' : ''}` }),
      first && master() && el('button', { class: 'linkish small', type: 'button', text: 'listen', onclick: () => seek(first.start, true) }),
      first && view.whisper && el('button', { class: 'linkish small sp-silence', type: 'button', text: 'silence', title: 'Leave everything this speaker says out of the transcript: a television, a voice that is not part of the meeting. The sound stays, and Undo or “Edit transcript” brings it back.', onclick: () => silenceSpeaker(cluster.id) }),
    );
    // One-click answers: confirm or reject what nottee thinks.
    if (cluster.labelSource === 'auto') {
      row.append(el('span', { class: 'sp-ask' },
        el('button', { class: 'btn small', type: 'button', text: 'Correct', onclick: () => act(`clusters/${cluster.id}/name`, { personId: cluster.personId, kind: 'auto' }, `Confirmed ${cluster.name}`) }),
        el('button', { class: 'btn small', type: 'button', text: 'Not them', onclick: () => act(`clusters/${cluster.id}/reject`, { personId: cluster.personId }, 'Noted. That voice will not be taken for them again.') })));
    } else if (!cluster.personId && cluster.suggestion) {
      row.append(el('span', { class: 'sp-ask' },
        el('span', { text: `Probably ${cluster.suggestion.name}? (${percent(cluster.suggestion.score)}) ` }),
        el('button', { class: 'btn small', type: 'button', text: 'Yes', onclick: () => act(`clusters/${cluster.id}/name`, { personId: cluster.suggestion.personId, kind: 'suggestion' }, `Named ${cluster.suggestion.name}`) }),
        el('button', { class: 'btn small', type: 'button', text: 'No', onclick: () => act(`clusters/${cluster.id}/reject`, { personId: cluster.suggestion.personId }, 'Noted.') })));
    } else if (!cluster.personId && cluster.captionHint) {
      row.append(el('span', { class: 'sp-ask' },
        el('span', { text: `Meet showed “${cluster.captionHint}” here. ` }),
        el('button', { class: 'btn small', type: 'button', text: 'Use that name', onclick: () => act(`clusters/${cluster.id}/name`, { name: cluster.captionHint, kind: 'caption' }, `Named ${cluster.captionHint}`) })));
    }
    if (editing) {
      const input = el('input', { id: 'name-input', 'data-typing': `name:${cluster.id}`, type: 'text', list: 'people-names', value: cluster.personId ? cluster.name : (cluster.captionHint || ''), placeholder: 'Name', autocomplete: 'off', spellcheck: 'false' });
      const others = view.clusters.filter((c) => c.id !== cluster.id);
      const merge = el('select', { class: 'btn', 'aria-label': 'Same person as' },
        el('option', { value: '', text: 'Same person as…' }),
        others.map((c) => el('option', { value: String(c.id), text: c.name })));
      merge.addEventListener('change', () => { if (merge.value) act(`clusters/${cluster.id}/merge`, { into: Number(merge.value) }, 'Joined the two speakers.'); });
      row.append(el('form', { class: 'inline-form', onsubmit: (event) => {
        event.preventDefault();
        const name = input.value.replace(/\s+/g, ' ').trim();
        if (!name) return;
        const known = view.people.find((p) => p.name.toLowerCase() === name.toLowerCase());
        act(`clusters/${cluster.id}/name`, known ? { personId: known.id } : { name }, `Named ${name}. Their voice is remembered for the next meeting.`);
      } },
        input,
        el('datalist', { id: 'people-names' }, view.people.map((p) => el('option', { value: p.name }))),
        el('button', { class: 'btn primary', type: 'submit', text: 'Save name' }),
        others.length > 0 && merge,
        cluster.personId && el('button', { class: 'btn', type: 'button', text: 'Remove name', onclick: () => act(`clusters/${cluster.id}/unname`, {}, 'Name removed.') }),
        el('button', { class: 'btn', type: 'button', text: 'Cancel', onclick: () => { reader.editing = null; renderReader(id, null, true); } }),
      ));
    }
    row.append(share(spoken, clusterColor(view, cluster)) || '');
    list.append(row);
  }
  const done = view.v2 && view.v2.labelledAt;
  const open = view.clusters.filter((c) => !c.personId).length;
  const foot = view.clusters.length > 0 && el('div', { class: 'sp-foot' },
    done
      ? el('span', { class: 'hint', text: `Labelled on ${new Date(view.v2.labelledAt).toLocaleDateString()}. ` })
      : el('span', { class: 'hint', text: open ? `${ctx.plural(open, 'speaker')} without a name. ` : '' }),
    done
      ? el('button', { class: 'linkish small', type: 'button', text: 'Not finished after all', onclick: () => act('labelled', { done: false }) })
      : el('button', { class: 'btn small', type: 'button', title: 'Tells nottee the names are final. The audio is then kept, compressed or deleted as chosen in Settings.', text: 'Finished labelling', onclick: () => act('labelled', { done: true }, 'Marked as labelled.') }),
  );
  return el('section', { class: 'speakerpanel', 'aria-label': 'Speakers' }, el('h2', { text: 'Speakers' }), list, doubtful(view), howMany(view), foot);
}

// The lines that nottee could not give to anybody with certainty, one by one.
function doubtful(view) {
  const open = view.lines.filter((l) => l.unsure);
  if (!open.length) return null;
  return el('div', { class: 'doubtful inline-form' },
    el('span', { text: `${ctx.plural(open.length, 'line')} where nottee is not sure who speaks.` }),
    el('button', { class: 'btn small', type: 'button', id: 'next-doubt', title: 'Shows the next of these lines and plays it in a loop. Say “right” or “not them” on the line.', text: 'Listen to the next', onclick: () => nextDoubt() }));
}

let lastDoubt = { id: '', seq: -1 };
function nextDoubt() {
  const open = reader.view.lines.filter((l) => l.unsure);
  if (!open.length) return;
  const after = lastDoubt.id === reader.id ? lastDoubt.seq : -1;
  const line = open.find((l) => l.seq > after) || open[0];
  lastDoubt = { id: reader.id, seq: line.seq };
  jumpToLine(line.seq, true);
  // A very short line is played with half a second around it.
  const around = Math.max(0, (1 - (line.end - line.start)) / 2);
  if (master()) playLoop(`l${line.seq}`, Math.max(0, line.start - around), line.end + around);
}

// "How many people spoke?": the voices of the others are sorted anew, without
// transcribing again. Told apart are only the people on the computer's sound.
const MOST_PEOPLE = 20;
function howMany(view) {
  if (!view.audio || !view.audio.system || view.audio.deletedAt || !view.whisper || !view.v2 || view.v2.state !== 'done') return null;
  const own = view.lines.some((l) => l.mine);
  const chosen = view.speakerCount || 0;
  const field = el('select', { id: 'how-many' },
    el('option', { value: '0', text: 'Let nottee find out', selected: chosen === 0 }),
    Array.from({ length: MOST_PEOPLE }, (_, i) => el('option', { value: String(i + 1), text: String(i + 1), selected: chosen === i + 1 })));
  return el('form', { class: 'how-many inline-form', onsubmit: async (event) => {
    event.preventDefault();
    const named = view.clusters.filter((c) => c.personId && c.labelSource !== 'auto').length;
    if (named && !window.confirm('Sort the voices again?\n\nThe names you gave the speakers of this meeting are cleared, and their voices have to be named again. The words, your checks, your highlights and the lines you moved stay.')) return;
    try {
      await ctx.api(`/api/v2/meetings/${view.id}/speakers`, { method: 'POST', body: { count: Number(field.value) } });
      reader.editing = null;
      await renderReader(view.id, null, true);
    } catch (err) { ctx.toast(err.message); }
  } },
    el('label', { for: 'how-many', text: own ? 'How many people spoke, without you?' : 'How many people spoke?' }),
    field,
    el('button', { class: 'btn small', type: 'submit', title: 'Listens to the voices again and gives every line its speaker anew. The words are not changed.', text: 'Sort the voices again' }));
}

/* ---------- People ---------- */

export async function renderPeople() {
  const turn = ++ctx.state.turn;
  let data;
  let storage;
  try {
    [data, storage] = await Promise.all([ctx.api('/api/v2/people'), ctx.api('/api/v2/storage').catch(() => null)]);
  } catch (err) {
    if (turn !== ctx.state.turn) return;
    ctx.main.replaceChildren(el('div', { class: 'page doc' }, el('h1', { text: 'People' }), el('p', { class: 'lede', text: err.message })));
    return;
  }
  if (turn !== ctx.state.turn) return; // another page was opened meanwhile
  const again = () => renderPeople();
  const call = async (path, options, message) => {
    try {
      await ctx.api(path, options);
      if (message) ctx.toast(message);
      await again();
    } catch (err) { ctx.toast(err.message); }
  };
  const rows = el('div', { class: 'people' });
  for (const person of data.people) {
    const open = people.open === person.id;
    const name = el('input', { type: 'text', value: person.name, 'aria-label': 'Name', spellcheck: 'false' });
    const threshold = el('input', { type: 'number', min: '0.3', max: '0.8', step: '0.01', value: person.threshold == null ? '' : String(person.threshold), placeholder: String(data.autoThreshold), 'aria-label': 'Match threshold for this person', title: 'How similar a voice must be to be labelled as this person automatically. Empty uses the general value.' });
    const others = data.people.filter((p) => p.id !== person.id);
    const merge = el('select', { class: 'btn', 'aria-label': 'Merge into' }, el('option', { value: '', text: 'Same person as…' }), others.map((p) => el('option', { value: p.id, text: p.name })));
    merge.addEventListener('change', () => {
      if (!merge.value) return;
      const target = others.find((p) => p.id === merge.value);
      if (window.confirm(`Merge “${person.name}” into “${target.name}”? All voice samples move to ${target.name}.`)) call('/api/v2/people/merge', { method: 'POST', body: { from: person.id, to: target.id } }, 'Merged.');
      else merge.value = '';
    });
    const row = el('section', { class: 'person', 'data-person': person.id },
      el('form', { class: 'person-head', onsubmit: (event) => {
        event.preventDefault();
        const body = { name: name.value };
        body.threshold = threshold.value === '' ? null : Number(threshold.value);
        call(`/api/v2/people/${person.id}`, { method: 'PATCH', body }, 'Saved.');
      } },
        el('span', { class: 'swatch', style: { '--c': colors.person(person.color) } }),
        name, threshold,
        el('button', { class: 'btn', type: 'submit', text: 'Save' })),
      el('p', { class: 'person-meta', text: `${ctx.plural(person.sampleCount, 'voice sample')}, confirmed ${person.confirmed || 0} times, rejected ${person.rejected || 0} times. Known since ${new Date(person.createdAt).toLocaleDateString()}.` }),
      el('div', { class: 'formrow' },
        el('button', { class: 'btn', type: 'button', text: open ? 'Hide samples' : 'Listen to samples', onclick: async () => {
          people.open = open ? '' : person.id;
          if (!open && !people.samples.has(person.id)) {
            try { people.samples.set(person.id, (await ctx.api(`/api/v2/people/${person.id}/samples`)).samples); } catch (err) { ctx.toast(err.message); }
          }
          again();
        } }),
        others.length > 0 && merge,
        el('button', { class: 'btn danger', type: 'button', text: 'Delete person and voice data', onclick: () => {
          if (window.confirm(`Delete “${person.name}” and every voice sample of them? Their lines in past meetings go back to “Speaker 1, 2, …”. The recordings stay, and a meeting in the trash folder keeps its samples until you empty that folder. This cannot be undone.`)) {
            people.samples.delete(person.id);
            call(`/api/v2/people/${person.id}`, { method: 'DELETE' }, 'Deleted, with the voice samples in your meetings.');
          }
        } })),
    );
    if (open) {
      const samples = people.samples.get(person.id) || [];
      const player = new Audio();
      const list = el('ul', { class: 'samples' });
      for (const sample of samples) {
        list.append(el('li', {},
          sample.playable
            ? el('button', { class: 'btn small', type: 'button', text: 'Play', onclick: () => {
              player.src = `/api/v2/meetings/${sample.meeting}/audio/system`;
              const stopAt = sample.end;
              player.addEventListener('loadedmetadata', () => { player.currentTime = sample.start; player.play().catch(() => {}); }, { once: true });
              player.ontimeupdate = () => { if (player.currentTime >= stopAt) player.pause(); };
            } })
            : el('span', { class: 'hint', text: 'audio gone' }),
          el('a', { href: `#/m/${sample.meeting}`, text: sample.title || sample.meeting }),
          el('span', { class: 'hint', text: ` ${stamp(sample.start)} to ${stamp(sample.end)}${sample.startedAt ? `, ${new Date(sample.startedAt).toLocaleDateString()}` : ''}` })));
      }
      row.append(samples.length ? list : el('p', { class: 'hint', text: 'No samples yet.' }));
    }
    rows.append(row);
  }

  const auto = el('input', { id: 'auto-threshold', type: 'number', min: '0.3', max: '0.8', step: '0.01', value: String(data.autoThreshold) });
  const suggest = el('input', { id: 'suggest-threshold', type: 'number', min: '0.2', max: '0.8', step: '0.01', value: String(data.suggestThreshold) });
  ctx.main.replaceChildren(el('div', { class: 'page doc' },
    el('h1', { text: 'People' }),
    el('p', { class: 'lede', text: 'Everyone nottee recognises by voice. A voiceprint is made from the samples of the meetings where you named this person. It stays on this computer, is never uploaded, and deleting a person removes all of it.' }),
    data.people.length ? rows : el('p', { text: 'Nobody yet. Open a recorded meeting, click a speaker and give them a name.' }),
    el('h2', { text: 'How sure nottee has to be' }),
    el('form', { onsubmit: (event) => {
      event.preventDefault();
      call('/api/v2/people/thresholds', { method: 'PUT', body: { auto: Number(auto.value), suggest: Number(suggest.value) } }, 'Saved.');
    } },
      el('div', { class: 'field' }, el('label', { for: 'auto-threshold', text: 'Label automatically at this similarity' }), auto, el('small', { text: 'From 0 to 1. It starts strict (0.62). It rises by itself when you reject an automatic label, and falls a little after a run of confirmed suggestions with no mistake.' })),
      el('div', { class: 'field' }, el('label', { for: 'suggest-threshold', text: 'Ask “probably …?” at this similarity' }), suggest),
      el('div', { class: 'formrow' }, el('button', { class: 'btn primary', type: 'submit', text: 'Save' }))),
    storage && el('p', { class: 'hint', text: `Recordings use ${megabytes(storage.audioBytes)} on this computer.` }),
  ));
}

/* ---------- Setup ---------- */

function updateSetupMeters() {
  const box = document.getElementById('setup-meters');
  if (!box) return;
  if (!levels || (!setup.meters && !setup.testing && levels.mode !== 'recording')) { box.replaceChildren(); return; }
  box.replaceChildren(meterBar('You', levels.tracks && levels.tracks.mic), meterBar('Others', levels.tracks && levels.tracks.system),
    (levels.warnings || []).map((w) => el('p', { class: 'rec-note warn', text: w.text })));
}

/* ---------- the recording engine: setup and update ---------- */

const openLogs = async () => { try { await ctx.api('/api/open-folder', { method: 'POST', body: { what: 'logs' } }); } catch (err) { ctx.toast(err.message); } };
const setupState = () => (status && status.setup && status.setup.progress) || { fraction: 0, moving: true, text: 'Starting' };
const missingModels = (engine) => !engine.standIn && Object.values(engine.models || {}).some((there) => !there);

// `asked`: the owner has already agreed to these downloads in this window
// (the setup was paused or stopped on an error), so it is not asked again.
async function startEngineSetup(asked) {
  const update = Boolean(status && status.engine.outdated);
  const yes = asked === true || window.confirm(update
    ? 'Update the recording engine now?\n\nOnly what changed is downloaded. Nothing is recorded while it runs.'
    : 'Set up the recording engine now?\n\n'
    + 'This downloads about 1.5 GB of programs (about 150 MB on a PC without an NVIDIA graphics card) and, if they are not here yet, about 1.6 GB of models. '
    + 'What is already here is kept. It takes several minutes. Nothing is recorded while it runs.');
  if (!yes) return;
  try {
    await ctx.api('/api/v2/setup/start', { method: 'POST', body: { agreed: true, models: true, mirror: setup.mirror === true } });
    await refresh();
  } catch (err) { ctx.toast(err.message); }
  ctx.redrawSettings();
}

// The state of the engine in one sentence, and the one button that fits it.
// Details (packages, graphics driver, output) are in engine-setup.log.
export function engineControls() {
  if (!status) return [el('p', { class: 'banner warn', text: 'The recording part of nottee did not answer. Restart nottee if it stays like this.' })];
  const { engine } = status;
  const run = status.setup || {};
  if (run.running) {
    return [makeBar('setup', setupState()),
      el('p', { class: 'hint', text: 'Nothing is recorded until this has finished. You can leave this page.' }),
      el('div', { class: 'formrow' }, el('button', { class: 'btn', type: 'button', text: 'Pause', onclick: async () => {
        try { await ctx.api('/api/v2/setup/stop', { method: 'POST', body: {} }); } catch (err) { ctx.toast(err.message); }
      } }))];
  }
  const out = [];
  const failed = run.endedAt && run.exitCode !== 0 && !run.stopped;
  const again = Boolean(run.endedAt && (run.stopped || failed));
  let label = 'Repair engine';
  let primary = true;
  if (failed) {
    label = 'Continue';
    out.push(el('p', { class: 'banner warn', role: 'alert', text: `This did not finish. ${run.error} What was downloaded is kept.` }));
  } else if (run.unfinished) {
    label = 'Continue';
    out.push(el('p', { class: 'banner', text: `Paused${setup.reached ? ` at ${percent(setup.reached)}` : ''}. What was downloaded is kept. Nothing is recorded until this has finished.` }));
  } else if (!engine.installed) {
    label = 'Install engine';
    out.push(el('p', { class: 'seen', text: 'Not installed. Until it is, nottee keeps only the captions Meet shows.' }));
  } else if (engine.state === 'failed') {
    out.push(el('p', { class: 'banner warn', role: 'alert', text: `The engine is not running: ${engine.error}` }));
  } else if (engine.outdated) {
    label = 'Update engine';
    out.push(el('p', { class: 'seen', text: 'This version of nottee needs a newer engine. Only what changed is downloaded.' }));
  } else if (engine.state !== 'ready') {
    out.push(makeBar('engine-start', { text: 'Starting the recording engine', moving: true }));
    return out;
  } else if (missingModels(engine)) {
    label = 'Download models';
    out.push(el('p', { class: 'seen', text: 'Models are missing. Calls are recorded, but no transcript is written yet.' }));
  } else {
    primary = false;
    out.push(el('p', { class: 'seen ok', text: 'Installed, running and up to date.' }));
    if (!engine.gpu && !engine.standIn) out.push(el('p', { class: 'banner warn', text: 'No NVIDIA graphics card answered. Transcripts are still written, but slowly.' }));
  }
  const buttons = el('div', { class: 'formrow' }, el('button', { class: primary ? 'btn primary' : 'btn', type: 'button', disabled: Boolean(status.recording), text: label, onclick: () => startEngineSetup(again) }));
  if (engine.installed && engine.state === 'failed') {
    buttons.append(el('button', { class: 'btn', type: 'button', text: 'Start it again', onclick: async () => {
      try { await ctx.api('/api/v2/engine/start', { method: 'POST', body: {} }); } catch (err) { ctx.toast(err.message); }
      await refresh();
      ctx.redrawSettings();
    } }));
  }
  if (failed || engine.state === 'failed') buttons.append(el('button', { class: 'btn', type: 'button', text: 'Open the log folder', onclick: openLogs }));
  out.push(buttons);
  if (primary) {
    // The mirror's owner sees this computer's address: only by this tick.
    out.push(el('details', { class: 'mirror', open: setup.mirror === true }, el('summary', { text: 'Is the download slow?' }),
      el('label', { class: 'check' },
        el('input', { type: 'checkbox', checked: setup.mirror === true, onchange: (event) => { setup.mirror = event.target.checked; } }),
        'Use a mirror (Tsinghua University, China). It sees this computer\'s internet address. Every file is still checked.')));
  }
  return out;
}

// Which model writes the transcripts, and the way to the others.
export function modelsLine() {
  if (!status || !status.models || !status.engine.installed) return [];
  const { used, chosen, download } = status.models;
  return [el('h3', { text: 'Models' }),
    el('p', { class: 'seen', text: `Whisper ${used} writes your transcripts.${used !== chosen ? ` You chose ${chosen}, but it is not on this computer.` : ''}` }),
    download && makeBar('model', download.progress),
    el('div', { class: 'formrow' }, el('button', { class: 'btn', type: 'button', id: 'open-models', text: 'Choose models…', onclick: () => models.open() }))].filter(Boolean);
}

export function engineSection() {
  return el('section', { 'aria-labelledby': 'engine-h' }, el('h2', { id: 'engine-h', text: 'Recording engine' }),
    el('p', { text: 'It records your calls and writes the transcripts, on this computer.' }),
    el('div', { id: 'engine-box' }, engineControls()),
    el('div', { id: 'models-box' }, modelsLine()));
}

// "Finish setting up nottee": what is still to do before a meeting can be
// recorded. Shown on the empty home page and at the top of Settings, and
// again when an update needs something; empty when all is done.
export function finishCard({ connected, browserStep }) {
  if (!status) return [];
  const { engine } = status;
  const run = status.setup || {};
  const engineDone = engine.installed && !run.running && !run.unfinished && !engine.outdated && !missingModels(engine) && engine.state !== 'failed';
  if (engineDone && connected) return [];
  const step = (done, title, body) => el('li', { class: `finish-step${done ? ' done' : ''}` }, el('h3', { text: `${done ? '✓ ' : ''}${title}` }), done ? null : body());
  return [el('section', { class: 'finish', 'aria-labelledby': 'finish-h' },
    el('h2', { id: 'finish-h', text: engine.outdated ? 'Finish the update' : 'Finish setting up nottee' }),
    el('ol', {},
      step(engineDone, engine.outdated ? 'Update the recording engine' : 'Install the recording engine', engineControls),
      step(connected, 'Connect your browser', browserStep)))];
}

/* ---------- microphone and computer's sound ---------- */

export function deviceControls() {
  if (!status || !status.engine.installed || status.engine.state !== 'ready') return [el('p', { class: 'hint', text: 'You can choose the microphone and test the sound once the recording engine runs.' })];
  const section = el('div', {});
  const pick = (kind, label, hint) => {
    const options = (setup.devices && setup.devices[kind]) || [];
    const current = status.settings[kind === 'mic' ? 'micDevice' : 'systemDevice'];
    const select = el('select', { id: `dev-${kind}` },
      el('option', { value: '', text: `Windows default${options.find((o) => o.default) ? ` (${options.find((o) => o.default).name})` : ''}`, selected: !current }),
      options.map((o) => el('option', { value: o.name, text: o.name, selected: o.name === current })),
      current && current !== 'none' && !options.some((o) => o.name === current) && el('option', { value: current, text: `${current} (not connected)`, selected: true }),
      el('option', { value: 'none', text: 'Do not record this', selected: current === 'none' }));
    select.addEventListener('change', async () => {
      try {
        await ctx.api('/api/v2/settings', { method: 'PUT', body: { [kind === 'mic' ? 'micDevice' : 'systemDevice']: select.value } });
        await refresh();
        if (setup.meters) await setMeters(true);
        ctx.toast('Saved.');
      } catch (err) { ctx.toast(err.message); }
    });
    return el('div', { class: 'field' }, el('label', { for: `dev-${kind}`, text: label }), select, el('small', { text: hint }));
  };
  if (!setup.devices) {
    ctx.api('/api/v2/devices').then((devices) => { setup.devices = devices; ctx.redrawSettings(); }).catch((err) => ctx.toast(err.message));
  }
  section.append(
    el('div', { class: 'fields' },
      pick('mic', 'Your microphone', 'Your own track. Saved at once.'),
      pick('system', 'What the computer plays', 'The other people. Saved at once.')),
    el('div', { class: 'formrow' },
      el('button', { class: 'btn', type: 'button', text: setup.meters ? 'Hide live levels' : 'Show live levels', disabled: Boolean(status.recording) || setup.testing, onclick: async () => { await setMeters(!setup.meters); ctx.redrawSettings(); } }),
      el('button', { class: 'btn', type: 'button', text: setup.testing ? 'Recording 5 seconds…' : 'Test recording (5 seconds)', disabled: Boolean(status.recording) || setup.testing, onclick: testRecording }),
      el('button', { class: 'btn', type: 'button', text: 'Look for devices again', onclick: async () => { setup.devices = null; ctx.redrawSettings(); } })),
    el('div', { id: 'setup-meters', class: 'setup-meters' }),
  );
  if (setup.test) {
    const t = setup.test;
    const row = (track, label) => {
      const info = t.tracks[track];
      if (info && info.off) return el('p', { class: 'hint', text: `${label}: switched off above, not recorded.` });
      if (!info || !info.recorded) return el('p', { class: 'rec-note warn', text: `${label}: NOT recorded. ${info && info.error ? info.error : 'No device could be opened.'}` });
      return el('p', { class: info.heard ? 'seen ok' : 'rec-note warn' },
        `${label} (${info.device}): ${info.heard ? 'sound was recorded.' : 'recorded, but it was silent.'} `,
        el('audio', { controls: true, preload: 'none', src: `/api/v2/test/audio/${track}?t=${t.at}` }));
    };
    section.append(el('div', { class: 'panel' }, el('h3', { text: 'Test recording' }), row('mic', 'Your microphone'), row('system', 'The computer\'s sound'),
      el('p', { class: 'hint', text: 'Play both. If the computer\'s sound is silent, make sure something was playing during the test.' })));
  }
  setTimeout(updateSetupMeters, 0);
  return [section];
}

async function setMeters(on) {
  try {
    await ctx.api('/api/v2/monitor', { method: 'POST', body: { on } });
    setup.meters = on;
    if (!on) levels = null;
  } catch (err) { ctx.toast(err.message); }
}

async function testRecording() {
  setup.testing = true;
  setup.test = null;
  ctx.redrawSettings();
  try {
    const result = await ctx.api('/api/v2/test', { method: 'POST', body: { seconds: 5 } });
    setup.test = { ...result, at: Date.now() };
  } catch (err) { ctx.toast(err.message); }
  setup.testing = false;
  setup.meters = false;
  ctx.redrawSettings();
}

/* ---------- Settings ---------- */

// The fields for the forms in app.js. `values()` is what saveSettings() stores.
export function recordingFields() {
  if (!status) return null;
  const s = status.settings;
  const language = el('select', { id: 'v2-language' }, LANGUAGES.map(([value, label]) => el('option', { value, text: label, selected: value === s.language })));
  const task = el('select', { id: 'v2-task' },
    el('option', { value: 'translate', text: 'Everything in English', selected: s.task === 'translate' }),
    el('option', { value: 'transcribe', text: 'As spoken, in the original languages', selected: s.task === 'transcribe' }));
  const keep = el('input', { id: 'v2-keep', type: 'checkbox', checked: Boolean(s.keepOriginal) });
  const hints = el('input', { id: 'v2-hints', type: 'text', maxlength: '1000', value: s.hints || '', placeholder: 'For example: Kozhikode, Thrissur, Harikumar' });
  const { on, card } = status.secondPass || { on: false, card: false };
  const second = el('input', { id: 'v2-second', type: 'checkbox', checked: on });
  const nameHints = el('input', { id: 'v2-name-hints', type: 'checkbox', checked: s.nameHints !== false });
  return {
    main: [
      el('div', { class: 'field' }, el('label', { for: 'v2-language', text: 'Language spoken in your meetings' }), language),
      el('div', { class: 'field' }, el('label', { for: 'v2-task', text: 'Write the transcript' }), task),
      el('div', { class: 'field' }, el('label', { for: 'v2-hints', text: 'Names to spell your way' }), hints, el('small', { text: 'Separated by commas. A name Whisper writes almost like one of these is corrected to it. Used from the next transcript on.' })),
    ],
    second: el('div', { class: 'second-pass' },
      el('label', { class: 'check' }, second, 'Listen again to parts without words (second pass)'),
      el('small', { class: 'hint', text: `Whisper skips some speech. Each such part is heard twice more, and its words are added when both times say nearly the same. What stays unclear is offered in “Edit transcript”. ${card ? 'It adds a few minutes to a long meeting.' : 'It is off at first here, because no NVIDIA graphics card is in use: without one it can take very long.'}` })),
    more: [
      el('label', { class: 'check' }, nameHints, 'Also use the names in People and in the captions'),
      el('label', { class: 'check' }, keep, 'Also keep the text as spoken (takes twice as long; weak at written Malayalam)'),
    ],
    values: () => ({ language: language.value, task: task.value, keepOriginal: keep.checked, hints: hints.value, nameHints: nameHints.checked, secondPass: second.checked === on ? undefined : second.checked }),
  };
}

export function audioFields() {
  if (!status) return null;
  const s = status.settings;
  const retention = el('select', { id: 'v2-retention' }, RETENTION.map(([value, label]) => el('option', { value, text: label, selected: value === s.retention })));
  const retentionHint = el('small', { text: (RETENTION.find(([value]) => value === s.retention) || RETENTION[0])[2] });
  retention.addEventListener('change', () => { retentionHint.textContent = RETENTION.find(([value]) => value === retention.value)[2]; });
  const storage = el('small', { text: '' });
  ctx.api('/api/v2/storage').then((info) => { storage.textContent = `Recordings use ${megabytes(info.audioBytes)} on this computer right now.`; }).catch(() => {});
  return {
    main: [el('div', { class: 'field' }, el('label', { for: 'v2-retention', text: 'Audio of labelled meetings' }), retention, retentionHint,
      el('small', { text: 'Until you mark a meeting as labelled, its audio is kept lossless.' }), storage)],
    values: () => ({ retention: retention.value }),
  };
}

export async function saveSettings(values) {
  await ctx.api('/api/v2/settings', { method: 'PUT', body: values });
  await refresh();
}

// True when the recording engine waits for the owner (the mark on its tab).
export function engineNeedsYou() {
  if (!status) return true;
  const { engine } = status;
  const run = status.setup || {};
  return !run.running && Boolean(!engine.installed || run.unfinished || engine.outdated || engine.state === 'failed' || (engine.state === 'ready' && missingModels(engine)));
}

/* ---------- what the menus use ---------- */

// The menus of the reader (reader-menus.js) use what its buttons use.
// The button: the selection as a meeting of its own, or the panel alone.
function splitHere() {
  const spans = picked();
  if (spans.length === 1) split.open(spans[0].a, spans[0].b);
  else split.open();
}

export const readerTools = {
  splitHere, splitAt: (t) => split.open(t), quietSpans, trimDirty, leaveReader, show: (id) => renderReader(id), redraw: () => renderReader(reader.id, null, true), redrawWave: () => drawWave(),
  reader, stamp, duration, RATES, HIGHLIGHTS, view: () => reader.view,
  currentTime, totalSeconds, master, windowSpan, setWindow, zoomBy, zoomToSelection, timeAtX, laneAt, lineInLane, cutAt,
  picked, clearSelection, selectionChanged, selectSpan, loopSelection, copyPicked, pickedLines, markPickedLines, cutSelection, keepOnlySelection, restoreCut, restoreSpan, changeCuts, lineIsCut, pickLine,
  seek, playLoop, togglePlay, stopPlayback, setRate, exportAudio, exportSpans, soloSpeaker, skipSpeaker, selectSpeaker,
  whisperHere: () => {
    const all = ((status && status.models && status.models.list) || []).filter((m) => m.there).map((m) => m.id);
    const first = reader.view.whisper && all.includes(reader.view.whisper.model) ? reader.view.whisper.model : (status && status.models && status.models.used) || 'medium';
    return [first, ...all.filter((m) => m !== first)].slice(0, 2);
  },
  applyHear, silenceSpeaker, changed: () => { didDeed(); return renderReader(reader.id, null, true); },
  clusterColor, undoDeed, playControls, sizeCanvas, rulerStep, fine, editWords, wordsSaved: () => { reader.editing = null; didDeed(); return renderReader(reader.id, null, true); },
  jumpToLine, pickText, editLine, reviewLine, markLine, noteLine, moveLine, nameSpeaker, speakerAct,
};
