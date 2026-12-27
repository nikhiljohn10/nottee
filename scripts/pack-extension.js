'use strict';
// Makes the two files the stores take: a zip of extension/chromium for the
// Chrome Web Store and a zip of extension/firefox for addons.mozilla.org.
// Run `npm run build:ext` first (npm run pack:ext does). No dependencies: the
// zip format is written here with Node's own zlib. File names inside the zip
// use forward slashes, which both stores require.

const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');

const ROOT = path.resolve(__dirname, '..');
const OUT = path.join(ROOT, 'extension', 'dist');

function files(dir, base = dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...files(full, base));
    else out.push({ full, name: path.relative(base, full).split(path.sep).join('/') });
  }
  return out;
}

const CRC = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return (buffer) => {
    let c = 0xffffffff;
    for (const byte of buffer) c = table[(c ^ byte) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
})();

function zip(entries) {
  // A fixed date keeps the file identical when nothing changed.
  const time = 0; const date = ((2026 - 1980) << 9) | (1 << 5) | 1;
  const parts = []; const central = [];
  let offset = 0;
  for (const entry of entries) {
    const data = entry.data || fs.readFileSync(entry.full);
    const packed = zlib.deflateRawSync(data, { level: 9 });
    const name = Buffer.from(entry.name, 'utf8');
    const head = Buffer.alloc(30);
    head.writeUInt32LE(0x04034b50, 0); head.writeUInt16LE(20, 4); head.writeUInt16LE(0x0800, 6); head.writeUInt16LE(8, 8);
    head.writeUInt16LE(time, 10); head.writeUInt16LE(date, 12); head.writeUInt32LE(CRC(data), 14);
    head.writeUInt32LE(packed.length, 18); head.writeUInt32LE(data.length, 22); head.writeUInt16LE(name.length, 26);
    const dir = Buffer.alloc(46);
    dir.writeUInt32LE(0x02014b50, 0); dir.writeUInt16LE(20, 4); dir.writeUInt16LE(20, 6); dir.writeUInt16LE(0x0800, 8); dir.writeUInt16LE(8, 10);
    dir.writeUInt16LE(time, 12); dir.writeUInt16LE(date, 14); dir.writeUInt32LE(CRC(data), 16);
    dir.writeUInt32LE(packed.length, 20); dir.writeUInt32LE(data.length, 24); dir.writeUInt16LE(name.length, 28); dir.writeUInt32LE(offset, 42);
    parts.push(head, name, packed);
    central.push(dir, name);
    offset += head.length + name.length + packed.length;
  }
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, directory, end]);
}

fs.mkdirSync(OUT, { recursive: true });
for (const target of ['chromium', 'firefox']) {
  const dir = path.join(ROOT, 'extension', target);
  const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
  const list = files(dir);
  // "key" gives the unpacked extension its fixed id (see connector/). The
  // Chrome Web Store gives its own id and takes no upload with that field.
  const forStore = { ...manifest };
  delete forStore.key;
  for (const entry of list) if (entry.name === 'manifest.json') entry.data = Buffer.from(`${JSON.stringify(forStore, null, 2)}\n`);
  if (list[0] && !list.some((f) => f.name === 'manifest.json')) throw new Error(`${target}: no manifest.json at the top`);
  const file = path.join(OUT, `nottee-${target}-${manifest.version}.zip`);
  fs.writeFileSync(file, zip(list));
  console.log(`${path.relative(ROOT, file)}  ${list.length} files, ${(fs.statSync(file).size / 1024).toFixed(0)} kB, version ${manifest.version}`);
}
