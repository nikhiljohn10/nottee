'use strict';
// Newer versions of nottee: asked of GitHub at every start, when the window
// is opened again, and once a day while nottee runs. The owner chooses in
// Settings (config.updates.mode):
//   'install'  download a newer version, and offer "Update now"
//   'tell'     only say that there is one
//   'off'      ask nobody
// Nothing about this PC or its meetings is sent; GitHub sees the request
// itself, like for any web page.
//
// An update is never installed without the owner's click, and not while
// something is recorded or transcribed. The installer comes from the
// project's own releases (the address is made here from the version number,
// never taken from the answer) and is used only when its size and SHA-256 are
// those GitHub published. It is kept in a folder other accounts cannot reach
// (see private.js), and update-run.js checks it once more before it runs.

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

const RELEASES_URL = 'https://api.github.com/repos/nikhiljohn10/nottee/releases/latest';
const PAGE = 'https://github.com/nikhiljohn10/nottee/releases/tag/';
const FILES = 'https://github.com/nikhiljohn10/nottee/releases/download/';
const DAY = 24 * 3600 * 1000;
const HOUR = 3600 * 1000;
const MAX_SIZE = 500 * 1024 * 1024;
const MODES = ['install', 'tell', 'off'];

function parse(version) {
  const m = /^v?(\d{1,5})\.(\d{1,5})\.(\d{1,5})$/.exec(String(version || '').trim());
  return m ? m.slice(1).map(Number) : null;
}

function newer(candidate, current) {
  const a = parse(candidate);
  const b = parse(current);
  if (!a || !b) return false;
  for (let i = 0; i < 3; i += 1) if (a[i] !== b[i]) return a[i] > b[i];
  return false;
}

const fileName = (version) => `nottee-setup-${version}.exe`;

function hashFile(file) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    fs.createReadStream(file).on('error', reject).on('data', (chunk) => hash.update(chunk)).on('end', () => resolve(hash.digest('hex')));
  });
}

// `dir` is where installers are kept. `root` is the program folder, `managed`
// whether the Windows app runs this hub: only then can an update be installed
// from here. `trial`: this is a test build (build.js), which the published
// version with the same number replaces. `busy` returns why nottee must not be restarted now, or ''.
function createUpdates({ getConfig, current, dir, root, managed = false, store = false, trial = false, busy = () => '', onChange = () => {} }) {
  const state = { latest: '', checkedAt: '', error: '', asset: null, stage: '', percent: 0, downloadError: '' };
  const wanted = (version) => newer(version, current) || (trial && (parse(version) || []).join('.') === current);
  let timer = null;
  let running = null;
  let fetching = null;
  let stopper = new AbortController();
  // A hub with settings of its own is a test: it asks GitHub nothing.
  const silent = () => Boolean(process.env.NOTTEE_CONFIG) && !process.env.NOTTEE_RELEASES_URL;
  const mode = () => { const m = (getConfig().updates || {}).mode; return MODES.includes(m) ? m : 'install'; };
  // Windows updates the edition from the Microsoft Store: GitHub is not asked.
  const enabled = () => !store && mode() !== 'off';
  const installed = () => managed && !store && process.platform === 'win32'
    && fs.existsSync(path.join(root, 'app', 'nottee.exe')) && fs.existsSync(path.join(root, 'unins000.exe'));
  const target = () => path.join(dir, fileName(state.latest));
  const resultFile = path.join(dir, 'last.json');

  async function ask() {
    try {
      const res = await fetch(process.env.NOTTEE_RELEASES_URL || RELEASES_URL, {
        headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'nottee' },
        signal: AbortSignal.timeout(15000),
      });
      if (!res.ok) throw new Error(`GitHub answered ${res.status}`);
      const answer = await res.json();
      const parsed = parse(answer.tag_name);
      if (!parsed) throw new Error('GitHub named no version');
      const version = parsed.join('.');
      if (version !== state.latest) Object.assign(state, { stage: '', percent: 0, downloadError: '' });
      state.latest = version;
      const asset = (Array.isArray(answer.assets) ? answer.assets : []).find((a) => a && a.name === fileName(version));
      const sha256 = (/^sha256:([0-9a-f]{64})$/.exec(String((asset && asset.digest) || '')) || [])[1];
      state.asset = sha256 && Number.isInteger(asset.size) && asset.size > 0 && asset.size <= MAX_SIZE ? { size: asset.size, sha256 } : null;
      state.error = '';
    } catch (err) {
      state.error = err.message;
    }
    state.checkedAt = new Date().toISOString();
    onChange();
    if (!state.error && enabled() && wanted(state.latest) && mode() === 'install' && installed()) download();
  }

  function check() {
    if (!enabled() || silent()) return Promise.resolve();
    if (!running) running = ask().finally(() => { running = null; });
    return running;
  }

  // The window was opened again: worth a question when the last is an hour old.
  function checkIfOld() {
    if (Date.now() - (Date.parse(state.checkedAt) || 0) > HOUR) return check();
    return Promise.resolve();
  }

  async function good(file) {
    try {
      return Boolean(state.asset) && fs.statSync(file).size === state.asset.size && await hashFile(file) === state.asset.sha256;
    } catch { return false; }
  }

  function download() {
    if (!fetching) {
      const { signal } = stopper;
      fetching = fetchInstaller(signal).catch((err) => {
        if (signal.aborted) return;
        Object.assign(state, { stage: 'failed', downloadError: err.message });
        onChange();
      }).finally(() => { fetching = null; });
    }
    return fetching;
  }

  // "Download update" and "Try again": the owner's click, also with 'tell'.
  function fetchNow() {
    if (!installed() || !enabled() || !wanted(state.latest)) throw Object.assign(new Error('There is nothing to download.'), { status: 409 });
    download();
  }

  async function fetchInstaller(signal) {
    if (!state.asset) throw new Error('the release names no installer with a checksum');
    const { size } = state.asset;
    const { latest } = state;
    const file = target();
    fs.mkdirSync(dir, { recursive: true });
    if (await good(file)) { Object.assign(state, { stage: 'ready', percent: 100 }); onChange(); return; }
    Object.assign(state, { stage: 'downloading', percent: 0, downloadError: '' });
    onChange();
    const part = `${file}.part`;
    const base = process.env.NOTTEE_RELEASE_FILES_URL || FILES;
    const res = await fetch(`${base}v${latest}/${fileName(latest)}`, { headers: { 'User-Agent': 'nottee' }, signal });
    if (!res.ok || !res.body) throw new Error(`GitHub answered ${res.status}`);
    const out = await fs.promises.open(part, 'w');
    try {
      let done = 0;
      let quiet;
      const silence = new AbortController();
      const wait = () => { clearTimeout(quiet); quiet = setTimeout(() => silence.abort(), 60000); };
      const stalled = new Promise((resolve, reject) => { silence.signal.addEventListener('abort', () => reject(new Error('the download stopped'))); });
      const reader = res.body.getReader();
      try {
        for (;;) {
          wait();
          const { value, done: end } = await Promise.race([reader.read(), stalled]);
          if (end) break;
          done += value.length;
          if (done > size) throw new Error('the file is larger than GitHub said');
          await out.write(value);
          const percent = Math.floor((done / size) * 100);
          if (percent > state.percent) { state.percent = percent; onChange(); }
        }
      } finally {
        clearTimeout(quiet);
        reader.cancel().catch(() => {});
      }
    } finally { await out.close(); }
    if (signal.aborted) return;
    if (!await good(part)) {
      fs.rmSync(part, { force: true });
      throw new Error('the file is not the one GitHub published (its checksum differs)');
    }
    fs.renameSync(part, file);
    Object.assign(state, { stage: 'ready', percent: 100 });
    onChange();
  }

  // Starts the helper that waits for nottee to end, runs the installer and
  // starts nottee again. The caller then ends the hub with the exit code the
  // app knows (UPDATE_EXIT). Throws, with the reason, when it may not.
  async function install() {
    const no = (text) => Object.assign(new Error(text), { status: 409 });
    if (!installed()) throw no('This copy of nottee was not installed with the installer, or its app does not run. Download the new version by hand.');
    if (state.stage !== 'ready' || !wanted(state.latest)) throw no('No update is ready.');
    const reason = busy();
    if (reason) throw no(reason);
    const file = target();
    if (!await good(file)) {
      Object.assign(state, { stage: '', percent: 0 });
      download();
      throw no('The downloaded file was changed or is gone. It is downloaded again.');
    }
    const late = busy();   // checking the file took a moment
    if (late) throw no(late);
    const job = {
      file, sha256: state.asset.sha256, version: state.latest, from: current,
      app: path.join(root, 'app', 'nottee.exe'),
      everyone: fs.existsSync(path.join(root, 'engine', 'per-user')),
      wait: [process.pid, process.ppid],
      result: resultFile,
    };
    // Not in the program folder: the installer replaces that.
    const child = spawn(process.execPath, [path.join(__dirname, 'update-run.js'), JSON.stringify(job)], { cwd: dir, detached: true, stdio: 'ignore', windowsHide: true });
    await new Promise((resolve, reject) => { child.once('spawn', resolve); child.once('error', reject); });
    child.unref();
    return { version: state.latest };
  }

  // How the last update ended, as update-run.js wrote it.
  function last() {
    try {
      const r = JSON.parse(fs.readFileSync(resultFile, 'utf8'));
      if (!parse(r.version)) return null;
      // A test build that was to be replaced by its own version and is still here: it was not.
      const ok = parse(r.version).join('.') === current && !(trial && r.from === current);
      return { version: parse(r.version).join('.'), ok, at: String(r.at || ''), text: ok ? '' : String(r.text || '').slice(0, 300) };
    } catch { return null; }
  }

  // Installers of this version and older ones have done their work.
  function tidy() {
    let names;
    try { names = fs.readdirSync(dir); } catch { return; }
    for (const name of names) {
      const m = /^nottee-setup-(\d+\.\d+\.\d+)\.exe(\.part)?$/.exec(name);
      if (m && (m[2] || !wanted(m[1]))) { try { fs.rmSync(path.join(dir, name)); } catch { /* still in use: next time */ } }
    }
  }

  // Follow the setting: at the start of the hub and after it was changed.
  function apply() {
    clearInterval(timer);
    timer = null;
    if (mode() !== 'install') { stopper.abort(); stopper = new AbortController(); Object.assign(state, { stage: '', percent: 0, downloadError: '' }); }
    if (!enabled()) { Object.assign(state, { latest: '', checkedAt: '', error: '', asset: null }); return; }
    timer = setInterval(check, DAY);
    timer.unref();
    check();
  }

  const view = () => ({
    mode: mode(),
    enabled: enabled(),
    current,
    checkedAt: state.checkedAt,
    error: state.error,
    canInstall: installed(),
    store,
    // Windows asks for administrator rights at an update of such an install.
    everyone: fs.existsSync(path.join(root, 'engine', 'per-user')),
    last: last(),
    available: enabled() && wanted(state.latest)
      ? { version: state.latest, replacesTest: state.latest === current, url: `${PAGE}v${state.latest}`, stage: state.stage, percent: state.percent, error: state.downloadError } : null,
  });
  const ready = () => (enabled() && state.stage === 'ready' && wanted(state.latest) ? state.latest : '');
  // True once, at the first start after an update that went through.
  function takeFollowUp() {
    const r = last();
    if (!r || !r.ok) return false;
    try {
      const all = JSON.parse(fs.readFileSync(resultFile, 'utf8'));
      if (all.followed) return false;
      fs.writeFileSync(resultFile, JSON.stringify({ ...all, followed: true }));
      return true;
    } catch { return false; }
  }
  // How far a download is, or -1: for the tray icon.
  const percent = () => (state.stage === 'downloading' ? state.percent : -1);
  const forgetLast = () => { try { fs.rmSync(resultFile, { force: true }); } catch { /* shown once more */ } };

  tidy();
  return { apply, check, checkIfOld, view, ready, percent, install, fetchNow, forgetLast, takeFollowUp, stop: () => { clearInterval(timer); stopper.abort(); } };
}

// The hub ends with this code when an update waits for it: the app then
// quits instead of starting the hub again (app/Hub.cs).
const UPDATE_EXIT = 75;

module.exports = { createUpdates, newer, hashFile, MODES, UPDATE_EXIT };
