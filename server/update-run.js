'use strict';
// Runs one update, on its own, after the owner's click: waits until the hub
// and the app have ended, checks the installer once more, runs it, and starts
// nottee again whatever happened. Started by updates.js. It uses nothing from
// the program folder but itself, because the installer replaces that folder.
//
// An install for all users needs administrator rights: the installer asks
// Windows for them itself, and the owner answers. This program and the nottee
// it starts always run as the ordinary user.

const crypto = require('node:crypto');
const fs = require('node:fs');
const { spawn, spawnSync } = require('node:child_process');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (err) { return err.code === 'EPERM'; } };

async function run(job) {
  const until = Date.now() + 60000;
  while (job.wait.some(alive)) {
    if (Date.now() > until) return { text: 'nottee did not close in time, so nothing was installed.', running: true };
    await sleep(300);
  }
  // Read whole and hashed here; the folder is closed to other accounts.
  const hash = crypto.createHash('sha256').update(fs.readFileSync(job.file)).digest('hex');
  if (hash !== job.sha256) return { text: 'The downloaded file was changed, so nothing was installed.' };
  // /SILENT shows the progress and asks nothing. It installs none of the
  // other programs nottee needs.
  const done = spawnSync(job.file, ['/SILENT', '/SUPPRESSMSGBOXES', '/NORESTART', '/DEPS=none', job.everyone ? '/ALLUSERS' : '/CURRENTUSER'], { stdio: 'ignore' });
  if (done.error) return { text: `The installer could not be started: ${done.error.message}` };
  if (done.status !== 0) return { text: `The installer stopped before it was finished (code ${done.status}). If Windows asked for permission, it may have been refused.` };
  return { text: '' };
}

async function main() {
  const job = JSON.parse(process.argv[2]);
  let result;
  try { result = await run(job); } catch (err) { result = { text: err.message }; }
  try { fs.writeFileSync(job.result, JSON.stringify({ version: job.version, from: job.from, at: new Date().toISOString(), text: result.text })); } catch { /* nottee then says nothing about it */ }
  if (result.running || !fs.existsSync(job.app)) return;
  spawn(job.app, [], { detached: true, stdio: 'ignore' }).on('error', () => {}).unref();
}

if (require.main === module) main();
module.exports = { run };
