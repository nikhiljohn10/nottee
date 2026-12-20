#!/usr/bin/env node
'use strict';
// Assembles the two loadable extension folders from extension/src:
//   extension/chromium  -> Chrome, Brave, Edge ("Load unpacked")
//   extension/firefox   -> Firefox ("Load Temporary Add-on", or zip and sign)
// Only copies files; run it again after editing anything in extension/src.

const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..', 'extension');
const src = path.join(root, 'src');

for (const target of ['chromium', 'firefox']) {
  const out = path.join(root, target);
  fs.mkdirSync(out, { recursive: true });
  fs.cpSync(src, out, { recursive: true, force: true });
  fs.copyFileSync(path.join(root, `manifest.${target}.json`), path.join(out, 'manifest.json'));
  console.log(`built ${path.relative(process.cwd(), out)}`);
}
