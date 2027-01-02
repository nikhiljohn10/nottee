'use strict';
// nottee v2 on the hub side: starts the Python engine, drives the recorder
// from the meeting start and end the extension already reports, queues the
// Whisper transcription, and keeps speaker labels and the voiceprint library
// in step with the meeting records.
//
// If the engine is missing or broken, the captions the extension pushes are
// still stored: the caption side calls into this file only through the hooks
// at the bottom of createV2().

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const os = require('node:os');
const { spawn } = require('node:child_process');
const { pipeline } = require('node:stream');

const configFile = require('./config');
const { createLog } = require('./log');
const { createImport } = require('./import.js');
const { createModels } = require('./models.js');
const { createUndo } = require('./undo.js');
const { createVersions, keyOf, about: aboutText } = require('./versions.js');
const { createSplit } = require('./split.js');
const giving = require('./give.js');
const { createClean, FILES: CLEAN_FILES } = require('./clean.js');
const v2view = require('./v2view');
const format = require('./format');
const minutes = require('./minutes');
const { Store } = require('./store');

const RETENTION = new Set(['compress', 'lossless', '30d', '7d']);
const TASKS = new Set(['translate', 'transcribe']);
const MOST_PEOPLE = 20;   // the same number as in engine/nottee_engine/voices.py
const MOST_LISTEN_S = 30; // one part that is heard again: as much as Whisper hears at once
const AUDIO_TYPES = { '.flac': 'audio/flac', '.opus': 'audio/ogg' };
const SETTLE_MS = Number(process.env.NOTTEE_V2_SETTLE_MS || 20000);
const POLL_MS = Number(process.env.NOTTEE_V2_POLL_MS || 1000);
const RECOVER_MS = Number(process.env.NOTTEE_V2_RECOVER_MS || 15000);

function createV2({ getConfig, saveConfig, store, broadcast, send, readJson, onTranscribed = () => {} }) {
  const root = configFile.ROOT;
  // The engine's source is in <nottee>\engine. Its Python environment, the
  // downloads and the setup's mark are there too, unless the file "per-user"
  // lies in that folder: an install made with administrator rights puts it
  // there, and they then live in the user's own profile, in the folder its
  // first line names below %LOCALAPPDATA%. The program folder then needs no
  // write access for anybody, and each Windows user has their own engine.
  // engine\setup.cmd reads the same file the same way.
  const engineState = (engineDir) => {
    try {
      const rel = fs.readFileSync(path.join(engineDir, 'per-user'), 'utf8').split(/\r?\n/)[0].trim();
      const base = process.env.LOCALAPPDATA || '';
      if (base && rel && !rel.includes('..') && !rel.includes(':') && !/^[\\/]/.test(rel)) return path.join(base, rel);
    } catch { /* no such file: everything is in the engine folder */ }
    return engineDir;
  };
  // A new one for every start of the engine (startEngine): a token that
  // another program on this PC may have seen is worth nothing afterwards.
  let token = crypto.randomBytes(24).toString('hex');
  const engine = { state: 'off', child: null, error: '', log: [], health: null, restarts: 0, stopping: false, starting: null };
  const recording = { id: '', manual: false, status: null, starting: false, lastSound: 0, warnings: new Set() };
  const monitor = { on: false, until: 0 };
  const jobs = new Map(); // meeting id -> { jobId, progress, step, state }
  const settleTimers = new Map();
  let pollTimer = null;
  let closed = false;
  let testing = false;
  // engine\setup.cmd started from the window (see "engine setup" below).
  const setupScript = process.env.NOTTEE_SETUP_CMD || path.join(root, 'engine', 'setup.cmd');
  // Everything the setup prints, for whoever looks into a problem; the window
  // shows only how far it is and why it stopped.
  const setupLog = createLog(path.join(configFile.logDir(getConfig().port), 'engine-setup.log'));
  const setupRun = { running: false, child: null, lines: [], exitCode: null, startedAt: '', endedAt: '', error: '', stopped: false, progress: null };
  // setup.cmd leaves this file while it is under way and removes it once the
  // packages are installed and load. While it is there the engine counts as
  // not installed: a setup that was paused, stopped or cut off has left an
  // environment that may hold only half of its packages.
  // The edition from the Store keeps all of it in the folder it names.
  const stateDir = process.env.NOTTEE_ENGINE_HOME || engineState(path.dirname(setupScript));
  const python = process.env.NOTTEE_ENGINE_PYTHON || path.join(stateDir, '.venv', 'Scripts', 'python.exe');
  const modelStore = createModels({
    root, home: configFile.HOME, python, preflight: path.join(path.dirname(setupScript), 'preflight.py'),
    chosen: () => engineConfig().model,
    choose: (id) => saveConfig({ ...getConfig(), engine: { ...engineConfig(), model: id } }),
    why: () => working(), broadcast, log: (line) => setupLog.write(line),
  });
  const setupMarker = path.join(stateDir, 'setup.unfinished');
  const unfinished = () => fs.existsSync(setupMarker);
  const UNFINISHED = 'The setup of the recording engine is not finished. Continue it in Settings.';

  const engineConfig = () => ({ ...configFile.defaults().engine, ...(getConfig().engine || {}) });
  const enginePort = () => Number(process.env.NOTTEE_ENGINE_PORT) || Number(engineConfig().port) || 4318;
  const installed = () => fs.existsSync(python) && !unfinished();

  // The packages this version of nottee pins and the engine does not have at
  // that version: after an update of nottee the engine may be behind. Read
  // from the folders pip leaves next to every package it installed.
  const plainName = (name) => name.toLowerCase().replace(/[-_.]+/g, '-');
  let behind = null;   // null: not looked yet; forgotten when a setup ends
  function outdated() {
    if (!installed()) return [];
    if (behind) return behind;
    const has = new Map();
    try {
      for (const name of fs.readdirSync(path.join(path.dirname(python), '..', 'Lib', 'site-packages'))) {
        const m = /^(.+)-([^-]+)\.dist-info$/.exec(name);
        if (m) has.set(plainName(m[1]), m[2]);
      }
    } catch { /* another kind of environment (a test): nothing to compare */ }
    behind = [];
    if (!has.size) return behind;
    // On a PC without an NVIDIA card the setup leaves their packages out.
    const files = ['requirements-tools.txt', 'requirements.txt', ...(fs.existsSync(path.join(stateDir, 'no-nvidia')) ? [] : ['requirements-gpu.txt'])];
    for (const file of files) {
      let text;
      try { text = fs.readFileSync(path.join(path.dirname(setupScript), file), 'utf8'); } catch { continue; }
      for (const [, name, version] of text.matchAll(/^([A-Za-z0-9_.-]+)\s*==\s*([^\s;\\]+)/gm)) {
        const now = has.get(plainName(name));
        if (now !== version) behind.push({ name, text: `${name} ${now || '(not there)'} -> ${version}` });
      }
    }
    return behind;
  }
  const outdatedDetails = () => outdated().map((p) => p.text);
  const audioDir = (id) => {
    if (!Store.validId(id)) throw Object.assign(new Error('Invalid meeting id'), { status: 400 });
    return path.join(store.dataDir, 'audio', id);
  };
  const fail = (status, message) => Object.assign(new Error(message), { status });
  const confirmed = (cluster) => Boolean(cluster.personId && cluster.labelSource && cluster.labelSource !== 'auto');

  // The label of a speaker group is the source of truth. After every change
  // it is copied onto each line (personId, confidence, labelSource), which is
  // the shape the plan gives for `segments` and what the raw export shows.
  function denormalize(m) {
    if (!Array.isArray(m.segments)) return;
    for (const seg of m.segments) {
      if (v2view.isMine(seg)) { seg.personId = null; seg.labelSource = 'self'; seg.confidence = 1; continue; }
      const c = seg.cluster == null ? null : (m.clusters || {})[String(seg.cluster)];
      seg.personId = (c && c.personId) || null;
      seg.confidence = c && c.personId ? (c.confidence == null ? 1 : c.confidence) : 0;
      seg.labelSource = c && c.personId ? c.labelSource : null;
    }
  }
  const mutate = (id, change) => store.mutate(id, (m) => {
    const result = change(m);
    if (result !== false) denormalize(m);
    return result;
  });

  // Taking back what was done to names and lines (undo.js).
  const undo = createUndo({
    store, mutate, call: (...args) => call(...args),
    libraryRev: () => v2view.loadPeople(store.dataDir).rev,
    changed: (id) => rematch(id),
  });

  const versions = createVersions({ audioDir: (id) => audioDir(id) });

  const imports = createImport({
    store, mutate, call: (...args) => call(...args), ready: () => ready(),
    audioDir: (id) => audioDir(id), transcribe: (id) => queueTranscription(id),
  });

  // Why a recording cannot be split right now, or ''.
  function noSplit(m) {
    const state = (m.v2 && m.v2.state) || '';
    if (m.status !== 'ended' || recording.id === m.id || state === 'recording') return 'The meeting is still being recorded.';
    if (!m.audio || !(m.audio.mic || m.audio.system) || m.audio.deletedAt) return 'This meeting has no recording.';
    if (jobs.has(m.id) || settleTimers.has(m.id) || state === 'transcribing') return 'Wait until the transcript is there.';
    if (cleaning.running(m.id)) return 'Wait until the echo is removed.';
    return '';
  }

  // Why the echo of a recording cannot be removed right now, or ''.
  function noClean(m) {
    if (!m.audio || !(m.audio.mic || m.audio.system) || m.audio.deletedAt) return 'This meeting has no recording.';
    if (m.status !== 'ended' || recording.id === m.id) return 'The meeting is still being recorded.';
    if (recording.id) return 'Another meeting is being recorded. Remove the echo when it has ended.';
    if (!installed() || setupRun.running) return 'The recording engine is needed for this. See Settings.';
    if (splits.running()) return 'Wait until the recording is split.';
    return '';
  }
  const cleaning = createClean({ store, mutate, audioDir: (id) => audioDir(id), python, engineDir: path.join(root, 'engine'), refuse: (m) => noClean(m), broadcast: (event) => broadcast(event) });
  const splits = createSplit({
    store, undo, call: (...args) => call(...args), ready: () => ready(), audioDir: (id) => audioDir(id), refuse: (m) => noSplit(m),
    made: (id) => { if (v2view.hasTranscript(store.get(id))) onTranscribed(id); },
    silenced: (id) => unlearn(id, (store.get(id).silences || []).filter((s) => s.track !== 'mic')),
  });
  splits.recover();

  // The moments the call was joined again, in seconds. The window offers those
  // with a stretch without sound before them as places to split.
  function joinedAgain(id) {
    try {
      const { parts } = JSON.parse(fs.readFileSync(path.join(audioDir(id), 'recording.json'), 'utf8'));
      return parts.slice(1).map((p) => Number(p.offsetS)).filter(Number.isFinite);
    } catch { return []; }
  }

  /* ---------- engine process ---------- */

  async function call(method, pathname, body, timeout = method === 'GET' ? 8000 : 120000) {
    const res = await fetch(`http://127.0.0.1:${enginePort()}${pathname}`, {
      method,
      headers: { 'X-Nottee-Token': token, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeout),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw fail(res.status === 404 ? 404 : res.status === 400 ? 400 : 502, data.error || `The engine answered ${res.status}`);
    return data;
  }

  function startEngine() {
    if (engine.starting) return engine.starting;
    if (engine.state === 'ready') return Promise.resolve();
    // Python files cannot be replaced while an engine runs from them.
    if (setupRun.running) return Promise.reject(fail(503, 'The recording engine is being set up. Nothing can be recorded until that has finished.'));
    if (!installed()) {
      engine.state = 'missing';
      engine.error = unfinished() ? UNFINISHED : 'The recording engine is not installed. In Settings, under Engine and updates, press Install engine.';
      setImmediate(parkPending);
      return Promise.reject(fail(503, engine.error));
    }
    engine.state = 'starting';
    engine.error = '';
    engine.stopping = false;
    token = crypto.randomBytes(24).toString('hex');
    engine.starting = new Promise((resolve, reject) => {
      // The token goes only to our own engine: nothing is asked on the port
      // before this child said that it listens there.
      let listening = false;
      const child = spawn(python, ['-m', 'nottee_engine', '--port', String(enginePort()), '--data', store.dataDir], {
        cwd: path.join(root, 'engine'),
        env: { ...process.env, NOTTEE_ENGINE_TOKEN: token, NOTTEE_ENGINE_WATCH_PARENT: '1', NOTTEE_ENGINE_HUB_PID: String(process.pid), PYTHONDONTWRITEBYTECODE: '1', PYTHONIOENCODING: 'utf-8' },
        stdio: ['ignore', 'ignore', 'pipe'],
        windowsHide: true,
      });
      engine.child = child;
      let settled = false;
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (text) => {
        for (const line of String(text).split(/\r?\n/)) {
          if (!line.trim()) continue;
          if (/listening on 127\.0\.0\.1:/.test(line)) listening = true;
          engine.log.push(line);
          if (engine.log.length > 60) engine.log.shift();
          if (process.env.NOTTEE_ENGINE_LOG) console.error(line);
        }
      });
      child.on('error', (err) => {
        engine.state = 'failed';
        engine.error = `The engine could not be started: ${err.message}`;
        if (!settled) { settled = true; reject(fail(503, engine.error)); }
      });
      child.on('exit', (code) => {
        const wasReady = engine.state === 'ready';
        engine.child = null;
        engine.health = null;
        if (engine.stopping || closed) {
          engine.state = 'off';
        } else if (!wasReady && /ModuleNotFoundError|No module named/.test(engine.log.join(' '))) {
          // The environment is there but a package is not: a setup that was
          // cut off before this version left its mark. Treat it the same way,
          // so the window offers to continue instead of showing a crash.
          try { fs.writeFileSync(setupMarker, 'The engine could not load a package.\r\n'); } catch { /* the page still shows the state below */ }
          engine.state = 'missing';
          engine.error = UNFINISHED;
          console.error(`[nottee] ${engine.error} (${engine.log.slice(-1)[0] || ''})`);
        } else {
          engine.state = 'failed';
          engine.error = `The engine stopped (exit code ${code}). ${engine.log.slice(-3).join(' ')}`.trim();
          console.error(`[nottee] ${engine.error}`);
          onEngineLost(wasReady);
        }
        if (!settled) { settled = true; reject(fail(503, engine.error || 'The engine stopped while starting.')); }
        broadcast({ type: 'v2:status' });
      });
      const deadline = Date.now() + 40000;
      const probe = async () => {
        if (settled) return;
        try {
          if (!listening || engine.child !== child) throw new Error('not listening yet');
          engine.health = await call('GET', '/health');
          engine.state = 'ready';
          engine.restarts = 0;
          settled = true;
          resolve();
          broadcast({ type: 'v2:status' });
          resumePending();
          splits.settle().catch((err) => console.error(`[nottee] The voice samples of a split meeting could not be moved yet: ${err.message}`));
          applyRetention().catch(() => {});
        } catch {
          if (Date.now() > deadline) {
            engine.state = 'failed';
            engine.error = 'The engine did not answer within 40 seconds.';
            settled = true;
            try { child.kill(); } catch { /* already gone */ }
            reject(fail(503, engine.error));
          } else {
            setTimeout(probe, 300);
          }
        }
      };
      setTimeout(probe, 300);
    }).finally(() => { engine.starting = null; });
    engine.starting.catch(() => { parkPending(); });
    return engine.starting;
  }

  async function stopEngine() {
    const child = engine.child;
    engine.stopping = true;
    if (!child) { engine.state = 'off'; return; }
    try { await call('POST', '/shutdown', {}); } catch { /* it may already be gone */ }
    await new Promise((resolve) => {
      const timer = setTimeout(() => { try { child.kill(); } catch { /* gone */ } resolve(); }, 4000);
      child.once('exit', () => { clearTimeout(timer); resolve(); });
    });
    engine.state = 'off';
  }

  // The engine died on its own. Say so on the meeting that was being
  // recorded, start it again, and carry on recording as a new part.
  function onEngineLost(wasReady) {
    const id = recording.id;
    for (const [meetingId, job] of jobs) {
      if (job.state === 'running' || job.state === 'queued') {
        jobs.delete(meetingId);
        if (job.sorting) { keepSpeakers(meetingId, SORTING_CUT_OFF); continue; }
        mutate(meetingId, (m) => { m.v2 = { ...(m.v2 || {}), state: 'recorded', error: 'The engine stopped during the transcription. It will be tried again.' }; });
      }
    }
    if (id) {
      recording.id = '';
      recording.status = null;
      mutate(id, (m) => {
        m.v2 = { ...(m.v2 || {}), error: 'The recording engine stopped during this meeting. Part of the audio may be missing.' };
        m.audio = { ...(m.audio || {}), warnings: [...new Set([...((m.audio && m.audio.warnings) || []), 'engine-lost'])] };
      });
    }
    if (closed || !wasReady) return;
    engine.restarts += 1;
    if (engine.restarts > 5) return;
    setTimeout(() => {
      if (closed) return;
      startEngine().then(() => {
        const meeting = id && store.get(id);
        if (meeting && meeting.status === 'live') startRecording(id).catch(() => {});
      }).catch(() => {});
    }, 1500 * engine.restarts);
  }

  async function ready() {
    await startEngine();
  }

  // The engine could not be started. A meeting whose record still says
  // "transcribing" has no transcription behind it: say that it waits.
  // (resumePending() starts these as soon as an engine is ready.)
  function parkPending() {
    if (closed) return;
    for (const summary of store.list()) {
      if (!summary.v2 || summary.v2.state !== 'transcribing' || jobs.has(summary.id)) continue;
      try {
        if (keepSpeakers(summary.id, SORTING_CUT_OFF)) continue;
        mutate(summary.id, (m) => {
          if (!m.v2 || m.v2.state !== 'transcribing') return false;
          m.v2 = { ...m.v2, state: 'recorded', error: 'Waiting to be transcribed: the recording engine is not running.' };
          return true;
        });
      } catch (err) {
        console.error(`[nottee] ${summary.id}: ${err.message}`);
      }
    }
  }

  /* ---------- recording ---------- */

  // Two things can ask for the same recording at the same moment (the
  // meeting's change event and the Record button): both get the same promise.
  const starting = new Map();
  // The promise is registered before beginRecording runs: beginRecording
  // changes the meeting, the change event asks for the recording again, and
  // that second request must find the first instead of starting over.
  function startRecording(id) {
    if (!starting.has(id)) {
      starting.set(id, Promise.resolve().then(() => beginRecording(id)).finally(() => starting.delete(id)));
    }
    return starting.get(id);
  }

  // Note on the meeting why it was not recorded. Saves nothing when the same
  // note is already there, so a meeting that keeps reporting in is not
  // rewritten on every push.
  function notRecorded(id, error) {
    mutate(id, (m) => {
      const state = (m.v2 && m.v2.state) || 'not-recorded';
      if (m.v2 && m.v2.state === state && m.v2.error === error) return false;
      m.v2 = { ...(m.v2 || {}), state, error };
      return true;
    });
  }

  async function beginRecording(id) {
    if (recording.id === id) return;
    while (recording.starting || testing) await new Promise((resolve) => setTimeout(resolve, 50));
    if (recording.id === id) return;
    if (recording.id) {
      notRecorded(id, 'Not recorded: another meeting was being recorded at the same time.');
      return;
    }
    recording.starting = true;
    clearTimeout(settleTimers.get(id));
    settleTimers.delete(id);
    try {
      await ready();
      if (monitor.on) monitor.on = false;
      const meeting = store.get(id);
      if (!meeting || meeting.status !== 'live') return;
      // The meeting was left and is joined again while its first part is
      // being transcribed. That transcription reads audio files which are
      // about to get a second part, and its result would stand for the whole
      // meeting. End it; the whole recording is transcribed when this ends.
      if (jobs.has(id)) await stopTranscription(id, { quiet: true });
      const startedAt = (meeting.audio && meeting.audio.startedAt) || new Date().toISOString();
      const cfg = engineConfig();
      recording.status = await call('POST', '/record/start', { meetingId: id, dir: audioDir(id), mic: cfg.micDevice, system: cfg.systemDevice, startedAt });
      recording.id = id;
      recording.manual = meeting.platform === 'manual';
      recording.lastSound = Date.now();
      recording.warnings = new Set((meeting.audio && meeting.audio.warnings) || []);
      // This meeting was running before and could not be recorded then
      // (another meeting was being recorded, or the engine was not there).
      // Its beginning is missing: keep saying so after the recording starts.
      const late = Boolean(meeting.v2 && meeting.v2.state === 'not-recorded' && !(meeting.audio && meeting.audio.startedAt));
      const lateNote = late ? `The beginning of this meeting was not recorded. ${String(meeting.v2.error || '').replace(/^Not recorded: /, 'Reason: ')}`.trim() : (meeting.v2 && meeting.v2.lateNote) || '';
      if (lateNote) recording.warnings.add('late-start');
      mutate(id, (m) => {
        m.audio = { ...(m.audio || {}), startedAt, sampleRate: 16000 };
        if (lateNote) m.audio.warnings = [...new Set([...(m.audio.warnings || []), 'late-start'])];
        m.v2 = lateNote ? { state: 'recording', lateNote } : { state: 'recording' };
      });
      schedulePoll();
    } catch (err) {
      notRecorded(id, `Not recorded: ${err.message}`);
      console.error(`[nottee] Could not start recording ${id}: ${err.message}`);
    } finally {
      recording.starting = false;
      broadcast({ type: 'v2:status' });
    }
  }

  async function stopRecording(id, { transcribe = true } = {}) {
    if (recording.id !== id) return;
    recording.id = '';
    const warnings = [...recording.warnings];
    let result = null;
    let error = '';
    try {
      result = await call('POST', '/record/stop', {});
    } catch (err) {
      error = `The recording could not be closed properly: ${err.message}`;
    }
    recording.status = null;
    if (!result) {
      // The audio recorded so far is on disk in part files. Do not write the
      // meeting off as "not recorded": keep it as an open recording and
      // collect the parts as soon as the engine answers again.
      mutate(id, (m) => {
        m.audio = { ...(m.audio || {}), warnings: [...new Set([...((m.audio && m.audio.warnings) || []), ...warnings])] };
        m.v2 = { ...(m.v2 || {}), state: 'recording', error: `${error} nottee collects what was recorded as soon as the recording engine answers again.` };
      });
      broadcast({ type: 'v2:status' });
      recoverSoon(id, error);
      return;
    }
    mutate(id, (m) => {
      const tracks = result.tracks || {};
      const present = new Set(result.present || []);
      const missing = ['mic', 'system'].filter((t) => !present.has(t) && !(tracks[t] && tracks[t].off));
      m.audio = {
        ...(m.audio || {}),
        mic: present.has('mic') ? 'mic.flac' : null,
        system: present.has('system') ? 'system.flac' : null,
        format: 'flac',
        durationMs: result.durationMs || 0,
        sampleRate: 16000,
        clean: undefined, // a copy without the echo fits only the recording it was made from
        devices: { mic: (tracks.mic && tracks.mic.device) || '', system: (tracks.system && tracks.system.device) || '' },
        warnings: [...new Set([...warnings, ...missing.map((t) => `${t}-absent`)])],
      };
      if (result.stopReason) m.audio.stopReason = result.stopReason;
      m.v2 = { state: present.size ? 'recorded' : 'not-recorded', error: error || (present.size ? '' : 'Nothing was recorded: no audio source could be opened.') };
    });
    broadcast({ type: 'v2:status' });
    if (transcribe && (result.present || []).length) scheduleTranscription(id);
  }

  // A meeting that is rejoined within moments continues the same recording,
  // so wait a little before transcribing. Safe to call more than once.
  function scheduleTranscription(id) {
    if (settleTimers.has(id) || jobs.has(id) || closed) return;
    settleTimers.set(id, setTimeout(() => {
      settleTimers.delete(id);
      const meeting = store.get(id);
      if (meeting && meeting.status === 'ended' && recording.id !== id && meeting.v2 && meeting.v2.state === 'recorded') {
        queueTranscription(id).catch((err) => console.error(`[nottee] ${id}: ${err.message}`));
      }
    }, SETTLE_MS));
  }

  function schedulePoll() {
    if (pollTimer || closed) return;
    pollTimer = setInterval(poll, POLL_MS);
    pollTimer.unref();
  }

  let polling = false;
  async function poll() {
    // One round at a time: a slow answer must not let two rounds handle the same job.
    if (polling) return;
    polling = true;
    try {
      await pollOnce();
    } catch (err) {
      console.error(`[nottee] poll: ${err.stack || err.message}`);
    } finally {
      polling = false;
    }
  }

  async function pollOnce() {
    const active = recording.id || monitor.on || [...jobs.values()].some((j) => j.state === 'running' || j.state === 'queued');
    if (!active || engine.state !== 'ready') {
      if (!active) { clearInterval(pollTimer); pollTimer = null; }
      return;
    }
    try {
      if (recording.id || monitor.on) {
        if (monitor.on && !recording.id && !testing && Date.now() > monitor.until) {
          monitor.on = false;
          await call('POST', '/monitor', { on: false });
        }
        const status = await call('GET', '/record/status');
        recording.status = status;
        if (recording.id) {
          for (const w of status.warnings || []) recording.warnings.add(w.code);
          // Not a fault, but worth knowing afterwards: a device was changed.
          for (const n of status.notes || []) recording.warnings.add(n.code);
          const heard = Object.values(status.tracks || {}).some((t) => t.levelDb > -50);
          if (heard) recording.lastSound = Date.now();
          // Captions can be off or quiet for a long time while people still
          // talk. As long as there is sound, the meeting stays open.
          const idleLimit = Math.max(1, Number(getConfig().staleMinutes) || 10) * 60000;
          if (recording.manual || Date.now() - recording.lastSound < idleLimit) store.touch(recording.id);
          if (status.mode === 'idle') {
            // The engine stopped the recording itself (disk full).
            // Its files are finished; register them like a normal stop.
            const id = recording.id;
            const seen = [...recording.warnings];
            recording.id = '';
            mutate(id, (m) => { m.audio = { ...(m.audio || {}), warnings: [...new Set([...((m.audio && m.audio.warnings) || []), ...seen])], stopReason: status.stopReason || '' }; });
            store.update(id, { status: 'ended' });
            await recoverRecording(id, status.stopReason || 'The recording stopped.');
          }
        }
        broadcast({ type: 'v2:levels', meetingId: recording.id, status });
      }
    } catch (err) {
      if (process.env.NOTTEE_ENGINE_LOG) console.error('[nottee] poll:', err.message);
    }
    // Each job on its own, so that one failing request cannot leave a
    // transcription shown as running for ever.
    for (const [id, job] of [...jobs]) {
      if (job.state !== 'running' && job.state !== 'queued') continue;
      let info;
      try {
        info = await call('GET', `/jobs/${job.jobId}`);
      } catch (err) {
        if (jobs.get(id) !== job) continue;
        if (err.status === 404) {
          transcriptionFailed(id, job, 'The engine lost track of the transcription.', true);
        } else {
          // By the clock: each round that gets no answer also waits for a
          // timeout, so counting rounds would take many times longer.
          job.silentSince = job.silentSince || Date.now();
          if (Date.now() - job.silentSince > 120000) transcriptionFailed(id, job, 'The engine stopped answering during the transcription.', false);
        }
        continue;
      }
      if (jobs.get(id) !== job) continue;
      job.silentSince = 0;
      Object.assign(job, { state: info.state, progress: info.progress, step: info.step, stalledS: info.stalledS || 0 });
      broadcast({ type: 'v2:job', id, state: info.state, progress: info.progress, step: info.step, stalledS: job.stalledS });
      try {
        if (info.state === 'done' && job.sorting) finishSorting(id, job.count);
        else if (info.state === 'done') finishTranscription(id);
        // A run that got stuck or whose process crashed gets one more try.
        else if (info.state === 'error') transcriptionFailed(id, job, info.error || 'The transcription failed.', info.reason === 'stalled' || info.reason === 'crashed');
      } catch (err) {
        // Storing the result failed (a full disk, a result nottee cannot
        // read). The meeting must not stay "transcribing" with no job.
        jobs.delete(id);
        console.error(`[nottee] ${id}: ${err.stack || err.message}`);
        if (job.sorting) { keepSpeakers(id, `The voices could not be sorted anew: ${err.message}`); continue; }
        backToOldVoices(id);
        try {
          mutate(id, (m) => { m.v2 = { ...(m.v2 || {}), state: 'error', error: `The transcript could not be stored: ${err.message} The recording is kept: press "Transcribe again" to run it once more.` }; });
        } catch (again) {
          console.error(`[nottee] ${id}: ${again.message}`);
        }
      }
    }
  }

  /* ---------- transcription ---------- */

  // Names the engine spells the way the owner does in this meeting's
  // transcript: the owner's own list, and (unless switched off) the names in
  // People and the names Meet's captions showed. Whisper itself never gets
  // them (see respell() in engine/nottee_engine/transcriber.py).
  function hintsFor(meeting) {
    const cfg = engineConfig();
    const words = String(cfg.hints || '').split(/[,;\n]+/);
    if (cfg.nameHints !== false) {
      if (getConfig().myName) words.push(getConfig().myName);
      for (const person of v2view.loadPeople(store.dataDir).people.values()) words.push(person.name);
      for (const c of v2view.alignCaptions(meeting, getConfig().myName || '')) if (!c.self) words.push(c.speaker);
    }
    const seen = new Set();
    let out = '';
    for (const raw of words) {
      const word = String(raw || '').replace(/\s+/g, ' ').trim();
      if (!word || seen.has(word.toLowerCase())) continue;
      if (out.length + word.length + 1 > 400) break;
      seen.add(word.toLowerCase());
      out += (out ? ' ' : '') + word;
    }
    return out;
  }

  // Whether parts without words are heard again. As long as the owner chose
  // nothing it follows the graphics card: without one it would take long.
  function secondPass() {
    const { secondPass: chosen } = engineConfig();
    const card = Boolean(engine.health && engine.health.gpu) && !fs.existsSync(path.join(stateDir, 'no-nvidia'));
    return { on: typeof chosen === 'boolean' ? chosen : card, chosen: typeof chosen === 'boolean', card };
  }

  // One part that the owner selected, heard again by one model. Nothing is
  // stored: the window shows the answers, and the owner says what is right.
  let listening = false;
  async function listenAgain(id, { start, end, model, track = 'system' }) {
    await ready();
    const meeting = store.get(id);
    if (!meeting) throw fail(404, 'Meeting not found');
    if (track !== 'mic' && track !== 'system') throw fail(400, 'Choose "mic" or "system".');
    if (!meeting.audio || !meeting.audio[track] || meeting.audio.deletedAt) throw fail(409, track === 'mic' ? 'There is no recording of your microphone to listen to.' : 'There is no recording of the computer\'s sound to listen to.');
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end - start < 0.2) throw fail(400, 'Select a longer part.');
    if (end - start > MOST_LISTEN_S) throw fail(400, `Select at most ${MOST_LISTEN_S} seconds.`);
    if (recording.id || jobs.size) throw fail(409, 'Wait until the recording or the transcription has finished: both need the graphics card.');
    if (listening) throw fail(409, 'nottee is still listening to another part.');
    const shown = (meeting.whisper && meeting.whisper.model) || '';
    const use = modelStore.usable(modelStore.has(model) ? model : modelStore.has(shown) ? shown : engineConfig().model);
    listening = true;
    try {
      const answer = await call('POST', '/listen', {
        dir: audioDir(id), start, end, track, model: use, computeType: engineConfig().computeType, hints: hintsFor(meeting),
        task: (meeting.whisper && meeting.whisper.task) || engineConfig().task, language: (meeting.whisper && meeting.whisper.language) || engineConfig().language,
      });
      return { model: use, options: answer.options, sure: answer.sure };
    } finally {
      listening = false;
    }
  }

  async function queueTranscription(id, options = {}) {
    await ready();
    const meeting = store.get(id);
    if (!meeting) throw fail(404, 'Meeting not found');
    if (!meeting.audio || !(meeting.audio.mic || meeting.audio.system)) throw fail(400, 'This meeting has no audio to transcribe.');
    if (recording.id === id) throw fail(409, 'This meeting is still being recorded.');
    const cfg = engineConfig();
    const spec = {
      meetingId: id,
      dir: audioDir(id),
      language: typeof options.language === 'string' && /^(auto|[a-z]{2,3})$/.test(options.language) ? options.language : (meeting.whisperOptions && meeting.whisperOptions.language) || cfg.language,
      task: TASKS.has(options.task) ? options.task : (meeting.whisperOptions && meeting.whisperOptions.task) || cfg.task,
      keepOriginal: typeof options.keepOriginal === 'boolean' ? options.keepOriginal : Boolean(cfg.keepOriginal),
      model: modelStore.usable(modelStore.has(options.model) ? options.model : cfg.model),
      computeType: cfg.computeType,
      hints: hintsFor(meeting),
      speakers: meeting.speakerCount || undefined,
      secondPass: secondPass().on,
    };
    // The run writes new voice samples; those of the text that is there stay.
    versions.park(id, meeting);
    const info = await call('POST', '/jobs', spec);
    jobs.set(id, { jobId: info.id, state: info.state, progress: info.progress, step: info.step, stalledS: 0, attempt: options.attempt || 1 });
    mutate(id, (m) => {
      m.whisperOptions = { language: spec.language, task: spec.task };
      m.v2 = { ...(m.v2 || {}), state: 'transcribing', error: options.note || '' };
      delete m.v2.stopped;
      delete m.v2.sorting;
    });
    schedulePoll();
    return info;
  }

  /* ---------- how many people spoke ---------- */

  // The owner says how many people are on the computer's sound (0: nottee
  // finds out), and the engine sorts the voices anew. The words stay; Whisper
  // does not run. `v2.sorting` marks such a job: when it fails, is stopped or
  // is cut off, the transcript that was there is simply kept (keepSpeakers()).
  const LINES_FILE = 'regroup.json';
  const SORTING_CUT_OFF = 'Sorting the voices was cut off, so the speakers are as they were.';
  async function sortVoices(id, count) {
    await ready();
    const meeting = store.get(id);
    if (!meeting) throw fail(404, 'Meeting not found');
    if (!Number.isInteger(count) || count < 0 || count > MOST_PEOPLE) throw fail(400, `Give a number of people from 1 to ${MOST_PEOPLE}.`);
    if (!meeting.audio || !meeting.audio.system || meeting.audio.deletedAt) throw fail(409, 'There is no recording of the computer\'s sound to listen to.');
    if (recording.id === id || jobs.has(id) || settleTimers.has(id) || !v2view.hasTranscript(meeting)) throw fail(409, 'Wait until the transcript is there.');
    const given = {
      turns: (meeting.turns || []).map((t) => ({ start: t.start, end: t.end, cut: Boolean(t.cut) })),
      lines: (meeting.segments || []).filter((s) => s.track === 'system')
        .map((s) => ({ old: s.id, start: s.start, end: s.end, text: s.text, words: s.words || [], whole: s.whole, second: s.second, checked: Boolean(s.review || s.moved || s.added || s.silent) })),
    };
    const file = path.join(audioDir(id), LINES_FILE);
    fs.writeFileSync(file, JSON.stringify(given));
    let info;
    try {
      info = await call('POST', '/jobs', { meetingId: id, dir: audioDir(id), only: 'speakers', speakers: count || undefined });
    } catch (err) {
      fs.rmSync(file, { force: true });
      throw err;
    }
    jobs.set(id, { jobId: info.id, state: info.state, progress: info.progress, step: info.step, stalledS: 0, sorting: true, count });
    mutate(id, (m) => { m.v2 = { ...(m.v2 || {}), state: 'transcribing', sorting: true, error: '' }; });
    schedulePoll();
    return info;
  }

  // The voices were not sorted anew: everything is as it was before. False
  // when that was not what the meeting waited for.
  function keepSpeakers(id, error) {
    const { v2 } = store.get(id) || {};
    if (!v2 || !v2.sorting) return false;
    jobs.delete(id);
    mutate(id, (m) => {
      m.v2 = { ...m.v2, state: 'done', error };
      delete m.v2.sorting;
    });
    return true;
  }

  function finishSorting(id, count) {
    jobs.delete(id);
    const result = JSON.parse(fs.readFileSync(path.join(audioDir(id), 'result.json'), 'utf8'));
    if (!result.ok) { keepSpeakers(id, `The voices could not be sorted anew: ${result.error}`); return; }
    undo.forget(id);
    const dropped = confirmedIn(store.get(id));
    mutate(id, (m) => {
      const old = new Map(m.segments.map((s) => [s.id, s]));
      const lines = result.segments.map((s) => {
        const line = { track: 'system', start: s.start, end: s.end, text: s.text, words: s.words || [], cluster: s.cluster == null ? null : s.cluster };
        if (s.whole != null) line.whole = s.whole;
        if (s.unsure) line.unsure = true;
        if (s.second) line.second = true;
        if (s.checked && old.has(s.old)) {
          if (old.get(s.old).review) line.review = old.get(s.old).review;
          if (old.get(s.old).added) line.added = true;
          if (old.get(s.old).silent) line.silent = true;
          old.delete(s.old);
        }
        return line;
      });
      // A line the owner checked while the voices were being sorted.
      for (const late of old.values()) {
        if (!late.review || late.track !== 'system') continue;
        const heir = lines.find((l) => !l.review && Math.abs(l.start - late.start) <= 0.5 && Math.abs(l.end - late.end) <= 0.5);
        if (heir) heir.review = late.review;
        else (m.reviewArchive = m.reviewArchive || []).push({ track: 'system', start: late.start, end: late.end, ...late.review });
      }
      const were = m.segments;
      groupsBefore.set(were, m.clusters || {});
      // The microphone's lines name groups of before: keepMoved() finds the new ones.
      m.segments = [...were.filter((s) => s.track !== 'system').map((s) => ({ ...s, cluster: null })), ...lines]
        .sort((a, b) => a.start - b.start || (a.track < b.track ? -1 : 1))
        .map((s, i) => ({ ...s, id: i }));
      setGroups(m, result);
      const about = keepMoved(m, were);
      dropEmpty(m);
      if (count) m.speakerCount = count;
      else delete m.speakerCount;
      m.matchedRev = v2view.loadPeople(store.dataDir).rev;
      m.v2 = { ...m.v2, state: 'done', error: '', notes: ((m.v2 && m.v2.notes) || []).filter((n) => n !== NAMES_CLEARED).concat(about) };
      delete m.v2.sorting;
      delete m.v2.labelledAt;
      if (dropped.length) m.v2.notes.push(NAMES_CLEARED);
    });
    takeBackSamples(id, dropped);
    onTranscribed(id);
  }

  // The speaker groups of a new result, each with what the library knows.
  function setGroups(m, result) {
    m.clusters = {};
    for (const [key, c] of Object.entries(result.clusters || {})) {
      m.clusters[key] = { seconds: c.seconds, samples: c.samples, personId: null, labelSource: null, confidence: 0, suggestion: null, rejected: [] };
      applyMatch(m.clusters[key], c.match);
    }
    m.turns = result.turns || [];
    for (const [key, name] of Object.entries(v2view.captionHints(m))) if (m.clusters[key]) m.clusters[key].captionHint = name;
  }

  // Whom a speaker group of before became: the new group that holds most of its
  // lines, by time.
  function becameOf(were, now, cluster) {
    const seconds = new Map();
    for (const old of were) {
      if (old.track !== 'system' || old.cluster !== cluster) continue;
      for (const seg of now) {
        const s = Math.min(old.end, seg.end) - Math.max(old.start, seg.start);
        if (s > 0 && seg.cluster != null) seconds.set(seg.cluster, (seconds.get(seg.cluster) || 0) + s);
      }
    }
    const [best] = [...seconds].sort((a, b) => b[1] - a[1]);
    return best ? best[0] : null;
  }

  const groupsBefore = new WeakMap();   // lines from before -> their speaker groups
  // The same for a line: who says it now, 'self' for the owner, or null when nobody
  // can tell. Somebody who only speaks at the owner's microphone has no voice on
  // the computer's sound, so no new group can be theirs: they are taken along.
  const becoming = new WeakMap();      // ... and what was found out about them
  function becameIn(m, were) {
    if (becoming.has(were)) return becoming.get(were);
    const old = groupsBefore.get(were) || {};
    const now = m.segments.filter((s) => s.track === 'system' && !s.added);
    const known = new Map();
    const found = (line) => {
      if (v2view.isMine(line)) return 'self';
      if (line.cluster == null) return null;
      if (!known.has(line.cluster)) {
        let to = becameOf(were, now, line.cluster);
        if (to == null && were.some((s) => s.cluster === line.cluster) && !were.some((s) => s.cluster === line.cluster && s.track === 'system' && !s.added)) {
          to = giving.nextGroup(m);
          const was = old[String(line.cluster)];
          m.clusters[String(to)] = { ...giving.newGroup(m, 0), ...(was && confirmed(was) ? { personId: was.personId, labelSource: was.labelSource, confidence: 1 } : {}) };
        }
        known.set(line.cluster, to);
      }
      return known.get(line.cluster);
    };
    becoming.set(were, found);
    return found;
  }

  // Somebody who was taken along, and whose lines are not in the new text.
  function dropEmpty(m) {
    for (const [key, c] of Object.entries(m.clusters || {})) {
      if (!c.samples && !c.seconds && !m.segments.some((s) => String(s.cluster) === key)) delete m.clusters[key];
    }
  }

  // Lines the owner added (give.js) belong to the recording: they go into a new
  // text too, unless that one has words of its own there. Then the owner's go to
  // the archive. Returns how many did.
  function keepAdded(m, were) {
    let covered = 0;
    const became = becameIn(m, were);
    for (const old of were.filter((s) => s.added)) {
      const here = m.segments.filter((s) => s.track === old.track && !s.added);
      if (m.segments.some((s) => s.added && Math.abs(s.start - old.start) < 0.05 && s.text === old.text)) continue;
      let inside = 0;
      for (const seg of here) for (const w of seg.words && seg.words.length ? seg.words : [seg]) inside += Math.max(0, Math.min(w.end, old.end) - Math.max(w.start, old.start));
      if (inside >= (old.end - old.start) / 2) {
        covered += 1;
        (m.reviewArchive = m.reviewArchive || []).push({ track: old.track, start: old.start, end: old.end, choice: 'added', text: old.text, at: new Date().toISOString() });
        continue;
      }
      const line = { ...old, personId: null, confidence: 0, labelSource: null };
      const to = became(old);
      if (to !== null) giving.giveLine(line, to);
      else line.cluster = null;
      m.segments.push(line);
    }
    m.segments = m.segments.sort((a, b) => a.start - b.start || (a.track < b.track ? -1 : 1)).map((s, i) => ({ ...s, id: i }));
    return covered;
  }

  // A line the owner gave to somebody stays theirs when the speakers are made
  // anew. The groups have other numbers then: an old group is the new one that
  // holds most of its lines, by time. `were` are the lines from before. Returns
  // what the owner has to know about it, for the notes on the meeting.
  function keepMoved(m, were) {
    const given = were.filter((s) => s.moved && (s.mine || s.cluster != null));
    if (!given.length) return [];
    const became = becameIn(m, were);
    const shared = (a, b) => Math.min(a.end, b.end) - Math.max(a.start, b.start);
    const kept = new Set();
    let lost = 0;
    const give = (seg, to) => {
      kept.add(seg);
      giving.giveLine(seg, to);
      seg.moved = true;
      delete seg.unsure;
    };
    const waiting = [];
    for (const old of given) {
      const to = became(old);
      const near = (s) => Math.abs(s.start - old.start) + Math.abs(s.end - old.end);
      const heir = m.segments.filter((s) => s.track === old.track && !kept.has(s) && near(s) <= 1).sort((a, b) => near(a) - near(b))[0];
      if (to == null) lost += 1;
      else if (heir) give(heir, to);
      else waiting.push([old, to]);
    }
    // Another text (another model, another language) has its lines in other
    // places: then the lines that lie mostly inside the old one are meant.
    for (const [old, to] of waiting) {
      const inside = m.segments.filter((s) => s.track === old.track && !kept.has(s) && s.end > s.start && shared(old, s) >= 0.6 * (s.end - s.start));
      for (const seg of inside) give(seg, to);
      // An old line without a length (Whisper gives such) says nothing about a place.
      if (!inside.length && old.end - old.start >= 0.3) lost += 1;
    }
    return lost ? [`${lost} ${lost === 1 ? 'line' : 'lines'} you had given to a speaker could not be found again in the new text. Look through the short lines once more.`] : [];
  }

  let switching = false;   // another text is being shown right now
  const NAMES_STAY = 'Not every speaker of this text could be matched with a name you had confirmed. Look at the speakers here. The text you had before keeps all its names, and nottee still knows the voices.';
  const NAMES_CLEARED = 'The speakers were split anew, so the names you had confirmed in this meeting were cleared. Name them again to keep their voices.';
  const confirmedIn = (meeting) => Object.entries((meeting && meeting.clusters) || {}).filter(([, c]) => confirmed(c)).map(([key, c]) => ({ cluster: Number(key), personId: c.personId }));
  // Names the owner confirmed in one text of a meeting, for the speakers of
  // another: it is the same sound, so it is the same person who speaks at the
  // same time. Only where that is plain: the group is mostly that person, and
  // holds most of what that person says.
  const SAME_GROUP = 0.7;
  const SAME_PERSON = 0.5;
  function carriedNames(from, to) {
    const turnsOf = (t) => (t.turns && t.turns.length ? t.turns : (t.segments || []).filter((x) => x.track === 'system'));
    const who = new Map(confirmedIn(from).map((c) => [c.cluster, c.personId]));
    if (!who.size) return [];
    const total = new Map();
    const shared = new Map();   // group -> person -> seconds
    const old = turnsOf(from);
    for (const turn of old) { const p = who.get(turn.cluster); if (p) total.set(p, (total.get(p) || 0) + turn.end - turn.start); }
    const own = new Map();
    for (const turn of turnsOf(to)) {
      own.set(turn.cluster, (own.get(turn.cluster) || 0) + turn.end - turn.start);
      for (const was of old) {
        const seconds = Math.min(turn.end, was.end) - Math.max(turn.start, was.start);
        const p = who.get(was.cluster);
        if (!p || seconds <= 0) continue;
        const group = shared.get(turn.cluster) || shared.set(turn.cluster, new Map()).get(turn.cluster);
        group.set(p, (group.get(p) || 0) + seconds);
      }
    }
    const out = [];
    for (const [cluster, people] of shared) {
      const [personId, seconds] = [...people].sort((a, b) => b[1] - a[1])[0];
      const c = (to.clusters || {})[String(cluster)];
      if (!c || confirmed(c) || (c.rejected || []).includes(personId)) continue;
      if (seconds >= SAME_GROUP * own.get(cluster) && seconds >= SAME_PERSON * total.get(personId)) out.push({ cluster, personId });
    }
    return out;
  }
  function putNames(m, names) {
    for (const { cluster, personId } of names) Object.assign(m.clusters[String(cluster)], { personId, labelSource: 'manual', confidence: 1, suggestion: null });
  }

  // The voice samples follow, after another text is shown: `left` are the names
  // of the text `key` that went aside. Somebody who is named here too has the
  // samples of this text; of the others those of that one are kept (hold()).
  async function followNames(id, left, key) {
    const names = confirmedIn(store.get(id));
    const here = new Set(names.map((n) => n.personId));
    for (const { cluster, personId } of left) await call('POST', '/unlabel', { meetingId: id, cluster, personId });
    for (const { cluster, personId } of names) await call('POST', '/label', { dir: audioDir(id), meetingId: id, cluster, personId, kind: 'manual' });
    for (const personId of here) await call('POST', '/voices/release', { meetingId: id, personId });
    if (key) for (const { cluster, personId } of left) if (!here.has(personId)) await call('POST', '/voices/hold', { dir: audioDir(id), meetingId: id, personId, cluster, text: key });
  }
  const namesFailed = (id) => (err) => console.error(`[nottee] ${id}: the voice samples did not follow the names: ${err.message}`);

  // The names are here and the file with the voices is not (seen on a meeting
  // that came from another computer without it): another text of the same sound
  // has the voices of the same people.
  async function voicesFromOtherText(id, meeting) {
    if (fs.existsSync(path.join(audioDir(id), 'clusters.npz'))) return;
    const { people } = v2view.loadPeople(store.dataDir);
    const bare = new Set(confirmedIn(meeting).map((c) => c.personId).filter((p) => people.has(p) && !people.get(p).sampleCount));
    if (!bare.size) return;
    for (const { key } of Array.isArray(meeting.versions) ? meeting.versions : []) {
      const text = versions.load(meeting, key);
      if (!text) continue;
      for (const { cluster, personId } of [...confirmedIn(text), ...carriedNames(meeting, text)]) if (bare.has(personId)) await call('POST', '/voices/hold', { dir: audioDir(id), meetingId: id, personId, cluster, text: key });
    }
  }

  // Until 31 December 2026 the names stayed behind when another model wrote a text,
  // and the voices of those people were forgotten. A meeting with such a text
  // gets both back the first time it is opened. Once for each text: a name the
  // owner takes away here does not come back.
  async function bringNames(id) {
    const meeting = store.get(id);
    if (!meeting || engine.state !== 'ready' || jobs.has(id) || recording.id === id || switching || !v2view.hasTranscript(meeting) || (meeting.v2 && meeting.v2.state !== 'done')) return;
    await voicesFromOtherText(id, meeting);
    const done = new Set((meeting.v2 && meeting.v2.namesFrom) || []);
    const open = (Array.isArray(meeting.versions) ? meeting.versions : []).filter((v) => !done.has(v.key));
    if (!open.length) return;
    const { people } = v2view.loadPeople(store.dataDir);
    for (const { key } of open) {
      const text = versions.load(meeting, key);
      const left = confirmedIn(text).filter((c) => people.has(c.personId));
      mutate(id, (m) => {
        if (text) putNames(m, carriedNames(text, m).filter((c) => people.has(c.personId)));
        m.v2.namesFrom = [...((m.v2 && m.v2.namesFrom) || []), key];
      });
      if (left.length) await followNames(id, left, key);
    }
    await rematch(id);
  }

  // The voice samples that names on the old groups gave to people go with
  // those groups, or a wrong name could never be taken back.
  function takeBackSamples(id, dropped) {
    for (const label of dropped) {
      call('POST', '/unlabel', { meetingId: id, cluster: label.cluster, personId: label.personId })
        .catch((err) => console.error(`[nottee] ${id}: the voice samples of an earlier name could not be taken back: ${err.message}`));
    }
  }

  // A transcription that brought nothing may have written voice samples. They
  // would not fit the text that is still there.
  function backToOldVoices(id) {
    try { versions.unpark(id, store.get(id)); } catch (err) { console.error(`[nottee] ${id}: the voice samples could not be put back: ${err.message}`); }
  }

  // Stop the transcription of a meeting. The recording is not touched and can
  // be transcribed again at any time.
  async function stopTranscription(id, { quiet = false } = {}) {
    clearTimeout(settleTimers.get(id));
    settleTimers.delete(id);
    const job = jobs.get(id);
    jobs.delete(id);
    if (job && engine.state === 'ready') {
      try {
        await call('POST', `/jobs/${job.jobId}/cancel`, {});
        // The process is ended at once; wait until the engine has let go of it.
        for (let i = 0; i < 40; i += 1) {
          const info = await call('GET', `/jobs/${job.jobId}`);
          if (info.state !== 'running' && info.state !== 'queued') break;
          await new Promise((resolve) => setTimeout(resolve, 150));
        }
      } catch { /* the engine no longer knows the job: nothing to stop */ }
    }
    if (job && job.sorting) keepSpeakers(id, '');
    else if (job) backToOldVoices(id);
    if (!quiet) {
      mutate(id, (m) => {
        if (!m.v2 || (m.v2.state !== 'transcribing' && m.v2.state !== 'recorded')) return false;
        m.v2 = { ...m.v2, state: 'error', stopped: true, error: 'The transcription was stopped. The recording is kept: press "Transcribe again" to run it.' };
        return true;
      });
    }
    broadcast({ type: 'v2:status' });
  }

  // A transcription ended without a result. One that stopped getting anywhere,
  // or that the engine lost, is started once more on its own; after that the
  // meeting shows the reason and waits for the owner.
  function transcriptionFailed(id, job, error, retry) {
    jobs.delete(id);
    if (job.sorting) { keepSpeakers(id, `The voices could not be sorted anew, so the speakers are as they were. ${error}`); return; }
    if (retry && (job.attempt || 1) < 2 && !closed) {
      console.error(`[nottee] ${id}: ${error} Trying once more.`);
      queueTranscription(id, { attempt: 2, note: `${error} nottee is trying once more.` }).catch((err) => {
        mutate(id, (m) => { m.v2 = { ...(m.v2 || {}), state: 'error', error: `${error} The second try could not be started: ${err.message}` }; });
      });
      return;
    }
    backToOldVoices(id);
    mutate(id, (m) => { m.v2 = { ...(m.v2 || {}), state: 'error', error: `${error}${retry ? ' That was the second try. The recording is kept: press "Transcribe again" to run it once more.' : ''}` }; });
  }

  function finishTranscription(id) {
    jobs.delete(id);
    let result;
    try {
      result = JSON.parse(fs.readFileSync(path.join(audioDir(id), 'result.json'), 'utf8'));
    } catch (err) {
      backToOldVoices(id);
      mutate(id, (m) => { m.v2 = { ...(m.v2 || {}), state: 'error', error: `The transcription result could not be read: ${err.message}` }; });
      return;
    }
    if (!result.ok) {
      backToOldVoices(id);
      mutate(id, (m) => { m.v2 = { ...(m.v2 || {}), state: 'error', error: result.error || 'The transcription failed.' }; });
      return;
    }
    undo.forget(id);
    const rev = v2view.loadPeople(store.dataDir).rev;
    // The speaker groups are made anew, so the names on the old groups go.
    const before = store.get(id);
    const dropped = confirmedIn(before);
    let left = [];   // names that found no speaker in the new text
    // The text of another model is kept as it is (versions.js). An earlier
    // text of this same model is replaced, whether it is shown or not.
    const key = keyOf(result.whisper);
    const shown = v2view.hasTranscript(before) && keyOf(before.whisper) ? aboutText(before.whisper, before.segments.length) : null;
    const stays = Boolean(shown && key && shown.key !== key);
    const replaced = versions.load(before, key);
    if (stays) versions.keep(before);
    mutate(id, (m) => {
      // Lines the owner checked by ear are not lost when a meeting is
      // transcribed again: a check moves to the new line that covers the same
      // moment on the same track, and the rest are kept in reviewArchive.
      // What stays with a text that is kept needs no archive.
      const were = m.segments || [];
      const earlier = (replaced && replaced.segments) || [];
      groupsBefore.set(were, m.clusters || {});
      groupsBefore.set(earlier, (replaced && replaced.clusters) || {});
      const sameTask = !m.whisper || !result.whisper || m.whisper.task === result.whisper.task;
      const checked = [...earlier.map((s) => [s, true, true]), ...were.map((s) => [s, sameTask, !stays])].filter(([s]) => s.review);
      m.segments = result.segments.map((s) => ({
        id: s.id, track: s.track, start: s.start, end: s.end, text: s.text, words: s.words || [],
        cluster: s.cluster == null ? null : s.cluster, personId: null,
        labelSource: s.track === 'mic' ? 'self' : null,
        ...(s.whole == null ? {} : { whole: s.whole }),
        ...(s.unsure ? { unsure: true } : {}),
        ...(s.second ? { second: true } : {}),
      }));
      for (const [old, fits, archive] of checked) {
        const heir = fits && m.segments.find((s) => !s.review && s.track === old.track && Math.abs(s.start - old.start) <= 0.5 && Math.abs(s.end - old.end) <= 0.5);
        if (heir) heir.review = old.review;
        else if (archive) (m.reviewArchive = m.reviewArchive || []).push({ track: old.track, start: old.start, end: old.end, ...old.review });
      }
      // Where two of the others talk at once. A missing list means "not
      // known" (the search failed), which is not the same as an empty one.
      if (Array.isArray(result.overlaps)) m.overlaps = cleanOverlaps(result.overlaps);
      else delete m.overlaps;
      m.original = result.original || [];
      if (Array.isArray(result.missed) && result.missed.length) m.missed = result.missed;
      else delete m.missed;
      m.whisper = result.whisper;
      m.echo = { ...result.echo, droppedLines: result.droppedEchoLines || 0 };
      m.transcriptSource = 'whisper';
      m.matchedRev = rev;
      setGroups(m, result);   // after the lines and `whisper`: it reads them
      const covered = keepAdded(m, earlier) + keepAdded(m, were);
      const lostLines = keepMoved(m, earlier.some((s) => s.moved) ? earlier : were);
      dropEmpty(m);
      if (covered) lostLines.push(`${covered === 1 ? 'A line you had added was' : `${covered} lines you had added were`} left out, because the new text has words of its own there.`);
      const list = versions.relist(m, stays ? shown : null, key);
      if (list.length) m.versions = list;
      else delete m.versions;
      giving.applySilences(m);
      const taken = before ? carriedNames(before, m) : [];
      putNames(m, taken);
      left = dropped.filter((d) => !confirmedIn(m).some((t) => t.personId === d.personId));
      placeMoments(m);
      if (result.durationMs && m.audio) m.audio.durationMs = result.durationMs;
      m.v2 = { state: 'done', error: '', notes: [...((result.whisper && result.whisper.notes) || []), ...lostLines] };
      m.v2.namesFrom = (m.versions || []).map((v) => v.key);
      if (left.length) m.v2.notes = [...m.v2.notes, stays ? NAMES_STAY : NAMES_CLEARED];
    });
    // Of a text that is kept, the samples that were set aside are part.
    if (!stays && shown) versions.drop(id, shown.key);
    if (key) versions.drop(id, key);
    if (dropped.length) followNames(id, dropped, stays ? shown.key : '').then(() => rematch(id)).catch(namesFailed(id));
    onTranscribed(id);
  }

  // The owner chose the text another model wrote. The names given in a text
  // go with it: the people have the voice samples of the text that is shown.
  async function showVersion(id, key) {
    const meeting = store.get(id);
    if (!meeting) throw fail(404, 'Meeting not found');
    const state = (meeting.v2 && meeting.v2.state) || '';
    if (switching || recording.id === id || jobs.has(id) || settleTimers.has(id) || splits.running() || !v2view.hasTranscript(meeting) || !['done', 'error'].includes(state)) throw fail(409, 'Wait until the transcript is there.');
    const next = versions.load(meeting, key);
    if (!next) throw fail(404, 'This meeting has no such text, or its file cannot be read.');
    const leaving = confirmedIn(meeting);
    switching = true;
    try {
      if (leaving.length || confirmedIn(next).length) await ready();
      // Nothing waits from here to the end of the change.
      const now = store.get(id);
      if (!now || jobs.has(id)) throw fail(409, 'Wait until the transcript is there.');
      const { people } = v2view.loadPeople(store.dataDir);
      const done = versions.swap(now, key, (version, list) => mutate(id, (m) => {
        versions.apply(m, version);
        m.versions = list;
        for (const c of Object.values(m.clusters || {})) {
          // Deleted while this text lay in the trash folder.
          if (c.personId && !people.has(c.personId)) Object.assign(c, { personId: null, labelSource: null, confidence: 0 });
          if (c.suggestion && !people.has(c.suggestion.personId)) c.suggestion = null;
        }
        // Names given meanwhile in the text that leaves, once.
        const from = Array.isArray(version.namesFrom) ? version.namesFrom : [];
        giving.applySilences(m);
        const old = keyOf(now.whisper);
        if (!from.includes(old)) putNames(m, carriedNames(now, m).filter((c) => people.has(c.personId)));
        m.matchedRev = -1;
        m.v2 = { state: 'done', error: '', notes: Array.isArray(version.notes) ? version.notes : [], namesFrom: [...new Set([...from, old])] };
        // The days until the sound may be deleted are counted from now on.
        if (version.labelled) m.v2.labelledAt = new Date().toISOString();
      }));
      if (!done) throw fail(404, 'The file of this text cannot be read.');
      undo.forget(id);
      try {
        if (leaving.length || confirmedIn(store.get(id)).length) await followNames(id, leaving, keyOf(now.whisper));
      } catch (err) { namesFailed(id)(err); }
    } finally {
      switching = false;
    }
    await rematch(id);
    onTranscribed(id);
  }

  // An automatic match labels the group; a middling one is only offered.
  function applyMatch(cluster, match) {
    if (cluster.personId && cluster.labelSource !== 'auto') return;
    cluster.suggestion = null;
    if (cluster.labelSource === 'auto') { cluster.personId = null; cluster.labelSource = null; cluster.confidence = 0; }
    if (!match || !match.personId || (cluster.rejected || []).includes(match.personId)) return;
    if (match.decision === 'auto') {
      cluster.personId = match.personId;
      cluster.labelSource = 'auto';
      cluster.confidence = match.score;
    } else if (match.decision === 'suggest') {
      cluster.suggestion = { personId: match.personId, score: match.score };
    }
  }

  // The library changed since this meeting was last compared with it.
  async function rematch(id) {
    const meeting = store.get(id);
    if (!meeting || !v2view.hasTranscript(meeting) || engine.state !== 'ready') return;
    const rev = v2view.loadPeople(store.dataDir).rev;
    if (meeting.matchedRev === rev) return;
    const open = Object.values(meeting.clusters || {}).some((c) => !c.personId || c.labelSource === 'auto');
    if (!open) { mutate(id, (m) => { m.matchedRev = rev; }); return; }
    const rejected = {};
    for (const [key, c] of Object.entries(meeting.clusters || {})) rejected[key] = c.rejected || [];
    let answer;
    try {
      answer = await call('POST', '/match', { dir: audioDir(id), rejected });
    } catch { return; }
    mutate(id, (m) => {
      for (const [key, c] of Object.entries(m.clusters || {})) applyMatch(c, answer.matches[key]);
      m.matchedRev = answer.rev;
    });
  }

  /* ---------- two voices at once ---------- */

  // The stretches of the others' track where two people talk at once are
  // found by the engine and kept on `meeting.overlaps` as [{ start, end }] in
  // seconds. They only mark lines in the reader: no audio, segment or caption
  // is changed, and nothing that people read outside the reader shows them.
  function cleanOverlaps(list) {
    const out = [];
    for (const item of Array.isArray(list) ? list.slice(0, 20000) : []) {
      const start = Number(item && item.start);
      const end = Number(item && item.end);
      if (Number.isFinite(start) && Number.isFinite(end) && end > start && start >= 0) out.push({ start: Math.round(start * 100) / 100, end: Math.round(end * 100) / 100 });
    }
    return out.sort((a, b) => a.start - b.start);
  }

  // A meeting transcribed before this existed gets its list the first time
  // it is opened: a search of some seconds per hour of recording, in a
  // process of the engine's own. Never while a meeting is being recorded or
  // transcribed, and tried once per meeting while the hub runs.
  const overlapsAsked = new Set();
  async function findOverlaps(id) {
    const meeting = store.get(id);
    if (!meeting || meeting.overlaps !== undefined || overlapsAsked.has(id)) return;
    if (!v2view.hasTranscript(meeting) || !meeting.audio || !meeting.audio.system || meeting.audio.deletedAt) return;
    if (engine.state !== 'ready' || recording.id || jobs.size || (meeting.v2 && meeting.v2.state !== 'done')) return;
    overlapsAsked.add(id);
    const transcribed = meeting.whisper && meeting.whisper.finishedAt;
    let answer;
    try {
      answer = await call('POST', '/overlaps', { dir: audioDir(id) });
    } catch (err) {
      console.error(`[nottee] ${id}: the search for two voices at once failed: ${err.message}`);
      return;
    }
    mutate(id, (m) => {
      // Transcribed again in the meantime: that run brought its own list.
      if (m.overlaps !== undefined || !m.whisper || m.whisper.finishedAt !== transcribed) return false;
      m.overlaps = cleanOverlaps(answer.overlaps);
      return undefined;
    });
  }

  // How long two voices are heard inside each line of the others; lines with
  // less than half a second are left unmarked.
  function markTwoVoices(meeting, lines) {
    const overlaps = Array.isArray(meeting.overlaps) ? meeting.overlaps : [];
    for (const line of lines) {
      let inside = 0;
      if (line.track === 'system') {
        for (const part of overlaps) {
          if (part.start >= line.end) break;
          inside += Math.max(0, Math.min(part.end, line.end) - Math.max(part.start, line.start));
        }
      }
      line.twoVoices = inside >= 0.5 ? Math.round(inside * 10) / 10 : 0;
    }
  }

  // After the engine comes up: carry on with meetings that were recorded but
  // never transcribed (the hub was closed before it got to them).
  // The hub died in the middle of a recording and is back. A Meet call goes
  // on by itself, because the browser keeps reporting it; for one started with
  // "Record now" nobody does. It goes on when its sound files were written to
  // within the last two minutes. An older one is closed as abandoned.
  function resumeRecording(summary) {
    if (summary.v2.state !== 'recording' || recording.id === summary.id) return;
    const meeting = store.get(summary.id);
    if (!meeting || meeting.platform !== 'manual') return;
    let last = 0;
    try { for (const name of fs.readdirSync(audioDir(summary.id))) last = Math.max(last, fs.statSync(path.join(audioDir(summary.id), name)).mtimeMs); } catch { /* no sound yet */ }
    if (Date.now() - last < 120000) startRecording(summary.id).catch(() => {});
    else store.update(summary.id, { status: 'ended' });
  }

  function resumePending() {
    for (const summary of store.list()) {
      if (!summary.v2) continue;
      if (summary.status === 'live') { resumeRecording(summary); continue; }
      // This runs when an engine has just started: it has no jobs yet, so
      // anything still listed here belongs to an engine that is gone.
      jobs.delete(summary.id);
      if (summary.v2.state === 'transcribing' && keepSpeakers(summary.id, SORTING_CUT_OFF)) continue;
      if (summary.v2.state === 'recorded' || summary.v2.state === 'transcribing') {
        queueTranscription(summary.id).catch((err) => console.error(`[nottee] ${summary.id}: ${err.message}`));
      } else if (summary.v2.state === 'recording') {
        // The hub was closed during this recording.
        const note = (store.get(summary.id) || {}).v2 || {};
        const text = note.error || 'nottee was closed during this recording. The audio up to then was kept.';
        recoverRecording(summary.id, text).then((ok) => { if (!ok) recoverSoon(summary.id, text); }, (err) => console.error(`[nottee] ${summary.id}: ${err.message}`));
      }
    }
  }

  // A recording that was never closed in the normal way (the hub or the
  // engine went away, or the engine did not answer) still has its audio on
  // disk in part files. The engine joins them, each part at its place on the
  // clock, and says what is there. Returns false when it could not be asked.
  // One at a time per meeting: the retry timer and a restarted engine can
  // both come here for the same recording.
  const recoveries = new Map();
  function recoverRecording(id, note) {
    if (!recoveries.has(id)) recoveries.set(id, collectRecording(id, note).finally(() => recoveries.delete(id)));
    return recoveries.get(id);
  }

  async function collectRecording(id, note) {
    let result;
    try {
      result = await call('POST', '/record/recover', { dir: audioDir(id) });
    } catch (err) {
      console.error(`[nottee] ${id}: the recording could not be collected yet: ${err.message}`);
      return false;
    }
    const present = new Set(result.present || []);
    const unjoined = Object.keys(result.errors || {});
    mutate(id, (m) => {
      const warnings = new Set((m.audio && m.audio.warnings) || []);
      for (const track of unjoined) warnings.add(`${track}-unjoined`);
      m.audio = { ...(m.audio || {}), mic: present.has('mic') ? 'mic.flac' : null, system: present.has('system') ? 'system.flac' : null, format: 'flac', durationMs: result.durationMs || 0, sampleRate: 16000, clean: undefined, warnings: [...warnings] };
      m.v2 = present.size ? { state: 'recorded', error: note || '' } : { state: 'not-recorded', error: `${note ? `${note} ` : ''}No audio was found for this meeting.` };
    });
    broadcast({ type: 'v2:status' });
    const meeting = store.get(id);
    if (present.size && meeting && meeting.status === 'ended') scheduleTranscription(id);
    return true;
  }

  // Keep asking until the engine can be reached. If it is restarted in the
  // meantime, resumePending() does the same from the meeting's state.
  const recovering = new Set();
  function recoverSoon(id, note, attempt = 0) {
    if (closed || (attempt === 0 && recovering.has(id))) return;
    recovering.add(id);
    const timer = setTimeout(async () => {
      const meeting = store.get(id);
      const waiting = meeting && meeting.v2 && meeting.v2.state === 'recording' && recording.id !== id && meeting.status !== 'live';
      if (!waiting || closed) { recovering.delete(id); return; }
      const done = engine.state === 'ready' && await recoverRecording(id, note);
      if (done || attempt >= 40) recovering.delete(id);
      else recoverSoon(id, note, attempt + 1);
    }, RECOVER_MS);
    timer.unref();
  }

  /* ---------- checking lines by ear ---------- */

  // The owner listened to a line and says which text is closer to what was
  // said: Whisper's, Meet's caption, or a text they typed. The answer is kept
  // on the line with both candidates, so it can serve as training data later.
  // Whisper's text (seg.text) and the caption entries are not changed.
  function reviewSegment(id, segmentId, choice, text) {
    const meeting = store.get(id);
    if (!meeting || !v2view.hasTranscript(meeting)) throw fail(404, 'This meeting has no transcript yet.');
    const seg = meeting.segments.find((s) => s.id === segmentId);
    if (!seg) throw fail(404, 'No such line');
    const hidden = v2view.silentCaptions(meeting, getConfig().myName || '');
    const caption = v2view.alignCaptions(meeting, getConfig().myName || '').filter((c) => c.line === segmentId && !hidden.has(c.seq)).map((c) => c.text).join(' ');
    let truth = '';
    if (choice === 'none') truth = null;
    else if (choice === 'whisper') truth = seg.text;
    else if (choice === 'captions') {
      if (!caption) throw fail(400, 'Meet showed no caption for this line.');
      truth = caption;
    } else if (choice === 'edited') {
      truth = typeof text === 'string' ? text.replace(/\s+/g, ' ').trim().slice(0, 4000) : '';
      if (!truth) throw fail(400, 'The text is empty.');
      if (truth === String(seg.text).trim()) choice = 'whisper';
      else if (truth === caption) choice = 'captions';
    } else throw fail(400, 'Choose "whisper", "captions", "edited" or "none".');
    mutate(id, (m) => {
      const target = m.segments.find((s) => s.id === segmentId);
      if (truth === null) delete target.review;
      else target.review = { choice, text: truth, whisper: target.text, captions: caption, at: new Date().toISOString() };
    });
  }

  // Highlights. The owner marks a line as a highlight, a decision, an action
  // item or a question, with a short note; "none" takes the mark away. It is
  // kept on `meeting.highlights` with the line's track and times (see
  // v2view.js), so transcribing again keeps it. Nothing else is touched.
  function setHighlight(id, segmentId, kind, note) {
    const meeting = store.get(id);
    if (!meeting || !v2view.hasTranscript(meeting)) throw fail(404, 'This meeting has no transcript yet.');
    const seg = meeting.segments.find((s) => s.id === segmentId);
    if (!seg) throw fail(404, 'No such line');
    if (kind !== 'none' && !v2view.HIGHLIGHT_KINDS.includes(kind)) throw fail(400, 'Choose "star", "decision", "action", "question" or "none".');
    const words = typeof note === 'string' ? note.replace(/\s+/g, ' ').trim().slice(0, 500) : '';
    const others = v2view.highlightsOf(meeting).filter((h) => v2view.highlightLine(meeting.segments, h) !== seg);
    if (kind !== 'none' && others.length >= 2000) throw fail(400, 'This meeting has too many highlights.');
    mutate(id, (m) => {
      const target = m.segments.find((s) => s.id === segmentId);
      const before = v2view.highlightsOf(m).find((h) => v2view.highlightLine(m.segments, h) === target);
      const list = v2view.highlightsOf(m).filter((h) => v2view.highlightLine(m.segments, h) !== target);
      if (kind !== 'none') {
        const text = target.review && typeof target.review.text === 'string' ? target.review.text : target.text;
        list.push({ track: target.track, start: target.start, end: target.end, kind, note: words, text: String(text || '').slice(0, 4000), at: new Date().toISOString() });
        // A new note leaves an action item that is done as it is.
        if (before && before.done && before.kind === kind) list[list.length - 1].done = before.done;
        list.sort((a, b) => a.start - b.start);
      }
      if (list.length) m.highlights = list;
      else delete m.highlights;
    });
    // The Markdown copy lists the highlights: refresh the copy in Drive.
    onTranscribed(id);
  }

  // "Mark this moment" during a recording. There is no line yet to mark, so
  // the second is kept on `meeting.moments`; placeMoments() makes a highlight
  // of it as soon as there is a transcript.
  async function markMoment() {
    const id = recording.id;
    if (!id) throw fail(409, 'Nothing is being recorded.');
    // Asked anew: the last answer can be a second old.
    let t = recording.status && recording.status.elapsedS;
    try { t = (await call('GET', '/record/status')).elapsedS; } catch { /* the last known time has to do */ }
    if (!Number.isFinite(t)) throw fail(503, 'The recording engine did not say how far the recording is. Try again.');
    let count = 0;
    mutate(id, (m) => {
      m.moments = Array.isArray(m.moments) ? m.moments : [];
      if (m.moments.length >= 500) throw fail(400, 'This recording has too many marks.');
      m.moments.push({ t, at: new Date().toISOString() });
      count = m.moments.length;
    });
    broadcast({ type: 'v2:marked', meetingId: id, t, count });
    return { ok: true, id, t, count };
  }

  // A person marks a moment just after hearing it: the line is the one being
  // said a second earlier, or the nearest within 15 seconds. A line that is
  // marked already stays as it is. With no line near, the mark stands alone.
  function placeMoments(m) {
    const waiting = (Array.isArray(m.moments) ? m.moments : []).filter((one) => one && Number.isFinite(one.t) && !one.placed);
    for (const moment of waiting) {
      const t = Math.max(0, moment.t - 1);
      let seg = null;
      let best = 15;
      for (const one of m.segments || []) {
        const away = Math.max(one.start - t, t - one.end, 0);
        if (away < best || (seg && away === best && one.start > seg.start)) { best = away; seg = one; }
      }
      moment.placed = true;
      const list = v2view.highlightsOf(m);
      if (seg && list.some((h) => v2view.highlightLine(m.segments, h) === seg)) continue;
      const mark = { kind: 'star', note: 'Marked during the meeting', at: moment.at };
      m.highlights = [...list, seg
        ? { track: seg.track, start: seg.start, end: seg.end, ...mark, text: String(seg.text || '').slice(0, 4000) }
        : { track: 'system', start: t, end: t + 1, ...mark, text: '(nothing was said here)' }].sort((a, b) => a.start - b.start);
    }
  }

  // An action item that is done, or a question that was answered.
  function setHighlightDone(id, key, done) {
    const mark = v2view.highlightsOf(store.get(id)).find((h) => v2view.highlightKey(h) === key);
    if (!mark) throw fail(404, 'No such highlight');
    if (!v2view.canBeDone(mark.kind)) throw fail(400, 'Only an action item or a question can be ticked off.');
    mutate(id, (m) => {
      const target = m.highlights.find((h) => h && v2view.highlightKey(h) === key);
      if (done) target.done = target.done || new Date().toISOString();
      else delete target.done;
    });
    onTranscribed(id);
  }

  /* ---------- exported audio ---------- */

  // A piece of a recording as a file to keep: the meeting without its cuts,
  // or a selection. The engine writes it into data/exports, the window
  // fetches it from there under a name nobody can guess, and it is removed a
  // while later. The recording is only read.
  const clips = new Map(); // token -> { id, file, name, timer }
  let exporting = false;
  const exportsDir = () => path.join(store.dataDir, 'exports');
  // Longer than the engine gives its process (15 minutes), so that a file is
  // never finished after the hub gave up on it.
  const CLIP_TIMEOUT_MS = 16 * 60000;
  const CLIP_TYPES = { mp3: 'audio/mpeg', flac: 'audio/flac' };
  // Left behind by a hub that ended early. Only names this code gives.
  function sweepClips() {
    let names;
    try { names = fs.readdirSync(exportsDir()); } catch { return; }
    for (const name of names) {
      const token = name.split('.')[0];
      if (!/^[0-9a-f]{32}\.(mp3|flac)(\.tmp)?$/.test(name) || clips.has(token)) continue;
      try { fs.rmSync(path.join(exportsDir(), name), { force: true }); } catch { /* still in use: the next sweep */ }
    }
  }
  function dropClip(token) {
    const clip = clips.get(token);
    if (!clip) return;
    clearTimeout(clip.timer);
    clips.delete(token);
    // On Windows a file that is still being sent cannot be removed; the next sweep does it.
    try { fs.rmSync(clip.file, { force: true }); } catch { /* see above */ }
  }

  sweepClips();

  async function makeClip(id, { spans, track, format: kind, what, clean }) {
    const meeting = store.get(id);
    const audio = meeting && meeting.audio;
    const total = audio && audio.durationMs ? audio.durationMs / 1000 : 0;
    if (!total || audio.deletedAt || !(audio.mic || audio.system) || recording.id === id) throw fail(409, 'This meeting has no finished recording to export.');
    // The export reads two whole tracks: not next to a running recording.
    if (recording.id || recording.starting) throw fail(409, 'A meeting is being recorded. Export the audio after it.');
    if (typeof kind !== 'string' || !Object.hasOwn(CLIP_TYPES, kind)) throw fail(400, 'Choose "mp3" or "flac".');
    if (!['both', 'mic', 'system'].includes(track)) throw fail(400, 'Choose "both", "mic" or "system".');
    let parts;
    // The same checks as for a list of cuts: spans inside the recording, in order, joined.
    try { parts = v2view.cleanCuts(spans, total); } catch { throw fail(400, 'Say which parts to export.'); }
    if (!parts.length) throw fail(400, 'There is nothing to export: every part is cut.');
    // Each export holds whole tracks in memory: one at a time.
    if (exporting) throw fail(409, 'Another export is still being made. Try again when it has finished.');
    exporting = true;
    try { return await writeClip(id, meeting, { parts, total, track, kind, what, clean }); } finally { exporting = false; }
  }

  async function writeClip(id, meeting, { parts, total, track, kind, what, clean }) {
    await ready();
    fs.mkdirSync(exportsDir(), { recursive: true });
    sweepClips();
    const token = crypto.randomBytes(16).toString('hex');
    const file = path.join(exportsDir(), `${token}.${kind}`);
    const clip = { id, file, name: `${format.fileBaseName(meeting, what === 'selection' ? ' (selection)' : parts.length === 1 && parts[0].end - parts[0].start > total - 0.1 ? '' : ' (trimmed)')}.${kind}`, timer: null };
    clips.set(token, clip); // before the engine runs, so a sweep leaves the file alone
    try {
      const made = await call('POST', '/clip', { dir: audioDir(id), out: file, spans: parts, track, format: kind, clean: Boolean(clean && meeting.audio.clean), mutes: meeting.mutes || [] }, CLIP_TIMEOUT_MS);
      // Deleted meanwhile: its sound goes with it.
      if (!store.get(id)) throw fail(404, 'Meeting not found');
      clip.timer = setTimeout(() => dropClip(token), 15 * 60000);
      clip.timer.unref();
      return { url: `/api/v2/clips/${token}`, name: clip.name, seconds: made.seconds, bytes: made.bytes };
    } catch (err) {
      dropClip(token);
      throw err;
    }
  }

  // pipe() alone keeps the file open when the page stops listening half-way,
  // and Windows moves no file that is open: splitting and deleting then fail.
  function sendFile(res, file, part) {
    pipeline(fs.createReadStream(file, part), res, () => {});
  }

  function serveClip(res, token) {
    const clip = clips.get(token);
    if (!clip || !fs.existsSync(clip.file)) return send(res, 404, { error: 'That export is gone. Export it again.' });
    res.writeHead(200, {
      'Content-Type': CLIP_TYPES[path.extname(clip.file).slice(1)], 'Content-Length': fs.statSync(clip.file).size,
      'Content-Disposition': `attachment; filename="${clip.name.replace(/[^\x20-\x7e]|["\\]/g, '_')}"; filename*=UTF-8''${encodeURIComponent(clip.name)}`,
      'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
    });
    return sendFile(res, clip.file);
  }

  // Trimming. The owner's cuts are stored as times on `meeting.cuts` and
  // nothing else is touched: not the audio, not the segments, not the
  // captions. An empty list removes every cut.
  function setCuts(id, list) {
    const meeting = store.get(id);
    const total = meeting && meeting.audio && meeting.audio.durationMs ? meeting.audio.durationMs / 1000 : 0;
    if (!total || recording.id === id) throw fail(409, 'This meeting has no finished recording to trim.');
    let cuts;
    try {
      cuts = v2view.cleanCuts(list, total);
    } catch (err) {
      throw fail(400, err.message);
    }
    const same = JSON.stringify(cuts) === JSON.stringify(v2view.cutsOf(meeting));
    if (!same) {
      mutate(id, (m) => {
        if (cuts.length) m.cuts = cuts;
        else delete m.cuts;
      });
      // The transcript people read has changed: refresh the copy in Drive.
      if (v2view.hasTranscript(meeting)) onTranscribed(id);
    }
    return { cuts, cutSeconds: Math.round(v2view.cutSeconds(cuts) * 100) / 100, totalSeconds: total };
  }

  function reviewCounts(meeting) {
    const counts = { total: 0, checked: 0, whisper: 0, captions: 0, edited: 0 };
    for (const seg of meeting.segments || []) {
      if (seg.silent) continue;
      counts.total += 1;
      if (!seg.review) continue;
      counts.checked += 1;
      if (counts[seg.review.choice] !== undefined) counts[seg.review.choice] += 1;
    }
    return counts;
  }

  /* ---------- labels ---------- */

  function clusterOf(meeting, key) {
    const cluster = meeting.clusters && meeting.clusters[String(key)];
    if (!cluster) throw fail(404, 'No such speaker in this meeting');
    return cluster;
  }

  // Name a speaker group. The group's voice samples join that person, so the
  // next meeting recognises them. `kind` records how the label came about.
  async function nameCluster(id, key, { personId, name, kind = 'manual' }) {
    await ready();
    const meeting = store.get(id);
    if (!meeting) throw fail(404, 'Meeting not found');
    const cluster = clusterOf(meeting, key);
    const score = kind === 'suggestion' ? (cluster.suggestion && cluster.suggestion.score) : kind === 'auto' ? cluster.confidence : undefined;
    const answer = await call('POST', '/label', {
      dir: audioDir(id), meetingId: id, cluster: Number(key), personId, name,
      previousPersonId: confirmed(cluster) ? cluster.personId : undefined,
      score, kind,
    });
    mutate(id, (m) => {
      const c = m.clusters[String(key)];
      c.personId = answer.person.id;
      c.labelSource = kind === 'caption' ? 'caption' : 'manual';
      c.confidence = 1;
      c.suggestion = null;
      c.rejected = (c.rejected || []).filter((p) => p !== answer.person.id);
      markLabelled(m);
    });
    afterLibraryChange(id);
    return answer.person;
  }

  // "This is not them": remembered for this group and in the library.
  async function rejectCluster(id, key, personId) {
    await ready();
    const meeting = store.get(id);
    if (!meeting) throw fail(404, 'Meeting not found');
    const cluster = clusterOf(meeting, key);
    const wasAuto = cluster.personId === personId && cluster.labelSource === 'auto';
    const wasManual = cluster.personId === personId && confirmed(cluster);
    const score = wasAuto ? cluster.confidence : cluster.suggestion && cluster.suggestion.personId === personId ? cluster.suggestion.score : undefined;
    await call('POST', '/reject', { dir: audioDir(id), meetingId: id, cluster: Number(key), personId, score, kind: wasAuto ? 'auto' : 'suggestion', wasLabelled: wasManual });
    mutate(id, (m) => {
      const c = m.clusters[String(key)];
      c.rejected = [...new Set([...(c.rejected || []), personId])];
      if (c.personId === personId) { c.personId = null; c.labelSource = null; c.confidence = 0; }
      if (c.suggestion && c.suggestion.personId === personId) c.suggestion = null;
      m.matchedRev = -1;
    });
    await rematch(id);
  }

  async function unnameCluster(id, key) {
    await ready();
    const meeting = store.get(id);
    if (!meeting) throw fail(404, 'Meeting not found');
    const cluster = clusterOf(meeting, key);
    if (confirmed(cluster)) await call('POST', '/unlabel', { meetingId: id, cluster: Number(key), personId: cluster.personId });
    mutate(id, (m) => {
      const c = m.clusters[String(key)];
      c.personId = null; c.labelSource = null; c.confidence = 0;
      m.matchedRev = -1;
      if (m.v2) delete m.v2.labelledAt;
    });
  }

  // Two groups of one meeting are the same person.
  async function mergeClusters(id, from, into) {
    await ready();
    const meeting = store.get(id);
    if (!meeting) throw fail(404, 'Meeting not found');
    const source = clusterOf(meeting, from);
    clusterOf(meeting, into);
    if (String(from) === String(into)) throw fail(400, 'Choose two different speakers.');
    // The join comes first: if it fails, nothing has changed anywhere.
    await call('POST', '/clusters/merge', { dir: audioDir(id), from: Number(from), to: Number(into) });
    const target = store.get(id).clusters[String(into)];
    mutate(id, (m) => {
      for (const seg of m.segments) if (seg.cluster === Number(from)) seg.cluster = Number(into);
      for (const turn of m.turns || []) if (turn.cluster === Number(from)) turn.cluster = Number(into);
      const a = m.clusters[String(from)];
      const b = m.clusters[String(into)];
      b.seconds = Math.round(((b.seconds || 0) + (a.seconds || 0)) * 10) / 10;
      b.samples = (b.samples || 0) + (a.samples || 0);
      delete m.clusters[String(from)];
      m.matchedRev = -1;
    });
    // The meeting is right from here on. What follows only tidies the voice
    // library, so a failure there is logged and does not undo the merge.
    try {
      // The group that is gone gave samples to its person: take them back.
      if (confirmed(source)) await call('POST', '/unlabel', { meetingId: id, cluster: Number(from), personId: source.personId });
      // The merged group has more samples now: refresh them on the person.
      if (confirmed(target)) {
        await call('POST', '/label', { dir: audioDir(id), meetingId: id, cluster: Number(into), personId: target.personId, kind: 'manual' });
      }
    } catch (err) {
      console.error(`[nottee] ${id}: the voice samples were not refreshed after a merge: ${err.message}`);
    }
    await rematch(id);
  }

  // One line was put in the wrong group: move just that line.
  async function moveSegment(id, segmentId, target) {
    const meeting = store.get(id);
    if (!meeting) throw fail(404, 'Meeting not found');
    const line = (meeting.segments || []).find((s) => s.id === segmentId);
    if (!line) throw fail(404, 'No such line');
    const from = v2view.isMine(line) ? 'self' : line.cluster;
    let created = null;
    mutate(id, (m) => {
      const seg = m.segments.find((s) => s.id === segmentId);
      if (target === 'new') {
        const next = giving.nextGroup(m);
        m.clusters[String(next)] = giving.newGroup(m, seg.track === 'system' ? seg.end - seg.start : 0);
        giving.giveLine(seg, next);
        created = next;
      } else if (target === 'self') giving.giveLine(seg, 'self');
      else {
        if (!m.clusters[String(target)]) throw fail(404, 'No such speaker in this meeting');
        giving.giveLine(seg, Number(target));
      }
      seg.moved = true; // put here (or left here) by hand, not by the speaker splitting
      delete seg.unsure;
    });
    const to = created == null ? (target === 'self' ? target : Number(target)) : created;
    // Words from the owner's microphone teach no voice: see assign() in give.js.
    if (to !== from && line.track === 'system') await learn(id, to === 'self' ? null : to, [{ start: line.start, end: line.end }]);
    return created;
  }

  // The owner moved words from one speaker to another (give.js).
  function whyNoWords(m) {
    if (!v2view.hasTranscript(m)) return 'This meeting has no transcript yet.';
    if (jobs.has(m.id) || (m.v2 && m.v2.state !== 'done')) return 'Wait until the transcription has finished.';
    return '';
  }
  // The sound of a stretch, muted or back; see mute() in give.js.
  async function setMute(id, { start, end, track, words, on }) {
    const meeting = store.get(id);
    if (!meeting) throw fail(404, 'Meeting not found');
    if (!meeting.audio || !(meeting.audio.mic || meeting.audio.system) || meeting.audio.deletedAt || recording.id === id) throw fail(409, 'This meeting has no finished recording.');
    const text = v2view.hasTranscript(meeting);
    const why = text && whyNoWords(meeting);
    if (why) throw fail(409, why);
    const before = JSON.stringify(meeting.silences || []);
    mutate(id, (m) => {
      if (on === false) giving.unmute(m, { start, end });
      else giving.mute(m, { start, end, track, words: Boolean(words) });
    });
    const now = store.get(id);
    if (JSON.stringify(now.silences || []) !== before) {
      if (text) await unlearn(id, (now.silences || []).filter((s) => s.track !== 'mic'));
      onTranscribed(id);
    }
    return { mutes: now.mutes || [] };
  }

  // A silent stretch is nobody's voice: it leaves the samples.
  async function unlearn(id, spans) {
    if (spans.length) await learn(id, null, spans.map(({ start, end }) => ({ start, end })));
  }

  async function assignWords(id, changes, added) {
    let done;
    mutate(id, (m) => {
      done = giving.assign(m, changes, added);
      if (done.created.length && m.v2) delete m.v2.labelledAt; // somebody without a name
    });
    let learned = 0;
    for (const cluster of new Set(done.spans.map((s) => s.cluster))) {
      learned += await learn(id, cluster, done.spans.filter((s) => s.cluster === cluster).map(({ start, end }) => ({ start, end })));
    }
    await unlearn(id, done.quiet);
    onTranscribed(id);
    return { moved: done.moved, added: done.added, created: done.created, learned };
  }

  // What the owner corrected teaches nottee the voices: the stretch becomes a
  // sample of the speaker it belongs to and leaves the samples of the others.
  // A speaker with a confirmed name passes that on to the person, for the next
  // meetings. The correction itself stands also when the engine is not there.
  const canLearn = (id) => engine.state === 'ready' && fs.existsSync(path.join(audioDir(id), 'clusters.json'));
  async function learn(id, to, spans) {
    if (!canLearn(id) || !spans.length) return 0;
    try {
      const { overlaps } = store.get(id);
      const answer = await call('POST', '/clusters/teach', { dir: audioDir(id), to, spans, overlaps: Array.isArray(overlaps) ? overlaps : [] });
      if (!answer.changed.length) return 0;
      mutate(id, (m) => {
        for (const [key, c] of Object.entries(m.clusters || {})) c.samples = answer.samples[key] || 0;
        m.matchedRev = -1;
      });
      const { clusters } = store.get(id);
      for (const key of answer.changed) {
        const c = clusters[String(key)];
        if (!c || !confirmed(c)) continue;
        if (answer.samples[key]) await call('POST', '/label', { dir: audioDir(id), meetingId: id, cluster: Number(key), personId: c.personId, kind: 'manual' });
        else await call('POST', '/unlabel', { meetingId: id, cluster: Number(key), personId: c.personId });
      }
      await rematch(id);
      return answer.learned;
    } catch (err) {
      console.error(`[nottee] ${id}: the voices could not follow a correction: ${err.message}`);
      return 0;
    }
  }

  // A meeting counts as labelled by itself only when the owner has confirmed
  // a name for every speaker group. A name nottee put there by voice and the
  // owner never confirmed does not count: the retention setting may compress
  // or delete audio only after the owner's own word. (The owner can also set
  // or clear the mark by hand, see the "labelled" route.)
  function markLabelled(m) {
    const groups = Object.values(m.clusters || {});
    if (groups.length && groups.every(confirmed) && m.v2 && !m.v2.labelledAt) m.v2.labelledAt = new Date().toISOString();
  }

  // The owner has just named a speaker in this meeting: if that made it
  // labelled, the retention setting applies to it now. (Other meetings that
  // may now have a match catch up when they are opened.)
  function afterLibraryChange(id) {
    setImmediate(() => { applyRetention(id).catch(() => {}); });
  }

  /* ---------- people ---------- */

  async function deletePerson(personId) {
    await ready();
    // Each meeting also holds samples of its speakers, next to its sound.
    const voices = [];
    for (const { id } of store.list()) {
      const meeting = store.get(id);
      if (!meeting || !fs.existsSync(audioDir(id))) continue;
      const add = (clusters, version) => {
        const mine = Object.keys(clusters || {}).filter((key) => clusters[key].personId === personId).map(Number);
        if (mine.length) voices.push({ dir: audioDir(id), clusters: mine, version });
      };
      add(meeting.clusters);
      const aside = versions.parked(id, meeting);
      if (aside) add(meeting.clusters, aside);
      versions.each(meeting, (version, key) => { add(version.clusters, key); return false; });
    }
    await call('POST', `/people/${encodeURIComponent(personId)}/delete`, { voices });
    scrubPerson(personId, null);
  }

  async function mergePeople(from, to) {
    await ready();
    const person = await call('POST', '/people/merge', { from, to });
    scrubPerson(from, to);
    return person;
  }

  // A person is gone (or became another one): update every meeting.
  function scrubPerson(personId, replacement) {
    for (const summary of store.list()) {
      const meeting = store.get(summary.id);
      if (!meeting) continue;
      const isUsed = (text) => Object.values(text.clusters || {}).some((c) => c.personId === personId || (c.suggestion && c.suggestion.personId === personId) || (c.rejected || []).includes(personId))
        || (text.segments || []).some((s) => s.personId === personId);
      const scrub = (text) => {
        for (const c of Object.values(text.clusters || {})) {
          if (c.personId === personId) {
            c.personId = replacement;
            if (!replacement) { c.labelSource = null; c.confidence = 0; }
          }
          if (c.suggestion && c.suggestion.personId === personId) c.suggestion = replacement ? { ...c.suggestion, personId: replacement } : null;
          c.rejected = (c.rejected || []).filter((p) => p !== personId);
        }
      };
      versions.each(meeting, (version) => {
        if (!isUsed(version)) return false;
        scrub(version);
        denormalize(version);
        if (!replacement) version.labelled = false;
        return true;
      });
      // (lines are refreshed from their groups after the change)
      if (!meeting.clusters || !isUsed(meeting)) continue;
      mutate(summary.id, (m) => {
        scrub(m);
        m.matchedRev = -1;
        if (!replacement && m.v2) delete m.v2.labelledAt;
      });
    }
  }

  /* ---------- retention ---------- */

  // What happens to audio once a meeting is labelled is the owner's setting.
  // Until a meeting is labelled its audio stays lossless and is never removed.
  async function applyRetention(onlyId) {
    const policy = RETENTION.has(engineConfig().retention) ? engineConfig().retention : 'compress';
    for (const summary of store.list()) {
      if (onlyId && summary.id !== onlyId) continue;
      if (!summary.hasAudio || summary.status === 'live' || splits.running() || cleaning.running(summary.id)) continue;
      const meeting = store.get(summary.id);
      if (!meeting || !meeting.v2 || !meeting.v2.labelledAt || meeting.v2.state !== 'done') continue;
      if (policy === 'compress' && meeting.audio.format !== 'opus') {
        if (engine.state !== 'ready') continue;
        try {
          const answer = await call('POST', '/compress', { dir: audioDir(summary.id) });
          mutate(summary.id, (m) => { m.audio = { ...m.audio, mic: answer.files.mic, system: answer.files.system, format: 'opus', compressedAt: new Date().toISOString() }; });
        } catch (err) {
          console.error(`[nottee] Could not compress the audio of ${summary.id}: ${err.message}`);
        }
      } else if (policy === '30d' || policy === '7d') {
        const days = policy === '30d' ? 30 : 7;
        if (Date.now() - Date.parse(meeting.v2.labelledAt) < days * 86400000) continue;
        const dir = audioDir(summary.id);
        for (const name of safeList(dir)) {
          if (/^(mic|system)\.(flac|opus)$/.test(name) || CLEAN_FILES.test(name) || name === 'peaks.json') fs.rmSync(path.join(dir, name), { force: true });
        }
        mutate(summary.id, (m) => { m.audio = { ...m.audio, mic: null, system: null, clean: undefined, deletedAt: new Date().toISOString(), deletedBy: `retention ${policy}` }; });
      }
    }
  }

  function safeList(dir) {
    try { return fs.readdirSync(dir); } catch { return []; }
  }

  function audioBytes() {
    let total = 0;
    const base = path.join(store.dataDir, 'audio');
    for (const id of safeList(base)) {
      for (const name of safeList(path.join(base, id))) {
        try { total += fs.statSync(path.join(base, id, name)).size; } catch { /* vanished */ }
      }
    }
    return total;
  }

  const retentionTimer = setInterval(() => { applyRetention().catch(() => {}); }, 3600000);
  retentionTimer.unref();

  /* ---------- views ---------- */

  function statusView() {
    // The engine was missing when the hub started and has been set up since
    // (by engine\setup.cmd run by hand; a setup started here starts it itself).
    if (engine.state === 'missing' && installed() && !closed && !setupRun.running) startEngine().catch(() => {});
    const live = recording.id ? store.index.get(recording.id) : null;
    const look = configFile.appearanceOf(getConfig());
    return {
      setup: { running: setupRun.running, exitCode: setupRun.exitCode, error: setupRun.error, startedAt: setupRun.startedAt, endedAt: setupRun.endedAt, stopped: setupRun.stopped, unfinished: !setupRun.running && unfinished(), progress: setupRun.running ? setupRun.progress : null },
      engine: {
        state: setupRun.running ? 'setup' : engine.state,
        installed: installed(),
        // How many packages this version of nottee needs in another version.
        outdated: setupRun.running ? 0 : outdated().length,
        error: engine.error,
        gpu: engine.health && engine.health.gpu,
        models: engine.health && engine.health.models,
        standIn: Boolean(engine.health && engine.health.stub),
      },
      recording: recording.id ? { meetingId: recording.id, title: live ? live.title : '', manual: recording.manual, status: recording.status, marks: ((store.get(recording.id) || {}).moments || []).length } : null,
      // What the app does while a recording runs (Settings, Appearance).
      window: { recording: look.recording, markKey: look.markKey },
      monitor: monitor.on ? recording.status : null,
      models: modelStore.view(),
      secondPass: secondPass(),
      cleaning: cleaning.view(),
      jobs: [...jobs].map(([id, job]) => ({ id, state: job.state, progress: job.progress, step: job.step, stalledS: job.stalledS || 0 })),
      settings: engineConfig(),
    };
  }

  function meetingView(meeting) {
    const hiddenCaptions = v2view.silentCaptions(meeting, getConfig().myName || '');
    const config = getConfig();
    const library = v2view.loadPeople(store.dataDir);
    const numbers = v2view.clusterNumbers(meeting);
    const lines = v2view.lines(meeting, { myName: config.myName || '', dataDir: store.dataDir, captions: true });
    markTwoVoices(meeting, lines);
    const person = (id) => (id && library.people.has(id) ? library.people.get(id) : null);
    const clusters = Object.entries(meeting.clusters || {}).map(([key, c]) => {
      const who = person(c.personId);
      const offered = c.suggestion && person(c.suggestion.personId);
      return {
        id: Number(key),
        name: who ? who.name : `Speaker ${numbers.get(Number(key)) || '?'}`,
        number: numbers.get(Number(key)) || 0,
        personId: who ? who.id : null,
        color: who ? who.color : null,
        labelSource: who ? c.labelSource : null,
        confidence: who ? c.confidence : 0,
        suggestion: offered ? { personId: offered.id, name: offered.name, score: c.suggestion.score } : null,
        captionHint: c.captionHint || '',
        // Nothing is left of them in the transcript: the owner gave it to nobody.
        silent: (meeting.segments || []).some((s) => s.silent && String(s.cluster) === key) && !(meeting.segments || []).some((s) => !s.silent && String(s.cluster) === key),
        seconds: c.seconds || 0,
        samples: c.samples || 0,
      };
    }).sort((a, b) => a.number - b.number);
    const job = jobs.get(meeting.id);
    return {
      id: meeting.id,
      title: format.displayTitle(meeting),
      status: meeting.status,
      platform: meeting.platform || 'google-meet',
      startedAt: meeting.startedAt,
      endedAt: meeting.endedAt || null,
      url: meeting.url || '',
      audio: meeting.audio || null,
      noClean: noClean(meeting),
      whisper: meeting.whisper || null,
      whisperOptions: meeting.whisperOptions || null,
      // One for each model that wrote a text; empty when there is only one.
      versions: versions.view(meeting),
      echo: meeting.echo || null,
      cuts: v2view.cutsOf(meeting),
      // Where two of the others talk at once; null while that is not known.
      overlaps: Array.isArray(meeting.overlaps) ? meeting.overlaps : null,
      v2: meeting.v2 || null,
      undo: undo.view(meeting.id),
      noSplit: noSplit(meeting),
      speakerCount: meeting.speakerCount || 0,
      joinedAgain: joinedAgain(meeting.id),
      splitFrom: splits.origin(meeting),
      job: job ? { state: job.state, progress: job.progress, step: job.step, stalledS: job.stalledS || 0, attempt: job.attempt || 1 } : null,
      selfName: v2view.selfName(meeting, config.myName || ''),
      lines,
      clusters,
      original: v2view.spokenOriginal(meeting),
      mutes: meeting.mutes || [],
      // Until the Whisper transcript exists, Meet's captions are the live view.
      captions: v2view.hasTranscript(meeting) ? [] : (meeting.entries || []).filter((e) => String(e.text || '').trim()).slice(-400)
        .map((e) => ({ seq: e.seq, at: e.at, speaker: format.speakerName(meeting, e.speaker, config.myName || ''), text: e.text })),
      // Once it exists: every caption on the recording's clock, and the line it goes with.
      captionLines: !v2view.hasTranscript(meeting) ? [] : v2view.alignCaptions(meeting, config.myName || '').filter((c) => !hiddenCaptions.has(c.seq))
        .map((c) => ({ seq: c.seq, start: c.start, end: c.end, self: c.self, line: c.line, text: c.text, speaker: format.speakerName(meeting, c.speaker, config.myName || ''), cut: v2view.isCut(v2view.cutsOf(meeting), c.start, c.end) })),
      review: reviewCounts(meeting),
      texts: v2view.textsView(meeting),
      highlights: v2view.highlightList(meeting, lines),
      ...minutes.view(meeting),
      people: [...library.people.values()].map((p) => ({ id: p.id, name: p.name, color: p.color })),
      drive: meeting.drive || null,
    };
  }

  /* ---------- HTTP ---------- */

  function serveAudio(req, res, dir, track) {
    const file = ['flac', 'opus'].map((ext) => path.join(dir, `${track}.${ext}`)).find((f) => fs.existsSync(f));
    if (!file) return send(res, 404, { error: 'This meeting has no audio for that track.' });
    const size = fs.statSync(file).size;
    const headers = { 'Content-Type': AUDIO_TYPES[path.extname(file)], 'Accept-Ranges': 'bytes', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' };
    const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
    if (range && (range[1] || range[2])) {
      const start = range[1] ? Number(range[1]) : Math.max(0, size - Number(range[2]));
      let end = range[1] && range[2] ? Number(range[2]) : size - 1;
      end = Math.min(end, size - 1);
      if (start > end || start >= size) {
        res.writeHead(416, { 'Content-Range': `bytes */${size}` });
        return res.end();
      }
      res.writeHead(206, { ...headers, 'Content-Range': `bytes ${start}-${end}/${size}`, 'Content-Length': end - start + 1 });
      return sendFile(res, file, { start, end });
    }
    res.writeHead(200, { ...headers, 'Content-Length': size });
    return sendFile(res, file);
  }

  function applySettings(patch) {
    const next = { ...getConfig(), engine: engineConfig() };
    const e = next.engine;
    if (typeof patch.language === 'string' && /^(auto|[a-z]{2,3})$/.test(patch.language.trim())) e.language = patch.language.trim();
    if (TASKS.has(patch.task)) e.task = patch.task;
    if (typeof patch.keepOriginal === 'boolean') e.keepOriginal = patch.keepOriginal;
    if (typeof patch.secondPass === 'boolean') e.secondPass = patch.secondPass;
    if (typeof patch.hints === 'string') e.hints = patch.hints.replace(/\s+/g, ' ').trim().slice(0, 1000);
    if (typeof patch.nameHints === 'boolean') e.nameHints = patch.nameHints;
    if (RETENTION.has(patch.retention)) e.retention = patch.retention;
    if (typeof patch.micDevice === 'string') e.micDevice = patch.micDevice.slice(0, 200);
    if (typeof patch.systemDevice === 'string') e.systemDevice = patch.systemDevice.slice(0, 200);
    if (modelStore.has(patch.model)) e.model = patch.model;
    if (['int8', 'float32'].includes(patch.computeType)) e.computeType = patch.computeType;
    saveConfig(next);
  }

  /* ---------- engine setup, started from the window ---------- */

  // Runs engine\setup.cmd without its questions. The owner has agreed to the
  // downloads in the window (`models` says whether that includes the models).
  // The output goes to the window line by line.
  function setupLine(text) {
    const line = String(text).replace(/\u001b\[[0-9;]*[A-Za-z]/g, '').replace(/\s+$/, '').slice(0, 400);
    // Lines for the progress bar are not part of what is shown as text.
    const bytes = /^(PROGRESS|MODELS) (\d+) (\d+)/.exec(line);
    if (bytes) {
      if (bytes[1] === 'MODELS') { track.models = sampled(track.models, Number(bytes[2]), Number(bytes[3])); track.step = 6; }
      else { track.fetch = sampled(track.fetch, Number(bytes[2]), Number(bytes[3])); track.step = Math.max(track.step, 4); }
      sendProgress();
      return;
    }
    setupRun.lines.push(line);
    if (setupRun.lines.length > 600) setupRun.lines.shift();
    setupLog.write(line);
    readProgress(line);
  }

  /* How far the setup is, worked out from what it prints.
     Two downloads take almost all of the time: the packages (step 4,
     fetch_wheels.py reports the bytes) and the models (step 6, preflight.py
     does). If the setup had to fall back to pip's own download, pip names
     each package and its size, and the file being downloaded is watched as
     it grows on disk. Where nobody knows how far a step is, `moving` is
     true and the window shows a bar without a number. */
  const PACKAGE_BYTES = 1450e6; // what the two requirement files download, about
  const MB = { kB: 1e3, MB: 1e6, GB: 1e9 };
  const STALLED_MS = 20000;
  const track = { step: 0, samples: [], fetch: null, models: null, movedAt: 0, wanted: 0, seen: new Set(), doneBytes: 0, file: '', fileBytes: 0, installing: 0, startedMs: 0, timer: null, sent: '' };

  function pinnedCount() {
    let count = 0;
    for (const name of ['requirements-tools.txt', 'requirements.txt', 'requirements-gpu.txt']) {
      try {
        count += fs.readFileSync(path.join(path.dirname(setupScript), name), 'utf8').split(/\r?\n/).filter((line) => /^[A-Za-z0-9_.-]+\s*==/.test(line.trim())).length;
      } catch { /* no such file (a test): the steps alone give the progress */ }
    }
    return count;
  }

  function resetProgress() {
    Object.assign(track, { step: 0, samples: [], fetch: null, models: null, movedAt: Date.now(), mode: '', wanted: pinnedCount(), seen: new Set(), doneBytes: 0, file: '', fileBytes: 0, installing: 0, startedMs: Date.now(), sent: '' });
    setupRun.progress = { fraction: 0, moving: true, step: 0, text: 'Starting' };
    clearInterval(track.timer);
    track.timer = setInterval(sendProgress, 1000);   // also says when nothing arrives
    track.timer.unref();
  }

  // pip writes the file it is downloading into a folder "pip-unpack-…" in
  // the temporary folder. Its size is how far that download is. If pip
  // changes this, the bar simply stands still during a file.
  function growingBytes() {
    let most = 0;
    try {
      const tmp = os.tmpdir();
      for (const name of fs.readdirSync(tmp)) {
        if (!name.startsWith('pip-unpack-')) continue;
        const dir = path.join(tmp, name);
        if (fs.statSync(dir).mtimeMs < track.startedMs - 2000) continue;
        for (const file of fs.readdirSync(dir)) {
          const info = fs.statSync(path.join(dir, file));
          if (info.isFile() && info.mtimeMs > Date.now() - 15000) most = Math.max(most, info.size);
        }
      }
    } catch { /* nothing to measure */ }
    return most;
  }

  const size = (n) => (n >= 1e9 ? `${(n / 1e9).toFixed(2)} GB` : n >= 1e8 ? `${Math.round(n / 1e6)} MB` : `${(n / 1e6).toFixed(1)} MB`);

  // "325 MB of 1.30 GB, about 4 minutes left"
  function amount({ done, total }) {
    let text = `${size(done)} of ${size(total)}`;
    if (done >= total) return text;
    if (Date.now() - track.movedAt > STALLED_MS) return `${text}. Nothing is arriving at the moment; nottee keeps trying`;
    const first = track.samples[0];
    const last = track.samples[track.samples.length - 1];
    const seconds = first && last ? (last.at - first.at) / 1000 : 0;
    const speed = seconds >= 2 ? Math.max(0, last.done - first.done) / seconds : 0;
    if (!speed) return text;
    const left = (total - done) / speed;
    text += left < 90 ? ', about a minute left' : left < 5400 ? `, about ${Math.round(left / 60)} minutes left` : `, about ${(left / 3600).toFixed(1)} hours left`;
    return text;
  }

  function sampled(counter, done, total) {
    if (!counter || counter.done !== done) track.movedAt = Date.now();
    if (!counter || counter.total !== total) track.samples = [];
    // The speed over the last twelve seconds or so.
    track.samples.push({ at: Date.now(), done });
    while (track.samples.length > 2 && track.samples[0].at < Date.now() - 12000) track.samples.shift();
    return { done, total };
  }

  function sendProgress() {
    let fraction = [0, 0.01, 0.01, 0.02, 0.03, 0.6, 0.62][track.step] || 0;
    let text = ['Starting', 'Getting ready', 'Getting ready', 'Getting ready', 'Getting the packages', 'Checking the installation', 'Getting the models'][track.step];
    let moving = true;
    if (track.step === 4 && track.fetch && !/own way/.test(track.mode || '')) {
      const { done, total } = track.fetch;
      if (done < total && !track.installing) {
        fraction = 0.03 + 0.47 * (total ? done / total : 0);
        text = `Downloading the packages: ${amount(track.fetch)}`;
        moving = false;
      } else {
        fraction = 0.5 + 0.03 * Math.min(3, track.installing);
        text = 'Installing the packages';
      }
    } else if (track.step === 4 && (track.file || track.seen.size)) {
      const got = track.file ? Math.min(track.fileBytes, growingBytes()) : 0;
      const byBytes = Math.min(1, (track.doneBytes + got) / PACKAGE_BYTES);
      const byCount = track.wanted ? Math.min(1, track.seen.size / track.wanted) : 0;
      // Packages that are already there print no size: the count covers them.
      fraction = 0.03 + 0.47 * Math.max(byBytes, byCount * 0.98) + 0.03 * Math.min(3, track.installing);
      if (track.installing && !track.file) text = 'Installing the packages';
      else { text = track.file ? `Downloading the packages: ${size(track.doneBytes + got)} so far` : 'Downloading the packages'; moving = false; }
    } else if (track.step === 6 && track.models) {
      const { done, total } = track.models;
      fraction = 0.62 + 0.37 * (total ? done / total : 0);
      moving = done >= total;
      text = moving ? 'Checking the models' : `Downloading the models: ${amount(track.models)}`;
    }
    const progress = { fraction: Math.round(Math.min(0.99, fraction) * 1000) / 1000, moving, step: track.step, text };
    const key = `${progress.fraction}|${progress.moving}|${progress.text}`;
    if (key === track.sent) return;
    track.sent = key;
    setupRun.progress = progress;
    broadcast({ type: 'v2:setup-progress', progress });
  }

  function readProgress(line) {
    if (/pip download in its own way/.test(line)) track.mode = 'own way';
    const step = /^\[(\d)\/6\]/.exec(line);
    if (step) { track.step = Math.max(track.step, Number(step[1])); track.file = ''; }
    const named = /^(?:Collecting|Requirement already satisfied:) ([A-Za-z0-9_.-]+)/.exec(line);
    if (named) {
      if (track.file) { track.doneBytes += track.fileBytes; track.file = ''; }
      track.seen.add(named[1].toLowerCase());
    }
    const file = /^\s+(Downloading|Using cached) (\S+) \(([\d.]+) (kB|MB|GB)\)/.exec(line);
    if (file && !file[2].endsWith('.metadata')) {
      const bytes = Number(file[3]) * MB[file[4]];
      if (file[1] === 'Downloading') { track.file = file[2].replace(/-.*$/, ''); track.fileBytes = bytes; }
      else track.doneBytes += bytes;
    }
    if (/^Installing collected packages/.test(line)) {
      if (track.file) { track.doneBytes += track.fileBytes; track.file = ''; }
      track.installing += 1;
    }
    sendProgress();
  }

  // A mirror of the package server, used only when the owner ticked it for
  // this run. Every file is still checked against pypi.org's checksum.
  // The mirror's address is in dependencies.json, the public list of
  // everything nottee downloads. Without that file there is no mirror.
  const PACKAGE_MIRROR = (() => {
    try {
      const list = JSON.parse(fs.readFileSync(path.join(root, 'dependencies.json'), 'utf8'));
      const url = String(list.pythonPackages.mirrors[0].url || '');
      return /^https:\/\/[A-Za-z0-9.-]+\/[A-Za-z0-9._~/-]*packages\/$/.test(url) ? url : '';
    } catch { return ''; }
  })();

  async function startSetup({ models, mirror }) {
    if (setupRun.running) throw fail(409, 'The setup is already running.');
    if (modelStore.busy()) throw fail(409, 'A model is being downloaded. Start the setup when that has finished.');
    if (recording.id || recording.starting) throw fail(409, 'A meeting is being recorded. Start the setup when it has ended.');
    if ([...jobs.values()].some((j) => j.state === 'running' || j.state === 'queued')) throw fail(409, 'A meeting is being transcribed. Start the setup when that has finished.');
    if (cleaning.running()) throw fail(409, 'The echo is being removed from a recording. Start the setup when that has finished.');
    if (!fs.existsSync(setupScript)) throw fail(500, `The setup file is missing: ${setupScript}`);
    Object.assign(setupRun, { running: true, lines: [], exitCode: null, error: '', stopped: false, startedAt: new Date().toISOString(), endedAt: '' });
    resetProgress();
    const behindNow = outdatedDetails();
    setupLog.write(`=== Setup started${models ? ', with models' : ''}${mirror ? ', from the mirror' : ''}${behindNow.length ? `. Packages to change: ${behindNow.join(', ')}` : ''}`);
    monitor.on = false;
    try { await stopEngine(); } catch { /* it was not running */ }
    broadcast({ type: 'v2:status' });
    // cmd.exe needs the whole command in one pair of quotes when the path of
    // the file has spaces in it.
    const command = `""${setupScript}" auto ${models ? 'models' : 'nomodels'}"`;
    const child = spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', command], {
      cwd: path.dirname(setupScript),
      env: { ...process.env, PYTHONUNBUFFERED: '1', PYTHONIOENCODING: 'utf-8', PYTHONDONTWRITEBYTECODE: '1', NOTTEE_PACKAGE_MIRROR: mirror ? PACKAGE_MIRROR : '' },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      windowsVerbatimArguments: true,
    });
    setupRun.child = child;
    const feed = (stream) => {
      let rest = '';
      stream.setEncoding('utf8');
      stream.on('data', (text) => {
        const parts = (rest + text).split(/\r?\n|\r/);
        rest = parts.pop();
        for (const part of parts) setupLine(part);
      });
      stream.on('end', () => { if (rest.trim()) setupLine(rest); });
    };
    feed(child.stdout);
    feed(child.stderr);
    const finish = (code, message) => {
      if (!setupRun.running || setupRun.child !== child) return;
      setupRun.running = false;
      setupRun.child = null;
      setupRun.exitCode = code;
      setupRun.endedAt = new Date().toISOString();
      clearInterval(track.timer);
      setupRun.progress = null;
      behind = null;
      const stopped = [...setupRun.lines].reverse().find((line) => line.startsWith('STOPPED:'));
      setupRun.error = code === 0 ? '' : setupRun.stopped ? 'The setup is paused.' : (message || (stopped ? stopped.replace(/^STOPPED:\s*/, '') : `The setup ended with code ${code}.`));
      setupLog.write(`=== Setup ended with code ${code}${setupRun.error ? `: ${setupRun.error}` : ''}`);
      if (closed) return;
      engine.restarts = 0;
      // Start the engine again. If the setup did not get through, its mark
      // is still there and the engine counts as not installed.
      startEngine().catch(() => {}).then(() => {
        const health = engine.health;
        if (code === 0 && health) {
          const gpu = health.gpu ? `${health.gpu.name}, driver ${health.gpu.driver}` : 'none that answers';
          const names = Object.entries(health.models || {}).map(([name, there]) => `${name}: ${there ? 'there' : 'missing'}`).join(', ');
          setupLog.write(`The engine runs. NVIDIA graphics card: ${gpu}. Models: ${names || 'unknown'}.`);
        }
        broadcast({ type: 'v2:status' });
      });
      broadcast({ type: 'v2:status' });
    };
    child.on('error', (err) => finish(-1, `The setup could not be started: ${err.message}`));
    child.on('close', (code) => finish(code == null ? -1 : code));
  }

  function stopSetup() {
    const child = setupRun.child;
    if (!setupRun.running || !child) return false;
    setupRun.stopped = true;
    // pip runs as a grandchild: end the whole tree.
    try { spawn('taskkill.exe', ['/pid', String(child.pid), '/t', '/f'], { stdio: 'ignore', windowsHide: true }).on('error', () => { try { child.kill(); } catch { /* gone */ } }); } catch { try { child.kill(); } catch { /* gone */ } }
    return true;
  }

  async function api(req, res, url, parts) {
    const method = req.method;
    const body = async () => (method === 'GET' ? {} : readJson(req));

    if (parts[0] === 'status' && method === 'GET') return send(res, 200, statusView());
    if (parts[0] === 'setup' && !parts[1] && method === 'GET') return send(res, 200, { ...statusView().setup, lines: setupRun.lines });
    if (parts[0] === 'setup' && parts[1] === 'start' && method === 'POST') {
      const input = await body();
      // The window shows the sizes and asks before it sends this.
      if (!input || input.agreed !== true) throw fail(400, 'The setup downloads about 1.5 GB of packages. Confirm that first.');
      await startSetup({ models: input.models === true, mirror: input.mirror === true });
      return send(res, 200, { ok: true, ...statusView().setup });
    }
    if (parts[0] === 'setup' && parts[1] === 'stop' && method === 'POST') return send(res, 200, { ok: true, stopped: stopSetup() });
    if (parts[0] === 'models' && method === 'POST') {
      const input = await body();
      // The window shows the size before it sends `agreed`.
      if (parts[1] === 'download' && input.agreed !== true) throw fail(400, 'A larger model is a download of about 3 GB. Confirm that first.');
      const does = { download: modelStore.download, use: modelStore.use, remove: modelStore.remove, stop: modelStore.stop }[parts[1]];
      if (!does) throw fail(404, 'Not found');
      does(String(input.id || ''));
      return send(res, 200, { ok: true, models: modelStore.view() });
    }
    if (parts[0] === 'engine' && parts[1] === 'start' && method === 'POST') {
      engine.restarts = 0;
      await startEngine();
      return send(res, 200, { ok: true, state: engine.state });
    }
    if (parts[0] === 'settings' && method === 'PUT') {
      applySettings(await body());
      applyRetention().catch(() => {});
      return send(res, 200, { ok: true, settings: engineConfig() });
    }
    if (parts[0] === 'storage' && method === 'GET') return send(res, 200, { audioBytes: audioBytes() });

    if (parts[0] === 'devices' && method === 'GET') {
      await ready();
      return send(res, 200, await call('GET', '/devices'));
    }
    if (parts[0] === 'monitor' && method === 'POST') {
      const on = Boolean((await body()).on);
      await ready();
      if (recording.id || testing) return send(res, 200, { ok: true, status: recording.status });
      const cfg = engineConfig();
      monitor.on = on;
      monitor.until = Date.now() + 5 * 60000; // never left open by a forgotten tab
      recording.status = await call('POST', '/monitor', { on, mic: cfg.micDevice, system: cfg.systemDevice });
      if (on) schedulePoll();
      return send(res, 200, { ok: true, status: recording.status });
    }

    // Settings: a short recording from both sources to listen to. It is not
    // a meeting; it lives in audio/_test and is replaced by the next test.
    if (parts[0] === 'test' && parts.length === 1 && method === 'POST') {
      await ready();
      if (recording.id || testing) throw fail(409, 'A recording is running. Try the test after it.');
      const seconds = Math.min(15, Math.max(2, Number((await body()).seconds) || 5));
      const dir = path.join(store.dataDir, 'audio', '_test');
      const cfg = engineConfig();
      testing = true;
      try {
        fs.rmSync(dir, { recursive: true, force: true });
        recording.status = await call('POST', '/record/start', { meetingId: '_test', dir, mic: cfg.micDevice, system: cfg.systemDevice });
        monitor.on = true;
        monitor.until = Date.now() + 60000;
        schedulePoll();
        await new Promise((resolve) => setTimeout(resolve, seconds * 1000));
        const result = await call('POST', '/record/stop', {});
        return send(res, 200, { ok: true, durationMs: result.durationMs, tracks: result.tracks });
      } finally {
        testing = false;
        monitor.on = false;
        recording.status = null;
      }
    }
    if (parts[0] === 'test' && parts[1] === 'audio' && method === 'GET' && (parts[2] === 'mic' || parts[2] === 'system')) {
      return serveAudio(req, res, path.join(store.dataDir, 'audio', '_test'), parts[2]);
    }

    if (parts[0] === 'import' && parts.length === 1 && method === 'POST') return send(res, 200, { ok: true, ...(await imports.take(req)) });
    if (parts[0] === 'record' && parts[1] === 'start' && method === 'POST') {
      await ready();
      if (recording.id) throw fail(409, 'A recording is already running.');
      const title = String((await body()).title || '').trim().slice(0, 200) || 'Recording';
      const now = new Date();
      const pad = (n) => String(n).padStart(2, '0');
      const id = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}-manual-${crypto.randomBytes(2).toString('hex')}`;
      store.ingest({ id, title, startedAt: now.toISOString(), status: 'live', entries: [] });
      mutate(id, (m) => { m.platform = 'manual'; m.titleEdited = true; });
      await startRecording(id);
      const meeting = store.get(id);
      if (recording.id !== id) {
        store.update(id, { status: 'ended' });
        throw fail(502, (meeting.v2 && meeting.v2.error) || 'The recording could not be started.');
      }
      return send(res, 200, { ok: true, id });
    }
    if (parts[0] === 'record' && parts[1] === 'stop' && method === 'POST') {
      const id = recording.id;
      if (!id) throw fail(409, 'Nothing is being recorded.');
      store.update(id, { status: 'ended' }); // the change event stops the recorder
      return send(res, 200, { ok: true, id });
    }

    if (parts[0] === 'record' && parts[1] === 'mark' && method === 'POST') return send(res, 200, await markMoment());

    if (parts[0] === 'people') {
      if (parts.length === 1 && method === 'GET') {
        const library = v2view.loadPeople(store.dataDir);
        return send(res, 200, { people: [...library.people.values()], autoThreshold: library.autoThreshold, suggestThreshold: library.suggestThreshold });
      }
      if (parts[1] === 'merge' && method === 'POST') {
        const b = await body();
        undo.forgetPeople();
        return send(res, 200, { ok: true, person: await mergePeople(String(b.from || ''), String(b.to || '')) });
      }
      if (parts[1] === 'thresholds' && method === 'PUT') {
        await ready();
        const b = await body();
        return send(res, 200, await call('POST', '/thresholds', { auto: Number.isFinite(b.auto) ? b.auto : undefined, suggest: Number.isFinite(b.suggest) ? b.suggest : undefined }));
      }
      const personId = parts[1] || '';
      if (!/^p_[0-9a-f]{8}$/.test(personId)) throw fail(400, 'Invalid person id');
      if (parts.length === 2 && method === 'PATCH') {
        await ready();
        const b = await body();
        const patch = {};
        if (typeof b.name === 'string') patch.name = b.name;
        if (b.threshold === null || Number.isFinite(b.threshold)) patch.threshold = b.threshold;
        undo.forgetPeople();
        const person = await call('POST', `/people/${personId}`, patch);
        if (typeof b.name === 'string') store.rebuildAll();
        return send(res, 200, { ok: true, person });
      }
      if (parts.length === 2 && method === 'DELETE') {
        undo.forgetPeople();
        await deletePerson(personId);
        return send(res, 200, { ok: true, note: 'The person and their voice samples were deleted, also those in your meetings.' });
      }
      if (parts[2] === 'samples' && method === 'GET') {
        await ready();
        const answer = await call('GET', `/people/${personId}/samples`);
        const samples = answer.samples.map((s) => {
          const summary = store.index.get(s.meeting);
          return { ...s, title: summary ? summary.title : '', startedAt: summary ? summary.startedAt : '', playable: Boolean(summary && summary.hasAudio) };
        });
        return send(res, 200, { samples });
      }
    }

    // Every marked line of every meeting, for the Actions page.
    if (parts[0] === 'highlights' && parts.length === 1 && method === 'GET') {
      return send(res, 200, { highlights: v2view.allHighlights(store, { myName: getConfig().myName || '' }) });
    }
    if (parts[0] === 'clips' && parts.length === 2 && method === 'GET') return serveClip(res, parts[1]);

    if (parts[0] === 'meetings' && parts.length >= 2) {
      const id = parts[1];
      if (!Store.validId(id)) throw fail(400, 'Invalid meeting id');
      const meeting = store.get(id);
      if (!meeting) throw fail(404, 'Meeting not found');

      if (parts.length === 2 && method === 'GET') {
        await bringNames(id).catch(namesFailed(id));
        await rematch(id).catch(() => {});
        // Not waited for: the reader is told when the list is there.
        findOverlaps(id).catch(() => {});
        return send(res, 200, meetingView(store.get(id)));
      }
      if (parts[2] === 'audio' && method === 'GET' && (parts[3] === 'mic' || parts[3] === 'system')) {
        // ?sound=clean: the copy without the echo, for a track that has one.
        const { clean } = meeting.audio || {};
        return serveAudio(req, res, audioDir(id), url.searchParams.get('sound') === 'clean' && clean && clean[parts[3]] ? `${parts[3]}.clean` : parts[3]);
      }
      if (parts[2] === 'clean' && method === 'POST') {
        await body();
        if (parts[3] === 'stop') { await cleaning.stop(id); return send(res, 200, { ok: true }); }
        if (parts[3] === 'remove') { cleaning.remove(id); return send(res, 200, { ok: true }); }
        if (parts.length === 3) return send(res, 200, { ok: true, cleaning: cleaning.start(id) });
      }
      if (parts[2] === 'peaks' && method === 'GET') {
        try {
          return send(res, 200, JSON.parse(fs.readFileSync(path.join(audioDir(id), 'peaks.json'), 'utf8')));
        } catch {
          return send(res, 404, { error: 'No waveform for this meeting.' });
        }
      }
      if (parts[2] === 'undo' && method === 'POST') {
        const back = await undo.back(id);
        return send(res, 200, { ok: true, what: back.what, redo: back.redo, undo: undo.view(id) });
      }
      if (parts[2] === 'split' && method === 'POST') return send(res, 200, { ok: true, ...(await splits.split(id, await body())) });
      if (parts[2] === 'join-again' && method === 'POST') return send(res, 200, { ok: true, ...(await splits.joinAgain(id)) });
      if (method !== 'GET' && splits.running() === id) throw fail(409, 'This recording is being split. Try again in a moment.');
      if (parts[2] === 'cuts' && method === 'PUT') {
        return send(res, 200, { ok: true, ...setCuts(id, (await body()).cuts) });
      }
      if (parts[2] === 'clip' && method === 'POST') return send(res, 200, { ok: true, ...(await makeClip(id, await body())) });
      if (parts[2] === 'highlights' && parts[3] === 'done' && method === 'POST') {
        const b = await body();
        setHighlightDone(id, String(b.key || ''), b.done !== false);
        return send(res, 200, { ok: true });
      }
      if (parts[2] === 'transcribe' && parts[3] === 'stop' && method === 'POST') {
        await stopTranscription(id);
        return send(res, 200, { ok: true });
      }
      if (parts[2] === 'transcribe' && method === 'POST') {
        const b = await body();
        // Restart: end the run in progress first, then start from the beginning.
        if (b.restart === true) await stopTranscription(id, { quiet: true });
        const info = await queueTranscription(id, { language: b.language, task: b.task, keepOriginal: b.keepOriginal, model: b.model });
        return send(res, 200, { ok: true, job: info });
      }
      if (parts[2] === 'version' && method === 'POST') {
        await showVersion(id, String((await body()).key || ''));
        return send(res, 200, { ok: true });
      }
      if (parts[2] === 'speakers' && method === 'POST') {
        const info = await sortVoices(id, (await body()).count);
        return send(res, 200, { ok: true, job: info });
      }
      if (parts[2] === 'labelled' && method === 'POST') {
        const done = (await body()).done !== false;
        mutate(id, (m) => {
          m.v2 = { ...(m.v2 || {}) };
          if (done) m.v2.labelledAt = m.v2.labelledAt || new Date().toISOString();
          else delete m.v2.labelledAt;
        });
        if (done) {
          applyRetention(id).catch(() => {});
          onTranscribed(id); // the names are final: refresh the copy in Drive
        }
        return send(res, 200, { ok: true });
      }
      if (parts[2] === 'clusters' && parts[3] !== undefined && method === 'POST') {
        const key = parts[3];
        if (!/^\d{1,4}$/.test(key)) throw fail(400, 'Invalid speaker');
        const b = await body();
        await ready();
        const step = (what) => ({ what, dir: audioDir(id), redo: { path: `clusters/${key}/${parts[4]}`, body: b } });
        if (parts[4] === 'name') {
          const name = typeof b.name === 'string' ? b.name.trim() : '';
          const personId = typeof b.personId === 'string' ? b.personId : '';
          if (!name && !personId) throw fail(400, 'Give a name or choose a person.');
          const person = await undo.labels(id, step(name ? `the name ${name}` : 'the name'), () => nameCluster(id, key, { personId: personId || undefined, name: personId ? undefined : name, kind: ['suggestion', 'auto', 'caption'].includes(b.kind) ? b.kind : 'manual' }));
          return send(res, 200, { ok: true, person });
        }
        if (parts[4] === 'reject') {
          await undo.labels(id, step('“not them”'), () => rejectCluster(id, key, String(b.personId || '')));
          return send(res, 200, { ok: true });
        }
        if (parts[4] === 'unname') {
          await undo.labels(id, step('removing the name'), () => unnameCluster(id, key));
          return send(res, 200, { ok: true });
        }
        if (parts[4] === 'merge') {
          if (!/^\d{1,4}$/.test(String(b.into))) throw fail(400, 'Not a speaker group.');
          await undo.labels(id, step('joining two speakers'), () => mergeClusters(id, key, String(b.into)));
          return send(res, 200, { ok: true });
        }
      }
      if (parts[2] === 'mute' && method === 'POST') {
        const b = await body();
        const answer = await undo.labels(id, { what: b.on === false ? 'the sound that came back' : 'the muted part', redo: { path: 'mute', body: b }, dir: canLearn(id) ? audioDir(id) : undefined, cuts: true },
          () => setMute(id, { start: Number(b.start), end: Number(b.end), track: String(b.track || 'both'), words: b.words, on: b.on }));
        return send(res, 200, { ok: true, ...answer });
      }
      if (parts[2] === 'listen' && method === 'POST') {
        const b = await body();
        return send(res, 200, await listenAgain(id, { start: Number(b.start), end: Number(b.end), model: b.model, track: b.track }));
      }
      // The words with their times, and who says them after the owner moved some.
      if (parts[2] === 'words' && parts.length === 3) {
        const meeting = store.get(id);
        if (!meeting) throw fail(404, 'Meeting not found');
        const why = whyNoWords(meeting);
        if (why) throw fail(409, why);
        if (method === 'GET') return send(res, 200, { lines: giving.words(meeting), gaps: giving.gaps(meeting) });
        if (method === 'POST') {
          const b = await body();
          const answer = await undo.labels(id, { what: 'who says what', redo: { path: 'words', body: b }, dir: canLearn(id) ? audioDir(id) : undefined, cuts: true }, () => assignWords(id, b.lines, b.added));
          return send(res, 200, { ok: true, ...answer });
        }
      }
      if (parts[2] === 'segments' && parts[4] === 'review' && method === 'POST') {
        const b = await body();
        const seq = Number(parts[3]);
        await undo.line(id, seq, { what: b.choice === 'edited' ? 'the corrected line' : 'the check of a line', redo: { path: `segments/${seq}/review`, body: b } }, () => reviewSegment(id, seq, String(b.choice || ''), b.text));
        const line = meetingView(store.get(id)).lines.find((l) => l.seq === Number(parts[3]));
        return send(res, 200, { ok: true, line, review: reviewCounts(store.get(id)), undo: undo.view(id) });
      }
      if (parts[2] === 'segments' && parts[4] === 'highlight' && method === 'POST') {
        const b = await body();
        setHighlight(id, Number(parts[3]), String(b.kind || ''), b.note);
        const view = meetingView(store.get(id));
        return send(res, 200, { ok: true, line: view.lines.find((l) => l.seq === Number(parts[3])), highlights: view.highlights });
      }
      if (parts[2] === 'segments' && parts[4] === 'move' && method === 'POST') {
        const b = await body();
        if (!['new', 'self'].includes(b.cluster) && !/^\d{1,4}$/.test(String(b.cluster))) throw fail(400, 'Not a speaker group.');
        const created = await undo.labels(id, { what: 'moving a line', redo: { path: `segments/${parts[3]}/move`, body: b }, dir: canLearn(id) ? audioDir(id) : undefined }, () => moveSegment(id, Number(parts[3]), String(b.cluster)));
        return send(res, 200, { ok: true, cluster: created });
      }
    }
    return send(res, 404, { error: 'Not found' });
  }

  /* ---------- hooks into v1 events ---------- */

  // D6: the extension already tells the hub when a meeting starts and ends.
  // The recorder simply follows the meeting's status.
  store.on('change', (event) => {
    if (closed) return;
    if (event.type === 'deleted') {
      undo.forget(event.id);
      for (const [token, clip] of clips) if (clip.id === event.id) dropClip(token);
      // The audio follows the meeting into the trash folder.
      // A meeting deleted while it is being recorded is closed first.
      // A program that still has a file open there (a transcription that is
      // just ending) makes the move fail: try again a few times.
      const moveAudio = (attempt = 0) => {
        const dir = path.join(store.dataDir, 'audio', event.id);
        if (!Store.validId(event.id) || !fs.existsSync(dir)) return;
        try {
          fs.renameSync(dir, path.join(store.trashDir, `${event.id}.${Date.now()}.audio`));
        } catch (err) {
          if (attempt < 8 && !closed) setTimeout(() => moveAudio(attempt + 1), 500).unref();
          else console.error(`[nottee] Could not move the audio of ${event.id} to the trash: ${err.message}`);
        }
      };
      clearTimeout(settleTimers.get(event.id));
      settleTimers.delete(event.id);
      if (cleaning.running(event.id)) cleaning.stop(event.id).then(() => moveAudio());
      else if (recording.id === event.id) stopRecording(event.id, { transcribe: false }).catch(() => {}).then(() => moveAudio());
      // A running transcription is ended first; it reads the audio files.
      else if (jobs.has(event.id)) stopTranscription(event.id, { quiet: true }).catch(() => {}).then(() => moveAudio());
      else moveAudio();
      return;
    }
    if (event.status === 'live' && recording.id !== event.id) {
      clearTimeout(settleTimers.get(event.id));
      settleTimers.delete(event.id);
      startRecording(event.id).catch(() => {});
    } else if (event.status === 'ended' && recording.id === event.id) {
      stopRecording(event.id).catch((err) => console.error(`[nottee] ${err.message}`));
    } else if (event.status === 'ended') {
      // Recorded earlier but closed only now (for example after a restart).
      const summary = store.index.get(event.id);
      if (summary && summary.v2 && summary.v2.state === 'recorded' && summary.hasAudio) scheduleTranscription(event.id);
    }
  });

  startEngine().catch((err) => console.error(`[nottee] ${err.message}`));

  async function close() {
    closed = true;
    stopSetup();
    modelStore.stop();
    await cleaning.stop();
    clearInterval(retentionTimer);
    clearInterval(pollTimer);
    for (const timer of settleTimers.values()) clearTimeout(timer);
    if (recording.id) await stopRecording(recording.id, { transcribe: false }).catch(() => {});
    await stopEngine();
    clearInterval(track.timer);
    for (const token of [...clips.keys()]) dropClip(token);
  }

  // Why the data folder should be left alone right now, or ''. Backup and
  // restore ask before they run.
  function working() {
    if (recording.id || recording.starting) return 'A meeting is being recorded.';
    if (testing) return 'A test recording is running.';
    if (splits.running()) return 'A recording is being split.';
    if (imports.busy()) return 'A sound file is being imported.';
    if (cleaning.running()) return 'The echo is being removed from a recording.';
    if ([...jobs.values()].some((j) => j.state === 'running' || j.state === 'queued')) return 'A meeting is being transcribed.';
    if (setupRun.running) return 'The recording engine is being set up.';
    return '';
  }
  const busy = () => working() || modelStore.busy();

  function engineInfo() {
    return { installed: installed(), state: engine.state, version: (engine.health && engine.health.version) || '', models: (engine.health && engine.health.models) || null };
  }

  // After a restore the people and the recordings on disk have changed under
  // a running engine: start it afresh so it reads them again.
  // After an update of nottee the owner agreed to: bring the engine to the
  // packages and models this version needs. Only an engine that is there is
  // updated, and only when something is missing.
  async function followUpdate() {
    if (closed || !outdated().length) return false;
    await startSetup({ models: true, mirror: false });
    return true;
  }

  async function restartEngine() {
    if (!installed() || setupRun.running || closed) return;
    try { await stopEngine(); } catch { /* it was not running */ }
    engine.restarts = 0;
    await startEngine().catch(() => {});
    broadcast({ type: 'v2:status' });
  }

  return { api, close, splits, statusView, queueTranscription, applyRetention, engine, recording, busy, engineInfo, restartEngine, followUpdate };
}

module.exports = { createV2 };
