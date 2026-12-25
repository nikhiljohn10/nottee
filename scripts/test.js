'use strict';
// Behind `npm test`: runs every test/*.test.js with Node's own test runner.
// The files are listed here and not with a pattern on the command line,
// because Node 20 does not expand `test/*.test.js` itself and the Windows
// shells do not either. Extra arguments go to the runner:
//   npm test -- --test-name-pattern="pairing"

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const files = fs
  .readdirSync(path.join(ROOT, 'test'))
  .filter((name) => name.endsWith('.test.js'))
  .sort()
  .map((name) => path.join('test', name));

if (!files.length) {
  console.error('No test files found in test/.');
  process.exit(1);
}

const run = spawnSync(process.execPath, ['--test', ...process.argv.slice(2), ...files], {
  cwd: ROOT,
  stdio: 'inherit',
});
process.exit(run.status === null ? 1 : run.status);
