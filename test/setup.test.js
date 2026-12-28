'use strict';
// After an update of nottee the recording engine may need newer packages: a
// hub of its own, with a stand-in environment and a stand-in setup.cmd.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const PORT = 4389;   // its own: the test files run at the same time, and hub.test.js uses 4394 to 4396
const { version } = require('../package.json');

test('after an update the engine gets the packages the new version needs, once, and the log names those that changed', { skip: process.platform === 'win32' ? false : 'Windows only' }, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nottee-setup-'));
  const write = (name, text = '') => { const file = path.join(tmp, name); fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); return file; };
  const python = write('env/Scripts/python.exe');
  const packages = path.join(tmp, 'env', 'Lib', 'site-packages');
  // Names are written differently by pip and in the list; that is no change.
  for (const name of ['some_package-1.0.0', 'PyYAML-6.0.5', 'numpy-2.4.0']) fs.mkdirSync(path.join(packages, `${name}.dist-info`), { recursive: true });
  write('engine/requirements.txt', 'some-package==1.0.0 --hash=sha256:aa\npyyaml==6.0.5 --hash=sha256:bb\nnumpy==2.4.6 --hash=sha256:cc\n# a note == not a package\n');
  // The setup found no NVIDIA card and left their packages out: not missed.
  write('engine/requirements-gpu.txt', 'nvidia-cublas-cu12==12.9.2.10 --hash=sha256:dd\n');
  write('engine/no-nvidia');
  const setup = write('engine/setup.cmd', `@echo off\r\necho run %* >> "%~dp0runs.txt"\r\nren "${path.join(packages, 'numpy-2.4.0.dist-info')}" numpy-2.4.6.dist-info\r\nexit /b 0\r\n`);
  const runs = () => { try { return fs.readFileSync(path.join(tmp, 'engine', 'runs.txt'), 'utf8').trim().split(/\r?\n/); } catch { return []; } };
  let hub;
  const start = (...args) => {
    hub = spawn(process.execPath, [path.join(ROOT, 'server', 'index.js'), ...args], {
      env: { ...process.env, NOTTEE_PORT: String(PORT), NOTTEE_DATA_DIR: path.join(tmp, 'data'), NOTTEE_CONFIG: path.join(tmp, 'config.json'), NOTTEE_ENGINE_PYTHON: python, NOTTEE_ENGINE_PORT: '4393', NOTTEE_SETUP_CMD: setup },
      stdio: ['pipe', 'ignore', 'ignore'],
    });
  };
  const stop = () => new Promise((resolve) => { hub.once('exit', resolve); hub.kill(); });
  const engine = async () => {
    const key = fs.readFileSync(path.join(tmp, 'hub.key'), 'utf8').trim();
    const res = await fetch(`http://127.0.0.1:${PORT}/api/v2/status`, { headers: { 'X-Nottee-Key': key } });
    if (!res.ok) throw new Error(`the hub answered ${res.status}`);
    return res.json();
  };
  const until = async (look) => { for (let i = 0; i < 100; i += 1) { try { const found = await look(); if (found) return found; } catch { /* not up yet */ } await new Promise((r) => setTimeout(r, 100)); } throw new Error('waited too long'); };
  try {
    // An ordinary start: it is said, and nothing is downloaded by itself.
    start('--managed');
    assert.deepEqual((await until(engine)).engine.outdated, 1);
    await new Promise((r) => setTimeout(r, 2500));
    assert.deepEqual(runs(), []);
    await stop();

    // The first start after "Update now".
    write('updates/last.json', JSON.stringify({ version, from: '1.0.0', text: '' }));
    start('--managed');
    await until(async () => runs().length && !(await engine()).setup.running);
    assert.deepEqual((await engine()).engine.outdated, 0);
    assert.match(runs()[0], /^run auto models/);
    // Which package it was is for the log, not for the page.
    assert.match(fs.readFileSync(path.join(tmp, 'logs', 'engine-setup.log'), 'utf8'), /Packages to change: numpy 2\.4\.0 -> 2\.4\.6/);
    await stop();
    start('--managed');
    await until(engine);
    await new Promise((r) => setTimeout(r, 2500));
    assert.equal(runs().length, 1, 'not again at the next start');
  } finally {
    await stop();
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});
