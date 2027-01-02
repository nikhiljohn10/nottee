#!/usr/bin/env node
'use strict';
// nottee hub: a small local web server that receives transcripts from the
// browser extension, keeps them as files, and serves the management GUI.
// It listens on 127.0.0.1 only and has no dependencies beyond Node.js 20+.

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');

const configFile = require('./config');
const privateFolder = require('./private.js');
const format = require('./format');
const { zip } = require('./zip.js');
const { Store } = require('./store');
const { Drive } = require('./drive');
const { createV2 } = require('./v2');
const backup = require('./backup');
const minutes = require('./minutes');
const v2view = require('./v2view');
const { createAiApps } = require('./ai-apps');
const { readBuild, buildText, buildDetails } = require('./build');
const { createUpdates, MODES, UPDATE_EXIT } = require('./updates');

const VERSION = require('../package.json').version;
const BUILD = readBuild(configFile.ROOT, VERSION);
const PUBLIC_DIR = path.join(__dirname, 'public');
const MAX_BODY = 25 * 1024 * 1024;
// What may come in through the one route that is open to browser extensions.
// A real meeting of three hours is about 4 MB and a few thousand lines; the
// extension keeps 40 meetings and hands them all over after the hub was away.
const MAX_INGEST_BODY = 12 * 1024 * 1024;
const NEW_MEETINGS_PER_HOUR = 80;
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
};

function createHub() {
  let config = configFile.load();
  const getConfig = () => config;
  const saveConfig = (next) => {
    config = next;
    configFile.save(config);
  };
  const store = new Store(config.dataDir, getConfig);
  let refreshDriveCopies = false;
  if (config.wasCaptionsMode) {
    // The Markdown copies were last written from Meet's captions. Write them
    // once more so recorded meetings show their transcript, and drop the key
    // only when every copy could be written: otherwise the next start tries
    // again.
    try {
      const failed = store.rebuildAll();
      if (failed) {
        console.error(`[nottee] ${failed} transcript file(s) could not be rewritten. The next start tries again.`);
      } else {
        delete config.wasCaptionsMode;
        refreshDriveCopies = true;
      }
      configFile.save(config);
    } catch (err) {
      console.error(`[nottee] ${err.message}`);
    }
  }
  const drive = new Drive(getConfig, saveConfig);
  const clients = new Map(); // "chrome" -> { version, lastSeen }
  const streams = new Set(); // open Server-Sent Events responses
  const uploadTimers = new Map();

  const broadcast = (event) => {
    const frame = `data: ${JSON.stringify(event)}\n\n`;
    for (const res of streams) res.write(frame);
  };
  store.on('change', broadcast);
  store.on('ended', (meeting) => {
    if (config.drive.enabled && config.drive.autoUpload && drive.isConnected()) scheduleUpload(meeting.id, 4000);
  });

  // After the one-time rewrite above: the copies in Google Drive were made
  // from the captions too. Upload them again, one after the other.
  if (refreshDriveCopies) {
    setImmediate(() => {
      if (!(config.drive.enabled && drive.isConnected())) return;
      let delay = 5000;
      for (const summary of store.list()) {
        const meeting = summary.status === 'ended' && store.get(summary.id);
        if (meeting && meeting.drive && meeting.drive.fileId) { scheduleUpload(summary.id, delay); delay += 3000; }
      }
    });
  }

  // Uploads are debounced: an ended meeting can be pushed again a moment later.
  function scheduleUpload(id, delay) {
    clearTimeout(uploadTimers.get(id));
    uploadTimers.set(id, setTimeout(() => {
      uploadTimers.delete(id);
      uploadToDrive(id).catch(() => {});
    }, delay));
  }

  async function uploadToDrive(id) {
    const meeting = store.get(id);
    if (!meeting) throw Object.assign(new Error('Meeting not found'), { status: 404 });
    try {
      const result = await drive.uploadMeeting(meeting, store.markdown(meeting), format.fileBaseName(meeting));
      return store.update(id, { drive: result });
    } catch (err) {
      store.update(id, { drive: { error: err.message } });
      throw err;
    }
  }

  const v2 = createV2({
    getConfig,
    saveConfig,
    store,
    broadcast,
    send,
    readJson,
    // A finished Whisper transcript goes to Drive like a finished meeting.
    onTranscribed: (id) => {
      if (config.drive.enabled && config.drive.autoUpload && drive.isConnected()) scheduleUpload(id, 4000);
    },
  });

  /* ---------- backup and restore, by hand from the Settings page ---------- */

  const backupJob = { running: false, action: '', progress: null, startedAt: '', endedAt: '', error: '', result: null };
  const requirements = backup.requirementsHash(configFile.ROOT);
  const backupContext = () => ({
    config,
    dataDir: store.dataDir,
    root: configFile.ROOT,
    appVersion: VERSION,
    engine: v2.engineInfo(),
    requirements,
    busy: backupJob.running ? 'A backup or a restore is already running.' : v2.busy(),
    liveMeetings: store.list().filter((m) => m.status === 'live').length,
  });
  const backupView = () => ({
    dir: (config.backup && config.backup.dir) || '',
    backup: backup.describe((config.backup && config.backup.dir) || ''),
    job: { running: backupJob.running, action: backupJob.action, progress: backupJob.progress, startedAt: backupJob.startedAt, endedAt: backupJob.endedAt, error: backupJob.error, result: backupJob.result },
  });

  function startBackupJob(action) {
    Object.assign(backupJob, { running: true, action, progress: null, startedAt: new Date().toISOString(), endedAt: '', error: '', result: null });
    let lastSent = 0;
    const onProgress = (progress) => {
      backupJob.progress = progress;
      if (Date.now() - lastSent < 250 && progress.current) return;
      lastSent = Date.now();
      broadcast({ type: 'backup:progress', action, ...progress });
    };
    const context = backupContext();
    context.busy = v2.busy(); // this job itself is not a reason to refuse
    const work = action === 'backup' ? backup.runBackup(context, onProgress) : backup.runRestore(context, onProgress).then(async (result) => {
      // Take over the settings, then read the data folder again.
      const { settings, ...rest } = result;
      if (settings) saveConfig(settings);
      store.open(config.dataDir);
      // A meeting that was running when the backup was made is not running
      // now. (The check refused to start while a meeting was live, so every
      // live one here came out of the backup.)
      let closedLive = 0;
      for (const summary of store.list()) {
        if (summary.status !== 'live') continue;
        if (store.update(summary.id, { status: 'ended', endedAt: summary.updatedAt })) closedLive += 1;
      }
      broadcast({ type: 'reloaded' });
      await v2.restartEngine();
      return { ...rest, settingsRestored: Boolean(settings), closedLive };
    });
    work.then((result) => { backupJob.result = result; }, (err) => {
      backupJob.error = err.message || 'It failed.';
      console.error(`[nottee] ${action}: ${err.stack || err.message}`);
    }).finally(() => {
      backupJob.running = false;
      backupJob.endedAt = new Date().toISOString();
      broadcast({ type: 'backup:done', action, ok: !backupJob.error });
    });
  }


  const staleTimer = setInterval(() => {
    // A failed write here must not end the hub, and a recording with it.
    try {
      store.closeStale(Math.max(1, Number(config.staleMinutes) || 10) * 60000);
    } catch (err) {
      console.error(`[nottee] Could not close a silent meeting: ${err.message}`);
    }
  }, 60000);
  staleTimer.unref();

  const ownOrigins = () => new Set([`http://127.0.0.1:${config.port}`, `http://localhost:${config.port}`, `http://[::1]:${config.port}`]);

  // Guards against other websites talking to the hub from your browser:
  // only the GUI itself, browser extensions and non-browser tools may use the API.
  //
  // A browser extension gets the few things nottee's own extension needs and
  // nothing else: asking whether the hub is there, pairing, and handing
  // over a meeting. Any extension can claim to be nottee's (an unpacked extension
  // has no fixed id to check), so reading, deleting, settings and everything
  // under /api/v2 are closed to all of them.
  function extensionMay(method, pathname) {
    if (method === 'GET' && pathname === '/api/health') return true;
    // Pairing, and a way into the window for a paired extension: both check
    // for themselves who is asking (see "paired extensions").
    if (method === 'POST' && (pathname === '/api/pair' || pathname === '/api/enter-code')) return true;
    return method === 'PUT' && /^\/api\/ingest\/[^/]+$/.test(pathname);
  }

  function guard(req, pathname = '') {
    const host = String(req.headers.host || '').toLowerCase();
    const okHosts = new Set([`127.0.0.1:${config.port}`, `localhost:${config.port}`, `[::1]:${config.port}`]);
    if (!okHosts.has(host)) return 'Unexpected Host header';
    const origin = req.headers.origin;
    const site = req.headers['sec-fetch-site'];
    const fromExtension = Boolean(origin && /^(chrome|moz)-extension:\/\//.test(origin));
    if (origin && !fromExtension && !ownOrigins().has(origin)) return 'Cross-site requests are not allowed';
    if (fromExtension && !extensionMay(req.method, pathname)) return 'This part of nottee is not open to browser extensions';
    if (!origin && site && site !== 'same-origin' && site !== 'none' && !req.headers['x-nottee-client']) return 'Cross-site requests are not allowed';
    return '';
  }

  function send(res, status, body, headers = {}) {
    const isText = typeof body === 'string' || Buffer.isBuffer(body);
    const payload = isText ? body : JSON.stringify(body);
    res.writeHead(status, {
      'Content-Type': isText ? 'text/plain; charset=utf-8' : 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      ...headers,
    });
    res.end(payload);
  }

  function readJson(req, limit = MAX_BODY, wantRaw = false) {
    return new Promise((resolve, reject) => {
      if (!/^application\/json/i.test(req.headers['content-type'] || '')) {
        reject(Object.assign(new Error('Send JSON (Content-Type: application/json)'), { status: 415 }));
        return;
      }
      const chunks = [];
      let size = 0;
      req.on('data', (chunk) => {
        size += chunk.length;
        if (size > limit) {
          reject(Object.assign(new Error('Request too large'), { status: 413 }));
          req.destroy();
          return;
        }
        chunks.push(chunk);
      });
      req.on('end', () => {
        const raw = Buffer.concat(chunks);
        try {
          const value = raw.length ? JSON.parse(raw.toString('utf8')) : {};
          resolve(wantRaw ? { value, raw } : value);
        } catch {
          reject(Object.assign(new Error('Body is not valid JSON'), { status: 400 }));
        }
      });
      req.on('error', reject);
    });
  }

  const ingestLimit = { max: NEW_MEETINGS_PER_HOUR, times: [] };

  /* ----- the hub's key -----
     Everything a program on this PC can reach on 127.0.0.1 it can reach
     whoever runs it, also another Windows account. So the API asks for a key
     that only the owner's account can read: a file in the owner's own
     profile (%LOCALAPPDATA%\nottee). The Windows app reads it and hands it to
     its window; a browser gets it once as a cookie, through an address with
     a code that works one time (see /enter). What a browser
     extension may do (extensionMay) need no key: an extension has no way to
     read the file. Tests keep the key next to their own settings file. */
  const keyFile = configFile.keyFilePath(config.port);
  const pairFile = keyFile.replace(/\.key$/, '') + '.paired.json';
  // Before the key is read or made: the folder is closed to other accounts,
  // and a key one of them could read is replaced. Only nottee's own folder in
  // the profile: a key file somewhere else is where a test or the owner put it.
  if ((!process.env.NOTTEE_KEY_FILE && !process.env.NOTTEE_CONFIG) || configFile.STORE) {
    try {
      const replaced = privateFolder.closeFolder(path.dirname(keyFile), [keyFile, pairFile]);
      if (replaced.length) console.log(`[nottee] Another account of this PC could read nottee's keys. The folder is closed now and the keys are replaced${replaced.includes(path.basename(pairFile)) ? '; connect your browsers again' : ''}.`);
    } catch (err) {
      console.error(`[nottee] The folder with nottee's keys could not be closed to other accounts of this PC: ${err.message}`);
    }
  }
  const updates = createUpdates({
    getConfig,
    current: VERSION,
    dir: path.join(path.dirname(keyFile), 'updates'),
    root: configFile.ROOT,
    managed: process.argv.includes('--managed'),
    store: configFile.STORE,
    trial: Boolean(BUILD) && BUILD.kind === 'test',
    busy: () => {
      const reason = v2.busy() || (backupJob.running ? 'A backup or a restore is running.' : '')
        || (store.list().some((m) => m.status === 'live') ? 'A meeting is going on.' : '');
      return reason && `${reason} Update nottee when that has ended.`;
    },
    onChange: () => broadcast({ type: 'update' }),
  });
  updates.apply();
  let leaveForUpdate = () => {};
  const onUpdateExit = (leave) => { leaveForUpdate = () => leave(UPDATE_EXIT); };
  const key = (() => {
    const read = () => { try { const k = fs.readFileSync(keyFile, 'utf8').trim(); return /^[0-9a-f]{64}$/.test(k) ? k : ''; } catch { return ''; } };
    let found = read();
    if (found) return found;
    found = crypto.randomBytes(32).toString('hex');
    try {
      fs.mkdirSync(path.dirname(keyFile), { recursive: true });
      fs.writeFileSync(keyFile, `${found}\n`, { flag: 'wx' });
    } catch (err) {
      // Another hub of this user wrote it in the same moment: use that one.
      const theirs = read();
      if (theirs) return theirs;
      console.error(`[nottee] The key file could not be written (${err.message}). The window of this run works; a browser must be opened by nottee again after a restart.`);
    }
    return found;
  })();
  const keyCookie = `nottee_key_${config.port}`;
  const sameText = (a, b) => typeof a === 'string' && a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
  function hasKey(req) {
    if (sameText(req.headers['x-nottee-key'], key)) return true;
    for (const part of String(req.headers.cookie || '').split(';')) {
      const at = part.indexOf('=');
      if (at > 0 && part.slice(0, at).trim() === keyCookie && sameText(part.slice(at + 1).trim(), key)) return true;
    }
    return false;
  }
  /* ----- paired extensions -----
     A browser extension cannot read the key file, so it gets a secret of its
     own, once: through one click in the window ("connecting with one click"
     below), or, where the connector is not registered (npm start), through a
     pairing code the owner pastes into the extension's popup. The
     code itself never travels: both sides derive
     the extension's key from it, and each proves to the other that it has
     it. From then on
       - the hub takes meetings only from a paired extension: every push is
         signed with the extension's key (X-Nottee-Ext, -Time, -Sign);
       - the extension hands meetings only to a hub that proves it holds the
         same key (extProof in /api/health), so a program that took the
         hub's port gets nothing.
     The list lies next to the key file, where only the owner's account
     reads it. */
  const sign = (secret, text) => crypto.createHmac('sha256', secret).update(text).digest('hex');
  let paired = (() => {
    try {
      const list = JSON.parse(fs.readFileSync(pairFile, 'utf8'));
      return Array.isArray(list) ? list.filter((p) => p && /^[0-9a-f]{16}$/.test(p.id) && /^[0-9a-f]{64}$/.test(p.key)) : [];
    } catch { return []; }
  })();
  const savePaired = () => {
    try {
      fs.mkdirSync(path.dirname(pairFile), { recursive: true });
      fs.writeFileSync(`${pairFile}.tmp`, JSON.stringify(paired, null, 1));
      fs.renameSync(`${pairFile}.tmp`, pairFile);
    } catch (err) { console.error(`[nottee] The list of paired extensions could not be saved: ${err.message}`); }
  };
  function addPaired(id, extKey, name) {
    paired = paired.filter((p) => p.id !== id).concat({ id, key: extKey, name, pairedAt: new Date().toISOString(), lastSeen: '' });
    savePaired();
    pairing.refusedAt = 0;
    broadcast({ type: 'paired' });
  }
  const pairCodes = new Map();   // code -> good until
  const pairing = { failures: [], refusedAt: 0 };
  function pairCode() {
    const now = Date.now();
    for (const [code, until] of pairCodes) if (until < now) pairCodes.delete(code);
    const code = crypto.randomBytes(16).toString('hex');
    pairCodes.set(code, now + 600000);
    return { code, expiresAt: new Date(now + 600000).toISOString() };
  }
  // The extension's side of a pairing: { id, nonce, mac, name }.
  function pairWith(body) {
    const now = Date.now();
    const id = String(body.id || '');
    const nonce = String(body.nonce || '');
    const failed = () => {
      pairing.failures = pairing.failures.filter((t) => t > now - 600000);
      pairing.failures.push(now);
      // Somebody is guessing: the codes that are out are worth nothing now.
      if (pairing.failures.length >= 10) pairCodes.clear();
      return null;
    };
    if (!/^[0-9a-f]{16}$/.test(id) || !/^[0-9a-f]{32}$/.test(nonce) || typeof body.mac !== 'string') return failed();
    for (const [code, until] of pairCodes) {
      if (until < now || !sameText(body.mac, sign(code, `pair|${id}|${nonce}`))) continue;
      pairCodes.delete(code);
      const key = sign(code, `key|${id}`);
      addPaired(id, key, cleanName(body.name));
      return { id, proof: sign(key, nonce) };
    }
    return failed();
  }
  /* ----- connecting with one click -----
     The usual way to pair. The browser itself starts nottee's connector
     (connector/connector.js, "native messaging"), and only for nottee's own
     extension. The connector asks here for the owner's yes, the window shows
     "Connect Chrome to nottee?", and after the yes the extension's key goes
     back through the connector's private channel: no port, no code.
     These routes need the hub's key, which no extension and no website has.
     An extension counts as paired only once its connector collected the key. */
  const REQUEST_MS = 180000;
  const requests = new Map();   // ticket -> { id, name, until, state, key }
  const cleanName = (name) => (typeof name === 'string' ? format.wellFormed(name.slice(0, 40)).replace(/[^A-Za-z0-9 ._-]/g, '').trim() : '') || 'browser';
  function dropRequest(ticket) {
    if (requests.delete(ticket)) broadcast({ type: 'pair-request' });
  }
  function dropOldRequests() {
    for (const [ticket, r] of requests) if (r.until < Date.now()) dropRequest(ticket);
  }
  function openRequests() {
    dropOldRequests();
    return [...requests].filter(([, r]) => r.state === 'waiting')
      .map(([ticket, r]) => ({ ticket, name: r.name, expiresAt: new Date(r.until).toISOString() }));
  }
  function askToPair(body) {
    dropOldRequests();
    const id = String(body.id || '');
    if (!/^[0-9a-f]{16}$/.test(id)) throw Object.assign(new Error('Not a valid extension name.'), { status: 400 });
    // One question per extension: a new one replaces the one before.
    for (const [ticket, r] of requests) if (r.id === id) requests.delete(ticket);
    if (requests.size >= 5) throw Object.assign(new Error('Too many browsers are waiting for an answer.'), { status: 429 });
    const ticket = crypto.randomBytes(16).toString('hex');
    requests.set(ticket, { id, name: cleanName(body.name), until: Date.now() + REQUEST_MS, state: 'waiting', key: '' });
    broadcast({ type: 'pair-request' });
    return { ticket, windows: streams.size };
  }
  function answerRequest(ticket, allow) {
    dropOldRequests();
    const r = requests.get(ticket);
    if (!r || r.state !== 'waiting') throw Object.assign(new Error('That browser is not waiting any more. Press Connect in its nottee button again.'), { status: 404 });
    r.state = allow ? 'allowed' : 'refused';
    // The connector asks every half second; it has this long to collect.
    r.until = Date.now() + 30000;
    broadcast({ type: 'pair-request' });
    return { ok: true };
  }
  function collectRequest(ticket) {
    dropOldRequests();
    const r = requests.get(ticket);
    if (!r) return { state: 'gone' };
    if (r.state === 'waiting') return { state: 'waiting' };
    requests.delete(ticket);
    if (r.state !== 'allowed') return { state: 'refused' };
    const extKey = crypto.randomBytes(32).toString('hex');
    addPaired(r.id, extKey, r.name);
    return { state: 'allowed', key: extKey };
  }

  // Which paired extension signed this request (null: none did).
  function signedBy(req, pathname, raw) {
    const entry = paired.find((p) => p.id === req.headers['x-nottee-ext']);
    const time = String(req.headers['x-nottee-time'] || '');
    if (!entry || !/^\d{13}$/.test(time) || Math.abs(Date.now() - Number(time)) > 300000) return null;
    const body = crypto.createHash('sha256').update(raw || Buffer.alloc(0)).digest('hex');
    if (!sameText(req.headers['x-nottee-sign'], sign(entry.key, `${req.method}|${pathname}|${time}|${body}`))) return null;
    const today = new Date().toISOString().slice(0, 13);
    if (!entry.lastSeen.startsWith(today)) { entry.lastSeen = new Date().toISOString(); savePaired(); }
    return entry;
  }

  // An address that lets one browser in, once, within two minutes.
  const enterCodes = new Map();
  function enterUrl() {
    const now = Date.now();
    for (const [code, until] of enterCodes) if (until < now) enterCodes.delete(code);
    const code = crypto.randomBytes(24).toString('hex');
    enterCodes.set(code, now + 120000);
    return `http://127.0.0.1:${config.port}/enter?code=${code}`;
  }
  function enter(res, url) {
    const code = url.searchParams.get('code') || '';
    const until = enterCodes.get(code);
    enterCodes.delete(code);
    const headers = { Location: '/', 'Cache-Control': 'no-store' };
    if (until && until >= Date.now()) headers['Set-Cookie'] = `${keyCookie}=${key}; Path=/; HttpOnly; SameSite=Strict; Max-Age=31536000`;
    res.writeHead(302, headers);
    res.end();
  }

  function noteClient(req) {
    const tag = String(req.headers['x-nottee-client'] || '');
    const match = tag.match(/^([a-z]{2,20})\/([0-9][0-9.]{0,15})$/i);
    if (!match) return;
    const name = match[1].toLowerCase();
    if (!clients.has(name) && clients.size >= 20) return;   // a caller cannot grow the list without end
    clients.set(name, { version: match[2], lastSeen: new Date().toISOString() });
  }

  function status() {
    return {
      ok: true,
      name: 'nottee',
      version: VERSION,
      build: BUILD ? BUILD.number : '',
      buildText: buildText(BUILD),
      meetings: store.index.size,
      live: store.list().filter((m) => m.status === 'live').length,
      extensions: Object.fromEntries(clients),
      mirrorError: store.lastMirrorError || store.lastMarkdownError || '',
      transcriptsDir: store.transcriptsDir,
      // For the window and the tray icon: how many extensions are paired,
      // and whether one that is not tried to hand over a meeting in the
      // last ten minutes (that meeting is not being recorded).
      pairedExtensions: paired.length,
      // The version that is downloaded and waits for the owner's click.
      updateReady: updates.ready(),
      updatePercent: updates.percent(),
      unpairedPush: Date.now() - pairing.refusedAt < 600000 ? new Date(pairing.refusedAt).toISOString() : '',
    };
  }

  function applySettings(patch) {
    const next = configFile.merge(config, {});
    next.drive = { ...config.drive };
    const errors = [];
    let rebuild = false;
    if (typeof patch.myName === 'string' && patch.myName.trim() !== config.myName) {
      next.myName = patch.myName.trim().slice(0, 120);
      rebuild = true;
    }
    if (typeof patch.mirrorDir === 'string') {
      const dir = patch.mirrorDir.trim();
      if (dir) {
        try {
          fs.mkdirSync(dir, { recursive: true });
          fs.accessSync(dir, fs.constants.W_OK);
          next.mirrorDir = path.resolve(dir);
        } catch (err) {
          errors.push(`Mirror folder is not writable: ${err.message}`);
        }
      } else {
        next.mirrorDir = '';
      }
      if (next.mirrorDir !== config.mirrorDir) rebuild = true;
    }
    if (patch.staleMinutes !== undefined) {
      const n = Number(patch.staleMinutes);
      if (Number.isFinite(n) && n >= 1 && n <= 240) next.staleMinutes = Math.round(n);
    }
    if (typeof patch.backupDir === 'string') {
      const dir = patch.backupDir.trim();
      if (dir && !path.isAbsolute(dir)) errors.push('Write the backup folder as a full path with its drive letter, for example E:\\Backups.');
      else next.backup = { ...(next.backup || {}), dir: dir ? path.resolve(dir) : '' };
    }
    if (MODES.includes(patch.updateMode)) next.updates = { ...(next.updates || {}), mode: patch.updateMode };
    if (patch.appearance && typeof patch.appearance === 'object') {
      // Only the choices the page knows; anything else in the file is kept.
      const look = { ...(next.appearance || {}) };
      for (const [key, values] of Object.entries(configFile.APPEARANCE)) {
        if (patch.appearance[key] === undefined) continue;
        if (values.includes(patch.appearance[key])) look[key] = patch.appearance[key];
        else errors.push(`"${String(patch.appearance[key]).slice(0, 40)}" is not a choice for ${key}.`);
      }
      const { markKey } = patch.appearance;
      if (typeof markKey === 'string') {
        if (markKey === '' || configFile.MARK_KEY.test(markKey)) look.markKey = markKey;
        else errors.push('Choose a key with Ctrl or Alt, or one of F1 to F11.');
      }
      // The sizes of the meeting page: each on its own, so that moving one
      // divider does not write the other one.
      if (patch.appearance.layout && typeof patch.appearance.layout === 'object') {
        look.layout = { ...(look.layout || {}), ...configFile.layoutOf(patch.appearance.layout, false) };
      }
      next.appearance = look;
    }
    let reopen = false;
    if (typeof patch.dataDir === 'string' && patch.dataDir.trim() && path.resolve(patch.dataDir.trim()) !== config.dataDir) {
      const dir = path.resolve(patch.dataDir.trim());
      // The recording engine works inside the data folder it was started
      // with. Moving the folder under a recording or a transcription would
      // leave it writing into the old one.
      const busy = v2.busy() || (backupJob.running ? 'A backup or a restore is running.' : '');
      if (busy) errors.push(`The data folder cannot be changed right now: ${busy} Try again when that has finished.`);
      else try {
        fs.mkdirSync(dir, { recursive: true });
        fs.accessSync(dir, fs.constants.W_OK);
        next.dataDir = dir;
        reopen = true;
      } catch (err) {
        errors.push(`Data folder is not writable: ${err.message}`);
      }
    }
    if (patch.drive && typeof patch.drive === 'object') {
      const d = patch.drive;
      if (typeof d.clientId === 'string') next.drive.clientId = d.clientId.trim();
      if (typeof d.clientSecret === 'string' && d.clientSecret.trim()) next.drive.clientSecret = d.clientSecret.trim();
      if (typeof d.folderName === 'string' && d.folderName.trim() && d.folderName.trim() !== config.drive.folderName) {
        next.drive.folderName = d.folderName.trim().slice(0, 100);
        next.drive.folderId = '';
      }
      if (d.format === 'md' || d.format === 'gdoc') next.drive.format = d.format;
      if (typeof d.autoUpload === 'boolean') next.drive.autoUpload = d.autoUpload;
      if (typeof d.enabled === 'boolean') next.drive.enabled = d.enabled;
    }
    if (errors.length) throw Object.assign(new Error(errors.join(' ')), { status: 400 });
    saveConfig(next);
    if (MODES.includes(patch.updateMode)) updates.apply();
    if (reopen) {
      store.open(next.dataDir);
      broadcast({ type: 'reloaded' });
      // The engine was started with the old folder: start it with the new one.
      v2.restartEngine().catch((err) => console.error(`[nottee] ${err.message}`));
    } else if (rebuild) {
      store.rebuildAll();
    }
  }

  // The Store edition's folder changes its name with every update: an AI app
  // starts the name Windows keeps for the app instead.
  const storeApp = configFile.STORE ? path.join(process.env.LOCALAPPDATA || '', 'Microsoft', 'WindowsApps', 'nottee.exe') : '';
  const mcpServer = storeApp ? { command: storeApp, args: ['--mcp'] }
    : { command: process.execPath, args: [path.join(configFile.ROOT, 'mcp', 'server.js')] };
  const aiApps = createAiApps({
    server: mcpServer, version: VERSION,
    folder: path.join(path.dirname(configFile.keyFilePath(config.port)), 'connect'),
  });

  function openFolder(dir) {
    const [cmd, args] = process.platform === 'win32' ? ['explorer.exe', [dir]]
      : process.platform === 'darwin' ? ['open', [dir]] : ['xdg-open', [dir]];
    const child = spawn(cmd, args, { detached: true, stdio: 'ignore' });
    child.on('error', () => {});
    child.unref();
  }

  // The text of a meeting as a file: [content, type, ending].
  function exported(meeting, kind) {
    const opts = { myName: config.myName };
    // Exports show the transcript when there is one; the raw data always holds both.
    const shown = store.effective(meeting);
    if (kind === 'txt') return [format.toText(shown, opts), 'text/plain', 'txt'];
    if (kind === 'srt') return [format.toSrt(shown, opts), 'application/x-subrip', 'srt'];
    if (kind !== 'json') return [format.toMarkdown(shown, opts), 'text/markdown', 'md'];
    // A draft of the minutes stays here until it is approved.
    // Nor does it hold what the owner made silent.
    const raw = { ...v2view.withoutSilent(meeting, config.myName || '') };
    delete raw.minutesDraft;
    return [JSON.stringify(raw, null, 2), 'application/json', 'json'];
  }

  async function api(req, res, url) {
    const parts = url.pathname.split('/').filter(Boolean).slice(1); // drop "api"
    const method = req.method;
    noteClient(req);

    if (parts[0] === 'health' && method === 'GET') {
      // Without the key: that the hub is there, not where its folders are.
      const { transcriptsDir, mirrorError, pairedExtensions, unpairedPush, updateReady, updatePercent, ...open } = status();
      // Whoever holds the key can check that this is the hub that holds it
      // too, and not another program that took the port.
      const nonce = url.searchParams.get('nonce') || '';
      if (/^[0-9a-f]{16,64}$/.test(nonce)) open.proof = crypto.createHmac('sha256', key).update(nonce).digest('hex');
      // The same towards a paired extension, with that extension's key.
      const ext = url.searchParams.get('ext') || '';
      if (/^[0-9a-f]{16}$/.test(ext)) {
        const entry = paired.find((p) => p.id === ext);
        open.paired = Boolean(entry);
        if (entry && /^[0-9a-f]{16,64}$/.test(nonce)) open.extProof = sign(entry.key, nonce);
      }
      return send(res, 200, hasKey(req) ? { ...open, transcriptsDir, mirrorError, pairedExtensions, unpairedPush, updateReady, updatePercent } : open);
    }
    // The app asks for this to open nottee in the default browser, and a
    // paired extension for its "Open transcripts" button.
    if (parts[0] === 'enter-code' && method === 'POST') {
      const { raw } = await readJson(req, 4096, true);
      if (!hasKey(req) && !signedBy(req, url.pathname, raw)) return send(res, 401, { locked: true, error: 'Not paired with nottee.' });
      return send(res, 200, { url: enterUrl() });
    }
    // Pairing. The extension's request is checked against the codes that are
    // out; everything else here is the window's and needs the key.
    if (parts[0] === 'pair' && parts.length === 1 && method === 'POST') {
      const answer = pairWith(await readJson(req, 4096));
      return answer ? send(res, 200, answer) : send(res, 403, { error: 'That pairing code is not valid any more. Get a new one in nottee, Settings, Connections.' });
    }
    if (parts[0] === 'pair' && !hasKey(req)) return send(res, 401, { locked: true, error: 'This page was not opened by nottee.' });
    if (parts[0] === 'pair' && parts[1] === 'code' && method === 'POST') return send(res, 200, pairCode());
    if (parts[0] === 'pair' && parts[1] === 'requests') {
      if (parts.length === 2 && method === 'GET') return send(res, 200, { requests: openRequests() });
      if (parts.length === 2 && method === 'POST') return send(res, 200, askToPair(await readJson(req, 4096)));
      if (parts.length === 4 && parts[3] === 'answer' && method === 'POST') return send(res, 200, answerRequest(parts[2], (await readJson(req, 4096)).allow === true));
      if (parts.length === 4 && parts[3] === 'collect' && method === 'POST') { await readJson(req, 4096); return send(res, 200, collectRequest(parts[2])); }
      if (parts.length === 3 && method === 'DELETE') { dropRequest(parts[2]); return send(res, 200, { ok: true }); }
      return send(res, 404, { error: 'Not found' });
    }
    if (parts[0] === 'pair' && parts.length === 2 && method === 'DELETE') {
      const before = paired.length;
      paired = paired.filter((p) => p.id !== parts[1]);
      if (paired.length !== before) { savePaired(); broadcast({ type: 'paired' }); }
      return send(res, 200, { ok: true, removed: before - paired.length });
    }

    if (parts[0] === 'update' && method === 'POST') {
      const input = await readJson(req, 4096);
      // The window came to the front ("soft"), or "Check now".
      if (parts[1] === 'check') { await (input.soft === true ? updates.checkIfOld() : updates.check()); return send(res, 200, { updates: updates.view() }); }
      if (parts[1] === 'download') { updates.fetchNow(); return send(res, 202, { updates: updates.view() }); }
      if (parts[1] === 'seen') { updates.forgetLast(); return send(res, 200, { ok: true }); }
      if (parts[1] === 'install') {
        const answer = await updates.install();
        send(res, 202, answer);
        // The app sees this exit code and quits; the installer waits for both.
        setTimeout(() => leaveForUpdate(), 300);
        return undefined;
      }
    }

    // Everything v2 (recording, Whisper, speakers) lives behind /api/v2.
    if (parts[0] === 'v2') return v2.api(req, res, url, parts.slice(1));

    if (parts[0] === 'events' && method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
      res.write('retry: 3000\n\n');
      streams.add(res);
      const ping = setInterval(() => res.write(': ping\n\n'), 25000);
      req.on('close', () => {
        clearInterval(ping);
        streams.delete(res);
      });
      return undefined;
    }

    if (parts[0] === 'meetings' && parts.length === 1 && method === 'GET') {
      const q = url.searchParams.get('q');
      return send(res, 200, { meetings: q ? store.search(q) : store.list() });
    }

    // The extension pushes full snapshots here; pushing twice is harmless.
    if (parts[0] === 'ingest' && parts.length === 2 && method === 'PUT') {
      const { value: body, raw } = await readJson(req, MAX_INGEST_BODY, true);
      // Only the window (the key) or a paired extension (its signature) may
      // hand over a meeting. A push from anything else is refused, and said:
      // a meeting that is not recorded must never go unnoticed.
      if (!hasKey(req) && !signedBy(req, url.pathname, raw)) {
        // An extension pushes every few seconds: the window is told once a minute.
        const tell = Date.now() - pairing.refusedAt > 60000;
        pairing.refusedAt = Date.now();
        if (tell) broadcast({ type: 'paired' });
        return send(res, 401, { pair: true, error: 'This browser extension is not paired with nottee. Click the nottee button in that browser and press Connect.' });
      }
      if (!body || !Store.validId(parts[1])) return send(res, 400, { error: 'Invalid meeting id' });
      // A meeting that was split since is not made anew (server/split.js).
      const { push, known, mark } = v2.splits.route({ ...body, id: parts[1] });
      if (!push) return send(res, 200, { ok: true, id: known, status: 'ended' });
      // New meetings: not without end, also from a paired extension.
      if (!store.index.has(push.id)) {
        const hourAgo = Date.now() - 3600000;
        ingestLimit.times = ingestLimit.times.filter((t) => t > hourAgo);
        if (ingestLimit.times.length >= ingestLimit.max) {
          return send(res, 429, { error: 'Too many new meetings in one hour. Try again later.' });
        }
        ingestLimit.times.push(Date.now());
      }
      const meeting = store.ingest(push);
      if (mark) store.mutate(meeting.id, (m) => { m.splitFrom = mark; });
      return send(res, 200, { ok: true, id: meeting.id, entryCount: meeting.entries.length, status: meeting.status });
    }

    // Several meetings in one ZIP file.
    if (parts[0] === 'meetings' && parts[1] === 'export' && parts.length === 2 && method === 'POST') {
      const input = await readJson(req, 1024 * 1024);
      const ids = Array.isArray(input.ids) ? [...new Set(input.ids)].filter((one) => Store.validId(one)) : [];
      if (!ids.length || ids.length > 1000) return send(res, 400, { error: 'Choose between 1 and 1000 meetings.' });
      const found = ids.map((one) => store.get(one)).filter(Boolean);
      if (!found.length) return send(res, 404, { error: 'Those meetings are gone.' });
      const packed = zip(found.map((m) => { const [text, , ending] = exported(m, String(input.format || 'md')); return { name: `${format.fileBaseName(m)}.${ending}`, text, at: m.startedAt }; }));
      return send(res, 200, packed, { 'Content-Type': 'application/zip', 'Content-Disposition': 'attachment; filename="nottee meetings.zip"' });
    }
    if (parts[0] === 'meetings' && parts.length >= 2) {
      const id = parts[1];
      if (!Store.validId(id)) return send(res, 400, { error: 'Invalid meeting id' });
      const meeting = store.get(id);
      if (!meeting) return send(res, 404, { error: 'Meeting not found' });

      if (parts.length === 2 && method === 'GET') {
        const names = Object.create(null); // a speaker may be called "constructor"
        for (const e of meeting.entries) names[e.speaker] = format.speakerName(meeting, e.speaker, config.myName);
        return send(res, 200, { meeting, texts: v2view.textsView(meeting), speakerNames: names, title: format.displayTitle(meeting) });
      }
      if (parts.length === 2 && method === 'PATCH') {
        const body = await readJson(req);
        const updated = store.update(id, { title: body.title, speakerAliases: body.speakerAliases, status: body.status === 'ended' ? 'ended' : undefined });
        if (updated.drive && updated.drive.fileId && drive.isConnected() && config.drive.enabled) scheduleUpload(id, 3000);
        return send(res, 200, { ok: true });
      }
      if (parts.length === 2 && method === 'DELETE') {
        store.remove(id);
        return send(res, 200, { ok: true, note: 'Moved to the trash folder inside the data folder.' });
      }
      // Minutes: the owner approves a text, or a draft is stored for them.
      if (parts[2] === 'minutes' && (parts.length === 3 || (parts.length === 4 && parts[3] === 'draft')) && method === 'PUT') {
        const input = await readJson(req, 1024 * 1024);
        if (parts[3] === 'draft') return send(res, 200, { ok: true, ...minutes.view(minutes.saveDraft(store, id, input)) });
        const updated = minutes.approve(store, id, input);
        if (updated.drive && updated.drive.fileId && drive.isConnected() && config.drive.enabled) scheduleUpload(id, 3000);
        return send(res, 200, { ok: true, ...minutes.view(updated) });
      }
      // One of the three texts: final, transcribed or captions. Without a
      // name, the first of them that the meeting has.
      if (parts[2] === 'text' && parts.length === 3 && method === 'GET') {
        const has = v2view.textsOf(meeting);
        const version = url.searchParams.get('version') || has[0] || 'final';
        if (!v2view.TEXTS.includes(version)) return send(res, 400, { error: `There is no text called "${version.slice(0, 40)}". Ask for ${v2view.TEXTS.join(', ')}.` });
        const shown = store.text(meeting, version);
        if (!shown) return send(res, 200, { version, has, lines: null, why: v2view.whyNoText(meeting, version) });
        return send(res, 200, { version, has, lines: shown.entries.map((e) => ({ seq: e.seq, speaker: format.speakerName(shown, e.speaker, config.myName), text: e.text, at: e.at, end: e.end || e.at })) });
      }
      if (parts[2] === 'export' && method === 'GET') {
        const out = exported(meeting, url.searchParams.get('format') || 'md');
        const name = `${format.fileBaseName(meeting)}.${out[2]}`;
        return send(res, 200, out[0], {
          'Content-Type': `${out[1]}; charset=utf-8`,
          'Content-Disposition': `attachment; filename="${name.replace(/[^\x20-\x7e]|["\\]/g, '_')}"; filename*=UTF-8''${encodeURIComponent(name)}`,
        });
      }
      if (parts[2] === 'drive' && method === 'POST') {
        if (!drive.isConnected()) return send(res, 400, { error: 'Connect Google Drive in Settings first.' });
        const updated = await uploadToDrive(id);
        return send(res, 200, { ok: true, drive: updated.drive });
      }
    }

    // The AI apps on this computer, and connecting one of them to the MCP server.
    if (parts[0] === 'ai-apps' && !parts[1] && method === 'GET') return send(res, 200, await aiApps.view());
    if (parts[0] === 'ai-apps' && parts[1] && !parts[2] && method === 'POST') {
      return send(res, 200, await aiApps.connect(parts[1], (await readJson(req)).agreed));
    }

    if (parts[0] === 'backup' && !parts[1] && method === 'GET') return send(res, 200, backupView());
    if (parts[0] === 'backup' && (parts[1] === 'check' || parts[1] === 'run') && method === 'POST') {
      const input = await readJson(req);
      const action = input.action === 'restore' ? 'restore' : input.action === 'backup' ? 'backup' : '';
      if (!action) throw Object.assign(new Error('Say whether to "backup" or "restore".'), { status: 400 });
      // The three checks run before every backup and every restore.
      const found = backup.inspect(backupContext(), action);
      const answer = { ok: found.ok, checks: found.checks, summary: found.summary };
      if (parts[1] === 'check') return send(res, 200, answer);
      if (!found.ok) return send(res, 409, { error: 'The checks did not pass. Nothing was changed.', ...answer });
      // The page shows the checks and what will happen, and asks, before it sends this.
      if (input.confirmed !== true) throw Object.assign(new Error('Confirm it on the Settings page first.'), { status: 400 });
      startBackupJob(action);
      return send(res, 202, { started: true, ...answer });
    }
    if (parts[0] === 'settings' && method === 'GET') {
      const root = configFile.ROOT;
      return send(res, 200, {
        settings: configFile.publicView(config),
        status: status(),
        updates: updates.view(),
        // Never the keys: who is paired, and since when.
        paired: paired.map(({ id, name, pairedAt, lastSeen }) => ({ id, name, pairedAt, lastSeen })),
        paths: {
          chromium: path.join(root, 'extension', 'chromium'),
          firefoxManifest: path.join(root, 'extension', 'firefox', 'manifest.json'),
          mcp: path.join(root, 'mcp', 'server.js'),
          node: process.execPath,
          store: storeApp,
          mcpServer,
        },
      });
    }
    if (parts[0] === 'settings' && method === 'PUT') {
      applySettings(await readJson(req));
      return send(res, 200, { ok: true, settings: configFile.publicView(config) });
    }

    if (parts[0] === 'open-folder' && method === 'POST') {
      // One of three fixed folders; nothing from the request reaches a path.
      const { what } = await readJson(req, 4096);
      if (what === 'logs') fs.mkdirSync(configFile.logDir(config.port), { recursive: true });
      openFolder(what === 'logs' ? configFile.logDir(config.port) : what === 'extension' ? path.join(configFile.ROOT, 'extension') : store.transcriptsDir);
      return send(res, 200, { ok: true });
    }

    if (parts[0] === 'drive' && parts[1] === 'connect' && method === 'POST') {
      const redirect = `http://127.0.0.1:${config.port}/oauth/callback`;
      return send(res, 200, { url: drive.startAuth(redirect) });
    }
    if (parts[0] === 'drive' && parts[1] === 'disconnect' && method === 'POST') {
      drive.disconnect();
      return send(res, 200, { ok: true });
    }

    return send(res, 404, { error: 'Not found' });
  }

  async function oauthCallback(res, url) {
    const page = (title, text) => send(res, 200,
      `<!doctype html><meta charset="utf-8"><title>nottee</title><body style="font:16px/1.5 system-ui;margin:15vh auto;max-width:32rem;padding:0 1.5rem"><h1 style="font-size:1.4rem">${title}</h1><p>${text}</p><p><a href="/#/settings/connections">Back to nottee settings</a></p></body>`,
      { 'Content-Type': 'text/html; charset=utf-8' });
    const error = url.searchParams.get('error');
    if (error) return page('Google Drive was not connected', `Google answered: ${escapeHtml(error)}.`);
    try {
      await drive.finishAuth(url.searchParams.get('state') || '', url.searchParams.get('code') || '');
      broadcast({ type: 'settings' });
      return page('Google Drive is connected', 'Finished transcripts will now be uploaded to your Drive. You can close this tab.');
    } catch (err) {
      return page('Google Drive was not connected', escapeHtml(err.message));
    }
  }

  function serveStatic(res, pathname) {
    const rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
    const file = path.normalize(path.join(PUBLIC_DIR, rel));
    if (!file.startsWith(PUBLIC_DIR + path.sep)) return send(res, 403, 'Forbidden');
    fs.readFile(file, (err, data) => {
      if (err) return send(res, 404, 'Not found');
      res.writeHead(200, {
        'Content-Type': MIME[path.extname(file)] || 'application/octet-stream',
        'Cache-Control': 'no-cache',
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'none'",
      });
      res.end(data);
      return undefined;
    });
    return undefined;
  }

  const server = http.createServer(async (req, res) => {
    let url;
    try {
      url = new URL(req.url, `http://127.0.0.1:${config.port}`);
    } catch {
      send(res, 400, { error: 'Bad URL' });
      return;
    }
    try {
      const origin = req.headers.origin;
      const fromExtension = Boolean(origin && /^(chrome|moz)-extension:\/\//.test(origin));
      if (fromExtension) {
        res.setHeader('Access-Control-Allow-Origin', origin);
        res.setHeader('Vary', 'Origin');
      }
      if (req.method === 'OPTIONS') {
        if (!fromExtension) return send(res, 403, { error: 'Cross-site requests are not allowed' });
        return send(res, 204, '', {
          'Access-Control-Allow-Methods': 'GET, PUT, POST',
          'Access-Control-Allow-Headers': 'Content-Type, X-Nottee-Client, X-Nottee-Ext, X-Nottee-Time, X-Nottee-Sign',
          'Access-Control-Max-Age': '600',
        });
      }
      const blocked = guard(req, url.pathname);
      if (url.pathname.startsWith('/api/')) {
        if (blocked) return send(res, 403, { error: blocked });
        if (!extensionMay(req.method, url.pathname) && !hasKey(req)) {
          return send(res, 401, { locked: true, error: 'This page was not opened by nottee. Open nottee from its icon next to the clock or from the Start menu.' });
        }
        return await api(req, res, url);
      }
      if (url.pathname === '/enter' && req.method === 'GET') return enter(res, url);
      if (url.pathname === '/oauth/callback' && req.method === 'GET') return await oauthCallback(res, url);
      if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, 'Method not allowed');
      return serveStatic(res, url.pathname);
    } catch (err) {
      const code = err.status && err.status >= 400 && err.status < 600 ? err.status : 500;
      if (code === 500) console.error('[nottee]', err);
      if (!res.headersSent) send(res, code, { error: err.message || 'Something went wrong' });
      return undefined;
    }
  });

  const close = () => {
    clearInterval(staleTimer);
    updates.stop();
    for (const timer of uploadTimers.values()) clearTimeout(timer);
    for (const res of streams) res.end();
    server.close();
    return v2.close();
  };
  return { server, store, drive, v2, getConfig, close, ingestLimit, key, keyFile, enterUrl, pairCode, updates, onUpdateExit };
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// The program and arguments that open the hub's own address in the default
// browser. Only that address is opened (the port, and at most a one-time
// code), and never through a command interpreter such as cmd.exe, which
// would read characters like & in an address as commands.
function browserCommand(url, platform = process.platform) {
  if (!/^http:\/\/127\.0\.0\.1:\d{1,5}(?:\/enter\?code=[0-9a-f]{1,128})?$/.test(String(url))) return null;
  return platform === 'win32' ? ['rundll32.exe', ['url.dll,FileProtocolHandler', url]]
    : platform === 'darwin' ? ['open', [url]] : ['xdg-open', [url]];
}

function openBrowser(url) {
  const command = browserCommand(url);
  if (!command) return;
  const [cmd, args] = command;
  const child = spawn(cmd, args, { detached: true, stdio: 'ignore' });
  child.on('error', () => {});
  child.unref();
}

if (require.main === module) {
  const hub = createHub();
  const { port } = hub.getConfig();
  const address = `http://127.0.0.1:${port}`;
  hub.server.on('error', (err) => {
    if (err.code === 'EADDRINUSE') {
      console.log(`nottee is already running at ${address} (port ${port} is in use).`);
      if (!process.argv.includes('--open')) process.exit(0);
      // Ask the hub that runs for an address that lets the browser in, but
      // only after it proved that it is this user's own: another program on
      // the port must not get the key.
      configFile.hubHoldsKey(address, hub.key).catch(() => false).then((ours) => {
        if (!ours) { console.log('It is not your nottee that answers there, so nothing was opened.'); process.exit(1); }
        return fetch(`${address}/api/enter-code`, { method: 'POST', headers: { 'X-Nottee-Key': hub.key, 'Content-Type': 'application/json' }, body: '{}', signal: AbortSignal.timeout(4000) });
      })
        .then((res) => res.json()).then((answer) => openBrowser(/^http:\/\/127\.0\.0\.1:\d+\/enter\?code=[0-9a-f]+$/.test(answer.url || '') ? answer.url : address), () => openBrowser(address))
        .finally(() => setTimeout(() => process.exit(0), 300));
      return;
    }
    console.error(err);
    process.exit(1);
  });
  // Ctrl+C: close a running recording properly before leaving.
  let leaving = false;
  const leave = (code = 0) => {
    if (leaving) return;
    leaving = true;
    Promise.resolve(hub.close()).catch(() => {}).finally(() => process.exit(code));
    setTimeout(() => process.exit(code), 8000).unref();
  };
  hub.onUpdateExit(leave);
  // The first start after an update: the owner's yes covered the engine too.
  if (hub.updates.takeFollowUp()) {
    setTimeout(() => hub.v2.followUpdate().catch((err) => console.error(`[nottee] The recording engine could not be updated: ${err.message}`)), 2000);
  }
  process.on('SIGINT', () => leave());
  process.on('SIGTERM', () => leave());
  // A rejected promise nobody caught would end the hub, and a recording in
  // progress with it. Say what happened and carry on.
  process.on('unhandledRejection', (reason) => {
    console.error(`[nottee] Unexpected error (the hub carries on): ${(reason && reason.stack) || reason}`);
  });
  // Started by the Windows app (--managed): the app holds our standard input
  // open. When it closes, because the app quit or died, leave the same way as
  // on Ctrl+C, so a running recording is closed properly.
  if (process.argv.includes('--managed')) {
    process.stdin.on('end', () => leave());
    process.stdin.on('error', () => leave());
    process.stdin.resume();
  }
  hub.server.listen(port, '127.0.0.1', () => {
    console.log(`nottee ${VERSION}, ${buildDetails(BUILD)}, is running.`);
    console.log(`  Web GUI:      ${address}`);
    console.log(`  Transcripts:  ${hub.store.transcriptsDir}`);
    if (!process.argv.includes('--managed')) console.log('Leave this window open while you are in meetings. Press Ctrl+C to stop.');
    if (process.argv.includes('--open')) openBrowser(hub.enterUrl());
  });
}

module.exports = { createHub, browserCommand };
