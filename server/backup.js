'use strict';
// Backup and restore, started by hand on the Settings page. Never automatic.
//
// What a backup holds, in the folder the owner chose:
//
//   <folder>/nottee-backup/
//     backup.json                    what is in here, and written by what
//     README.txt                     the same in plain words, for a person
//     settings/nottee.config.json    the settings as they were
//     data/meetings, data/transcripts, data/audio, data/people
//     removed/<time>/...             files that were in an earlier backup
//                                    and are no longer in the data folder
//
// The files under data/ are plain copies with the same names and layout as
// the live data folder. That is the main thing that keeps a backup usable by
// every version: it can be read, or copied back by hand, without nottee.
// Models are not included (they can be downloaded again) and neither is the
// trash folder.
//
// Rules this module keeps:
//   - A backup never erases anything from the backup folder: a file that is
//     gone from the data folder is moved to removed/, not deleted.
//   - A restore never erases anything either: a file it replaces is moved to
//     data/trash/restore-<time>/ first, and meetings that are only on this PC
//     stay.
//   - Before either runs, three checks: settings format, dependencies, and
//     requirements (see inspect()). A "block" stops the run.
//
// Compatibility between versions:
//   - backup.json says `format.version` (what wrote it) and
//     `format.minReader` (the oldest reader that can restore it). A reader
//     refuses only when minReader is above its own READER. A newer nottee
//     that merely adds things keeps minReader low, so older versions can
//     still restore its backups.
//   - Unknown keys in backup.json and in the settings are kept, not dropped.
//   - Settings go through config.migrate(), the same step the settings file
//     of this PC goes through.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { pipeline } = require('node:stream/promises');

const configFile = require('./config');

const FORMAT = { version: 1, minReader: 1 }; // what this version writes
const READER = 1;                            // the newest minReader this version can restore
const DATA_VERSION = 1;                      // layout of the data folder and of a meeting record
const FOLDER = 'nottee-backup';
const PARTS = ['meetings', 'transcripts', 'audio', 'people'];
const SKIP = /(\.tmp|\.nottee-tmp|\.joining\.flac)$/i;
const MARGIN_BYTES = 200 * 1024 * 1024;
const MAX_PATH = 250;

const fail = (status, message) => Object.assign(new Error(message), { status });
const slash = (p) => p.split(path.sep).join('/');
const inside = (child, parent) => {
  const rel = path.relative(path.resolve(parent), path.resolve(child));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
};
// A path from backup.json is somebody else's text. It may only name a file
// under one of the four data folders: forward slashes only (on Windows a
// backslash is a separator too), no drive or stream colon, no "." or "..".
const dataPath = (p) => typeof p === 'string' && p.length < 1000
  && /^data\/(meetings|transcripts|audio|people)\//.test(p)
  && !/[\\:\0]/.test(p)
  && p.split('/').every((part) => part !== '' && part !== '.' && part !== '..' && !/[. ]$/.test(part));
const megabytes = (bytes) => (bytes >= 1024 ** 3 ? `${(bytes / 1024 ** 3).toFixed(2)} GB` : `${Math.max(bytes ? 1 : 0, Math.round(bytes / 1024 ** 2))} MB`);
const sameTime = (a, b) => Math.abs(Number(a) - Number(b)) < 2500; // FAT keeps times to 2 seconds

function backupRoot(dir) {
  return path.join(path.resolve(dir), FOLDER);
}

// Every file of the data folder that belongs in a backup.
function listData(dataDir) {
  const out = [];
  const walk = (dir, rel) => {
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      const name = `${rel}/${entry.name}`;
      if (entry.isDirectory()) walk(full, name);
      else if (entry.isFile() && !SKIP.test(entry.name)) {
        try {
          const stat = fs.statSync(full);
          out.push({ path: name, full, size: stat.size, mtimeMs: Math.round(stat.mtimeMs) });
        } catch { /* gone in the meantime */ }
      }
    }
  };
  for (const part of PARTS) walk(path.join(dataDir, part), `data/${part}`);
  return out;
}

function readManifest(dir) {
  const file = path.join(backupRoot(dir), 'backup.json');
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw fail(400, `The backup in ${backupRoot(dir)} could not be read: ${err.message}`);
  }
  try {
    const manifest = JSON.parse(text.replace(/^\uFEFF/, ''));
    if (!manifest || manifest.what !== 'nottee backup' || !Array.isArray(manifest.files)) throw new Error('it is not a nottee backup');
    return manifest;
  } catch (err) {
    throw fail(400, `The file ${file} is damaged (${err.message}). The backup cannot be used until it is repaired or replaced.`);
  }
}

function freeBytes(dir) {
  try {
    let at = path.resolve(dir);
    while (!fs.existsSync(at) && path.dirname(at) !== at) at = path.dirname(at);
    const stat = fs.statfsSync(at);
    return Number(stat.bavail) * Number(stat.bsize);
  } catch {
    return null;
  }
}

// Whether files can be written in `dir`, without making it: a check must not
// change anything. A folder that does not exist yet is judged by the nearest
// folder above it that does.
function writable(dir) {
  try {
    let at = path.resolve(dir);
    while (!fs.existsSync(at)) {
      const up = path.dirname(at);
      if (up === at) throw new Error(`the drive of ${dir} was not found`);
      at = up;
    }
    if (!fs.statSync(at).isDirectory()) throw new Error(`${at} is a file, not a folder`);
    const probe = path.join(at, `.nottee-write-test-${process.pid}`);
    fs.writeFileSync(probe, 'x');
    fs.unlinkSync(probe);
    return '';
  } catch (err) {
    return err.message;
  }
}

function requirementsHash(root) {
  const hash = crypto.createHash('sha256');
  let found = false;
  for (const name of ['requirements.txt', 'requirements-gpu.txt']) {
    try { hash.update(fs.readFileSync(path.join(root, 'engine', name))); found = true; } catch { /* no engine folder */ }
  }
  return found ? hash.digest('hex').slice(0, 16) : '';
}

function countMeetings(files) {
  return files.filter((f) => /^data\/meetings\/[^/]+\.json$/.test(f.path)).length;
}

// The three checks and the plan of what a run would do. Nothing is changed.
//
// ctx: { config, dataDir, root, appVersion, engine: { installed, version,
//        state, models }, busy (a sentence, or ''), liveMeetings }
// Returns { ok, checks: [{ group, level, text }], plan, summary }.
// group: 'settings' | 'dependencies' | 'requirements'; level: 'ok' | 'warn' | 'block'.
function inspect(ctx, action) {
  const checks = [];
  const say = (group, level, text) => checks.push({ group, level, text });
  const dir = String((ctx.config.backup && ctx.config.backup.dir) || '').trim();
  const dataDir = path.resolve(ctx.dataDir);
  const plan = { action, dir, root: dir ? backupRoot(dir) : '', copy: [], same: 0, removed: [], replaced: 0, bytes: 0, manifest: null };
  let manifest = null;

  /* ----- requirements that everything else depends on ----- */
  if (!dir) {
    say('requirements', 'block', 'No backup folder is set. Enter one above and save it first.');
    return finish();
  }
  if (!path.isAbsolute(dir)) {
    say('requirements', 'block', `"${dir}" is not a full folder path. Write it with the drive letter, for example E:\\Backups.`);
    return finish();
  }
  if (inside(dir, dataDir) || inside(dataDir, backupRoot(dir))) {
    say('requirements', 'block', 'The backup folder is inside the data folder, or the data folder is inside the backup. Choose a folder outside of it, best on another drive.');
    return finish();
  }
  try {
    manifest = readManifest(dir);
  } catch (err) {
    say('settings', 'block', err.message);
    return finish();
  }
  plan.manifest = manifest;

  /* ----- 1. settings and format versions ----- */
  const ours = configFile.SETTINGS_VERSION;
  if (action === 'backup') {
    const mine = Number(ctx.config.settingsVersion) || 1;
    if (mine > ours) say('settings', 'warn', `The settings on this computer were written by a newer nottee (settings format ${mine}; this version writes format ${ours}). They are backed up exactly as they are.`);
    else say('settings', 'ok', `Settings are in format ${ours}, the one this version (${ctx.appVersion}) writes.`);
    if (manifest) {
      const need = Number(manifest.format && manifest.format.minReader) || 1;
      if (need > READER) say('settings', 'block', `The backup already in this folder was made by a newer nottee (${(manifest.app && manifest.app.version) || 'unknown version'}) in a format this version cannot add to. Update nottee, or choose another folder.`);
      else say('settings', 'ok', `This folder holds a backup from ${when(manifest.updatedAt || manifest.createdAt)} (nottee ${(manifest.app && manifest.app.version) || '?'}). It will be brought up to date.`);
      const other = manifest.source && manifest.source.computer && manifest.source.computer !== os.hostname();
      if (other) say('settings', 'warn', `That backup was made on another computer (${manifest.source.computer}). Backing up here continues it from this computer.`);
    } else {
      say('settings', 'ok', 'There is no backup in this folder yet. A new one is made.');
    }
  } else {
    if (!manifest) {
      say('settings', 'block', `No nottee backup was found in ${backupRoot(dir)}.`);
      return finish();
    }
    const need = Number(manifest.format && manifest.format.minReader) || 1;
    const madeBy = (manifest.app && manifest.app.version) || 'an unknown version';
    if (need > READER) {
      say('settings', 'block', `This backup was made by nottee ${madeBy} in a format this version (${ctx.appVersion}) cannot restore. Update nottee first.`);
    } else {
      say('settings', 'ok', `The backup is from ${when(manifest.updatedAt || manifest.createdAt)}, made by nottee ${madeBy}. This version can restore it.`);
    }
    const theirs = Number(manifest.settingsVersion) || 1;
    if (theirs > ours) say('settings', 'warn', `Its settings are in a newer format (${theirs}; this version knows ${ours}). Settings this version does not know are kept but not used.`);
    else if (theirs < ours) say('settings', 'ok', `Its settings are in an older format (${theirs}). They are brought to format ${ours} on the way in.`);
    else say('settings', 'ok', `Its settings are in format ${ours}, the same as this version.`);
    const data = Number(manifest.dataVersion) || 1;
    if (data > DATA_VERSION) say('settings', 'warn', `Its meetings are in a newer layout (${data}; this version knows ${DATA_VERSION}). They are restored as they are; this version may not show everything in them.`);
    if (!fs.existsSync(path.join(plan.root, 'settings', 'nottee.config.json'))) say('settings', 'warn', 'The backup holds no settings file. Only the meetings are restored; the settings stay as they are.');
  }

  /* ----- 2. dependencies ----- */
  const major = Number(process.versions.node.split('.')[0]);
  say('dependencies', major >= 20 ? 'ok' : 'block', `Node.js ${process.versions.node}${major >= 20 ? '' : ' (nottee needs 20 or newer)'}.`);
  const engine = ctx.engine || {};
  if (action === 'backup') {
    say('dependencies', 'ok', 'A backup needs nothing else: it copies files and does not use the recording engine.');
  } else if (manifest) {
    const recorded = Number(manifest.counts && manifest.counts.recorded) || 0;
    if (!engine.installed) {
      say('dependencies', recorded ? 'warn' : 'ok', recorded
        ? `The recording engine is not installed on this computer. The ${recorded} recorded meeting${recorded === 1 ? '' : 's'} can be restored, read and played, but not transcribed again or matched by voice until the engine is set up (Setup page).`
        : 'The recording engine is not installed on this computer. The backup holds no recordings, so nothing is missing.');
    } else {
      say('dependencies', 'ok', 'The recording engine is installed on this computer.');
      const theirs = manifest.engine || {};
      if (theirs.version && engine.version && theirs.version !== engine.version) say('dependencies', 'ok', `The backup was made with engine ${theirs.version}; this computer has ${engine.version}. Recordings and voiceprints do not depend on that.`);
      if (theirs.requirements && ctx.requirements && theirs.requirements !== ctx.requirements) say('dependencies', 'ok', 'The engine\'s Python packages here are a different set than where the backup was made. Recordings are plain audio files and do not depend on them.');
      if (engine.models && Object.values(engine.models).some((present) => !present)) say('dependencies', 'warn', 'Some models are missing on this computer (Setup page). Restored recordings cannot be transcribed again until they are there.');
    }
  }

  /* ----- 3. requirements ----- */
  if (ctx.busy) say('requirements', 'block', `${ctx.busy} Wait until that has finished.`);
  if (action === 'restore' && ctx.liveMeetings) say('requirements', 'block', 'A meeting is running. Restore when it has ended.');
  const target = action === 'backup' ? plan.root : dataDir;
  const problem = writable(target);
  if (problem) say('requirements', 'block', `${action === 'backup' ? 'The backup folder' : 'The data folder'} cannot be written to: ${problem}`);
  else say('requirements', 'ok', `${action === 'backup' ? 'The backup folder' : 'The data folder'} can be written to: ${target}`);
  if (action === 'backup') {
    if (ctx.root && inside(dir, ctx.root)) say('requirements', 'warn', 'The backup folder is inside the nottee program folder. Removing or updating nottee can delete it. A folder elsewhere is safer.');
    if (path.parse(path.resolve(dir)).root.toLowerCase() === path.parse(dataDir).root.toLowerCase()) say('requirements', 'warn', 'The backup is on the same drive as the data folder. If that drive fails, both are lost. Another drive is safer.');
  }

  // What would be copied.
  if (action === 'backup') {
    const known = new Map(((manifest && manifest.files) || []).filter((f) => f && dataPath(f.path)).map((f) => [f.path, f]));
    const local = listData(dataDir);
    const seen = new Set();
    for (const file of local) {
      seen.add(file.path);
      const old = known.get(file.path);
      let there = null;
      try { there = fs.statSync(path.join(plan.root, file.path)); } catch { /* not in the backup */ }
      if (old && there && old.size === file.size && there.size === file.size && sameTime(old.mtimeMs, file.mtimeMs)) { plan.same += 1; continue; }
      plan.copy.push(file);
      plan.bytes += file.size;
    }
    for (const old of known.values()) if (!seen.has(old.path)) plan.removed.push(old);
    plan.local = local;
    if (plan.removed.length) {
      const meetings = countMeetings(plan.removed);
      say('requirements', 'warn', `${plan.removed.length} file${plan.removed.length === 1 ? '' : 's'} in the backup${meetings ? ` (${meetings} meeting${meetings === 1 ? '' : 's'})` : ''} ${plan.removed.length === 1 ? 'is' : 'are'} no longer in the data folder. ${plan.removed.length === 1 ? 'It is' : 'They are'} moved to the backup's "removed" folder, not erased.`);
    }
  } else if (manifest) {
    for (const file of manifest.files) {
      if (!file || !dataPath(file.path)) continue;
      const local = path.join(dataDir, ...file.path.split('/').slice(1));
      const full = path.join(plan.root, ...file.path.split('/'));
      if (!inside(local, dataDir) || !inside(full, plan.root)) continue;
      let here = null;
      try { here = fs.statSync(local); } catch { /* not on this PC */ }
      if (here && here.size === file.size && sameTime(here.mtimeMs, file.mtimeMs)) { plan.same += 1; continue; }
      if (here) plan.replaced += 1;
      plan.copy.push({ ...file, full: path.join(plan.root, ...file.path.split('/')), local });
      plan.bytes += Number(file.size) || 0;
    }
    if (plan.replaced) say('requirements', 'warn', `${plan.replaced} file${plan.replaced === 1 ? '' : 's'} on this computer differ${plan.replaced === 1 ? 's' : ''} from the backup and will be replaced by the backup's copy. What is replaced is moved to the trash folder inside the data folder first.`);
    const missing = plan.copy.filter((f) => !fs.existsSync(f.full)).length;
    if (missing) say('requirements', 'block', `${missing} file${missing === 1 ? '' : 's'} listed in the backup ${missing === 1 ? 'is' : 'are'} missing from the backup folder. The backup is incomplete (was the drive disconnected during a backup?). Make sure the whole folder is there.`);
  }
  const longest = plan.copy.reduce((max, f) => Math.max(max, (action === 'backup' ? path.join(plan.root, f.path) : f.local).length), 0);
  if (longest > MAX_PATH) say('requirements', 'block', `Some file names would be longer than Windows allows (${longest} characters). Choose a ${action === 'backup' ? 'backup' : 'data'} folder with a shorter path.`);
  const free = freeBytes(target);
  if (free === null) say('requirements', 'warn', `The free space on the drive could not be read. ${megabytes(plan.bytes)} are needed.`);
  else if (free < plan.bytes + MARGIN_BYTES) say('requirements', 'block', `Not enough free space: ${megabytes(plan.bytes)} are needed (plus a reserve of ${megabytes(MARGIN_BYTES)}) and ${megabytes(free)} are free on that drive.`);
  else say('requirements', 'ok', `Enough free space: ${megabytes(plan.bytes)} are needed and ${megabytes(free)} are free.`);

  return finish();

  function finish() {
    const ok = !checks.some((c) => c.level === 'block');
    const total = action === 'backup' ? (plan.local || []) : ((manifest && manifest.files) || []);
    return {
      ok,
      checks,
      plan,
      summary: {
        action,
        folder: plan.root,
        copyFiles: plan.copy.length,
        copyBytes: plan.bytes,
        copySize: megabytes(plan.bytes),
        unchanged: plan.same,
        removed: plan.removed.length,
        replaced: plan.replaced,
        meetings: countMeetings(total),
        backupFrom: manifest ? (manifest.updatedAt || manifest.createdAt || '') : '',
        backupApp: manifest && manifest.app ? manifest.app.version || '' : '',
      },
    };
  }
}

function when(iso) {
  const time = Date.parse(iso);
  if (Number.isNaN(time)) return 'an unknown date';
  // One clear form, whatever the language of Windows: 2026-12-24 16:51.
  const d = new Date(time);
  const two = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}`;
}

// Copy one file, hashing it on the way. The copy takes its final name only
// when it is complete, and keeps the time of the original.
async function copyFile(from, to, mtimeMs) {
  await fs.promises.mkdir(path.dirname(to), { recursive: true });
  const tmp = `${to}.nottee-tmp`;
  const hash = crypto.createHash('sha256');
  const source = fs.createReadStream(from);
  source.on('data', (chunk) => hash.update(chunk));
  try {
    await pipeline(source, fs.createWriteStream(tmp));
    const time = new Date(mtimeMs);
    await fs.promises.utimes(tmp, time, time).catch(() => {});
    await fs.promises.rename(tmp, to);
  } catch (err) {
    await fs.promises.unlink(tmp).catch(() => {});
    throw err;
  }
  return hash.digest('hex');
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.nottee-tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 1));
  fs.renameSync(tmp, file);
}

function stamp() {
  return new Date().toISOString().replace(/[:.]/g, '-');
}

const README = [
  'This folder is a backup made by nottee: Google Meet recordings and transcripts kept on your own computer.',
  '',
  'backup.json     lists every file with its size and checksum, and says which nottee version wrote it.',
  'settings\\       nottee.config.json as it was. It can hold the connection to your Google Drive: keep this folder private.',
  'data\\meetings   one .json file per meeting: the record nottee works from.',
  'data\\transcripts the same meetings as readable Markdown (.md) files.',
  'data\\audio      the recordings, one folder per meeting (FLAC or Opus files; any audio player opens them).',
  'data\\people     the people nottee recognises by voice, with their voiceprints.',
  'removed\\        files that were in an earlier backup and had been deleted from nottee when a later backup ran.',
  '',
  'To restore: in nottee, open Settings, enter the folder that contains this "nottee-backup" folder under',
  '"Backup and restore", and press "Check and restore".',
  '',
  'By hand, without nottee: the folders under data\\ have the same layout as nottee\'s data folder.',
  'Copy them into the data folder (Settings shows where it is) while nottee is not running.',
  '',
].join('\r\n');

// Bring the backup in `dir` up to date with the data folder and the settings.
async function runBackup(ctx, onProgress = () => {}) {
  const found = inspect(ctx, 'backup');
  if (!found.ok) throw Object.assign(fail(409, 'The checks did not pass.'), { checks: found.checks });
  const { plan } = found;
  const old = plan.manifest;
  const known = new Map(((old && old.files) || []).map((f) => [f.path, f]));
  fs.mkdirSync(plan.root, { recursive: true });
  fs.writeFileSync(path.join(plan.root, 'README.txt'), README);

  const hashes = new Map();
  let done = 0;
  let bytes = 0;
  for (const file of plan.copy) {
    onProgress({ done, total: plan.copy.length, bytes, bytesTotal: plan.bytes, current: file.path });
    hashes.set(file.path, await copyFile(file.full, path.join(plan.root, ...file.path.split('/')), file.mtimeMs));
    done += 1;
    bytes += file.size;
  }

  // Files that are gone from the data folder leave the live part of the
  // backup, and are kept under removed/.
  let removedTo = '';
  if (plan.removed.length) {
    removedTo = path.join(plan.root, 'removed', stamp());
    for (const file of plan.removed) {
      if (!dataPath(file.path)) continue;
      const from = path.join(plan.root, ...file.path.split('/'));
      const to = path.join(removedTo, ...file.path.split('/'));
      if (!inside(from, plan.root) || !inside(to, removedTo)) continue;
      try {
        fs.mkdirSync(path.dirname(to), { recursive: true });
        fs.renameSync(from, to);
      } catch (err) {
        if (err.code !== 'ENOENT') console.error(`[nottee] backup: could not move ${file.path} to removed: ${err.message}`);
      }
    }
  }

  // The settings as they are, secrets included: a restore must be complete.
  writeJson(path.join(plan.root, 'settings', 'nottee.config.json'), ctx.config);

  const files = plan.local.map((file) => {
    const before = known.get(file.path);
    return { path: file.path, size: file.size, mtimeMs: file.mtimeMs, sha256: hashes.get(file.path) || (before && before.sha256) || '' };
  });
  const now = new Date().toISOString();
  const recorded = new Set(files.filter((f) => /^data\/audio\/[^/]+\/(mic|system)\.(flac|opus)$/.test(f.path)).map((f) => f.path.split('/')[2])).size;
  const manifest = {
    // Keys a newer nottee put here and this version does not know are kept.
    ...(old || {}),
    what: 'nottee backup',
    format: { ...FORMAT },
    createdAt: (old && old.createdAt) || now,
    updatedAt: now,
    app: { version: ctx.appVersion },
    settingsVersion: Number(ctx.config.settingsVersion) || configFile.SETTINGS_VERSION,
    dataVersion: DATA_VERSION,
    engine: { version: (ctx.engine && ctx.engine.version) || '', requirements: ctx.requirements || '' },
    source: { computer: os.hostname(), dataDir: path.resolve(ctx.dataDir) },
    counts: {
      meetings: countMeetings(files),
      recorded,
      people: files.filter((f) => /^data\/people\/[^/]+\.npz$/.test(f.path)).length,
      files: files.length,
      bytes: files.reduce((sum, f) => sum + f.size, 0),
    },
    runs: [...((old && Array.isArray(old.runs) && old.runs) || []), { at: now, app: ctx.appVersion, copied: plan.copy.length, unchanged: plan.same, removed: plan.removed.length }].slice(-30),
    files,
  };
  writeJson(path.join(plan.root, 'backup.json'), manifest);
  onProgress({ done, total: plan.copy.length, bytes, bytesTotal: plan.bytes, current: '' });
  return { action: 'backup', folder: plan.root, copied: plan.copy.length, copiedBytes: plan.bytes, unchanged: plan.same, removed: plan.removed.length, removedTo, meetings: manifest.counts.meetings, at: now };
}

// The settings a restore leaves on this computer: the backup's, brought to
// this version's format, with the things that belong to this computer kept.
function restoredSettings(current, fromBackup) {
  const { config: migrated, notes } = configFile.migrate(fromBackup);
  const next = configFile.merge(configFile.defaults(), migrated);
  // The Markdown copies are written again after a restore anyway.
  delete next.wasCaptionsMode;
  // Where this installation lives stays as it is.
  next.port = current.port;
  next.dataDir = current.dataDir;
  next.backup = { ...(next.backup || {}), dir: (current.backup && current.backup.dir) || '' };
  if (next.mirrorDir && !fs.existsSync(next.mirrorDir)) {
    notes.push(`The folder for copies of transcripts (${next.mirrorDir}) does not exist on this computer; that setting was left empty.`);
    next.mirrorDir = '';
  }
  return { next, notes };
}

// Copy the backup in `dir` into the data folder, and take over its settings.
// Returns what the caller has to apply: { settings, notes, ... }.
async function runRestore(ctx, onProgress = () => {}) {
  const found = inspect(ctx, 'restore');
  if (!found.ok) throw Object.assign(fail(409, 'The checks did not pass.'), { checks: found.checks });
  const { plan } = found;
  const dataDir = path.resolve(ctx.dataDir);
  const aside = path.join(dataDir, 'trash', `restore-${stamp()}`);
  let done = 0;
  let bytes = 0;
  const damaged = [];
  for (const file of plan.copy) {
    onProgress({ done, total: plan.copy.length, bytes, bytesTotal: plan.bytes, current: file.path });
    if (fs.existsSync(file.local)) {
      const keep = path.join(aside, ...file.path.split('/'));
      fs.mkdirSync(path.dirname(keep), { recursive: true });
      fs.renameSync(file.local, keep);
    }
    const hash = await copyFile(file.full, file.local, file.mtimeMs);
    if (file.sha256 && hash !== file.sha256) damaged.push(file.path);
    done += 1;
    bytes += Number(file.size) || 0;
  }
  let settings = null;
  let notes = [];
  const settingsFile = path.join(plan.root, 'settings', 'nottee.config.json');
  if (fs.existsSync(settingsFile)) {
    let stored = null;
    try { stored = JSON.parse(fs.readFileSync(settingsFile, 'utf8').replace(/^\uFEFF/, '')); } catch (err) { notes.push(`The settings in the backup could not be read (${err.message}); the settings on this computer were kept.`); }
    if (stored) {
      // What the settings were before, next to the files that were replaced.
      writeJson(path.join(aside, 'nottee.config.json'), ctx.config);
      ({ next: settings, notes } = restoredSettings(ctx.config, stored));
    }
  }
  if (damaged.length) notes.push(`${damaged.length} file${damaged.length === 1 ? '' : 's'} did not match the checksum noted in the backup (${damaged.slice(0, 3).join(', ')}${damaged.length > 3 ? ', …' : ''}). The backup may be damaged there.`);
  onProgress({ done, total: plan.copy.length, bytes, bytesTotal: plan.bytes, current: '' });
  return {
    action: 'restore', folder: plan.root, copied: plan.copy.length, copiedBytes: plan.bytes, unchanged: plan.same, replaced: plan.replaced,
    replacedTo: plan.replaced || settings ? aside : '', settings, notes, meetings: countMeetings(plan.manifest.files), at: new Date().toISOString(),
  };
}

// What the Settings page shows about the folder before anything is checked.
function describe(dir) {
  if (!dir) return { set: false };
  try {
    const manifest = readManifest(dir);
    if (!manifest) return { set: true, folder: backupRoot(dir), found: false };
    return {
      set: true, folder: backupRoot(dir), found: true,
      updatedAt: manifest.updatedAt || manifest.createdAt || '', app: (manifest.app && manifest.app.version) || '',
      meetings: (manifest.counts && manifest.counts.meetings) || 0, recorded: (manifest.counts && manifest.counts.recorded) || 0,
      size: megabytes((manifest.counts && manifest.counts.bytes) || 0), computer: (manifest.source && manifest.source.computer) || '',
    };
  } catch (err) {
    return { set: true, folder: backupRoot(dir), found: false, error: err.message };
  }
}

module.exports = { FORMAT, READER, DATA_VERSION, FOLDER, inspect, runBackup, runRestore, describe, readManifest, requirementsHash, backupRoot };
