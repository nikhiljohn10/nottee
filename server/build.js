'use strict';
// Which build of nottee this is. scripts/build-number.js writes build.json when
// the app is packed; the installer puts it into app/, the package for the
// Microsoft Store at the top. nottee run from its source has none.

const fs = require('node:fs');
const path = require('node:path');

function readBuild(root, version) {
  for (const file of [path.join(root, 'app', 'build.json'), path.join(root, 'build.json')]) {
    try {
      const b = JSON.parse(fs.readFileSync(file, 'utf8'));
      // A file left by another version says nothing about this one.
      if (b.version !== version || !/^\d{8}\.\d{4}$/.test(b.number)) continue;
      return {
        number: b.number,
        kind: b.kind === 'release' ? 'release' : 'test',
        commit: /^[0-9a-f]{7,40}$/.test(b.commit) ? b.commit : '',
        changed: Boolean(b.changed),
      };
    } catch { /* not there, or not readable */ }
  }
  return null;
}

// For the window: "build 20270102.0445".
function buildText(build) {
  if (!build) return 'run from its source';
  return `${build.kind === 'test' ? 'test build' : 'build'} ${build.number}`;
}

// For the log, which also names the commit.
function buildDetails(build) {
  const from = build && build.commit ? ` (${build.commit}${build.changed ? ' with changes' : ''})` : '';
  return buildText(build) + from;
}

module.exports = { readBuild, buildText, buildDetails };
