// nottee web GUI, recording: the recording bar, the waveform reader with
// speaker labelling, the People page, and the recording parts of Setup and
// Settings.
//
// app.js calls into this module through a handful of hooks and passes its
// helpers to init().
// Everything that came out of a meeting is inserted with textContent.

const COLORS = ['#2b4cd9', '#c2357e', '#0e8f86', '#d9691e', '#7a4bd1', '#6e8b1c', '#d13b3b', '#3d7fb8'];
const SELF_COLOR = '#1b7a4a';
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
const reader = { id: '', view: null, peaks: null, audio: {}, playing: false, span: 0, left: 0, sel: null, cuts: [], savedCuts: '[]', undo: [], redo: [], drafts: new Map(), drag: null, hideCut: false, hear: 'both', current: -1, editing: null, raf: 0, showOriginal: false, canvas: null, keyHandler: null, show: 'both', hasAudio: false };
const setup = { devices: null, meters: false, test: null, testing: false, log: [], logFor: '', reached: 0 };
let people = { list: null, samples: new Map(), open: '' };

const recbar = () => document.getElementById('recbar');

export function init(context) {
  ctx = context;
}

// Called by app.js whenever it reloads its settings.
export async function refresh() {
  try {
    status = await ctx.api('/api/v2/status');
  } catch {
    status = null;
  }
  jobs.clear();
  for (const job of (status && status.jobs) || []) jobs.set(job.id, job);
  if (status && status.recording && status.recording.status) levels = status.recording.status;
  else if (status && status.monitor) levels = status.monitor;
  else levels = null;
  // The browser tab says so while a recording runs.
  document.title = status && status.recording ? '● REC nottee' : 'nottee';
  // The output of an engine setup that started before this page was opened.
  const run = status && status.setup;
  if (run && run.startedAt && setup.logFor !== run.startedAt) {
    setup.logFor = run.startedAt;
    try { setup.log = (await ctx.api('/api/v2/setup')).lines || []; } catch { setup.log = []; }
  }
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
  if (engine.state === 'setup') {
    kids.push(el('p', { class: 'rec-note warn' }, 'Setting up the recording engine. Nothing is recorded until it has finished. ', el('a', { href: '#/setup', text: 'See Setup.' })));
  } else if (status.setup && status.setup.unfinished) {
    kids.push(el('p', { class: 'rec-note warn' }, 'The setup of the recording engine is not finished. Nothing is recorded until it is. ', el('a', { href: '#/setup', text: 'See Setup.' })));
  } else if (engine.state === 'missing' || !engine.installed) {
    kids.push(el('p', { class: 'rec-note warn' }, 'The recording engine is not installed. ', el('a', { href: '#/setup', text: 'See Setup.' })));
  } else if (engine.state === 'failed') {
    kids.push(el('p', { class: 'rec-note warn', text: engine.error || 'The recording engine stopped.' }));
  } else if (engine.state !== 'ready') {
    kids.push(el('p', { class: 'rec-note', text: 'Starting the recording engine…' }));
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
  } else if (event.type === 'v2:setup') {
    setup.log.push(event.line);
    if (setup.log.length > 600) setup.log.shift();
    const box = document.getElementById('setup-log');
    if (box) {
      const atEnd = box.scrollTop + box.clientHeight >= box.scrollHeight - 30;
      box.textContent = setup.log.join('\n');
      if (atEnd) box.scrollTop = box.scrollHeight;
    }
  } else if (event.type === 'v2:setup-progress') {
    if (status && status.setup) status.setup.progress = event.progress;
    setup.reached = event.progress.fraction;
    showSetupProgress(event.progress);
  } else if (event.type === 'v2:status') {
    refresh().then(() => { if (window.location.hash.startsWith('#/setup')) ctx.rerenderSetup(); });
  }
}

// A meeting that was not recorded is read from Meet's captions. This is the
// note above them that says why there is no recording.
export function captionsNote(meeting) {
  if (!meeting || !meeting.v2 || meeting.v2.state !== 'not-recorded') return null;
  return el('p', { class: 'banner warn', style: { 'margin-top': '1.25rem' }, text: `${meeting.v2.error || 'This meeting was not recorded.'} What you see below are the captions Google Meet showed.` });
}

// One line under a meeting in the list.
export function listMeta(m) {
  if (!m.v2) return '';
  const job = jobs.get(m.id);
  const when = ctx.clock(m.startedAt, false);
  if (m.v2.state === 'recording') return `Recording since ${when}`;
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
  reader.sel = null;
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
    ctx.main.replaceChildren(el('div', { class: 'page doc' }, el('a', { class: 'back', href: '#/', text: 'All meetings' }), el('h1', { text: 'This meeting is gone' }), el('p', { class: 'lede', text: err.message })));
    return;
  }
  if (turn !== ctx.state.turn) return;
  const sameMeeting = reader.id === id;
  // Transcribed again: the lines are other lines, so nothing "was just heard".
  if (!sameMeeting || !reader.view || !sameLines(reader.view.lines, view.lines)) { reader.line = -1; reader.heard = null; }
  const position = sameMeeting ? currentTime() : 0;
  const wasPlaying = sameMeeting && reader.playing;
  const scroll = sameMeeting ? ctx.main.scrollTop : 0;
  const atBottom = sameMeeting && ctx.main.scrollHeight - ctx.main.scrollTop - ctx.main.clientHeight < 140;
  if (!sameMeeting) { leaveReader(); reader.span = 0; reader.left = 0; reader.showOriginal = false; reader.current = -1; reader.line = -1; }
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
  ctx.state.currentId = id;

  const hasAudio = Boolean(view.audio && (view.audio.mic || view.audio.system));
  const audioKey = hasAudio ? `${view.audio.format || 'flac'}:${view.audio.durationMs}` : '';
  if (hasAudio && reader.audioKey !== `${id}:${audioKey}`) {
    for (const audio of Object.values(reader.audio)) { audio.pause(); audio.removeAttribute('src'); audio.load(); }
    reader.audio = {};
    reader.playing = false;
    for (const track of ['mic', 'system']) {
      if (!view.audio[track]) continue;
      const audio = new Audio();
      audio.preload = 'metadata';
      audio.src = `/api/v2/meetings/${id}/audio/${track}?v=${encodeURIComponent(audioKey)}`;
      audio.addEventListener('ended', () => {
        if (track !== masterTrack()) return;
        if (reader.loop && reader.playing) { const at = reader.loop.a; stopPlayback(); seek(at, true, true); } else stopPlayback();
      });
      reader.audio[track] = audio;
    }
    reader.audioKey = `${id}:${audioKey}`;
    reader.peaks = null;
    let peaks = null;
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

  const typed = typedInReader();
  ctx.main.replaceChildren(buildReader(view));
  restoreTyped(typed);
  reader.stale = false;
  reader.current = -1;
  reader.aim = undefined;
  markCutLines();
  updateTrimBar();
  drawWave();
  if (!reader.keyHandler) {
    reader.keyHandler = onKey;
    document.addEventListener('keydown', reader.keyHandler);
  }
  if (focusSeq != null) jumpToLine(focusSeq, true);
  else if (keepPosition) {
    // While live captions arrive, a reader at the bottom stays at the bottom.
    ctx.main.scrollTop = atBottom && view.captions && view.captions.length ? ctx.main.scrollHeight : scroll;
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
  if (line.track === 'mic') return SELF_COLOR;
  if (line.personId) {
    const person = view.people.find((p) => p.id === line.personId);
    if (person) return person.color;
  }
  const cluster = view.clusters.find((c) => c.id === line.cluster);
  return cluster ? COLORS[(cluster.number - 1 + COLORS.length) % COLORS.length] : '#888';
}

function clusterColor(view, cluster) {
  if (cluster.color) return cluster.color;
  return COLORS[(cluster.number - 1 + COLORS.length) % COLORS.length];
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

  const page = el('div', { class: 'page wide' }, el('a', { class: 'back', href: '#/', text: 'All meetings' }), el('div', { class: 'title-row' }, ctx.editableTitle(id, view.title)), facts, actions);

  // What state the recording is in, and anything that went wrong.
  const notes = el('div', { class: 'notes' });
  if (state === 'recording') {
    notes.append(el('div', { class: 'banner live', id: 'reader-live' }));
  } else if (state === 'transcribing' || state === 'recorded') {
    const job = view.job || jobs.get(id) || { progress: 0, step: 'Waiting to transcribe' };
    const box = el('div', { class: 'banner', id: 'reader-job' });
    notes.append(box);
    fillJobBanner(box, id, job);
    if (view.v2.error) notes.append(el('p', { class: 'banner warn', text: view.v2.error }));
  } else if (state === 'error') {
    notes.append(el('p', { class: 'banner warn', role: 'alert', text: view.v2.stopped ? view.v2.error : `The transcription failed: ${view.v2.error}` }));
  } else if (state === 'not-recorded') {
    notes.append(el('p', { class: 'banner warn', text: `${view.v2.error || 'This meeting was not recorded.'}` }));
  }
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
  if (notes.childElementCount) page.append(notes);

  if (reader.editing && reader.editing.kind === 'transcribe') page.append(transcribeForm(view));

  if (hasAudio) page.append(...wavePanel(view, seconds));
  if (view.clusters.length || lines.some((l) => l.track === 'mic')) page.append(speakerPanel(view));

  if (lines.length) {
    const showOriginal = reader.showOriginal && view.original.length;
    const script = el('section', { class: 'script', 'aria-label': 'Transcript' });
    const head = el('div', { class: 'script-head' },
      el('span', { text: view.whisper ? `Whisper ${view.whisper.model}, ${view.whisper.task === 'translate' ? 'written in English' : 'as spoken'}${view.whisper.detected ? `, heard ${view.whisper.detected}` : ''}${view.whisper.device === 'cpu' ? ', on the processor' : ''}.` : '' }),
      view.whisper && view.whisper.hints && el('span', { title: view.whisper.hints, text: ` Given ${ctx.plural(view.whisper.hints.split(' ').length, 'word')} of name hints.` }),
      view.echo && view.echo.echo && el('span', { text: ` Loudspeaker echo removed from your track${view.echo.droppedLines ? ` (${ctx.plural(view.echo.droppedLines, 'repeated line')} dropped)` : ''}.` }),
      view.original.length > 0 && el('button', { class: 'linkish', type: 'button', text: showOriginal ? 'Show the English text' : 'Show the text as spoken', onclick: () => { reader.showOriginal = !reader.showOriginal; renderReader(id, null, true); } }),
    );
    script.append(head);
    const captionLines = view.captionLines || [];
    const show = captionLines.length ? reader.show : 'whisper';
    reader.hasAudio = hasAudio;
    if (captionLines.length && !showOriginal) {
      const choice = (value, text, title) => el('button', { class: `btn small${show === value ? ' on' : ''}`, type: 'button', 'aria-pressed': String(show === value), title, text, onclick: () => { reader.show = value; renderReader(id, null, true); } });
      script.append(el('div', { class: 'show-row', role: 'group', 'aria-label': 'What to show' },
        choice('both', 'Transcript with Meet captions', 'Under each line, the caption Meet showed at that moment'),
        choice('whisper', 'Transcript only', 'Only the transcript made from the recording'),
        choice('captions', 'Meet captions only', `The ${ctx.plural(captionLines.length, 'caption line')} Meet showed, placed on the recording`)));
    }
    if (view.whisper && !showOriginal && show !== 'captions') {
      script.append(el('p', { class: 'review-sum', id: 'review-sum', text: reviewSummary(view.review) }));
    }
    if (showOriginal) {
      for (const line of view.original) {
        script.append(el('div', { class: 'line', style: { '--c': line.track === 'mic' ? SELF_COLOR : '#888' } },
          hasAudio ? lineSide(`o${line.track}${line.start}`, line.start, line.end) : el('time', { text: stamp(line.start) }),
          el('div', {}, el('div', { class: 'who', text: line.track === 'mic' ? view.selfName : 'Others' }), el('p', { text: line.text }))));
      }
    } else if (show === 'captions') {
      for (const caption of captionLines) script.append(captionRow(view, caption, hasAudio));
    } else {
      // Captions that fall between two lines of the transcript get a row of their own.
      const loose = show === 'both' ? captionLines.filter((c) => c.line == null) : [];
      let next = 0;
      for (const line of lines) {
        while (next < loose.length && loose[next].start < line.start) { script.append(captionRow(view, loose[next], hasAudio)); next += 1; }
        script.append(lineRow(view, line, hasAudio));
      }
      for (; next < loose.length; next += 1) script.append(captionRow(view, loose[next], hasAudio));
    }
    page.append(script);
  } else if (state === 'done') {
    page.append(el('p', { class: 'no-captions', style: { 'margin-top': '2rem' }, text: 'Nothing was said in this recording.' }));
  } else if (view.captions && view.captions.length) {
    // Live view: Meet's captions, until the recording has been transcribed.
    const script = el('section', { class: 'script', 'aria-label': 'Live captions' },
      el('div', { class: 'script-head', text: state === 'recording'
        ? 'Live captions from Meet. The transcript made from the recording replaces this view when the meeting ends.'
        : 'Captions from Meet. The transcript made from the recording is not ready yet.' }));
    const names = [...new Set(view.captions.map((c) => c.speaker))];
    for (const caption of view.captions) {
      script.append(el('div', { class: 'line', style: { '--c': COLORS[names.indexOf(caption.speaker) % COLORS.length] } },
        el('time', { datetime: caption.at, text: ctx.clock(caption.at) }),
        el('div', {}, el('div', { class: 'who', text: caption.speaker }), el('p', { text: caption.text.trim() }))));
    }
    page.append(script);
  }
  return page;
}

function reviewSummary(review) {
  if (!review || !review.total) return '';
  if (!review.checked) return `No line checked by ear yet (${review.total} in all). Listen to a line, then say which text is closer: W for Whisper, M for Meet, E to type it yourself.`;
  return `Checked by ear: ${review.checked} of ${review.total} lines. Whisper closer: ${review.whisper}. Meet closer: ${review.captions}. Typed by you: ${review.edited}.`;
}

// A caption Meet showed, placed on the recording (about a second late).
function captionRow(view, caption, hasAudio) {
  return el('div', { class: 'line meet-row', id: `c${caption.seq}`, 'data-start': String(caption.start), 'data-end': String(caption.end), style: { '--c': caption.self ? SELF_COLOR : '#888' } },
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
    if (reader.editing && reader.editing.kind === 'text' && reader.editing.seq === seq) reader.editing = null;
    redrawLine(seq);
    const sum = document.getElementById('review-sum');
    if (sum) sum.textContent = reviewSummary(view.review);
    afterTyping();
  } catch (err) { ctx.toast(err.message); }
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
  fresh.classList.toggle('cut', lineIsCut(line.start, line.end));
  markLoop();
  const box = fresh.querySelector('textarea');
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

function lineRow(view, line, hasAudio) {
  const editing = reader.editing && reader.editing.kind === 'move' && reader.editing.seq === line.seq;
  const typing = reader.editing && reader.editing.kind === 'text' && reader.editing.seq === line.seq;
  const both = reader.show === 'both' && (view.captionLines || []).length > 0;
  const who = el('div', { class: 'who' },
    el('span', { text: line.speaker }),
    line.labelSource === 'auto' && el('span', { class: 'tag', title: 'Recognised by voice. Confirm or correct it in the speaker list above.', text: `voice match ${percent(line.confidence)}` }),
    line.track === 'system' && el('button', { class: 'linkish small', type: 'button', title: 'This line belongs to someone else', text: 'not them', onclick: () => { reader.editing = editing ? null : { kind: 'move', seq: line.seq }; renderReader(view.id, null, true); } }),
  );
  const body = el('div', {}, who, el('p', {}, ctx.highlight(line.text, ctx.state.query)));
  // What the other source said: Meet's caption, and Whisper's own text when
  // the line now reads differently.
  if (line.review && line.whisperText && line.whisperText !== line.text) body.append(el('p', { class: 'alt' }, el('span', { class: 'alt-src', text: 'Whisper ' }), line.whisperText));
  if (both && line.caption && line.caption !== line.text) body.append(el('p', { class: 'alt' }, el('span', { class: 'alt-src', text: 'Meet ' }), line.caption));
  if (typing) body.append(textForm(view, line));
  else { const controls = reviewControls(view, line); if (controls) body.append(controls); }
  if (editing) {
    const select = el('select', { class: 'btn', 'aria-label': 'Move this line to' },
      el('option', { value: '', text: 'Move this line to…' }),
      view.clusters.filter((c) => c.id !== line.cluster).map((c) => el('option', { value: String(c.id), text: c.name })),
      el('option', { value: 'new', text: 'Someone not in the list (new speaker)' }));
    select.addEventListener('change', async () => {
      if (!select.value) return;
      try {
        await ctx.api(`/api/v2/meetings/${view.id}/segments/${line.seq}/move`, { method: 'POST', body: { cluster: select.value === 'new' ? 'new' : Number(select.value) } });
        reader.editing = null;
        await renderReader(view.id, null, true);
      } catch (err) { ctx.toast(err.message); }
    });
    body.append(el('div', { class: 'inline-form' }, select, el('button', { class: 'btn', type: 'button', text: 'Cancel', onclick: () => { reader.editing = null; renderReader(view.id, null, true); } })));
  }
  return el('div', { class: 'line', id: `l${line.seq}`, 'data-start': String(line.start), 'data-end': String(line.end), style: { '--c': colorOf(view, line) } },
    hasAudio ? lineSide(`l${line.seq}`, line.start, line.end) : el('time', { text: stamp(line.start) }),
    body);
}

// The left side of a line: its time (plays on from there) and a button that
// plays just this line, over and over, until it is pressed again.
function lineSide(key, start, end) {
  return el('div', { class: 'line-side' },
    el('button', { class: 'tstamp', type: 'button', title: 'Play on from here', text: stamp(start), onclick: () => seek(start, true) }),
    el('button', { class: 'line-play', type: 'button', 'data-loop': key, 'aria-pressed': 'false', title: 'Play only this line, in a loop', 'aria-label': `Play only the line at ${stamp(start)}, in a loop`, text: '▶', onclick: () => playLoop(key, start, end) }));
}

function transcribeForm(view) {
  const options = view.whisperOptions || { language: 'auto', task: 'translate' };
  const language = el('select', { id: 're-language' }, LANGUAGES.map(([value, label]) => el('option', { value, text: label, selected: value === options.language })));
  const task = el('select', { id: 're-task' },
    el('option', { value: 'translate', text: 'Everything in English', selected: options.task === 'translate' }),
    el('option', { value: 'transcribe', text: 'As spoken, in the original languages', selected: options.task === 'transcribe' }));
  return el('form', { class: 'panel', onsubmit: async (event) => {
    event.preventDefault();
    try {
      await ctx.api(`/api/v2/meetings/${view.id}/transcribe`, { method: 'POST', body: { language: language.value, task: task.value } });
      reader.editing = null;
      ctx.toast('Transcribing again. Speaker names of this meeting are set anew.');
      await renderReader(view.id, null, true);
    } catch (err) { ctx.toast(err.message); }
  } },
    el('h2', { text: 'Transcribe again' }),
    el('p', { class: 'hint', text: 'Runs Whisper on the recording once more. The speakers of this meeting are worked out anew, so names you gave here have to be confirmed again; people you already named are recognised by voice.' }),
    el('div', { class: 'field' }, el('label', { for: 're-language', text: 'Language spoken' }), language),
    el('div', { class: 'field' }, el('label', { for: 're-task', text: 'Write the transcript' }), task),
    el('div', { class: 'formrow' }, el('button', { class: 'btn primary', type: 'submit', text: 'Transcribe again' }), el('button', { class: 'btn', type: 'button', text: 'Cancel', onclick: () => { reader.editing = null; renderReader(view.id, null, true); } })),
  );
}

/* ---------- waveform editor, trimming and playback ---------- */

// The waveform works like the one in an audio editor: a time ruler, zoom and
// an overview strip, a selection made by dragging, and cuts. A cut is only a
// pair of times; the recording itself is never changed. Cuts are edited here
// as a draft (with undo) and stored on the meeting by "Save trim".

const RULER = 20;       // height of the time ruler, CSS pixels
const LANES = 108;      // height of the two tracks together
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
  reader.undo.push(copyCuts(reader.cuts));
  if (reader.undo.length > 200) reader.undo.shift();
  reader.redo = [];
  reader.cuts = tidyCuts(next);
  afterCutsChanged();
}

function afterCutsChanged() {
  markCutLines();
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
    if (node) node.classList.toggle('cut', lineIsCut(caption.start, caption.end));
  }
  const script = document.querySelector('.script');
  if (script) script.classList.toggle('hide-cut', Boolean(reader.hideCut));
  const toggle = document.getElementById('trim-hide');
  if (toggle) {
    toggle.hidden = !any;
    toggle.textContent = reader.hideCut ? 'Show the trimmed lines' : 'Hide the trimmed lines';
  }
}

function cutSelection() {
  const sel = reader.sel;
  if (!sel || sel.b - sel.a < 0.05) { ctx.toast('Drag over the waveform to select what to cut.'); return; }
  reader.sel = null;
  reader.playUntil = 0;
  changeCuts([...reader.cuts, { start: sel.a, end: sel.b }]);
}

function keepOnlySelection() {
  const sel = reader.sel;
  if (!sel || sel.b - sel.a < 0.05) { ctx.toast('Drag over the part of the meeting you want to keep.'); return; }
  reader.sel = null;
  reader.playUntil = 0;
  changeCuts([...reader.cuts, { start: 0, end: sel.a }, { start: sel.b, end: totalSeconds() }]);
}

// Bring back whatever is cut inside the selection, or the cut under the playhead.
function restoreCut() {
  let from;
  let to;
  if (reader.sel && reader.sel.b - reader.sel.a >= 0.05) { from = reader.sel.a; to = reader.sel.b; } else {
    const cut = cutAt(currentTime());
    if (!cut) { ctx.toast('Click a cut (the hatched part) to choose what to bring back.'); return; }
    from = cut.start; to = cut.end;
  }
  const next = [];
  for (const c of reader.cuts) {
    if (c.end <= from || c.start >= to) { next.push(c); continue; }
    if (c.start < from) next.push({ start: c.start, end: from });
    if (c.end > to) next.push({ start: to, end: c.end });
  }
  changeCuts(next);
}

function undoTrim() {
  if (!reader.undo.length) return;
  reader.redo.push(copyCuts(reader.cuts));
  reader.cuts = reader.undo.pop();
  afterCutsChanged();
}

function redoTrim() {
  if (!reader.redo.length) return;
  reader.undo.push(copyCuts(reader.cuts));
  reader.cuts = reader.redo.pop();
  afterCutsChanged();
}

function discardTrim() {
  if (!trimDirty()) return;
  reader.undo.push(copyCuts(reader.cuts));
  reader.redo = [];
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

// Mark every stretch where both tracks stay quiet for at least `seconds`.
// Half a second of quiet is left on each side so that words are not clipped.
function cutSilences(seconds) {
  const peaks = reader.peaks;
  const total = totalSeconds();
  if (!peaks || !total) { ctx.toast('This recording has no waveform to search.'); return; }
  const perSecond = peaks.perSecond || 25;
  const tracks = ['mic', 'system'].map((t) => peaks[t]).filter((d) => d && d.length);
  if (!tracks.length) return;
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
      if (end - start >= seconds) found.push({ start: start === 0 ? 0 : start + 0.5, end: end >= total - 0.05 ? total : end - 0.5 });
      from = -1;
    }
  }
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
  const sel = reader.sel;
  if (!sel || sel.b - sel.a < 0.05) return;
  const pad = (sel.b - sel.a) * 0.1;
  setWindow(sel.a - pad, sel.b - sel.a + pad * 2);
}

const timeAtX = (clientX) => {
  const box = reader.canvas.getBoundingClientRect();
  return clamp(reader.left + ((clientX - box.left) / box.width) * windowSpan(), 0, totalSeconds());
};

/* ----- building the panel ----- */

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
      silence),
    el('span', { class: 'trim-group' },
      button('trim-undo', 'Undo', 'Undo the last trim change (Ctrl+Z)', undoTrim),
      button('trim-redo', 'Redo', 'Redo (Ctrl+Y)', redoTrim)),
    el('span', { class: 'trim-group trim-save' },
      button('trim-save', 'Save trim', 'Store the cuts with the meeting (Ctrl+S). The recording itself is not changed.', saveTrim, 'btn small primary'),
      button('trim-discard', 'Discard changes', 'Go back to the trim that is saved', discardTrim)),
  );

  const play = el('button', { class: 'btn primary', id: 'play', type: 'button', text: reader.playing ? 'Pause' : 'Play', onclick: () => togglePlay() });
  const hear = el('select', { class: 'btn', 'aria-label': 'Which track to hear' },
    el('option', { value: 'both', text: 'Hear both', selected: reader.hear === 'both' }),
    el('option', { value: 'mic', text: 'Hear only you', selected: reader.hear === 'mic', disabled: !view.audio.mic }),
    el('option', { value: 'system', text: 'Hear only the others', selected: reader.hear === 'system', disabled: !view.audio.system }));
  hear.addEventListener('change', () => { reader.hear = hear.value; applyHear(); });

  // Three parts: the tools, then the waveform with the play controls, which
  // stays at the top of the page while the transcript scrolls under it, then
  // the notes that scroll away.
  return [
    el('div', { class: 'wavepanel' }, tools),
    el('section', { class: 'wave-stick', 'aria-label': 'Recording' },
      el('div', { class: 'wave-box' },
        el('span', { class: 'wave-lane', style: { top: `${RULER + 2}px` }, text: view.selfName }),
        el('span', { class: 'wave-lane', style: { top: `${RULER + LANES / 2 + 2}px` }, text: 'Others' }),
        canvas),
      overview,
      el('div', { class: 'wave-controls' }, play, el('span', { class: 'wave-time', id: 'wave-time', text: `${stamp(0)} / ${stamp(seconds)}` }), hear,
        el('p', { class: 'trim-status' },
          el('span', { id: 'trim-sel' }),
          el('span', { id: 'trim-sum' }),
          el('button', { class: 'linkish small', id: 'trim-hide', type: 'button', hidden: true, onclick: () => { reader.hideCut = !reader.hideCut; markCutLines(); } })))),
    el('div', { class: 'wave-notes' },
      el('div', { class: 'wave-now', id: 'wave-now', 'aria-live': 'off' }),
      el('p', { class: 'hint', text: 'Space plays and pauses, arrows move 5 s (with Shift 1 s), up and down jump between lines. The ▶ next to a line plays only that line, in a loop. Drag on the waveform to select, I and O set the start and end of the selection at the playhead, Delete cuts it, Esc clears it. N names the speaker. W, M and E check the line with the bar at its left edge: the line being played, or, for the first moment of a new line, the one just heard.' })),
  ];
}

function updateTrimBar() {
  const sel = reader.sel && reader.sel.b - reader.sel.a >= 0.05 ? reader.sel : null;
  const dirty = trimDirty();
  const total = totalSeconds();
  const set = (id, disabled) => { const node = document.getElementById(id); if (node) node.disabled = disabled; };
  set('zoom-out', windowSpan() >= total);
  set('zoom-fit', windowSpan() >= total);
  set('zoom-in', windowSpan() <= Math.min(MIN_SPAN, total));
  set('zoom-sel', !sel);
  set('trim-cut', !sel);
  set('trim-keep', !sel);
  set('trim-restore', !(sel ? reader.cuts.some((c) => c.end > sel.a && c.start < sel.b) : cutAt(currentTime())));
  set('trim-undo', !reader.undo.length);
  set('trim-redo', !reader.redo.length);
  set('trim-save', !dirty || Boolean(reader.savingTrim));
  set('trim-discard', !dirty);
  const selText = document.getElementById('trim-sel');
  if (selText) selText.textContent = sel ? `Selection ${fine(sel.a)} to ${fine(sel.b)} (${lengthOf(sel.b - sel.a)}). ` : '';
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

function wavePointer(canvas) {
  canvas.addEventListener('pointerdown', (event) => {
    if (event.button !== 0 || !totalSeconds()) return;
    const t = timeAtX(event.clientX);
    const grabbed = edgeAt(event.clientX);
    reader.drag = grabbed
      ? { ...grabbed, x: event.clientX, moved: true, before: copyCuts(reader.cuts) }
      : { kind: 'new', x: event.clientX, anchor: t, moved: false };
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
    const t = timeAtX(event.clientX);
    if (drag.kind === 'new' && !drag.moved && Math.abs(event.clientX - drag.x) < 4) return;
    drag.moved = true;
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
      reader.playUntil = 0;
    }
    updateTrimBar();
    drawWave();
  });
  const finish = (event) => {
    const drag = reader.drag;
    if (!drag) return;
    reader.drag = null;
    try { canvas.releasePointerCapture(event.pointerId); } catch { /* already released */ }
    if (drag.kind === 'cut') {
      if (drag.changed) {
        reader.undo.push(drag.before);
        reader.redo = [];
        reader.cuts = tidyCuts(reader.cuts);
      }
      afterCutsChanged();
    } else if (drag.kind === 'new' && !drag.moved) {
      // A plain click moves the playhead. On a cut it also selects the cut,
      // so that Restore is one click away.
      const t = timeAtX(event.clientX);
      const cut = cutAt(t);
      reader.sel = cut ? { a: cut.start, b: cut.end } : null;
      reader.playUntil = 0;
      seek(t, false);
      updateTrimBar();
    } else {
      // A new or changed selection: the playhead goes to its start, so that
      // Space plays the selection.
      if (reader.sel && reader.sel.b - reader.sel.a < 0.05) reader.sel = null;
      if (reader.sel && !reader.playing) seek(reader.sel.a, false);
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

function applyHear() {
  for (const [track, audio] of Object.entries(reader.audio)) audio.muted = reader.hear !== 'both' && reader.hear !== track;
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
  const a = Math.max(0, start - 0.15);
  const b = Math.min(total, Math.max(end + 0.2, a + 0.4));
  reader.sel = null;
  reader.loop = { key, a, b };
  seek(a, true, true);
  markLoop();
}

// Show which line is looping, and whether it is playing.
function markLoop() {
  for (const button of document.querySelectorAll('.line-play')) {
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
  reader.playing = true;
  const at = currentTime();
  noteAudition(at);
  // With a selection, Space plays the selection and stops at its end.
  const sel = reader.sel;
  reader.playUntil = !reader.loop && sel && sel.b - sel.a >= 0.05 && at >= sel.a - 0.05 && at < sel.b - 0.1 ? sel.b : 0;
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
    }
  }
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
  // In the view with Meet's captions alone, the caption being said is marked instead.
  const captionsOnly = reader.show === 'captions' && !document.getElementById('review-sum');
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
    if (index >= 0 || (captionsOnly && spoken >= 0)) {
      const node = captionsOnly ? document.getElementById(`c${captions[spoken] ? captions[spoken].seq : ''}`) : document.getElementById(`l${lines[index].seq}`);
      if (node) {
        node.classList.add('now');
        if (reader.playing) {
          const box = node.getBoundingClientRect();
          const frame = ctx.main.getBoundingClientRect();
          const stuck = document.querySelector('.wave-stick');
          const covered = stuck ? stuck.getBoundingClientRect().height : 0;
          if (box.bottom > frame.bottom - 40 || box.top < frame.top + covered + 20) node.scrollIntoView({ block: 'center', behavior: 'auto' });
        }
      }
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
  const canvas = reader.canvas;
  const view = reader.view;
  if (!canvas || !canvas.isConnected || !view) return;
  const total = totalSeconds();
  const holder = canvas.parentElement;
  const cssWidth = Math.max(200, Math.floor(holder.clientWidth));
  const cssHeight = RULER + LANES;
  const g = sizeCanvas(canvas, cssWidth, cssHeight);
  const style = getComputedStyle(document.documentElement);
  const colour = (name, fallback) => style.getPropertyValue(name).trim() || fallback;
  const muted = colour('--line', '#ccc');
  const ink = colour('--ink', '#000');
  const faint = colour('--muted', '#777');
  const surface = colour('--surface', '#fff');
  const action = colour('--action', '#2b4cd9');
  const live = colour('--live', '#d13b3b');
  const lane = LANES / 2;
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
      const height = Math.max(1, Math.sqrt(peak / 255) * (lane - 8));
      g.fillStyle = colours[x] || muted;
      g.fillRect(x, middle - height / 2, 1, height);
    }
  });

  // Cuts: faded and hatched, with an edge you can drag.
  for (const cut of reader.cuts) {
    if (cut.end < left || cut.start > left + span) continue;
    const x0 = Math.max(-2, xOf(cut.start));
    const x1 = Math.min(cssWidth + 2, xOf(cut.end));
    g.globalAlpha = 0.72;
    g.fillStyle = surface;
    g.fillRect(x0, RULER, x1 - x0, LANES);
    g.globalAlpha = 1;
    g.save();
    g.beginPath();
    g.rect(x0, RULER, x1 - x0, LANES);
    g.clip();
    g.globalAlpha = 0.3;
    g.strokeStyle = live;
    g.lineWidth = 1;
    g.beginPath();
    for (let k = x0 - LANES; k < x1; k += 9) { g.moveTo(k, RULER + LANES); g.lineTo(k + LANES, RULER); }
    g.stroke();
    g.restore();
    g.fillStyle = live;
    g.fillRect(x0, RULER - 4, x1 - x0, 4);
    g.fillRect(Math.round(x0), RULER, 1.5, LANES);
    g.fillRect(Math.round(x1) - 1.5, RULER, 1.5, LANES);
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

  // The selection.
  const sel = reader.sel;
  if (sel && sel.b > left && sel.a < left + span) {
    const x0 = Math.max(0, xOf(sel.a));
    const x1 = Math.min(cssWidth, xOf(sel.b));
    g.globalAlpha = 0.2;
    g.fillStyle = action;
    g.fillRect(x0, 0, Math.max(1, x1 - x0), cssHeight);
    g.globalAlpha = 1;
    g.fillStyle = action;
    g.fillRect(Math.round(xOf(sel.a)), 0, 1.5, cssHeight);
    g.fillRect(Math.round(xOf(sel.b)) - 1.5, 0, 1.5, cssHeight);
  }

  // The line that is playing in a loop.
  if (reader.loop && reader.loop.b > left && reader.loop.a < left + span) {
    const x0 = Math.max(0, xOf(reader.loop.a));
    const x1 = Math.min(cssWidth, xOf(reader.loop.b));
    g.fillStyle = ink;
    g.fillRect(x0, RULER - 3, Math.max(2, x1 - x0), 3);
    g.globalAlpha = 0.1;
    g.fillRect(x0, RULER, Math.max(2, x1 - x0), LANES);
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
  const cssWidth = Math.max(200, Math.floor(canvas.parentElement.clientWidth));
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
  if (reader.sel) {
    g.globalAlpha = 0.3;
    g.fillStyle = colours.action;
    g.fillRect(xOf(reader.sel.a), 0, Math.max(1, xOf(reader.sel.b) - xOf(reader.sel.a)), OVERVIEW);
  }
  g.globalAlpha = 1;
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
  if ((reader.id && trimDirty()) || reader.drafts.size) { event.preventDefault(); event.returnValue = ''; }
});

function jumpToLine(seq, flash) {
  const node = document.getElementById(`l${seq}`);
  if (!node) return;
  node.scrollIntoView({ block: 'center', behavior: 'auto' });
  if (flash) { node.classList.add('flash'); setTimeout(() => node.classList.remove('flash'), 1800); }
}

function onKey(event) {
  if (!reader.view || event.altKey) return;
  const target = event.target;
  if (target && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName))) return;
  const lines = reader.view.lines;
  const hasAudio = Boolean(master());
  const letter = event.key.toLowerCase();
  if (event.ctrlKey || event.metaKey) {
    // Trim editing: undo, redo, save.
    if (!hasAudio || !reader.canvas || !reader.canvas.isConnected) return;
    if (letter === 'z' && !event.shiftKey) { event.preventDefault(); undoTrim(); }
    else if (letter === 'y' || (letter === 'z' && event.shiftKey)) { event.preventDefault(); redoTrim(); }
    else if (letter === 's') { event.preventDefault(); if (trimDirty()) saveTrim(); }
    return;
  }
  if (hasAudio && (event.key === 'Delete' || event.key === 'Backspace') && reader.sel) {
    event.preventDefault();
    cutSelection();
  } else if (hasAudio && event.key === 'Escape' && reader.sel && !reader.editing) {
    reader.sel = null;
    reader.playUntil = 0;
    updateTrimBar();
    drawWave();
  } else if (hasAudio && (letter === 'i' || letter === 'o')) {
    // Mark the start (I) or the end (O) of the selection where the playhead is.
    event.preventDefault();
    const now = currentTime();
    const sel = reader.sel || { a: now, b: now };
    reader.sel = letter === 'i' ? { a: now, b: Math.max(now, sel.b) } : { a: Math.min(now, sel.a), b: now };
    reader.playUntil = 0;
    updateTrimBar();
    drawWave();
  } else if (hasAudio && (event.key === '+' || event.key === '=' || event.key === '-')) {
    event.preventDefault();
    zoomBy(event.key === '-' ? 2 : 0.5);
  } else if (event.key === ' ' && hasAudio) {
    // Space always plays and pauses, also when a button has the focus
    // (Enter still presses the button).
    event.preventDefault();
    togglePlay();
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
    if (line && line.track === 'system' && line.cluster != null) {
      event.preventDefault();
      reader.editing = { kind: 'name', cluster: line.cluster };
      renderReader(reader.id, null, true).then(() => { const input = document.getElementById('name-input'); if (input) input.focus(); });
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
  box.replaceChildren(...[
    el('span', { class: 'job-step', text: `${job.step || 'Transcribing'} ${percent(job.progress || 0)}` }),
    el('span', { class: 'progress' }, el('span', { style: { width: percent(job.progress || 0) } })),
    hubLost
      ? el('span', { role: 'alert', text: 'nottee has stopped answering, so this number is not moving. Start nottee again; the recording is kept and its transcription starts again by itself.' })
      : minutes >= 2 && el('span', { role: 'alert', text: `No progress for ${minutes} minutes. If it stays like this, nottee stops this run and tries once more by itself; you can also restart it now. The recording is kept either way.` }),
    !hubLost && el('span', { class: 'inline-form' },
      el('button', { class: 'btn small', type: 'button', title: 'End this run and transcribe the recording from the beginning', text: 'Restart transcription', onclick: act('transcribe', { restart: true }, 'Transcription started again from the beginning.') }),
      el('button', { class: 'btn small', type: 'button', title: 'End this run. The recording is kept and can be transcribed later.', text: 'Stop', onclick: act('transcribe/stop', {}, 'Transcription stopped. The recording is kept.') })),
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

function speakerPanel(view) {
  const id = view.id;
  const act = async (path, body, message) => {
    try {
      await ctx.api(`/api/v2/meetings/${id}/${path}`, { method: 'POST', body });
      reader.editing = null;
      if (message) ctx.toast(message);
      await renderReader(id, null, true);
    } catch (err) { ctx.toast(err.message); }
  };
  const list = el('ul', { class: 'speakers' });
  const micSeconds = view.lines.filter((l) => l.track === 'mic').reduce((sum, l) => sum + (l.end - l.start), 0);
  if (view.lines.some((l) => l.track === 'mic')) {
    list.append(el('li', {}, el('span', { class: 'swatch', style: { '--c': SELF_COLOR } }), el('span', { class: 'sp-name', text: view.selfName }), el('span', { class: 'sp-meta', text: `your microphone, ${duration(micSeconds)}` })));
  }
  for (const cluster of view.clusters) {
    const first = view.lines.find((l) => l.cluster === cluster.id && l.track === 'system');
    const spoken = view.lines.filter((l) => l.cluster === cluster.id && l.track === 'system').reduce((sum, l) => sum + (l.end - l.start), 0);
    const editing = reader.editing && reader.editing.kind === 'name' && reader.editing.cluster === cluster.id;
    const row = el('li', { class: editing ? 'editing' : '' },
      el('span', { class: 'swatch', style: { '--c': clusterColor(view, cluster) } }),
      el('button', { class: 'sp-name linkish', type: 'button', title: 'Name this speaker', text: cluster.name, onclick: () => { reader.editing = editing ? null : { kind: 'name', cluster: cluster.id }; renderReader(id, null, true).then(() => { const input = document.getElementById('name-input'); if (input) input.focus(); }); } }),
      el('span', { class: 'sp-meta', text: `${duration(spoken || cluster.seconds)}${cluster.labelSource === 'auto' ? `, recognised by voice (${percent(cluster.confidence)})` : cluster.labelSource === 'caption' ? ', name from Meet, confirmed by you' : cluster.labelSource === 'manual' ? ', named by you' : ''}` }),
      first && master() && el('button', { class: 'linkish small', type: 'button', text: 'listen', onclick: () => seek(first.start, true) }),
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
  return el('section', { class: 'speakerpanel', 'aria-label': 'Speakers' }, el('h2', { text: 'Speakers' }), list, foot);
}

/* ---------- People ---------- */

export async function renderPeople() {
  const turn = ++ctx.state.turn;
  let data;
  let storage = null;
  try {
    [data, storage] = await Promise.all([ctx.api('/api/v2/people'), ctx.api('/api/v2/storage').catch(() => null)]);
  } catch (err) {
    if (turn !== ctx.state.turn) return;
    ctx.main.replaceChildren(el('div', { class: 'page doc' }, el('h1', { text: 'People' }), el('p', { class: 'lede', text: err.message })));
    return;
  }
  if (turn !== ctx.state.turn) return; // another page was opened meanwhile
  people.list = data.people;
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
    const row = el('section', { class: 'person' },
      el('form', { class: 'person-head', onsubmit: (event) => {
        event.preventDefault();
        const body = { name: name.value };
        body.threshold = threshold.value === '' ? null : Number(threshold.value);
        call(`/api/v2/people/${person.id}`, { method: 'PATCH', body }, 'Saved.');
      } },
        el('span', { class: 'swatch', style: { '--c': person.color } }),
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
          if (window.confirm(`Delete “${person.name}” and every voice sample of them? Their lines in past meetings go back to “Speaker 1, 2, …”. This cannot be undone.`)) {
            people.samples.delete(person.id);
            call(`/api/v2/people/${person.id}`, { method: 'DELETE' }, 'Deleted, including all voice data.');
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
    el('a', { class: 'back', href: '#/', text: 'All meetings' }),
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

/* ---------- engine setup from the window ---------- */

// The bar and the line under it, written in place while the setup runs.
function showSetupProgress(progress) {
  const bar = document.getElementById('setup-progress');
  const text = document.getElementById('setup-progress-text');
  if (!bar || !text || !progress) return;
  bar.value = progress.fraction;
  bar.textContent = `${Math.round(progress.fraction * 100)}%`;
  text.textContent = `${Math.round(progress.fraction * 100)}%. ${progress.step ? `Step ${progress.step} of ${progress.steps}: ` : ''}${progress.text}`;
}

// `asked`: the owner has already agreed to these downloads in this window
// (the setup was paused or stopped on an error), so it is not asked again.
async function startEngineSetup(asked) {
  const yes = asked === true || window.confirm('Set up the recording engine now?\n\n'
    + 'This downloads about 1.5 GB of Python packages into the nottee program folder (about 3 GB on disk). '
    + 'If the models are not on this computer yet, it also downloads about 1.6 GB (Whisper medium and the speaker models) into your nottee data folder.\n\n'
    + 'It needs Python 3.11 and takes several minutes. Nothing is recorded while it runs.');
  if (!yes) return;
  try {
    setup.log = [];
    await ctx.api('/api/v2/setup/start', { method: 'POST', body: { agreed: true, models: true, mirror: setup.mirror === true } });
    await refresh();
  } catch (err) { ctx.toast(err.message); }
  ctx.rerenderSetup();
}

function engineSetupBox(engine) {
  const run = status.setup || {};
  const box = el('div', { class: 'engine-setup' });
  if (run.running) {
    const progress = run.progress || { fraction: 0, step: 0, steps: 6, text: 'Starting' };
    box.append(el('p', { class: 'banner warn', text: 'Setting up the recording engine. This takes several minutes, longer on a slow connection. Nothing is recorded until it has finished. You can leave this page; the setup carries on.' }),
      el('progress', { id: 'setup-progress', class: 'setup-progress', max: '1', value: String(progress.fraction), 'aria-label': 'Progress of the setup' }),
      el('p', { id: 'setup-progress-text', class: 'hint', 'aria-live': 'off' }),
      el('div', { class: 'formrow' }, el('button', { class: 'btn', type: 'button', text: 'Pause the setup', onclick: async () => {
        try { await ctx.api('/api/v2/setup/stop', { method: 'POST', body: {} }); } catch (err) { ctx.toast(err.message); }
      } })),
      el('p', { class: 'hint', text: 'Pausing keeps what is downloaded, also of the file that is under way. Continuing carries on from there.' }));
    requestAnimationFrame(() => showSetupProgress(progress));
  } else {
    // An unfinished setup: paused here, stopped by an error, or cut off
    // before this window was opened (the hub finds its mark on disk).
    const paused = run.unfinished && run.endedAt && run.stopped;
    const failed = run.endedAt && run.exitCode !== 0 && !run.stopped;
    if (paused) {
      box.append(el('p', { class: 'banner', text: `The setup is paused${setup.reached ? ` at ${Math.round(setup.reached * 100)}%` : ''}. What was downloaded so far is kept. Nothing can be recorded until the setup has finished.` }));
    } else if (failed) {
      box.append(el('p', { class: 'banner warn', role: 'alert', text: `The setup did not finish. ${run.error} The lines below say more. Continuing picks up where it stopped.` }));
    } else if (run.unfinished) {
      box.append(el('p', { class: 'banner', text: 'An earlier setup of the recording engine was not finished. What it downloaded is kept. Nothing can be recorded until the setup has finished.' }));
    } else if (run.endedAt) {
      box.append(el('p', { class: 'seen ok', text: 'The setup finished.' }));
    }
    const again = paused || failed;
    const buttons = el('div', { class: 'formrow' },
      el('button', { class: run.unfinished || failed ? 'btn primary' : 'btn', type: 'button', disabled: Boolean(status.recording),
        text: run.unfinished || failed ? 'Continue the setup' : engine.installed ? 'Repair or update the recording engine' : 'Install the recording engine',
        onclick: () => startEngineSetup(again) }));
    if (engine.installed && engine.state === 'failed') {
      buttons.append(el('button', { class: 'btn', type: 'button', text: 'Start the engine again', onclick: async () => {
        try { await ctx.api('/api/v2/engine/start', { method: 'POST', body: {} }); } catch (err) { ctx.toast(err.message); }
        await refresh();
        ctx.rerenderSetup();
      } }));
    }
    box.append(buttons,
      el('p', {},
        el('label', {},
          el('input', { type: 'checkbox', checked: setup.mirror === true, onchange: (event) => { setup.mirror = event.target.checked; } }),
          el('span', { text: ' Download the packages from a mirror (Tsinghua University, China)' }))),
      el('p', { class: 'hint', text: 'Tick this when the download is slow: on some networks the official server gives well under 1 MB per second however fast the line is. Every file is still checked against the checksum the official site (pypi.org) publishes, so a mirror cannot change a file unnoticed. The mirror sees this computer\'s internet address and which packages it fetches. What is already downloaded is kept either way.' }));
  }
  if (setup.log.length && (run.running || run.endedAt)) {
    const log = el('pre', { id: 'setup-log', class: 'setup-log', tabindex: '0', 'aria-label': 'Output of the setup', text: setup.log.join('\n') });
    box.append(log);
    requestAnimationFrame(() => { log.scrollTop = log.scrollHeight; });
  }
  return box;
}

export function setupSection() {
  const section = el('div', { class: 'v2-setup' }, el('h2', { text: 'Recording' }));
  if (!status) {
    section.append(el('p', { text: 'The recording part of nottee did not answer. Reload this page; if it stays like this, restart nottee.' }));
    return section;
  }
  const engine = status.engine;
  const facts = el('ul', {});
  if (!engine.installed) {
    section.append(el('p', { class: 'seen', text: engine.state === 'setup' ? 'The recording engine is being installed.'
      : status.setup && status.setup.unfinished ? 'The recording engine is only partly installed. Until the setup has finished, nottee keeps only the captions Meet shows.'
        : 'The recording engine is not installed yet. Until it is, nottee keeps only the captions Meet shows.' }),
      engineSetupBox(engine),
      el('p', { class: 'facts' }, 'It needs Python 3.11 (64-bit) and an NVIDIA graphics driver. The same setup can be run by hand: ', el('code', { text: 'engine\\setup.cmd' }), ' in the nottee folder.'));
    return section;
  }
  facts.append(el('li', { class: engine.state === 'ready' ? 'seen ok' : 'seen', text: engine.state === 'ready' ? 'The recording engine is running.' : engine.state === 'setup' ? 'The recording engine is being set up.' : engine.state === 'failed' ? `The engine is not running: ${engine.error}` : 'The recording engine is starting…' }));
  if (engine.state === 'ready') {
    facts.append(el('li', { class: engine.gpu ? 'seen ok' : 'seen', text: engine.gpu ? `Graphics card: ${engine.gpu.name}, driver ${engine.gpu.driver}.` : engine.standIn ? 'Test engine with stand-in models.' : 'No NVIDIA graphics card answered; Whisper will run on the processor, slowly.' }));
    const models = engine.models || {};
    const missing = Object.entries(models).filter(([, ok]) => !ok).map(([name]) => name);
    if (!engine.standIn) facts.append(el('li', { class: missing.length ? 'seen' : 'seen ok', text: missing.length ? `Missing models: ${missing.join(', ')}. Run engine\\setup.cmd.` : 'Whisper and the speaker models are installed.' }));
  }
  section.append(facts);
  if (engine.state !== 'ready') { section.append(engineSetupBox(engine)); return section; }

  const pick = (kind, label, hint) => {
    const options = (setup.devices && setup.devices[kind]) || [];
    const current = status.settings[kind === 'mic' ? 'micDevice' : 'systemDevice'];
    const select = el('select', { id: `dev-${kind}` },
      el('option', { value: '', text: `Windows default${options.find((o) => o.default) ? ` (${options.find((o) => o.default).name})` : ''}`, selected: !current }),
      options.map((o) => el('option', { value: o.name, text: `${o.name}, ${o.rate} Hz`, selected: o.name === current })),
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
    ctx.api('/api/v2/devices').then((devices) => { setup.devices = devices; if (window.location.hash.startsWith('#/setup')) ctx.rerenderSetup(); }).catch((err) => ctx.toast(err.message));
  }
  section.append(
    pick('mic', 'Your microphone', 'Recorded as your own track.'),
    pick('system', 'What the computer plays', 'The output device whose sound is recorded: the other people in the call.'),
    el('div', { class: 'formrow' },
      el('button', { class: 'btn', type: 'button', text: setup.meters ? 'Hide live levels' : 'Show live levels', disabled: Boolean(status.recording) || setup.testing, onclick: async () => { await setMeters(!setup.meters); ctx.rerenderSetup(); } }),
      el('button', { class: 'btn', type: 'button', text: setup.testing ? 'Recording 5 seconds…' : 'Test recording (5 seconds)', disabled: Boolean(status.recording) || setup.testing, onclick: testRecording }),
      el('button', { class: 'btn', type: 'button', text: 'Look for devices again', onclick: async () => { setup.devices = null; ctx.rerenderSetup(); } })),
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
  section.append(el('h3', { text: 'The engine itself' }), el('p', { class: 'facts', text: 'Run the setup again if a package or a model is missing or broken. It keeps what is already there.' }), engineSetupBox(engine));
  return section;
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
  ctx.rerenderSetup();
  try {
    const result = await ctx.api('/api/v2/test', { method: 'POST', body: { seconds: 5 } });
    setup.test = { ...result, at: Date.now() };
  } catch (err) { ctx.toast(err.message); }
  setup.testing = false;
  setup.meters = false;
  ctx.rerenderSetup();
}

/* ---------- Settings ---------- */

export function settingsSection() {
  if (!status) return null;
  const s = status.settings;
  const language = el('select', { id: 'v2-language' }, LANGUAGES.map(([value, label]) => el('option', { value, text: label, selected: value === s.language })));
  const task = el('select', { id: 'v2-task' },
    el('option', { value: 'translate', text: 'Everything in English', selected: s.task === 'translate' }),
    el('option', { value: 'transcribe', text: 'As spoken, in the original languages', selected: s.task === 'transcribe' }));
  const keep = el('input', { id: 'v2-keep', type: 'checkbox', checked: Boolean(s.keepOriginal) });
  const hints = el('input', { id: 'v2-hints', type: 'text', maxlength: '1000', value: s.hints || '', placeholder: 'For example: Kozhikode, Thrissur, invoice numbers' });
  const nameHints = el('input', { id: 'v2-name-hints', type: 'checkbox', checked: s.nameHints !== false });
  const retention = el('select', { id: 'v2-retention' }, RETENTION.map(([value, label]) => el('option', { value, text: label, selected: value === s.retention })));
  const retentionHint = el('small', { text: (RETENTION.find(([value]) => value === s.retention) || RETENTION[0])[2] });
  retention.addEventListener('change', () => { retentionHint.textContent = RETENTION.find(([value]) => value === retention.value)[2]; });
  const storage = el('p', { class: 'hint', text: '' });
  ctx.api('/api/v2/storage').then((info) => { storage.textContent = `Recordings use ${megabytes(info.audioBytes)} on this computer right now.`; }).catch(() => {});
  return el('div', {},
    el('h2', { text: 'Recording' }),
    el('form', { onsubmit: async (event) => {
      event.preventDefault();
      try {
        await ctx.api('/api/v2/settings', { method: 'PUT', body: { language: language.value, task: task.value, keepOriginal: keep.checked, retention: retention.value, hints: hints.value, nameHints: nameHints.checked } });
        await refresh();
        ctx.toast('Saved recording settings');
        // The other forms keep what was typed into them (renderSettings in app.js).
        if (event.target.isConnected) ctx.rerenderSettings(event.target);
      } catch (err) { ctx.toast(err.message); }
    } },
      el('div', { class: 'field' }, el('label', { for: 'v2-language', text: 'Language spoken in your meetings' }), language, el('small', { text: 'With automatic detection the language is worked out again for every sentence, which is what meetings in mixed English and Malayalam need.' })),
      el('div', { class: 'field' }, el('label', { for: 'v2-task', text: 'Write the transcript' }), task, el('small', { text: 'In English: Whisper translates while it listens, so the whole transcript is English whatever was spoken.' })),
      el('label', { class: 'check' }, keep, 'Also keep the text as spoken (takes twice as long; Whisper medium is weak at written Malayalam)'),
      el('div', { class: 'field' }, el('label', { for: 'v2-hints', text: 'Names and words Whisper should know' }), hints, el('small', { text: 'Separated by commas. Whisper then prefers these spellings when it hears them. Used the next time a meeting is transcribed.' })),
      el('label', { class: 'check' }, nameHints, 'Also give Whisper the names in People and the names Meet showed in the captions'),
      el('div', { class: 'field' }, el('label', { for: 'v2-retention', text: 'Audio of labelled meetings' }), retention, retentionHint, el('small', { text: 'Until you mark a meeting as labelled, its audio is kept lossless and nothing is removed.' })),
      storage,
      el('div', { class: 'formrow' }, el('button', { class: 'btn primary', type: 'submit', text: 'Save recording settings' }))),
  );
}
