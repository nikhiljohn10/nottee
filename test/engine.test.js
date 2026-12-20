'use strict';
// Runs the engine's own unit tests (Python, test/v2/engine_test.py) as part
// of `npm test`. They use fake audio devices and no models, GPU or microphone.
// Skipped when engine\.venv does not exist (run engine\setup.cmd).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const PYTHON = process.env.NOTTEE_ENGINE_PYTHON || path.join(ROOT, 'engine', '.venv', 'Scripts', 'python.exe');
const available = fs.existsSync(PYTHON) && process.platform === 'win32';

test('engine unit tests: recorder, echo removal, voiceprints, pipeline', { skip: available ? false : 'engine\\.venv is not installed' }, () => {
  const run = spawnSync(PYTHON, ['-m', 'unittest', 'test.v2.engine_test'], {
    cwd: ROOT,
    encoding: 'utf8',
    env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' },
    timeout: 240000,
  });
  const summary = run.stderr.split(/\r?\n/).filter((line) => /^(Ran |OK|FAILED|FAIL:|ERROR:)/.test(line)).join('\n');
  assert.equal(run.status, 0, `${summary}\n${run.stderr.slice(-3000)}`);
  assert.match(summary, /Ran \d+ tests/);
  assert.match(summary, /^OK/m);
});
