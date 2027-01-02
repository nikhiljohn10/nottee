'use strict';
// Gives a build of nottee its own number, so that two builds of the same
// version can be told apart:  node scripts/build-number.js <folder>
//
// Writes build.json into that folder and prints the number, which is the time
// of the build in UTC: 20270102.0445. A build made by GitHub from a version tag
// is a "release", every other one a "test". server/build.js reads the file.

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');

function git(...args) {
  const done = spawnSync('git', args, { cwd: ROOT, encoding: 'utf8', windowsHide: true });
  return done.status === 0 ? done.stdout.trim() : '';
}

function make(now = new Date(), env = process.env) {
  const digits = now.toISOString().replace(/\D/g, '');
  return {
    version: JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version,
    number: `${digits.slice(0, 8)}.${digits.slice(8, 12)}`,
    kind: env.GITHUB_ACTIONS === 'true' && env.GITHUB_REF_TYPE === 'tag' ? 'release' : 'test',
    commit: git('rev-parse', '--short=7', 'HEAD'),
    changed: git('status', '--porcelain', '--untracked-files=no') !== '',
  };
}

function write(folder) {
  const build = make();
  fs.writeFileSync(path.join(folder, 'build.json'), `${JSON.stringify(build, null, 2)}\n`);
  return build;
}

if (require.main === module) {
  if (!process.argv[2]) {
    console.error('Name the folder for build.json.');
    process.exit(1);
  }
  console.log(write(process.argv[2]).number);
}

module.exports = { make, write };
