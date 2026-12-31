'use strict';
// Settings for the nottee hub. Stored in nottee.config.json in the nottee home
// folder (see home() below; never inside the data folder, so the data folder can be moved freely).

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const HOME = home();
// The edition from the Microsoft Store (app/Store.cs).
const STORE = process.env.NOTTEE_STORE === '1';
const CONFIG_PATH = process.env.NOTTEE_CONFIG || path.join(HOME, 'nottee.config.json');

// Where the settings file and the data folder live. That is the nottee folder
// itself, unless the installer left a file "nottee.home" in it: one line with
// the folder the owner chose for their meetings. An installed copy keeps
// nothing of the owner's inside the program folder, so updating or removing
// the program cannot touch it.
//
// The rule, the same in every reader of that file (this one, home_dir() in
// engine/nottee_engine/common.py, engine/preflight.py and Paths.cs in the
// app): the file must be valid UTF-8 (a byte order mark is skipped); the
// first line that is not empty counts, without the spaces around it; it must
// be a full path with a drive letter (C:\...) or a network path (\\pc\...).
// Anything else is as if the file were not there.
// Before the file comes NOTTEE_USER_HOME, a full path by the same rule: the
// edition from the Microsoft Store sets it for everything it starts
// (app/Store.cs), because its program folder is read-only.
function home() {
  const given = process.env.NOTTEE_USER_HOME || '';
  if (/^([A-Za-z]:[\\/]|\\\\[^\\/?.][^\\/]*\\[^\\/])/.test(given)) return path.resolve(given);
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(fs.readFileSync(path.join(ROOT, 'nottee.home')));
    // Lines end at a line feed; only spaces, tabs and carriage returns are
    // cut from their ends; a control character anywhere makes it unusable.
    const line = text.replace(/^\uFEFF/, '').split('\n').map((one) => one.replace(/^[ \t\r]+|[ \t\r]+$/g, '')).find(Boolean) || '';
    const full = process.platform === 'win32' ? /^([A-Za-z]:[\\/]|\\\\[^\\/?.][^\\/]*\\[^\\/])/.test(line) : path.isAbsolute(line);
    if (full && !/[\u0000-\u001f]/.test(line)) return path.resolve(line);
  } catch { /* no such file, or not text: not an installed copy */ }
  return ROOT;
}

// The format of the settings file. Raise it only when a key changes its
// meaning or is renamed, and add the step to migrate(). Adding a key needs no
// new number: a missing key gets its default, and a key this version does
// not know is kept as it is, so a file written by a newer nottee loses
// nothing when an older one saves it.
//   1  versions 1.0 to 1.2.1 (no settingsVersion in the file; 1.0 and 1.1
//      also held `mode`, the switch to a captions-only mode that is gone)
//   2  version 1.3.0: settingsVersion, backup
//   3  version 1.9.0: updates.mode in the place of updates.check
const SETTINGS_VERSION = 3;

// Bring settings read from a file (this PC's, or a backup's) to the current
// format. Returns a new object; `from` is the format they were in.
function migrate(stored) {
  const config = stored && typeof stored === 'object' && !Array.isArray(stored) ? JSON.parse(JSON.stringify(stored)) : {};
  const from = Number.isInteger(config.settingsVersion) && config.settingsVersion > 0 ? config.settingsVersion : 1;
  const notes = [];
  if (from < 2) {
    // Up to version 1.1 there was a switch between a captions-only mode and
    // recording. It is gone; the Markdown copies written in that mode are
    // made again once (see index.js).
    if (config.mode === 'captions') config.wasCaptionsMode = true;
    if ('mode' in config) { delete config.mode; notes.push('The switch to a captions-only mode no longer exists.'); }
  }
  if (from < 3 && config.updates && typeof config.updates === 'object') {
    // "Tell me when a newer nottee is out" was off unless ticked, and saved as
    // off with every other setting, so its "off" says nothing about a wish.
    delete config.updates.check;
  }
  // Settings from a newer nottee keep their number, so going back to that
  // version finds them as it left them.
  config.settingsVersion = Math.max(from, SETTINGS_VERSION);
  return { config, from, newer: from > SETTINGS_VERSION, notes };
}

function defaults() {
  return {
    settingsVersion: SETTINGS_VERSION,
    port: 4317,
    dataDir: path.join(HOME, 'data'),
    // Optional second folder that receives a copy of every finished transcript
    // (.md). Point it at a Google Drive for desktop / OneDrive / Dropbox folder
    // to get cloud sync without any API setup.
    mirrorDir: '',
    // Replaces the "You" label Google Meet uses for your own captions.
    myName: '',
    // Minutes without updates before a "live" meeting is closed automatically.
    staleMinutes: 10,
    engine: {
      port: 4318,
      language: 'auto', // or a Whisper language code such as 'en' or 'ml'
      task: 'translate', // 'translate' = everything in English, 'transcribe' = as spoken
      keepOriginal: false, // with 'translate': also keep the text as spoken
      // Hear the parts without words again (second.py): true, false, or null for
      // "on when there is an NVIDIA graphics card" (without one it takes long).
      secondPass: null,
      model: 'medium',
      computeType: 'int8',
      // Names and words Whisper should know how to spell, separated by commas.
      hints: '',
      // Also give Whisper the names in People and in Meet's captions.
      nameHints: true,
      micDevice: '', // empty = the Windows default device
      systemDevice: '',
      // What happens to audio once a meeting is labelled:
      // 'compress' | 'lossless' | '30d' | '7d'
      retention: 'compress',
    },
    // Backup and restore are started by hand on the Settings page; `dir` is
    // the folder the owner chose for the backup.
    backup: {
      dir: '',
    },
    // Newer versions: 'install' (download, and offer to install), 'tell'
    // (only say so) or 'off' (GitHub is not asked). See updates.js.
    updates: {
      mode: 'install',
    },
    // How the window looks. `theme`: 'system' (as Windows), 'light' or 'dark'.
    // `textSize`: 'small', 'normal', 'large' or 'larger'. `motion`: 'system'
    // (as Windows) or 'less'. See server/public/appearance.js.
    appearance: {
      theme: 'system',
      textSize: 'normal',
      motion: 'system',
      colors: 'usual',
      recording: 'mini',
      markKey: '',
    },
    drive: {
      enabled: false,
      autoUpload: true,
      clientId: '',
      clientSecret: '',
      folderName: 'nottee',
      folderId: '',
      format: 'md', // 'md' = Markdown file, 'gdoc' = converted to a Google Doc
      refreshToken: '',
    },
  };
}

function merge(base, extra) {
  const out = { ...base };
  for (const [key, value] of Object.entries(extra || {})) {
    if (value && typeof value === 'object' && !Array.isArray(value) && typeof base[key] === 'object') {
      out[key] = merge(base[key], value);
    } else if (value !== undefined) {
      out[key] = value;
    }
  }
  return out;
}

function load() {
  let stored = {};
  try {
    stored = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
  } catch (err) {
    if (err.code !== 'ENOENT') {
      console.error(`[nottee] Could not read ${CONFIG_PATH}: ${err.message}. Using defaults.`);
    }
  }
  const config = merge(defaults(), migrate(stored).config);
  overridden.clear();
  if (process.env.NOTTEE_PORT) {
    overridden.set('port', { stored: config.port, forced: Number(process.env.NOTTEE_PORT) });
    config.port = Number(process.env.NOTTEE_PORT);
  }
  if (process.env.NOTTEE_DATA_DIR) {
    overridden.set('dataDir', { stored: config.dataDir, forced: path.resolve(process.env.NOTTEE_DATA_DIR) });
    config.dataDir = path.resolve(process.env.NOTTEE_DATA_DIR);
  }
  return config;
}

// A port or data folder forced by an environment variable holds for this run
// only. It is never written into the settings file: a hub started once with
// a test folder must not leave that folder behind as the owner's setting.
const overridden = new Map();

function save(config) {
  const tmp = `${CONFIG_PATH}.tmp`;
  const out = { ...config };
  for (const [key, value] of overridden) if (out[key] === value.forced) out[key] = value.stored;
  fs.writeFileSync(tmp, JSON.stringify(out, null, 2));
  fs.renameSync(tmp, CONFIG_PATH);
}

// What the web GUI is allowed to see: everything except secrets.
function publicView(config) {
  return {
    port: config.port,
    dataDir: config.dataDir,
    mirrorDir: config.mirrorDir,
    myName: config.myName,
    staleMinutes: config.staleMinutes,
    settingsVersion: config.settingsVersion,
    backup: { dir: (config.backup && config.backup.dir) || '' },
    updates: { mode: (config.updates && config.updates.mode) || 'install' },
    appearance: appearanceOf(config),
    engine: { ...config.engine },
    drive: {
      enabled: config.drive.enabled,
      autoUpload: config.drive.autoUpload,
      clientId: config.drive.clientId,
      hasClientSecret: Boolean(config.drive.clientSecret),
      folderName: config.drive.folderName,
      format: config.drive.format,
      connected: Boolean(config.drive.refreshToken),
    },
  };
}

// The choices of how the window looks, each one of the values the page knows;
// the first of each list is the default. A value this version does not know
// (written by a newer one, or by hand) reads as the default and stays in the
// file.
const APPEARANCE = {
  theme: ['system', 'light', 'dark'],
  textSize: ['normal', 'small', 'large', 'larger'],
  motion: ['system', 'less'],
  colors: ['usual', 'safe'],
  // What the app's window does while a recording runs: a small strip, or nothing.
  recording: ['mini', 'whole'],
};

// The key that marks a moment, in every program: Ctrl or Alt with a letter,
// a number or F1 to F11, or one of F1 to F11 alone. Empty: none.
const MARK_KEY = /^(?=Ctrl\+|Alt\+|F\d)(Ctrl\+)?(Alt\+)?(Shift\+)?([A-Z0-9]|F([1-9]|1[01]))$/;

// The sizes of the meeting page, in pixels: how wide the text panel is and
// how high the two tracks of the waveform are together. 0 means "not chosen":
// the page takes its own size. `textFolded` folds the text panel away.
const LAYOUT = { textWidth: [280, 1600], waveHeight: [70, 900] };

// Sizes that are usable, from what the settings file or the page says. With
// `all`, whatever is missing or wrong is there as "not chosen".
function layoutOf(stored, all = true) {
  const from = stored && typeof stored === 'object' ? stored : {};
  const out = {};
  for (const [key, [low, high]] of Object.entries(LAYOUT)) {
    const value = from[key];
    if (typeof value === 'number' && Number.isFinite(value)) out[key] = value <= 0 ? 0 : Math.round(Math.min(high, Math.max(low, value)));
    else if (all) out[key] = 0;
  }
  if (typeof from.textFolded === 'boolean') out.textFolded = from.textFolded;
  else if (all) out.textFolded = false;
  return out;
}

function appearanceOf(config) {
  const stored = (config && config.appearance) || {};
  const out = {};
  for (const [key, values] of Object.entries(APPEARANCE)) out[key] = values.includes(stored[key]) ? stored[key] : values[0];
  out.markKey = MARK_KEY.test(stored.markKey || '') ? stored.markKey : '';
  out.layout = layoutOf(stored.layout);
  return out;
}

// The file with the hub's key (see "the hub's key" in index.js). The MCP
// server reads it too, to hand a draft of the minutes to the running hub.
function keyFilePath(port) {
  return process.env.NOTTEE_KEY_FILE
    || (process.env.NOTTEE_CONFIG ? path.join(path.dirname(path.resolve(process.env.NOTTEE_CONFIG)), 'hub.key')
      : process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'nottee', `hub-${port}.key`)
        : path.join(os.homedir(), '.nottee', `hub-${port}.key`));
}

// Where the app keeps app.log and hub.log, and the hub engine-setup.log.
function logDir(port) {
  return path.join(process.env.NOTTEE_APP_STATE_DIR || path.dirname(keyFilePath(port)), 'logs');
}

// Whether the program that answers at this address is a hub with the same
// key: it signs a number made up here. Ask this before giving the key to
// anything on the port. Throws when nothing answers.
async function hubHoldsKey(address, key) {
  const nonce = crypto.randomBytes(16).toString('hex');
  const res = await fetch(`${address}/api/health?nonce=${nonce}`, { signal: AbortSignal.timeout(5000) });
  const health = await res.json().catch(() => null);
  return Boolean(health) && health.proof === crypto.createHmac('sha256', key).update(nonce).digest('hex');
}

module.exports = { hubHoldsKey, keyFilePath, logDir, ROOT, HOME, STORE, CONFIG_PATH, SETTINGS_VERSION, APPEARANCE, MARK_KEY, appearanceOf, layoutOf, defaults, load, save, merge, migrate, publicView };
