'use strict';
// The models of the recording engine: which there are, which are on this
// computer, and which one writes the transcripts. The list is in
// dependencies.json. "medium" and the two models for the speakers come with the
// engine's setup; a larger Whisper is downloaded only when the owner asks for it
// in the Models window (server/public/models.js), after seeing its size.

const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

const UNFINISHED = 'download.unfinished';   // the same name as in engine/preflight.py
const BASE = 'medium';                      // always there once the engine is set up

function createModels({ root, home, python, preflight, chosen, choose, why, broadcast, log }) {
  const folder = process.env.NOTTEE_MODELS_DIR || path.join(home, 'data', 'models');
  const known = (() => {
    try { return JSON.parse(fs.readFileSync(path.join(root, 'dependencies.json'), 'utf8')).models.filter((m) => m.id && m.purpose); } catch { return []; }
  })();
  const fail = (status, message) => Object.assign(new Error(message), { status });
  const run = { id: '', child: null, done: 0, total: 0, stopped: false, reason: '', error: '', failed: '' };

  const texts = () => known.filter((m) => m.purpose === 'text');
  const dirOf = (id) => path.join(folder, `faster-whisper-${id}`);
  const there = (id) => ['model.bin', 'config.json'].every((name) => fs.existsSync(path.join(dirOf(id), name))) && !fs.existsSync(path.join(dirOf(id), UNFINISHED));
  const find = (id) => {
    const model = texts().find((m) => m.id === id);
    if (!model) throw fail(404, 'There is no such model.');
    return model;
  };

  // The model for the next transcript. One that is not here (a restored setting,
  // a folder that was removed) is replaced by the one every engine has.
  const usable = (id) => (texts().some((m) => m.id === id) && there(id) ? id : BASE);

  function view() {
    return {
      chosen: chosen(),
      used: usable(chosen()),
      list: texts().map((m) => ({ id: m.id, bytes: m.bytes, there: there(m.id), begun: run.id !== m.id && fs.existsSync(path.join(dirOf(m.id), UNFINISHED)), optional: Boolean(m.optional) })),
      others: known.filter((m) => m.purpose !== 'text').map((m) => ({ id: m.id, bytes: m.bytes })),
      download: run.id ? { id: run.id, progress: progress() } : null,
      error: run.error ? { id: run.failed, text: run.error } : null,
    };
  }

  const size = (bytes) => (bytes >= 1e9 ? `${(bytes / 1e9).toFixed(2)} GB` : `${Math.round(bytes / 1e6)} MB`);
  function progress() {
    const text = `Downloading Whisper ${run.id}`;
    if (!run.total || !run.done) return { text, fraction: 0, moving: true };
    if (run.done >= run.total) return { text: `Checking Whisper ${run.id}`, fraction: 1, moving: true };
    return { text: `${text}: ${size(run.done)} of ${size(run.total)}`, fraction: run.done / run.total, moving: false };
  }

  function download(id) {
    const model = find(id);
    if (!model.optional) throw fail(400, 'This model comes with the recording engine.');
    if (run.id) throw fail(409, 'A model is being downloaded already.');
    if (there(id)) throw fail(409, 'This model is on this computer already.');
    const reason = why();
    if (reason) throw fail(409, `${reason} Try again when that has finished.`);
    // A test replaces the program that downloads.
    const stand = process.env.NOTTEE_MODEL_CMD;
    if (!stand && !fs.existsSync(python)) throw fail(409, 'Install the recording engine first.');
    Object.assign(run, { id, done: 0, total: model.bytes, stopped: false, reason: '', error: '', failed: '' });
    log(`=== Download of the model ${id} started`);
    const child = spawn(stand ? process.execPath : python, [stand || preflight, '--download-model', id], {
      cwd: path.dirname(stand || preflight),
      env: { ...process.env, NOTTEE_MODELS_DIR: folder, PYTHONUNBUFFERED: '1', PYTHONIOENCODING: 'utf-8', PYTHONDONTWRITEBYTECODE: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    run.child = child;
    for (const stream of [child.stdout, child.stderr]) {
      let rest = '';
      stream.setEncoding('utf8');
      stream.on('data', (text) => {
        const parts = (rest + text).split(/\r?\n|\r/);
        rest = parts.pop();
        for (const line of parts) heard(line);
      });
      stream.on('end', () => { if (rest) heard(rest); });
    }
    let over = false;
    const end = (code, message = '') => {
      if (over) return;
      over = true;
      const ok = code === 0 && there(id);
      const error = ok || run.stopped ? '' : run.reason || message || `The download ended with code ${code}.`;
      log(`=== Download of the model ${id} ${ok ? 'finished' : run.stopped ? 'stopped' : `failed: ${error}`}`);
      Object.assign(run, { id: '', child: null, error, failed: error ? id : '' });
      broadcast({ type: 'v2:status' });
    };
    child.on('error', (err) => end(-1, `The download could not be started: ${err.message}`));
    child.on('close', (code) => end(code));
    broadcast({ type: 'v2:status' });
  }

  function heard(line) {
    const bytes = /^MODELS (\d+) (\d+)$/.exec(line.trim());
    if (!bytes) {
      if (line.trim()) log(line);
      if (line.startsWith('STOPPED:')) run.reason = line.replace(/^STOPPED:\s*/, '');
      return;
    }
    run.done = Number(bytes[1]);
    run.total = Number(bytes[2]);
    broadcast({ type: 'v2:model-progress', id: run.id, progress: progress() });
  }

  // What has arrived stays on the disk, so the next download goes on from it.
  function stop() {
    if (!run.child) return false;
    run.stopped = true;
    // Python in a virtual environment runs as a child of its own starter: end both.
    const { child } = run;
    try { spawn('taskkill.exe', ['/pid', String(child.pid), '/t', '/f'], { stdio: 'ignore', windowsHide: true }).on('error', () => child.kill()); } catch { child.kill(); }
    return true;
  }

  function use(id) {
    find(id);
    if (!there(id)) throw fail(409, 'This model is not on this computer yet. Download it first.');
    choose(id);
    broadcast({ type: 'v2:status' });
  }

  // Frees the disk. The model can be downloaded again at any time.
  function remove(id) {
    const model = find(id);
    if (!model.optional) throw fail(400, 'This model comes with the recording engine and stays.');
    if (run.id === id) throw fail(409, 'This model is being downloaded.');
    const reason = why();
    if (reason) throw fail(409, `${reason} Try again when that has finished.`);
    if (chosen() === id) choose(BASE);
    fs.rmSync(dirOf(id), { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    log(`=== The model ${id} was removed`);
    broadcast({ type: 'v2:status' });
  }

  return { view, download, stop, use, remove, usable, has: (id) => texts().some((m) => m.id === id) && there(id), busy: () => (run.id ? 'A model is being downloaded.' : '') };
}

module.exports = { createModels };
