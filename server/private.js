'use strict';
// Closes nottee's own folder in the owner's profile (%LOCALAPPDATA%\nottee)
// to every other account of the PC. It holds the hub's key, the keys of the
// connected browsers, and logs with meeting titles.
//
// A file takes the rights of the folder it lies in, and on some PCs another
// program opened the whole profile folder to accounts of its own. So the
// folder stops taking rights from above and gets three entries: the owner,
// Windows itself (SYSTEM) and the administrators, who can read everything on
// a PC anyway. Accounts are named by their number (SID), never by name: names
// are translated in other languages of Windows.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const system = (name) => path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', name);
function run(program, args) {
  const done = spawnSync(system(program), args, { encoding: 'utf8', windowsHide: true, timeout: 60000 });
  if (done.error || done.status !== 0) throw new Error(`${program} did not work${done.error ? `: ${done.error.message}` : ` (code ${done.status})`}`);
  return done.stdout;
}

function ownSid() {
  const sid = (/S-1-[0-9-]+/.exec(run('whoami.exe', ['/user', '/fo', 'csv', '/nh'])) || [])[0];
  if (!sid) throw new Error('Windows did not say which account this is');
  return sid;
}

// The accounts, other than the three, that a rights text (SDDL) lets in.
function strangers(sddl, sid) {
  // SY SYSTEM, BA administrators, CO and OW whoever owns the file; LA is how
  // Windows writes the built-in administrator, when that is the owner.
  const fine = new Set([sid, 'SY', 'BA', 'CO', 'OW', 'S-1-5-18', 'S-1-5-32-544', ...(sid.endsWith('-500') ? ['LA'] : [])]);
  const found = new Set();
  const list = (/D:[A-Z]*((?:\([^)]*\))*)/.exec(sddl) || [])[1] || '';
  for (const [, entry] of list.matchAll(/\(([^)]*)\)/g)) {
    const [type, , , , , who] = entry.split(';');
    if (type.startsWith('A') && who && !fine.has(who)) found.add(who);
  }
  return [...found];
}

function whoElse(target, sid) {
  const out = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'nottee-acl-')), 'rights.txt');
  try {
    run('icacls.exe', [target, '/save', out]);
    return strangers(fs.readFileSync(out, 'utf16le'), sid);
  } finally {
    fs.rmSync(path.dirname(out), { recursive: true, force: true });
  }
}

// Makes `dir` private. `secrets` are files in it: one that another account
// could read until now is worth nothing any more and is removed, so that a
// new one is made. Returns the names of the removed files. Throws when
// Windows refuses.
function closeFolder(dir, secrets = []) {
  fs.mkdirSync(dir, { recursive: true });
  if (process.platform !== 'win32') { fs.chmodSync(dir, 0o700); return []; }
  const sid = ownSid();
  const exposed = secrets.filter((file) => fs.existsSync(file) && whoElse(file, sid).length);
  if (whoElse(dir, sid).length) {
    const full = (who) => `*${who}:(OI)(CI)F`;
    run('icacls.exe', [dir, '/inheritance:r', '/grant:r', full(sid), full('S-1-5-18'), full('S-1-5-32-544')]);
    // What is left was given to this folder itself, not taken from above.
    // (BU, WD and the like are Windows' short forms; icacls takes numbers.)
    const SHORT = { BU: 'S-1-5-32-545', WD: 'S-1-1-0', AU: 'S-1-5-11', BG: 'S-1-5-32-546', IU: 'S-1-5-4', AC: 'S-1-15-2-1' };
    for (const who of whoElse(dir, sid)) run('icacls.exe', [dir, '/remove:g', `*${SHORT[who] || who}`]);
    if (whoElse(dir, sid).length) throw new Error('another account can still read the folder');
  }
  for (const file of exposed) fs.rmSync(file, { force: true });
  return exposed.map((file) => path.basename(file));
}

module.exports = { closeFolder, strangers };
