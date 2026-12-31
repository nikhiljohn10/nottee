'use strict';
// "Remove echo": a second copy of a recording that is easier to listen to. The
// sound is worked on by a process of its own (engine/nottee_engine/clean.py),
// next to the engine and not in its queue, so that a transcription does not
// wait for it. The recording itself is never touched: the copies lie beside it
// (mic.clean.opus, system.clean.opus) and `meeting.audio.clean` names them. They
// are for playing and exporting only.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const FILES = /^(mic|system)\.clean\.opus(\.tmp)?$/;
const fail = (status, message) => Object.assign(new Error(message), { status });

function createClean({ store, mutate, audioDir, python, engineDir, refuse, broadcast }) {
  let run = null;   // { id, progress, step, child, stopped }

  const running = (id) => Boolean(run && (!id || run.id === id));
  const view = () => (run ? { id: run.id, progress: run.progress, step: run.step } : null);
  const tell = (more = {}) => broadcast({ type: 'v2:clean', cleaning: view(), ...more });

  function removeFiles(id) {
    let names = [];
    try { names = fs.readdirSync(audioDir(id)); } catch { /* no folder: nothing to remove */ }
    for (const name of names) if (FILES.test(name)) fs.rmSync(path.join(audioDir(id), name), { force: true });
  }

  function start(id) {
    const meeting = store.get(id);
    if (!meeting) throw fail(404, 'Meeting not found');
    const why = refuse(meeting);
    if (why) throw fail(409, why);
    if (run) throw fail(409, run.id === id ? 'The echo is being removed already.' : 'The echo is being removed from another recording. Try again when that has finished.');
    const length = meeting.audio.durationMs;
    const mine = { id, progress: 0, step: 'Starting', child: null, stopped: false, error: '', result: null };
    run = mine;
    const child = spawn(python, ['-m', 'nottee_engine.clean'], {
      cwd: engineDir, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
      // Several pieces at once, each on one core: twice as many threads made it slower.
      env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1', PYTHONIOENCODING: 'utf-8', OPENBLAS_NUM_THREADS: '1', OMP_NUM_THREADS: '1' },
    });
    mine.child = child;
    try { os.setPriority(child.pid, os.constants.priority.PRIORITY_BELOW_NORMAL); } catch { /* it only runs at the usual priority then */ }
    let rest = '';
    let said = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (text) => {
      const lines = (rest + text).split('\n');
      rest = lines.pop();
      for (const line of lines) {
        let message;
        try { message = JSON.parse(line); } catch { continue; }
        if (typeof message.progress === 'number') { mine.progress = message.progress; mine.step = String(message.step || ''); tell(); }
        if (message.ok) mine.result = message;
        else if (message.error) mine.error = String(message.error);
      }
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (text) => { said = (said + text).slice(-2000); });
    child.stdin.on('error', () => { /* it ended before it read this: said below */ });
    child.stdin.end(JSON.stringify({ dir: audioDir(id) }));
    mine.ended = new Promise((resolve) => {
      let over = false;
      const end = (error) => {
        if (over) return;
        over = true;
        finish(mine, error, length, said);
        resolve();
      };
      child.on('error', (err) => end(err.message));
      child.on('close', () => end(''));
    });
    tell();
    return view();
  }

  function finish(mine, error, length, said) {
    const { id } = mine;
    if (run === mine) run = null;
    const meeting = store.get(id);
    const tracks = mine.result && mine.result.tracks;
    const there = (track) => { const name = tracks && tracks[track]; return name === `${track}.clean.opus` && fs.existsSync(path.join(audioDir(id), name)) ? name : null; };
    // The recording may be gone or longer by now: then the copies fit nothing. A
    // transcription that ended meanwhile gives the length anew, a little differently.
    const fits = meeting && meeting.audio && !meeting.audio.deletedAt && Math.abs(meeting.audio.durationMs - length) < 1500;
    if (mine.stopped || !fits || !(there('mic') || there('system'))) {
      if (!(meeting && meeting.audio && meeting.audio.clean)) removeFiles(id);
      const why = mine.stopped ? '' : mine.error || error || (fits ? 'The program that removes the echo ended without a result.' : 'The recording changed in the meantime.');
      if (why) console.error(`[nottee] ${id}: the echo was not removed: ${why}${said && !mine.error ? ` ${said.trim().split('\n').pop()}` : ''}`);
      tell({ id, error: why });
      return;
    }
    mutate(id, (m) => { m.audio.clean = { mic: there('mic'), system: there('system'), at: new Date().toISOString() }; });
    tell({ id, done: true });
  }

  async function stop(id) {
    if (!running(id)) return;
    const mine = run;
    mine.stopped = true;
    mine.child.kill();
    await mine.ended;
  }

  // Only the copies go; the recording is what it was.
  function remove(id) {
    if (running(id)) throw fail(409, 'The echo is being removed right now.');
    mutate(id, (m) => { if (!m.audio || !m.audio.clean) return false; delete m.audio.clean; return undefined; });
    removeFiles(id);
  }

  return { start, stop, remove, removeFiles, running, view };
}

module.exports = { createClean, FILES };
