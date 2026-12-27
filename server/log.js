'use strict';
// A plain text log next to the app's own (app.log, hub.log). A file that
// passes 1 MB is kept once as ".1" and started again, as app/Log.cs does.

const fs = require('node:fs');
const path = require('node:path');

const LIMIT = 1_000_000;

function createLog(file) {
  const pad = (n, width = 2) => String(n).padStart(width, '0');
  const stamp = () => {
    const d = new Date();
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  };
  return {
    file,
    write(line) {
      try {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        let size = 0;
        try { size = fs.statSync(file).size; } catch { /* not there yet */ }
        if (size > LIMIT) fs.renameSync(file, `${file}.1`);
        fs.appendFileSync(file, `${stamp()} ${line}\r\n`);
      } catch { /* a log that cannot be written must not stop anything */ }
    },
  };
}

module.exports = { createLog };
