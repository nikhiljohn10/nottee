'use strict';
// Settings for the nottee hub. Stored in nottee.config.json next to the project
// (never inside the data folder, so the data folder can be moved freely).

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const HOME = home();
const CONFIG_PATH = process.env.NOTTEE_CONFIG || path.join(HOME, 'nottee.config.json');

// Where the settings file and the data folder live. That is the nottee folder
// itself, unless the installer left a file "nottee.home" in it: one line with
// the folder the owner chose for their meetings. An installed copy keeps
// nothing of the owner's inside the program folder, so updating or removing
// the program cannot touch it.
function home() {
  try {
    const line = fs.readFileSync(path.join(ROOT, 'nottee.home'), 'utf8').replace(/^\uFEFF/, '').split(/\r?\n/)[0].trim();
    if (line && path.isAbsolute(line)) return path.resolve(line);
  } catch { /* no such file: not an installed copy */ }
  return ROOT;
}

function defaults() {
  return {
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
    drive: {
      enabled: false,
      autoUpload: true,
      clientId: '',
      clientSecret: '',
      folderName: 'nottee',
      folderId: '',
      format: 'md', // 'md' = Markdown file, 'gdoc' = converted to a Google Doc
      refreshToken: '',
      account: '',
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
  const config = merge(defaults(), stored);
  // Up to version 1.0 there was a switch between a captions-only mode and
  // recording. It is gone; a settings file may still carry the key.
  if (config.mode === 'captions') config.wasCaptionsMode = true;
  delete config.mode;
  if (process.env.NOTTEE_PORT) config.port = Number(process.env.NOTTEE_PORT);
  if (process.env.NOTTEE_DATA_DIR) config.dataDir = path.resolve(process.env.NOTTEE_DATA_DIR);
  return config;
}

function save(config) {
  const tmp = `${CONFIG_PATH}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(config, null, 2));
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
    engine: { ...config.engine },
    drive: {
      enabled: config.drive.enabled,
      autoUpload: config.drive.autoUpload,
      clientId: config.drive.clientId,
      hasClientSecret: Boolean(config.drive.clientSecret),
      folderName: config.drive.folderName,
      format: config.drive.format,
      connected: Boolean(config.drive.refreshToken),
      account: config.drive.account,
    },
  };
}

module.exports = { ROOT, HOME, CONFIG_PATH, defaults, load, save, merge, publicView };
