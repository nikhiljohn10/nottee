// A ZIP file from a few texts, for exporting several meetings at once. The
// texts are packed with Node's own zlib; there is nothing else in the format
// that would need a library.

const zlib = require('zlib');

const TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function crc32(data) {
  let c = 0xFFFFFFFF;
  for (const byte of data) c = TABLE[(c ^ byte) & 0xFF] ^ (c >>> 8);
  return (c ^ 0xFFFFFFFF) >>> 0;
}

// `files`: [{ name, text, at }]. Two files with one name get a number.
function zip(files) {
  const used = new Set();
  const parts = [];
  const list = [];
  let offset = 0;
  for (const file of files) {
    let name = file.name;
    const dot = name.lastIndexOf('.');
    for (let n = 2; used.has(name.toLowerCase()); n += 1) name = `${file.name.slice(0, dot)} (${n})${file.name.slice(dot)}`;
    used.add(name.toLowerCase());
    const path = Buffer.from(name, 'utf8');
    const data = Buffer.from(file.text, 'utf8');
    const packed = zlib.deflateRawSync(data);
    const d = new Date(file.at || Date.now());
    const head = Buffer.alloc(26);   // what both headers of a file have in common
    head.writeUInt16LE(20, 0);       // version needed: 2.0
    head.writeUInt16LE(0x0800, 2);   // the name is UTF-8
    head.writeUInt16LE(8, 4);        // deflate
    head.writeUInt16LE((d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1), 6);
    head.writeUInt16LE((Math.max(0, d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate(), 8);
    head.writeUInt32LE(crc32(data), 10);
    head.writeUInt32LE(packed.length, 14);
    head.writeUInt32LE(data.length, 18);
    head.writeUInt16LE(path.length, 22);
    parts.push(Buffer.from('PK\x03\x04', 'latin1'), head, path, packed);
    const tail = Buffer.alloc(14);
    tail.writeUInt32LE(offset, 10);
    list.push(Buffer.from('PK\x01\x02\x14\x00', 'latin1'), head, tail, path);
    offset += 30 + path.length + packed.length;
  }
  const directory = Buffer.concat(list);
  const end = Buffer.alloc(22);
  end.write('PK\x05\x06', 0, 'latin1');
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, directory, end]);
}

module.exports = { zip };
