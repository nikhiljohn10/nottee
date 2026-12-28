// Import of a sound file as a meeting: a call that nottee did not record.
//
// The window sends the file itself, so the hub never opens a path that a
// request names. The bytes go to data/imports, the engine makes the recording
// from them (importer.py), and the copy is removed. A file that cannot be read
// leaves no meeting behind.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { Transform } = require('stream');
const { pipeline } = require('stream/promises');

const MOST_BYTES = 8 * 1024 ** 3;
const SPARE_BYTES = 1024 ** 3;   // stays free on the disk
const TIMEOUT_MS = 15 * 60000;

const fail = (status, message) => Object.assign(new Error(message), { status });

function createImport({ store, mutate, call, ready, audioDir, transcribe }) {
  const folder = () => path.join(store.dataDir, 'imports');
  let running = false;
  // A copy that was left behind when nottee was ended in the middle.
  try { fs.rmSync(folder(), { recursive: true, force: true }); } catch { /* the next start */ }

  const header = (req, name, most) => {
    try { return decodeURIComponent(String(req.headers[name] || '')).replace(/[\x00-\x1f]+/g, ' ').trim().slice(0, most); } catch { throw fail(400, 'A name could not be read.'); }
  };

  async function take(req) {
    // This type makes a browser ask first when another site sends it, like JSON does.
    if (!/^application\/octet-stream$/i.test(req.headers['content-type'] || '')) throw fail(415, 'Send the file as application/octet-stream.');
    const size = Number(req.headers['content-length']);
    if (!Number.isInteger(size) || size <= 0) throw fail(400, 'The file is empty.');
    if (size > MOST_BYTES) throw fail(413, 'The file is larger than 8 GB.');
    const fileName = header(req, 'x-nottee-file', 200);
    const title = header(req, 'x-nottee-title', 200) || fileName.replace(/\.[^.]*$/, '') || 'Imported recording';
    const at = new Date(header(req, 'x-nottee-at', 40));
    if (!Number.isFinite(at.getTime()) || at.getFullYear() < 1980 || at.getTime() > Date.now() + 86400000) throw fail(400, 'Choose the day and time of the meeting.');
    if (running) throw fail(409, 'Another file is being imported. Try again when it has finished.');
    running = true;
    let dir = '';
    let made = false;
    try {
      await ready();
      fs.mkdirSync(folder(), { recursive: true });
      const { bavail, bsize } = fs.statfsSync(folder());
      if (bavail * bsize < size + SPARE_BYTES) throw fail(507, 'There is not enough room on the disk for this file.');
      const copy = path.join(folder(), crypto.randomBytes(12).toString('hex'));
      let got = 0;
      const counter = new Transform({ transform(chunk, _, done) { got += chunk.length; done(got > size ? fail(413, 'The file is larger than it said.') : null, chunk); } });
      await pipeline(req, counter, fs.createWriteStream(copy, { flags: 'wx' }));
      if (got !== size) throw fail(400, 'The file did not arrive whole.');
      const pad = (n) => String(n).padStart(2, '0');
      const id = `${at.getFullYear()}${pad(at.getMonth() + 1)}${pad(at.getDate())}-${pad(at.getHours())}${pad(at.getMinutes())}-import-${crypto.randomBytes(3).toString('hex')}`;
      dir = audioDir(id);
      const sound = await call('POST', '/import', { file: copy, dir }, TIMEOUT_MS);
      store.ingest({ id, title, startedAt: at.toISOString(), endedAt: new Date(at.getTime() + sound.durationMs).toISOString(), status: 'ended', entries: [] });
      made = true;
      mutate(id, (m) => {
        m.platform = 'import';
        m.titleEdited = true;
        m.audio = { startedAt: m.startedAt, sampleRate: 16000, mic: null, system: 'system.flac', format: 'flac', durationMs: sound.durationMs, devices: { mic: '', system: '' }, importedFrom: fileName, warnings: sound.damaged ? ['import-damaged'] : [] };
        m.v2 = { state: 'recorded', error: '' };
      });
      // It waits its turn when something else is transcribed; a failure to
      // start is noted on the meeting and tried again at the next start.
      await transcribe(id).catch((err) => mutate(id, (m) => { m.v2 = { ...m.v2, error: `Waiting to be transcribed: ${err.message}` }; }));
      return { id, durationMs: sound.durationMs };
    } finally {
      running = false;
      if (dir && !made) fs.rmSync(dir, { recursive: true, force: true });
      try { fs.rmSync(folder(), { recursive: true, force: true }); } catch { /* the next start */ }
    }
  }

  return { take, busy: () => running };
}

module.exports = { createImport };
