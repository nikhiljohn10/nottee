'use strict';
// Used by the release workflow (.github/workflows/release.yml):
//   node scripts/release-notes.js v1.5.2
// Stops with an error unless the tag, package.json, app/nottee.csproj and
// CHANGELOG.md all name the same version. Prints that version's part of the
// changelog, which becomes the text of the release.

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const read = (file) => fs.readFileSync(path.join(ROOT, file), 'utf8');

function notes(tag) {
  const match = /^v(\d+\.\d+\.\d+)$/.exec(tag || '');
  if (!match) throw new Error(`"${tag}" is not a version tag. Expected one like v1.5.2.`);
  const version = match[1];

  const inPackage = JSON.parse(read('package.json')).version;
  if (inPackage !== version) throw new Error(`The tag says ${version}, package.json says ${inPackage}.`);
  const inApp = (/<Version>([^<]+)<\/Version>/.exec(read('app/nottee.csproj')) || [])[1];
  if (inApp !== version) throw new Error(`The tag says ${version}, app/nottee.csproj says ${inApp}.`);

  const lines = read('CHANGELOG.md').split(/\r?\n/);
  const start = lines.findIndex((line) => line.startsWith(`## ${version} `) || line === `## ${version}`);
  if (start < 0) throw new Error(`CHANGELOG.md has no section for ${version}.`);
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((line) => line.startsWith('## '));
  const body = (end < 0 ? rest : rest.slice(0, end)).join('\n').trim();
  if (!body) throw new Error(`The section for ${version} in CHANGELOG.md is empty.`);

  return `${body}\n\n` +
    'The installer is not code-signed, so Windows shows a warning for it. ' +
    '`SHA256SUMS.txt` holds the checksum of every file here.\n';
}

if (require.main === module) {
  try {
    process.stdout.write(notes(process.argv[2]));
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }
}

module.exports = { notes };
