'use strict';
// Splitting a recording when something goes wrong: a push that arrives late,
// a crash in the middle, a journal that says nonsense. The store is the real
// one, the engine is a function; test/v2.test.js runs the same with an engine.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Store } = require('../server/store.js');
const { createSplit } = require('../server/split.js');

const ID = '20260310-1000-abc-defg-hij';
const START = Date.parse('2026-03-10T10:00:00.000Z');
const iso = (seconds) => new Date(START + seconds * 1000).toISOString();
const entry = (seq, seconds, text = `line ${seq}`) => ({ seq, speaker: 'Monique', text, at: iso(seconds), end: iso(seconds + 1) });

function setUp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nottee-split-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new Store(dir);
  const audioDir = (id) => path.join(dir, 'audio', id);
  store.write({
    id: ID, platform: 'google-meet', code: 'abc-defg-hij', title: 'Two calls', status: 'ended', createdAt: iso(0), startedAt: iso(0), updatedAt: iso(100), endedAt: iso(100),
    entries: [entry(0, 10), entry(1, 70)], speakerAliases: {}, segments: [], clusters: {},
    audio: { startedAt: iso(0), mic: 'mic.flac', system: 'system.flac', format: 'flac', durationMs: 100000, warnings: [] },
  });
  fs.mkdirSync(audioDir(ID), { recursive: true });
  fs.writeFileSync(path.join(audioDir(ID), 'system.flac'), 'the sound');
  const engine = { calls: [], fail: '' };
  const call = async (method, address, body) => {
    engine.calls.push(address);
    if (engine.fail === address) throw new Error('the engine is gone');
    if (address !== '/split') return {};
    for (const p of body.parts) { fs.mkdirSync(p.dir, { recursive: true }); fs.writeFileSync(path.join(p.dir, 'system.flac'), 'a part'); }
    return { parts: body.parts.map(() => ({ tracks: { system: 'system.flac' }, samples: {} })) };
  };
  const make = (from = store) => createSplit({ store: from, call, ready: async () => {}, audioDir, refuse: () => '', undo: { forget() {}, forgetPeople() {} }, made() {} });
  const at = (...names) => path.join(dir, ...names);
  return { dir, store, engine, make, at, splits: make() };
}
const both = { borders: [50], parts: [{ keep: true, title: 'One' }, { keep: true, title: 'Two' }] };
const push = (entries) => ({ id: ID, status: 'ended', startedAt: iso(0), endedAt: iso(100), entries });

test('many late lines are written once for each part, and none is lost', async (t) => {
  const { store, splits } = setUp(t);
  const { ids } = await splits.split(ID, both);
  let writes = 0;
  const write = store.write.bind(store);
  store.write = (m) => { writes += 1; return write(m); };
  const late = [entry(2, -5, 'before the start'), ...Array.from({ length: 1500 }, (_, i) => entry(3 + i, i % 100))];
  assert.ok(splits.route(push([entry(0, 10), entry(1, 70), ...late])).known);
  assert.equal(writes, 2);
  const [one, two] = ids.map((id) => store.get(id));
  assert.equal(one.entries.length + two.entries.length, 1503);
  assert.ok(one.entries.some((e) => e.text === 'before the start'));
  splits.route(push([entry(0, 10), entry(1, 70), ...late]));
  assert.equal(writes, 2, 'the same push again changes nothing');
});

test('late lines are kept when the recording is put back together', async (t) => {
  const { store, splits } = setUp(t);
  const { ids } = await splits.split(ID, both);
  splits.route(push([entry(2, 80, 'came late')]));
  assert.equal((await splits.joinAgain(ids[0])).id, ID);
  assert.deepEqual(store.get(ID).entries.map((e) => e.seq), [0, 1, 2]);
  assert.deepEqual([...store.index.keys()], [ID]);
});

test('what was made silent in a part stays silent when the recording is put back together', async (t) => {
  const { store, splits } = setUp(t);
  const { ids } = await splits.split(ID, both);
  store.mutate(ids[1], (m) => { m.mutes = [{ start: 10, end: 25, track: 'both', words: true }]; m.silences = [{ start: 10, end: 25, track: 'both' }]; });
  await splits.joinAgain(ids[0]);
  const whole = store.get(ID);
  assert.deepEqual(whole.mutes, [{ start: 60, end: 75, track: 'both', words: true }]);
  assert.deepEqual(whole.silences, [{ start: 60, end: 75, track: 'both' }]);
  assert.deepEqual(store.effective(whole).entries.map((e) => e.seq), [0], 'and the caption said there is left out');
});

test('a way back that fails, or is cut off, can be tried again', async (t) => {
  const { store, engine, make, at, splits } = setUp(t);
  const { ids } = await splits.split(ID, both);
  const whole = () => fs.readFileSync(at('audio', ID, 'system.flac'), 'utf8');

  engine.fail = '/voices/join';
  await assert.rejects(splits.joinAgain(ids[0]), /engine is gone/);
  engine.fail = '';
  assert.equal(splits.origin(store.get(ids[0])).there, true);

  const write = store.write.bind(store);
  store.write = () => { throw new Error('the disk is full'); };
  await assert.rejects(splits.joinAgain(ids[0]), /disk is full/);
  store.write = write;
  assert.equal(splits.origin(store.get(ids[0])).there, true);
  assert.equal(engine.calls.at(-1), '/voices/split', 'the voice samples go back to the parts');

  // The power goes: the sound was moved already, the record not written yet.
  const { trash, parts } = store.get(ids[0]).splitFrom;
  fs.mkdirSync(at('splitting', ID), { recursive: true });
  fs.writeFileSync(at('splitting', ID, 'journal.json'), JSON.stringify({ id: ID, back: true, trash, parts }));
  fs.renameSync(at('trash', trash.audio), at('audio', ID));
  const later = make(new Store(at()));
  later.recover();
  assert.equal(fs.existsSync(at('audio', ID)), false);
  await later.joinAgain(ids[1]);
  assert.equal(whole(), 'the sound');
  assert.deepEqual(fs.readdirSync(at('meetings')), [`${ID}.json`]);
  assert.equal(fs.existsSync(at('splitting', ID)), false);
});

test('a way back that was cut off after the record was written is finished', async (t) => {
  const { store, make, at, splits } = setUp(t);
  const before = store.get(ID);
  const { ids } = await splits.split(ID, both);
  const { trash, parts } = store.get(ids[0]).splitFrom;
  fs.mkdirSync(at('splitting', ID), { recursive: true });
  fs.writeFileSync(at('splitting', ID, 'journal.json'), JSON.stringify({ id: ID, back: true, trash, parts }));
  fs.renameSync(at('trash', trash.audio), at('audio', ID));
  store.write(before);
  const again = new Store(at());
  make(again).recover();
  assert.deepEqual([...again.index.keys()], [ID]);
  assert.equal(fs.readFileSync(at('audio', ID, 'system.flac'), 'utf8'), 'the sound');
});

test('a journal that says nonsense moves and removes nothing', (t) => {
  const { store, make, at } = setUp(t);
  const bad = {
    '20260310-one': '{"id":".."}', '20260310-two': 'null', '20260310-three': 'not json',
    [ID]: JSON.stringify({ id: ID, trash: { json: `${ID}.1.json`, audio: '..\\meetings' }, parts: [{ meeting: '..' }] }),
  };
  for (const [name, text] of Object.entries(bad)) { fs.mkdirSync(at('splitting', name), { recursive: true }); fs.writeFileSync(at('splitting', name, 'journal.json'), text); }
  fs.mkdirSync(at('splitting', 'x-empty'));
  make().recover();
  assert.deepEqual(fs.readdirSync(at('splitting')).sort(), Object.keys(bad).sort(), 'only the one that had not begun is removed');
  assert.equal(store.get(ID).title, 'Two calls');
  assert.equal(fs.readFileSync(at('audio', ID, 'system.flac'), 'utf8'), 'the sound');
  assert.ok(fs.existsSync(at('meetings', `${ID}.json`)));
});

test('a recording that is no longer played can be moved', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nottee-played-'));
  Object.assign(process.env, {
    NOTTEE_PORT: '4383', NOTTEE_DATA_DIR: path.join(dir, 'data'), NOTTEE_CONFIG: path.join(dir, 'config.json'), NOTTEE_CONNECTOR_QUIET: '1',
    NOTTEE_ENGINE_PYTHON: path.join(dir, 'none', 'python.exe'), NOTTEE_SETUP_CMD: path.join(dir, 'none', 'setup.cmd'),
  });
  const { createHub } = require('../server/index.js');
  const hub = createHub();
  await new Promise((done) => hub.server.listen(4383, '127.0.0.1', done));
  t.after(async () => { await hub.close(); fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); });
  const folder = path.join(dir, 'data', 'audio', ID);
  hub.store.write({
    id: ID, platform: 'google-meet', title: 'Played', status: 'ended', createdAt: iso(0), startedAt: iso(0), updatedAt: iso(9), endedAt: iso(9), entries: [], speakerAliases: {},
    audio: { startedAt: iso(0), mic: null, system: 'system.flac', format: 'flac', durationMs: 9000, warnings: [] },
  });
  fs.mkdirSync(folder, { recursive: true });
  // Larger than what the network takes in one go, so that the hub is still reading.
  fs.writeFileSync(path.join(folder, 'system.flac'), Buffer.alloc(40e6));
  for (const headers of [{}, { Range: 'bytes=1000-' }]) {
    const leave = new AbortController();
    const answer = await fetch(`http://127.0.0.1:4383/api/v2/meetings/${ID}/audio/system`, { headers: { 'X-Nottee-Key': hub.key, ...headers }, signal: leave.signal });
    assert.ok(answer.ok);
    await answer.body.getReader().read();
    leave.abort();
  }
  let moved = false;
  for (let i = 0; i < 20 && !moved; i += 1) {
    await new Promise((done) => { setTimeout(done, 100); });
    try { fs.renameSync(folder, `${folder}.moved`); moved = true; } catch (err) { if (!['EPERM', 'EBUSY', 'EACCES'].includes(err.code)) throw err; }
  }
  assert.ok(moved, 'the hub still holds the sound file after the page let go of it');
});
