'use strict';
// The edition from the Microsoft Store (docs/STORE.md). The package itself is
// tried by hand (scripts/build-store.js --trial); this holds what the hub and
// the manifest promise to it.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const read = (...parts) => fs.readFileSync(path.join(ROOT, ...parts), 'utf8');
const config = (env) => {
  const clean = { ...process.env };
  for (const name of ['NOTTEE_CONFIG', 'NOTTEE_USER_HOME', 'NOTTEE_STORE']) delete clean[name];
  return JSON.parse(spawnSync(process.execPath, ['-e', 'const c=require("./server/config.js");console.log(JSON.stringify({home:c.HOME,store:c.STORE,file:c.CONFIG_PATH}))'], { cwd: ROOT, env: { ...clean, ...env }, encoding: 'utf8' }).stdout);
};

test('the Store edition names the folder of the owner; anything but a full path is not used', { skip: process.platform === 'win32' ? false : 'Windows only' }, () => {
  const home = path.join(os.tmpdir(), 'nottee store home');
  assert.deepEqual(config({ NOTTEE_USER_HOME: home, NOTTEE_STORE: '1' }), { home, store: true, file: path.join(home, 'nottee.config.json') });
  const usual = config({});
  assert.equal(usual.store, false);
  for (const bad of ['nottee', '\\nottee', 'C:nottee', '..\\nottee']) assert.equal(config({ NOTTEE_USER_HOME: bad }).home, usual.home, bad);
});

test('the Store edition never asks GitHub for a version and never installs one', async () => {
  const createUpdates = require('../server/updates.js').createUpdates || require('../server/updates.js');
  const before = { fetch: globalThis.fetch, config: process.env.NOTTEE_CONFIG };
  delete process.env.NOTTEE_CONFIG;
  let asked = 0;
  globalThis.fetch = async () => { asked += 1; throw new Error('not in a test'); };
  try {
    const updates = createUpdates({ getConfig: () => ({ updates: { mode: 'install' } }), current: '1.0.0', dir: os.tmpdir(), root: ROOT, managed: true, store: true });
    updates.apply();
    await updates.check();
    const view = updates.view();
    assert.deepEqual([view.store, view.enabled, view.canInstall, view.available], [true, false, false, null]);
    await assert.rejects(async () => updates.install());
    assert.equal(asked, 0);
  } finally {
    globalThis.fetch = before.fetch;
    if (before.config !== undefined) process.env.NOTTEE_CONFIG = before.config;
  }
});

test('the package: every name in the manifest is filled in, every logo is there, and it asks for no more than it needs', () => {
  const manifest = read('app', 'store', 'AppxManifest.template.xml');
  const script = read('scripts', 'build-store.js');
  const known = [...Object.keys(JSON.parse(read('app', 'store', 'identity.json'))), 'version', 'display', 'alias'];
  for (const [, name] of manifest.matchAll(/\{\{(\w+)\}\}/g)) assert.ok(known.includes(name), name);
  // A mistyped publisher makes a package the Store refuses. Windows works out
  // the end of the family name from it, so the two check each other.
  const identity = JSON.parse(read('app', 'store', 'identity.json'));
  const bits = [...require('node:crypto').createHash('sha256').update(Buffer.from(identity.publisher, 'utf16le')).digest().subarray(0, 8)].map((b) => b.toString(2).padStart(8, '0')).join('') + '0';
  assert.equal(`${identity.name}_${bits.match(/.{5}/g).map((five) => '0123456789abcdefghjkmnpqrstvwxyz'[parseInt(five, 2)]).join('')}`, identity.familyName);
  const images = fs.readdirSync(path.join(ROOT, 'app', 'store', 'images'));
  for (const [, name] of manifest.matchAll(/images\\(\w+)\.png/g)) assert.ok(images.includes(`${name}.scale-100.png`), name);
  assert.deepEqual([...manifest.matchAll(/Capability Name="(\w+)"/g)].map((m) => m[1]), ['runFullTrust', 'microphone']);
  // The same names on both sides: the alias Claude starts, and the marker.
  assert.match(read('server', 'index.js'), /'WindowsApps', 'nottee\.exe'/);
  assert.match(script, /alias: 'nottee\.exe'/);
  assert.match(read('app', 'Store.cs'), /"nottee\.store"/);
  assert.match(script, /'nottee\.store'/);
  assert.match(read('app', 'Store.cs'), /TaskId = "nottee"/);
  assert.match(manifest, /TaskId="nottee"/);
});
