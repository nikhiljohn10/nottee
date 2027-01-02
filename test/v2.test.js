'use strict';
// v2 tests: the hub together with the real Python engine process, recording
// from fake audio devices (WAV files played as devices, 20 times faster than
// real time) and with small stand-ins for Whisper and the speaker models.
// No GPU, no microphone and no model files are needed.
//
// What is real here: the engine process and its HTTP API, the recorder, the
// FLAC files, echo removal, the voiceprint library, and everything in the hub.
// What is a stand-in: the words (Whisper) and the voice fingerprints.
// The real models are covered by: npm run test:v2-real
//
// Skipped when engine\.venv does not exist (run engine\setup.cmd).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const PYTHON = process.env.NOTTEE_ENGINE_PYTHON || path.join(ROOT, 'engine', '.venv', 'Scripts', 'python.exe');
const available = fs.existsSync(PYTHON) && process.platform === 'win32';
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nottee-v2-'));
const PORT = 4397;
const BASE = `http://127.0.0.1:${PORT}`;
const fake = path.join(tmp, 'fake');

process.env.NOTTEE_PORT = String(PORT);
process.env.NOTTEE_DATA_DIR = path.join(tmp, 'data');
process.env.NOTTEE_CONFIG = path.join(tmp, 'config.json');
process.env.NOTTEE_ENGINE_PORT = '4398';
process.env.NOTTEE_ENGINE_STUB = '1';
process.env.NOTTEE_FAKE_AUDIO = fake;
process.env.NOTTEE_FAKE_SPEED = '20';
process.env.NOTTEE_V2_SETTLE_MS = '150';
process.env.NOTTEE_V2_POLL_MS = '100';
process.env.NOTTEE_V2_RECOVER_MS = '300';
process.env.NOTTEE_JOB_STALL_S = '6'; // a transcription without progress for 6 s counts as stuck

const CUT_OFF = '20260301-1000-manual-aaaa';
const ABANDONED = '20260301-0900-manual-bbbb';
const HALF_SPLIT = '20260301-0800-half-cccc';
let hub;
let fixture;

async function call(method, pathname, body, headers = {}) {
  const res = await fetch(`${BASE}${pathname}`, {
    method,
    headers: { 'X-Nottee-Key': hub.key, ...(body === undefined ? headers : { 'Content-Type': 'application/json', ...headers }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const buffer = Buffer.from(await res.arrayBuffer());
  let json = null;
  try { json = JSON.parse(buffer.toString('utf8')); } catch { /* not JSON */ }
  return { status: res.status, json, buffer, headers: res.headers };
}

async function waitFor(check, what, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 80));
  }
}

const view = async (id) => (await call('GET', `/api/v2/meetings/${id}`)).json;
const stored = (id) => JSON.parse(fs.readFileSync(path.join(tmp, 'data', 'meetings', `${id}.json`), 'utf8'));

// A meeting as the extension reports it: live first, then ended, with the
// captions Meet showed. Caption times are placed as if the fake recording had
// run in real time.
async function runMeeting(id, { captions = true, seconds = 60, during = null } = {}) {
  const startedAt = new Date().toISOString();
  await call('PUT', `/api/ingest/${id}`, { code: 'abc-defg-hij', title: `Meeting ${id.slice(-4)}`, startedAt, status: 'live', entries: [] });
  await waitFor(async () => {
    const s = (await call('GET', '/api/v2/status')).json;
    return s.recording && s.recording.meetingId === id && s.recording.status && s.recording.status.elapsedS >= seconds;
  }, `the recording of ${id} to reach ${seconds} s`);
  if (during) await during();
  if (captions) {
    // While the meeting runs, Meet's captions are the live view.
    await call('PUT', `/api/ingest/${id}`, { startedAt, status: 'live', entries: [{ seq: 900, speaker: 'You', text: 'live caption', at: new Date().toISOString() }] });
    const live = await view(id);
    assert.equal(live.v2.state, 'recording');
    assert.deepEqual(live.captions.map((c) => c.text), ['live caption']);
    assert.equal(live.lines.length, 0);
  }
  const audioStart = Date.parse(stored(id).audio.startedAt);
  const names = { 'remote-a': 'Alice Example', 'remote-b': 'Bob Example', owner: 'You' };
  const entries = !captions ? [] : fixture.lines.map((line, i) => ({
    seq: i, speaker: names[line.who], text: `caption ${i}`,
    at: new Date(audioStart + line.start * 1000 + 800).toISOString(),
    end: new Date(audioStart + line.end * 1000 + 800).toISOString(),
  }));
  await call('PUT', `/api/ingest/${id}`, { code: 'abc-defg-hij', startedAt, status: 'ended', entries });
  return waitFor(async () => {
    const v = await view(id);
    if (v.v2 && v.v2.state === 'error') throw new Error(`transcription failed: ${v.v2.error}`);
    return v.v2 && v.v2.state === 'done' ? v : null;
  }, `the transcript of ${id}`);
}

test.before(async () => {
  if (!available) return;
  const speech = path.join(tmp, 'speech');
  const made = spawnSync('powershell', ['-NoProfile', '-Command', fs.readFileSync(path.join(__dirname, 'v2', 'make-speech.ps1'), 'utf8')], {
    encoding: 'utf8',
    env: { ...process.env, NOTTEE_SPEECH_OUT: speech },
  });
  assert.ok(fs.existsSync(path.join(speech, 'lines.json')), `no speech was made: ${made.stdout} ${made.stderr}`);
  assert.equal(made.status, 0, made.stderr);
  const built = spawnSync(PYTHON, [path.join(__dirname, 'v2', 'make_meeting.py'), speech, fake], { encoding: 'utf8' });
  assert.equal(built.status, 0, built.stderr);
  fixture = JSON.parse(fs.readFileSync(path.join(fake, 'meeting.json'), 'utf8'));
  // Two recordings a hub left behind when it died: one just now, one long ago.
  fs.mkdirSync(path.join(tmp, 'data', 'meetings'), { recursive: true });
  for (const [id, minutes] of [[CUT_OFF, 0], [ABANDONED, 60]]) {
    const at = new Date(Date.now() - minutes * 60000);
    const dir = path.join(tmp, 'data', 'audio', id);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'recording.json'), '{}');
    fs.utimesSync(path.join(dir, 'recording.json'), at, at);
    fs.writeFileSync(path.join(tmp, 'data', 'meetings', `${id}.json`), JSON.stringify({ id, title: 'Cut off', platform: 'manual', status: 'live', createdAt: at, startedAt: at, updatedAt: at, entries: [], speakerAliases: {}, audio: { startedAt: at, sampleRate: 16000 }, v2: { state: 'recording' } }));
  }
  // A split that was cut off after the sound had gone to the trash folder and
  // one of the two parts had been written.
  const dataDir = path.join(tmp, 'data');
  const half = { id: HALF_SPLIT, title: 'Half split', status: 'ended', startedAt: '2026-03-01T08:00:00.000Z', endedAt: '2026-03-01T08:10:00.000Z', entries: [], v2: { state: 'error', error: 'none' }, audio: { startedAt: '2026-03-01T08:00:00.000Z', system: 'system.flac', durationMs: 600000 } };
  const part = '20260301-0800-half-part01';
  const journal = { id: HALF_SPLIT, trash: { json: `${HALF_SPLIT}.1.json`, audio: `${HALF_SPLIT}.1.audio` }, parts: [{ meeting: part, start: 0, end: 300 }, { meeting: '20260301-0805-half-part02', start: 300, end: 600 }] };
  for (const dir of [`splitting/${HALF_SPLIT}/20260301-0805-half-part02`, `audio/${part}`, `trash/${HALF_SPLIT}.1.audio`]) fs.mkdirSync(path.join(dataDir, dir), { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'trash', `${HALF_SPLIT}.1.audio`, 'system.flac'), 'the sound');
  fs.writeFileSync(path.join(dataDir, 'splitting', HALF_SPLIT, 'journal.json'), JSON.stringify(journal));
  fs.writeFileSync(path.join(dataDir, 'meetings', `${HALF_SPLIT}.json`), JSON.stringify(half));
  fs.writeFileSync(path.join(dataDir, 'meetings', `${part}.json`), JSON.stringify({ ...half, id: part, title: 'Part 1' }));
  const { createHub } = require('../server/index.js');
  hub = createHub();
  await new Promise((resolve) => hub.server.listen(PORT, '127.0.0.1', resolve));
});

test.after(async () => {
  if (hub) await hub.close();
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

const v2test = (name, fn) => test(name, { skip: available ? false : 'engine\\.venv is not installed' }, fn);

v2test('the hub starts the engine by itself, and only the hub can talk to it', async () => {
  assert.equal((await call('PUT', '/api/v2/mode', { mode: 'captions' })).status, 404, 'the captions-only mode is gone');
  const status = await waitFor(async () => {
    const s = (await call('GET', '/api/v2/status')).json;
    return s.engine.state === 'ready' ? s : null;
  }, 'the engine');
  assert.equal(status.engine.standIn, true);
  const direct = await fetch('http://127.0.0.1:4398/health');
  assert.equal(direct.status, 403, 'no token, no answer');
  const wrong = await fetch('http://127.0.0.1:4398/health', { headers: { 'X-Nottee-Token': 'x'.repeat(48) } });
  assert.equal(wrong.status, 403);
  const devices = (await call('GET', '/api/v2/devices')).json;
  assert.equal(devices.mic.length, 1);
  assert.equal(devices.system.length, 1);
});

v2test('a recording started by hand goes on after the hub died, and an abandoned one is closed', async () => {
  await waitFor(async () => { const s = (await call('GET', '/api/v2/status')).json; return s.recording && s.recording.meetingId === CUT_OFF && s.recording.status; }, 'the recording to go on');
  await waitFor(async () => stored(ABANDONED).status === 'ended', 'the abandoned one to be closed');
  assert.equal((await call('POST', '/api/v2/record/stop', {})).status, 200);
  await waitFor(async () => { const v = await view(CUT_OFF); return ['done', 'recorded', 'not-recorded'].includes(v.v2.state) && !(await call('GET', '/api/v2/status')).json.recording; }, 'it to be stopped');
});

let first;

v2test('a meeting is recorded on two tracks and transcribed when it ends', async () => {
  const id = '20260302-1000-abc-defg-hij-m001';
  first = await runMeeting(id);
  const meeting = stored(id);
  assert.equal(meeting.audio.mic, 'mic.flac');
  assert.equal(meeting.audio.system, 'system.flac');
  assert.ok(meeting.audio.durationMs >= 59000, `duration ${meeting.audio.durationMs}`);
  assert.deepEqual(meeting.audio.warnings, []);
  for (const track of ['mic', 'system']) assert.ok(fs.statSync(path.join(tmp, 'data', 'audio', id, `${track}.flac`)).size > 20000);
  assert.equal(meeting.entries.length, fixture.lines.length + 1, 'captions are still stored');
  assert.deepEqual(first.captions, [], 'the transcript has replaced the live view');
  assert.equal(meeting.transcriptSource, 'whisper');

  // Loudspeaker echo: the remote people are in the microphone track too, but
  // only the owner's two sentences may come out of it.
  assert.equal(meeting.echo.echo, true);
  assert.ok(Math.abs(meeting.echo.delayMs - fixture.echoDelayMs) <= 30, `echo delay ${meeting.echo.delayMs} ms`);
  const mine = first.lines.filter((l) => l.track === 'mic');
  const owner = fixture.lines.filter((l) => l.who === 'owner');
  assert.ok(mine.length >= owner.length && mine.length <= owner.length + 2, `${mine.length} lines on the microphone track`);
  for (const line of mine) {
    assert.ok(owner.some((o) => line.start < o.end + 0.5 && line.end > o.start - 0.5), `microphone line at ${line.start} s is not the owner`);
    assert.equal(line.speaker, 'Me');
    assert.equal(line.labelSource, 'self');
  }
  const theirs = first.lines.filter((l) => l.track === 'system');
  assert.ok(theirs.length >= 6);
  assert.ok(first.clusters.length >= 1);
  assert.match(theirs[0].speaker, /^Speaker \d+$/);
});

v2test('a moment marked during the recording becomes a highlight, and the live levels are handed out', async () => {
  assert.equal((await call('POST', '/api/v2/record/mark', {})).status, 409, 'nothing is being recorded');
  const id = '20260302-1030-abc-defg-hij-mark';
  let marked;
  await runMeeting(id, { captions: false, during: async () => {
    marked = (await call('POST', '/api/v2/record/mark', {})).json;
    const { recording, window } = (await call('GET', '/api/v2/status')).json;
    assert.equal(recording.marks, 1);
    assert.deepEqual(window, { recording: 'mini', markKey: '' });
    const { mic, system } = recording.status.tracks;
    for (const track of [mic, system]) {
      assert.equal(track.recent.length, 100, 'the newest 4 seconds');
      assert.ok(track.peaks >= 59 * 25, `${track.peaks} levels`);
      assert.ok(track.recent.every((v) => Number.isInteger(v) && v >= 0 && v <= 255));
    }
  } });
  const meeting = stored(id);
  assert.equal(meeting.moments.length, 1);
  assert.ok(Math.abs(meeting.moments[0].t - marked.t) < 0.01 && marked.t >= 60);
  assert.equal(meeting.highlights.length, 1);
  const [mark] = meeting.highlights;
  assert.equal(mark.kind, 'star');
  assert.equal(mark.note, 'Marked during the meeting');
  // The nearest line, or with none within 15 seconds the moment itself.
  const near = meeting.segments.map((s) => Math.max(s.start - (marked.t - 1), marked.t - 1 - s.end, 0));
  if (Math.min(...near) < 15) assert.ok(meeting.segments.some((s, i) => s.start === mark.start && s.end === mark.end && near[i] === Math.min(...near)));
  else assert.equal(mark.start, marked.t - 1);
});

v2test('the waveform and the audio can be fetched, with byte ranges', async () => {
  const peaks = (await call('GET', `/api/v2/meetings/${first.id}/peaks`)).json;
  assert.equal(peaks.perSecond, 25);
  assert.ok(peaks.mic.length > 1400 && peaks.system.length === peaks.mic.length);
  assert.ok(Math.max(...peaks.system) > 40);
  const whole = await call('GET', `/api/v2/meetings/${first.id}/audio/system`);
  assert.equal(whole.status, 200);
  assert.equal(whole.headers.get('content-type'), 'audio/flac');
  assert.equal(whole.buffer.subarray(0, 4).toString('latin1'), 'fLaC');
  const part = await call('GET', `/api/v2/meetings/${first.id}/audio/system`, undefined, { Range: 'bytes=100-199' });
  assert.equal(part.status, 206);
  assert.equal(part.buffer.length, 100);
  assert.equal(part.headers.get('content-range'), `bytes 100-199/${whole.buffer.length}`);
  assert.deepEqual(part.buffer, whole.buffer.subarray(100, 200));
  assert.equal((await call('GET', '/api/v2/meetings/..%2F..%2Fconfig/audio/mic')).status, 400);
});

v2test('the transcript is what is read; the captions stay stored next to it', async () => {
  const id = first.id;
  const md = () => fs.readFileSync(path.join(tmp, 'data', 'transcripts', stored(id).mdFile), 'utf8');
  assert.match(md(), /Recorded and transcribed on this computer by nottee/);
  assert.match(md(), /english line 1/);
  assert.doesNotMatch(md(), /caption 0/);
  const list = (await call('GET', '/api/meetings')).json.meetings.find((m) => m.id === id);
  assert.equal(list.source, 'recording');
  assert.equal((await call('GET', '/api/meetings?q=english%20line')).json.meetings.some((m) => m.id === id), true);

  const raw = stored(id);
  assert.ok(raw.segments.length > 0 && raw.entries.length > 0, 'the captions stay stored next to the transcript');
  const exported = await call('GET', `/api/meetings/${id}/export?format=txt`);
  assert.match(exported.buffer.toString('utf8'), /english line 1/);
});

let alice;

v2test('naming a speaker creates a person; Meet caption names are offered as hints', async () => {
  const cluster = first.clusters[0];
  assert.ok(['Alice Example', 'Bob Example'].includes(cluster.captionHint), `hint "${cluster.captionHint}"`);
  const res = await call('POST', `/api/v2/meetings/${first.id}/clusters/${cluster.id}/name`, { name: 'Alice Example' });
  assert.equal(res.status, 200, JSON.stringify(res.json));
  alice = res.json.person;
  assert.match(alice.id, /^p_[0-9a-f]{8}$/);
  assert.ok(alice.sampleCount >= 1);
  const after = await view(first.id);
  const named = after.clusters.find((c) => c.id === cluster.id);
  assert.equal(named.name, 'Alice Example');
  assert.equal(named.labelSource, 'manual');
  assert.ok(after.lines.some((l) => l.speaker === 'Alice Example'));
  assert.match(fs.readFileSync(path.join(tmp, 'data', 'transcripts', stored(first.id).mdFile), 'utf8'), /\*\*Alice Example\*\*/);
  assert.ok(fs.existsSync(path.join(tmp, 'data', 'people', `${alice.id}.npz`)));
  // The stored record carries the label on every line, as the plan describes.
  const raw = stored(first.id);
  const labelled = raw.segments.filter((s) => s.cluster === cluster.id);
  assert.ok(labelled.length > 0 && labelled.every((s) => s.personId === alice.id && s.labelSource === 'manual' && s.confidence === 1));
  assert.ok(raw.segments.filter((s) => s.track === 'mic').every((s) => s.labelSource === 'self'));
  const samples = (await call('GET', `/api/v2/people/${alice.id}/samples`)).json.samples;
  assert.ok(samples.length >= 1 && samples[0].meeting === first.id && samples[0].playable);
});

let second;

v2test('the next meeting recognises that person without input', async () => {
  second = await runMeeting('20260303-1000-abc-defg-hij-m002', { captions: false });
  const known = second.clusters.find((c) => c.personId === alice.id);
  assert.ok(known, `clusters: ${JSON.stringify(second.clusters)}`);
  assert.equal(known.labelSource, 'auto');
  assert.ok(known.confidence > 0.6, `confidence ${known.confidence}`);
  assert.ok(second.lines.some((l) => l.speaker === 'Alice Example' && l.labelSource === 'auto'));
  // An automatic label is not a confirmation: it adds no samples by itself.
  const person = (await call('GET', '/api/v2/people')).json.people.find((p) => p.id === alice.id);
  assert.equal(person.sampleCount, alice.sampleCount);
});

v2test('rejecting a wrong label is remembered and makes matching stricter', async () => {
  const before = (await call('GET', '/api/v2/people')).json.autoThreshold;
  const cluster = second.clusters.find((c) => c.personId === alice.id);
  const res = await call('POST', `/api/v2/meetings/${second.id}/clusters/${cluster.id}/reject`, { personId: alice.id });
  assert.equal(res.status, 200, JSON.stringify(res.json));
  const after = await view(second.id);
  const same = after.clusters.find((c) => c.id === cluster.id);
  assert.equal(same.personId, null);
  assert.equal(same.suggestion, null, 'the rejected person is not offered again');
  assert.match(same.name, /^Speaker \d+$/);
  const library = (await call('GET', '/api/v2/people')).json;
  assert.ok(library.autoThreshold > before, `threshold ${before} -> ${library.autoThreshold}`);
  assert.equal(library.people.find((p) => p.id === alice.id).rejected, 1);
});

v2test('rename, move one line, merge people, and delete a person with all voice data', async () => {
  const cluster = second.clusters[0];
  const bob = (await call('POST', `/api/v2/meetings/${second.id}/clusters/${cluster.id}/name`, { name: 'Bob Example' })).json.person;
  assert.notEqual(bob.id, alice.id);
  assert.equal((await call('PATCH', `/api/v2/people/${bob.id}`, { name: 'Robert Example' })).status, 200);
  assert.ok((await view(second.id)).lines.some((l) => l.speaker === 'Robert Example'));

  const line = (await view(second.id)).lines.find((l) => l.track === 'system');
  const moved = await call('POST', `/api/v2/meetings/${second.id}/segments/${line.seq}/move`, { cluster: 'new' });
  assert.equal(moved.status, 200);
  const withNew = await view(second.id);
  assert.equal(withNew.clusters.length, second.clusters.length + 1);
  assert.match(withNew.lines.find((l) => l.seq === line.seq).speaker, /^Speaker \d+$/);
  assert.equal((await call('POST', `/api/v2/meetings/${second.id}/segments/${line.seq}/move`, { cluster: cluster.id })).status, 200);
  assert.equal((await view(second.id)).lines.find((l) => l.seq === line.seq).speaker, 'Robert Example');
  const mic = withNew.lines.find((l) => l.track === 'mic');
  const moveMic = (to, seq = mic.seq) => call('POST', `/api/v2/meetings/${second.id}/segments/${seq}/move`, { cluster: to });
  assert.equal((await moveMic('new')).status, 200);
  assert.match((await view(second.id)).lines.find((l) => l.seq === mic.seq).speaker, /^Speaker \d+$/, 'somebody else spoke into the microphone');
  assert.equal((await moveMic('self')).status, 200);
  assert.ok((await view(second.id)).lines.find((l) => l.seq === mic.seq).mine);
  assert.equal((await moveMic('new', 9999)).status, 404);
  assert.equal((await moveMic('../x')).status, 400);

  const merged = await call('POST', '/api/v2/people/merge', { from: bob.id, to: alice.id });
  assert.equal(merged.status, 200, JSON.stringify(merged.json));
  assert.ok((await view(second.id)).lines.some((l) => l.speaker === 'Alice Example'));
  assert.equal(fs.existsSync(path.join(tmp, 'data', 'people', `${bob.id}.npz`)), false);

  const samplesOf = (id) => JSON.parse(fs.readFileSync(path.join(tmp, 'data', 'audio', id, 'clusters.json'), 'utf8'));
  const named = Object.entries(stored(second.id).clusters).filter(([, c]) => c.personId === alice.id).map(([key]) => key);
  assert.ok(named.some((key) => key in samplesOf(second.id)), 'the meeting holds samples of her voice');
  assert.equal((await call('DELETE', `/api/v2/people/${alice.id}`)).status, 200);
  assert.ok(named.every((key) => !(key in samplesOf(second.id))), 'they are gone with her');
  assert.equal(fs.existsSync(path.join(tmp, 'data', 'people', `${alice.id}.npz`)), false);
  assert.deepEqual((await call('GET', '/api/v2/people')).json.people, []);
  for (const id of [first.id, second.id]) {
    const v = await view(id);
    assert.ok(v.lines.every((l) => l.speaker !== 'Alice Example'));
    assert.ok(v.clusters.every((c) => c.personId === null));
    assert.doesNotMatch(JSON.stringify(stored(id)), new RegExp(alice.id));
  }
});

v2test('the final text holds the corrections, the names and the trim; the transcribed text none of them', async () => {
  const text = async (version) => (await call('GET', `/api/meetings/${second.id}/text?version=${version}`)).json;
  const before = await text('transcribed');
  assert.deepEqual(before.has.slice(0, 2), ['final', 'transcribed']);
  const v = await view(second.id);
  const kept = v.lines.filter((l) => !l.cut);
  assert.equal((await text('final')).lines.length, kept.length);
  const line = kept[0];
  assert.equal((await call('POST', `/api/v2/meetings/${second.id}/segments/${line.seq}/review`, { choice: 'edited', text: 'Corrected by the owner' })).status, 200);
  assert.equal((await text('final')).lines.find((l) => l.seq === line.seq).text, 'Corrected by the owner');
  assert.deepEqual((await text('transcribed')).lines, before.lines, 'the transcribed text did not change');
  assert.equal((await call('GET', `/api/meetings/${second.id}/text`)).json.version, 'final', 'the final text comes first');
  await call('POST', `/api/v2/meetings/${second.id}/segments/${line.seq}/review`, { choice: 'none' });
});

v2test('the MCP server reads the transcript of a recorded meeting', async () => {
  const { spawnSync: run } = require('node:child_process');
  const ask = () => {
    const input = `${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'get_transcript', arguments: { id: first.id } } })}\n`;
    const out = run(process.execPath, [path.join(ROOT, 'mcp', 'server.js')], { input, encoding: 'utf8', env: process.env });
    return JSON.parse(out.stdout.trim().split('\n').pop()).result.content[0].text;
  };
  assert.match(ask(), /english line 1/);
  assert.match(ask(), /Recorded and transcribed on this computer/);
});

v2test('retention: audio stays lossless until labelled, then follows the setting', async () => {
  const dir = path.join(tmp, 'data', 'audio', first.id);
  assert.ok(fs.existsSync(path.join(dir, 'system.flac')), 'unlabelled meetings keep lossless audio');
  const before = fs.statSync(path.join(dir, 'system.flac')).size;
  assert.equal((await call('POST', `/api/v2/meetings/${first.id}/labelled`, { done: true })).status, 200);
  await waitFor(() => stored(first.id).audio.format === 'opus', 'the audio to be compressed');
  assert.equal(fs.existsSync(path.join(dir, 'system.flac')), false);
  const after = fs.statSync(path.join(dir, 'system.opus')).size;
  assert.ok(after < before / 2, `${before} -> ${after} bytes`);
  const audio = await call('GET', `/api/v2/meetings/${first.id}/audio/system`);
  assert.equal(audio.headers.get('content-type'), 'audio/ogg');
  assert.equal(audio.buffer.subarray(0, 4).toString('latin1'), 'OggS');

  // "Delete after 7 days": nothing happens before the seven days are over.
  assert.equal((await call('PUT', '/api/v2/settings', { retention: '7d' })).status, 200);
  await call('POST', `/api/v2/meetings/${second.id}/labelled`, { done: true });
  await hub.v2.applyRetention();
  assert.ok(fs.existsSync(path.join(tmp, 'data', 'audio', second.id, 'system.flac')));
  hub.store.mutate(second.id, (m) => { m.v2.labelledAt = new Date(Date.now() - 8 * 86400000).toISOString(); });
  await hub.v2.applyRetention();
  assert.equal(fs.existsSync(path.join(tmp, 'data', 'audio', second.id, 'system.flac')), false);
  const gone = stored(second.id);
  assert.equal(gone.audio.system, null);
  assert.ok(gone.segments.length > 0, 'the transcript stays');
  await call('PUT', '/api/v2/settings', { retention: 'lossless' });
});

v2test('a manual recording works without a Meet tab and can be transcribed again', async () => {
  const started = await call('POST', '/api/v2/record/start', { title: 'Phone call' });
  assert.equal(started.status, 200, JSON.stringify(started.json));
  const id = started.json.id;
  assert.equal((await call('POST', '/api/v2/record/start', { title: 'Second' })).status, 409);
  await waitFor(async () => {
    const s = (await call('GET', '/api/v2/status')).json;
    return s.recording && s.recording.status && s.recording.status.elapsedS >= 20;
  }, 'the manual recording');
  assert.equal((await call('POST', '/api/v2/record/stop', {})).status, 200);
  const done = await waitFor(async () => { const v = await view(id); return v.v2 && v.v2.state === 'done' ? v : null; }, 'its transcript');
  assert.equal(done.platform, 'manual');
  assert.equal(done.title, 'Phone call');
  assert.equal(done.whisper.task, 'translate');
  assert.match(done.lines[0].text, /^english line/);

  const again = await call('POST', `/api/v2/meetings/${id}/transcribe`, { task: 'transcribe', language: 'ml' });
  assert.equal(again.status, 200, JSON.stringify(again.json));
  const redone = await waitFor(async () => { const v = await view(id); return v.v2.state === 'done' && v.whisper.task === 'transcribe' ? v : null; }, 'the second transcript');
  assert.match(redone.lines[0].text, /^spoken line/);
  assert.equal(redone.whisper.language, 'ml');
});

v2test('each model keeps its text: changing between them brings back the lines, the names and the voice samples', async () => {
  const id = '20260302-1100-text-aaaa';
  const before = await runMeeting(id, { captions: false });
  const folder = path.join(tmp, 'data', 'audio', id);
  const files = () => fs.readdirSync(folder).filter((f) => /^(version|clusters)\./.test(f)).sort();
  const samples = () => fs.readFileSync(path.join(folder, 'clusters.json'), 'utf8');
  const people = async () => (await call('GET', '/api/v2/people')).json.people;
  const heard = async (name) => ((await people()).find((p) => p.name === name) || {}).sampleCount;
  const again = async (task) => {
    const sent = await call('POST', `/api/v2/meetings/${id}/transcribe`, { task });
    assert.equal(sent.status, 200, JSON.stringify(sent.json));
    return waitFor(async () => { const v = await view(id); return v.v2.state === 'done' && !v.job ? v : null; }, `the text by ${task}`);
  };
  const choose = (key) => call('POST', `/api/v2/meetings/${id}/version`, { key });
  assert.deepEqual(before.versions, [], 'with one text there is nothing to choose');

  // Work on the first text: a name, a checked line, a line given to somebody.
  const speaker = before.clusters[0];
  assert.equal((await call('POST', `/api/v2/meetings/${id}/clusters/${speaker.id}/name`, { name: 'Version Person' })).status, 200);
  const line = before.lines[0];
  assert.equal((await call('POST', `/api/v2/meetings/${id}/segments/${line.seq}/review`, { choice: 'edited', text: 'Typed into the first text' })).status, 200);
  const first = stored(id);
  const firstSamples = samples();
  const count = await heard('Version Person');
  assert.ok(count > 0);

  // A second text: the first is kept as it was, and its names are here too: the
  // same people speak at the same times.
  const second = await again('transcribe');
  assert.match(second.lines[0].text, /^spoken line/);
  const [now, other] = second.versions;
  assert.equal(second.versions.length, 2);
  assert.ok(now.shown && now.task === 'transcribe' && other.task === 'translate' && !other.shown);
  assert.equal(other.lines, before.lines.length);
  assert.ok(!second.v2.notes.some((n) => /could be matched/.test(n)), JSON.stringify(second.v2.notes));
  assert.equal(second.clusters.filter((c) => c.name === 'Version Person' && c.labelSource === 'manual').length, 1);
  assert.equal(stored(id).v2.labelledAt, undefined, 'names that were taken over do not mark a meeting as labelled');
  assert.equal(stored(id).reviewArchive, undefined, 'a check that stays with its text is not archived');
  await waitFor(async () => (await heard('Version Person')) > 0, 'the voice to be known still');

  // Nobody here speaks when that person did: the voice of the first text stays,
  // and goes again when the person is named in the text that is shown.
  const refs = async () => { const { id: who } = (await people()).find((p) => p.name === 'Version Person'); return (await call('GET', `/api/v2/people/${who}/samples`)).json.samples.map((r) => String(r.cluster)); };
  const good = stored(id);
  hub.store.mutate(id, (m) => {
    for (const c of Object.values(m.clusters)) Object.assign(c, { personId: null, labelSource: null, confidence: 0 });
    m.turns = [{ start: 0, end: 600, cluster: Number(Object.keys(m.clusters)[0]) }];
    delete m.v2.namesFrom;
  });
  await view(id);
  await waitFor(async () => (await refs()).every((r) => r === `${other.key}:${speaker.id}`) && (await heard('Version Person')) === count, 'the voice to be held');
  hub.store.mutate(id, (m) => { m.turns = good.turns; delete m.v2.namesFrom; });
  const mended = await view(id);
  assert.ok(mended.clusters.some((c) => c.name === 'Version Person'), 'a meeting from before gets its names when it is opened');
  assert.ok((await refs()).length && (await refs()).every((r) => /^\d+$/.test(r)), 'and only the samples of this text');
  // The name is here and the file with the voices is not: another text has the voice.
  const named = stored(id);
  const at = named.clusters[Object.keys(named.clusters).find((k) => named.clusters[k].labelSource === 'manual')];
  const group = Object.keys(named.clusters).find((k) => named.clusters[k].labelSource === 'manual');
  assert.equal((await call('POST', `/api/v2/meetings/${id}/clusters/${group}/unname`, {})).status, 200);
  assert.equal(await heard('Version Person'), 0);
  const voices = path.join(folder, 'clusters.npz');
  fs.renameSync(voices, `${voices}.away`);
  hub.store.mutate(id, (m) => { Object.assign(m.clusters[group], at); });
  await view(id);
  assert.ok((await refs()).length && (await refs()).every((r) => r.startsWith(`${other.key}:`)), 'the voice comes from the other text');
  fs.renameSync(`${voices}.away`, voices);
  assert.equal((await call('POST', `/api/v2/meetings/${id}/clusters/${group}/name`, { name: 'Version Person' })).status, 200);
  // A name the owner takes away does not come back by itself.
  const mine = mended.clusters.find((c) => c.name === 'Version Person');
  assert.equal((await call('POST', `/api/v2/meetings/${id}/clusters/${mine.id}/reject`, { personId: mine.personId })).status, 200);
  assert.ok(!(await view(id)).clusters.some((c) => c.name === 'Version Person'));
  assert.ok(files().includes(`version.${other.key}.json`));

  // Back to the first: lines, name, check and samples are those of before.
  assert.equal((await choose(other.key)).status, 200);
  const back = await view(id);
  assert.equal(back.lines[0].text, 'Typed into the first text');
  assert.equal(back.clusters.find((c) => c.id === speaker.id).name, 'Version Person');
  assert.deepEqual(stored(id).segments, first.segments);
  assert.equal(samples(), firstSamples);
  assert.equal(await heard('Version Person'), count);
  assert.match(fs.readFileSync(path.join(tmp, 'data', 'transcripts', stored(id).mdFile), 'utf8'), /Typed into the first text/);
  assert.ok(files().includes(`version.${now.key}.json`) && !files().includes(`version.${other.key}.json`));

  // What does not exist, or is no plain name, is refused and changes nothing.
  for (const key of [other.key, 'large-v3-translate', '../../meetings/x-translate', '']) assert.equal((await choose(key)).status, 404, key);

  // The same way of writing again replaces that text; the other one stays.
  const third = await again('translate');
  assert.deepEqual(third.versions.map((v) => v.key), [other.key, now.key]);
  assert.equal(third.lines[0].text, 'Typed into the first text', 'a check moves to the new line');

  // A person who is deleted leaves every text, also one that is not shown.
  assert.equal((await call('POST', `/api/v2/meetings/${id}/clusters/${third.clusters[0].id}/name`, { name: 'Version Person' })).status, 200);
  assert.equal((await choose(now.key)).status, 200);
  const hidden = `clusters.${other.key}.json`;
  const key = String(third.clusters[0].id);
  assert.ok(JSON.parse(fs.readFileSync(path.join(folder, hidden), 'utf8'))[key]);
  const { id: personId } = (await people()).find((p) => p.name === 'Version Person');
  assert.equal((await call('DELETE', `/api/v2/people/${personId}`)).status, 200);
  assert.equal(JSON.parse(fs.readFileSync(path.join(folder, hidden), 'utf8'))[key], undefined, 'their voice samples are gone there too');
  assert.ok(!fs.readFileSync(path.join(folder, `version.${other.key}.json`), 'utf8').includes(personId));

  // A run that dies leaves the text and its voice samples as they were.
  const kept = samples();
  fs.writeFileSync(path.join(folder, 'crash.test'), '2');
  assert.equal((await call('POST', `/api/v2/meetings/${id}/transcribe`, { task: 'translate' })).status, 200);
  await waitFor(async () => { const v = await view(id); return v.v2.state === 'error' && !v.job; }, 'the run to fail twice');
  assert.equal(samples(), kept);
  assert.ok(!files().includes(`clusters.${now.key}.json`), 'nothing set aside is left over');
  assert.equal((await choose(other.key)).status, 200);
  assert.equal((await view(id)).v2.state, 'done');
});

v2test('Meet captions are shown with the transcript, and a line can be checked by ear', async () => {
  const id = first.id;
  const before = await view(id);
  // Every caption is placed on the recording's clock and most go with a line.
  const captionCount = stored(id).entries.length;
  assert.ok(captionCount >= fixture.lines.length);
  assert.equal(before.captionLines.length, captionCount);
  assert.ok(before.captionLines.every((c) => c.start >= 0 && c.end >= c.start));
  const withCaption = before.lines.filter((l) => l.caption);
  assert.ok(withCaption.length >= before.lines.length / 2, `${withCaption.length} of ${before.lines.length} lines have a caption`);
  assert.ok(before.lines.every((l) => l.review === null && l.whisperText === l.text));
  assert.deepEqual(before.review, { total: before.lines.length, checked: 0, whisper: 0, captions: 0, edited: 0 });
  // Your own captions go with your track, the others' with the other track.
  for (const c of before.captionLines.filter((x) => x.line != null)) {
    const line = before.lines.find((l) => l.seq === c.line);
    assert.equal(line.track === 'mic', c.self, `caption "${c.text}" on the ${line.track} track`);
  }

  const [a, b, c] = withCaption;
  const review = (seq, body) => call('POST', `/api/v2/meetings/${id}/segments/${seq}/review`, body);
  const meet = await review(a.seq, { choice: 'captions' });
  assert.equal(meet.status, 200, JSON.stringify(meet.json));
  assert.equal(meet.json.line.text, a.caption);
  assert.equal(meet.json.line.whisperText, a.text);
  assert.equal((await review(b.seq, { choice: 'whisper' })).json.line.text, b.text);
  assert.equal((await review(c.seq, { choice: 'edited', text: '  What was   really said  ' })).json.line.text, 'What was really said');
  // Typing exactly what Whisper wrote counts as "Whisper closer".
  assert.equal((await review(b.seq, { choice: 'edited', text: b.text })).json.line.review.choice, 'whisper');
  assert.equal((await review(a.seq, { choice: 'edited', text: '   ' })).status, 400);
  assert.equal((await review(a.seq, { choice: 'nonsense' })).status, 400);
  assert.equal((await review(99999, { choice: 'whisper' })).status, 404);
  const bare = before.lines.find((l) => !l.caption);
  if (bare) assert.equal((await review(bare.seq, { choice: 'captions' })).status, 400);

  const after = await view(id);
  assert.deepEqual(after.review, { total: before.lines.length, checked: 3, whisper: 1, captions: 1, edited: 1 });
  // Both candidates stay on the record next to the owner's text.
  const record = stored(id);
  const seg = record.segments.find((s) => s.id === c.seq);
  assert.equal(seg.text, c.text);
  assert.deepEqual({ ...seg.review, at: '' }, { choice: 'edited', text: 'What was really said', whisper: c.text, captions: c.caption, at: '' });
  assert.equal(record.entries.length, captionCount, 'caption entries are untouched');
  // The checked text is what people read and search.
  assert.match(fs.readFileSync(path.join(tmp, 'data', 'transcripts', record.mdFile), 'utf8'), /What was really said/);
  assert.equal((await call('GET', '/api/meetings?q=really%20said')).json.meetings.length, 1);

  // Undo, then transcribe again: the remaining checks move to the new lines.
  assert.equal((await review(b.seq, { choice: 'none' })).json.line.review, null);
  // Names from People, from Meet's captions and from Settings go to the engine, which spells near misses that way.
  assert.equal((await call('PUT', '/api/v2/settings', { hints: 'Kozhikode, Thrissur ,Kozhikode' })).status, 200);
  assert.equal((await call('POST', `/api/v2/meetings/${id}/transcribe`, {})).status, 200);
  const redone = await waitFor(async () => { const v = await view(id); return v.v2.state === 'done' && !v.job ? v : null; }, 'the transcript to be made again');
  assert.equal(redone.review.checked, 2);
  assert.match(redone.whisper.hints, /^Kozhikode Thrissur /);
  assert.match(redone.whisper.hints, /Alice Example/);
  assert.match(redone.whisper.hints, /Bob Example/);
  assert.doesNotMatch(redone.whisper.hints, /\bYou\b/);
  assert.deepEqual(redone.whisper.respelled, {});
  assert.equal(redone.lines.find((l) => l.start === c.start && l.track === c.track).text, 'What was really said');
});

v2test('a recording is trimmed by storing cuts: the audio and the lines stay, the cut lines leave what is read', async () => {
  const id = first.id;
  const crypto = require('node:crypto');
  const folder = path.join(tmp, 'data', 'audio', id);
  const audioHashes = () => fs.readdirSync(folder).filter((f) => /^(mic|system)\./.test(f)).sort()
    .map((f) => `${f}:${crypto.createHash('sha1').update(fs.readFileSync(path.join(folder, f))).digest('hex')}`);
  const md = () => fs.readFileSync(path.join(tmp, 'data', 'transcripts', stored(id).mdFile), 'utf8');
  // The number of lines in an export, which is what people read.
  const shown = async () => (await call('GET', `/api/meetings/${id}/export?format=srt`)).buffer.toString('utf8').split('-->').length - 1;
  const cut = (cuts) => call('PUT', `/api/v2/meetings/${id}/cuts`, { cuts });

  const before = await view(id);
  const record = stored(id);
  const hashes = audioHashes();
  assert.ok(hashes.length >= 1);
  assert.deepEqual(before.cuts, []);
  assert.ok(before.lines.every((l) => l.cut === false));
  assert.equal(await shown(), before.lines.length);
  const total = record.audio.durationMs / 1000;

  // Cut the stretch before the first line, one whole line in the middle, and
  // the end. Sent out of order, overlapping and running past the end.
  const victim = before.lines[Math.floor(before.lines.length / 2)];
  const last = before.lines[before.lines.length - 1];
  const lead = Math.round(before.lines[0].start / 2 * 100) / 100;
  const saved = await cut([
    { start: last.end + 0.2, end: total + 50 },
    { start: victim.start - 0.1, end: victim.end - 0.3 },
    { start: victim.end - 0.5, end: victim.end + 0.1 },
    { start: lead, end: 0 },
    { start: 3, end: 3.01 },
  ]);
  assert.equal(saved.status, 200, JSON.stringify(saved.json));
  const round = (n) => Math.round(n * 100) / 100;
  assert.deepEqual(saved.json.cuts, [
    { start: 0, end: lead },
    { start: round(victim.start - 0.1), end: round(victim.end + 0.1) },
    { start: round(last.end + 0.2), end: round(total) },
  ].filter((c) => c.end - c.start >= 0.05));
  assert.ok(saved.json.cutSeconds > 0 && saved.json.cutSeconds < total);

  const after = await view(id);
  assert.deepEqual(after.cuts, saved.json.cuts);
  assert.deepEqual(after.lines.filter((l) => l.cut).map((l) => l.seq), [victim.seq]);
  assert.equal(after.lines.length, before.lines.length, 'the reader still gets every line');
  assert.ok(after.captionLines.filter((c) => c.line === victim.seq).every((c) => c.cut));
  // What people read, search and export no longer has the cut line.
  assert.equal(await shown(), before.lines.length - 1);
  assert.equal(md().split(victim.text).length, before.lines.filter((l) => l.text === victim.text).length);
  // Nothing else changed: the audio byte for byte, the segments, the captions.
  assert.deepEqual(audioHashes(), hashes);
  const trimmed = stored(id);
  assert.deepEqual(trimmed.segments, record.segments);
  assert.deepEqual(trimmed.entries, record.entries);
  assert.deepEqual(trimmed.audio, record.audio);

  // Saving the same cuts again changes nothing.
  const stamp = fs.statSync(path.join(tmp, 'data', 'meetings', `${id}.json`)).mtimeMs;
  assert.deepEqual((await cut(saved.json.cuts)).json.cuts, saved.json.cuts);
  assert.equal(fs.statSync(path.join(tmp, 'data', 'meetings', `${id}.json`)).mtimeMs, stamp);
  assert.equal((await cut('everything')).status, 400);
  assert.equal((await cut([{ start: 'a', end: 2 }])).status, 400);
  assert.equal((await call('PUT', '/api/v2/meetings/20260101-0000-none/cuts', { cuts: [] })).status, 404);

  // Transcribing again keeps the cuts.
  assert.equal((await call('POST', `/api/v2/meetings/${id}/transcribe`, {})).status, 200);
  const redone = await waitFor(async () => { const v = await view(id); return v.v2.state === 'done' && !v.job ? v : null; }, 'the trimmed meeting to be transcribed again');
  assert.deepEqual(redone.cuts, saved.json.cuts);
  assert.equal(redone.lines.filter((l) => l.cut).length, 1);

  // Removing the cuts brings every line back.
  const restored = await cut([]);
  assert.deepEqual(restored.json.cuts, []);
  assert.equal('cuts' in stored(id), false);
  assert.equal(await shown(), redone.lines.length);
  assert.deepEqual(audioHashes(), hashes);
});

v2test('an action item is listed across meetings, ticked off, and stays done when its note changes', async () => {
  const id = '20261220-0900-aaa-aaaa-aaa-act1';
  await runMeeting(id);
  const line = (await view(id)).lines[1];
  const mark = (body) => call('POST', `/api/v2/meetings/${id}/segments/${line.seq}/highlight`, body);
  await mark({ kind: 'action', note: 'Send the budget' });
  const listed = async () => (await call('GET', '/api/v2/highlights')).json.highlights.filter((h) => h.meeting === id);
  let [item] = await listed();
  assert.equal(item.note, 'Send the budget');
  assert.equal(item.text, line.text);
  assert.equal(item.speaker, line.speaker);
  assert.equal(item.done, '');

  const tick = (body) => call('POST', `/api/v2/meetings/${id}/highlights/done`, body);
  assert.equal((await tick({ key: 'mic:0:0', done: true })).status, 404);
  assert.equal((await tick({ key: item.key, done: true })).status, 200);
  assert.ok((await listed())[0].done);
  assert.match((await call('GET', `/api/meetings/${id}/export?format=md`)).buffer.toString('utf8'), /\*\*Action item, done\*\*/);
  await mark({ kind: 'action', note: 'Send the new budget' });
  [item] = await listed();
  assert.ok(item.done, 'a new note keeps it done');
  await tick({ key: item.key, done: false });
  assert.equal((await listed())[0].done, '');
  // Another kind is another thing: it starts open, and a decision has nothing to tick.
  await tick({ key: item.key, done: true });
  await mark({ kind: 'decision', note: '' });
  assert.equal((await listed())[0].done, '');
  assert.equal((await tick({ key: item.key, done: true })).status, 400);
  // A trimmed line leaves the list, as it leaves the Markdown copy.
  await call('PUT', `/api/v2/meetings/${id}/cuts`, { cuts: [{ start: line.start, end: line.end }] });
  assert.deepEqual(await listed(), []);
});

v2test('silent words and muted sound are left out of everything that leaves nottee, and come back', async () => {
  const id = '20261220-0855-aaa-aaaa-aaa-mut1';
  const v = await runMeeting(id, { captions: false });
  const before = stored(id);
  const system = v.lines.filter((l) => l.track === 'system');
  const secret = system[1];
  const mark = 'Passwordlemon';
  hub.store.mutate(id, (m) => { const s = m.segments.find((x) => x.id === secret.seq); s.text = `${mark} now`; s.words = [{ word: ` ${mark}`, start: s.start, end: (s.start + s.end) / 2 }, { word: ' now', start: (s.start + s.end) / 2, end: s.end }]; });
  const everywhere = async () => {
    const out = {};
    for (const kind of ['md', 'txt', 'srt', 'json']) out[kind] = (await call('GET', `/api/meetings/${id}/export?format=${kind}`)).buffer.toString();
    out.search = (await call('GET', `/api/meetings?q=${mark}`)).json.meetings.length ? mark : '';
    out.page = JSON.stringify(await view(id));
    out.file = fs.readFileSync(path.join(tmp, 'data', 'transcripts', stored(id).mdFile), 'utf8');
    for (const version of ['final', 'transcribed']) out[version] = (await call('GET', `/api/meetings/${id}/text?version=${version}`)).buffer.toString();
    return Object.entries(out).filter(([, text]) => text.includes(mark)).map(([name]) => name);
  };
  assert.ok((await everywhere()).length >= 7, 'it is there before');
  const muted = await post(id, 'mute', { on: true, start: secret.start, end: secret.end, track: 'both', words: true });
  assert.equal(muted.status, 200, JSON.stringify(muted.json));
  assert.deepEqual(await everywhere(), []);
  assert.ok(JSON.stringify(stored(id).segments).includes(mark), 'the record still has it');

  // The export is silent there and nowhere else.
  const clip = async (start, end) => {
    const made = await post(id, 'clip', { what: 'selection', track: 'system', format: 'flac', spans: [{ start, end }] });
    assert.equal(made.status, 200, JSON.stringify(made.json));
    return (await call('GET', made.json.url)).buffer.length;
  };
  const length = secret.end - secret.start;
  const [quiet, loud] = [await clip(secret.start + 0.05, secret.end - 0.05), await clip(system[0].start, system[0].start + Math.min(length, system[0].end - system[0].start) - 0.1)];
  assert.ok(quiet < loud / 2, `${quiet} bytes of silence, ${loud} of sound`);

  // A new text is silent there as well.
  assert.equal((await post(id, 'transcribe', {})).status, 200);
  await waitFor(async () => (await view(id)).v2.state === 'done', 'the second text');
  assert.ok(!(await view(id)).lines.some((l) => l.track === 'system' && Math.abs(l.start - secret.start) < 0.3));
  assert.equal((await post(id, 'mute', { on: false, start: secret.start, end: secret.end })).status, 200);
  const back = await view(id);
  assert.ok(back.lines.some((l) => l.track === 'system' && Math.abs(l.start - secret.start) < 0.3));
  assert.deepEqual([back.mutes, stored(id).silences], [[], undefined]);
  assert.equal((await post(id, 'undo')).status, 200);
  assert.equal((await view(id)).mutes.length, 1, 'and Undo mutes it again');
  // The first silence of a meeting: undone, nothing of it is left.
  assert.equal((await post(id, 'mute', { on: false, start: secret.start, end: secret.end })).status, 200);
  assert.equal((await post(id, 'mute', { on: true, start: secret.start, end: secret.end, track: 'both', words: true })).status, 200);
  assert.equal((await post(id, 'undo')).status, 200);
  assert.deepEqual([stored(id).mutes, stored(id).silences, stored(id).segments.some((s) => s.silent)], [undefined, undefined, false]);
  assert.equal(before.segments.length, v.lines.length);
  assert.equal((await call('DELETE', `/api/meetings/${id}`)).status, 200);
});

v2test('the echo is removed into a copy that is played and exported, and can be deleted again', async () => {
  const id = '20261220-0900-aaa-aaaa-aaa-cln1';
  const v = await runMeeting(id, { captions: false });
  assert.equal(v.noClean, '');
  const dir = path.join(tmp, 'data', 'audio', id);
  const sum = (f) => require('node:crypto').createHash('sha256').update(fs.readFileSync(path.join(dir, f))).digest('hex');
  const before = [sum('system.flac'), sum('mic.flac'), JSON.stringify(stored(id).segments)];
  const heard = async (sound) => (await call('GET', `/api/v2/meetings/${id}/audio/system${sound}`)).headers.get('content-type');
  assert.match(await heard('?sound=clean'), /flac/, 'without a copy the recording is played');
  const send = (what = '') => call('POST', `/api/v2/meetings/${id}/clean${what}`, {});

  // Stopped at once: nothing changes.
  assert.equal((await send()).status, 200);
  assert.equal((await send()).status, 409, 'one at a time');
  assert.match((await view(id)).noSplit, /echo/);
  assert.equal((await send('/stop')).status, 200);
  assert.equal(stored(id).audio.clean, undefined);
  assert.ok(!fs.readdirSync(dir).some((f) => /clean/.test(f)));

  assert.equal((await send()).status, 200);
  assert.equal((await recStatus()).cleaning.id, id);
  const done = await waitFor(async () => { const one = await view(id); return one.audio.clean ? one : null; }, 'the echo to be removed', 60000);
  assert.equal(done.audio.clean.system, 'system.clean.opus');
  assert.equal((await recStatus()).cleaning, null);
  assert.match(await heard('?sound=clean'), /ogg|opus/);
  assert.match(await heard(''), /flac/, 'the original is there all the time');
  assert.deepEqual([sum('system.flac'), sum('mic.flac'), JSON.stringify(stored(id).segments)], before);
  const clip = (clean) => call('POST', `/api/v2/meetings/${id}/clip`, { what: 'selection', track: 'system', format: 'flac', spans: [{ start: 1, end: 9 }], clean });
  const sound = async (clean) => (await call('GET', (await clip(clean)).json.url)).buffer;
  assert.notDeepEqual(await sound(true), await sound(false), 'what is played is exported');

  assert.equal((await send('/remove')).status, 200);
  assert.equal(stored(id).audio.clean, undefined);
  assert.deepEqual(fs.readdirSync(dir).filter((f) => /clean/.test(f)), []);
  assert.deepEqual([sum('system.flac'), sum('mic.flac'), JSON.stringify(stored(id).segments)], before);
  assert.equal((await call('DELETE', `/api/meetings/${id}`)).status, 200);   // its exports go with it
});

v2test('a recording is exported without its cuts, or only a selection, and the recording is not touched', async () => {
  const id = '20261220-0905-aaa-aaaa-aaa-exp1';
  const v = await runMeeting(id, { captions: false });
  const total = v.audio.durationMs / 1000;
  const dir = path.join(tmp, 'data', 'audio', id);
  const sums = () => fs.readdirSync(dir).filter((f) => /\.flac$/.test(f)).map((f) => require('node:crypto').createHash('sha256').update(fs.readFileSync(path.join(dir, f))).digest('hex'));
  const before = sums();
  const make = (body) => call('POST', `/api/v2/meetings/${id}/clip`, { what: 'meeting', track: 'both', format: 'mp3', ...body });

  const trimmed = await make({ spans: [{ start: 0, end: 10 }, { start: 20, end: 25 }] });
  assert.equal(trimmed.status, 200, trimmed.buffer.toString());
  assert.ok(Math.abs(trimmed.json.seconds - 15) < 0.05);
  assert.match(trimmed.json.name, /\(trimmed\)\.mp3$/);
  const file = await call('GET', trimmed.json.url);
  assert.equal(file.status, 200);
  assert.equal(file.headers.get('content-type'), 'audio/mpeg');
  assert.match(file.headers.get('content-disposition'), /^attachment;/);
  assert.equal(file.buffer.length, trimmed.json.bytes);

  const lossless = await make({ what: 'selection', format: 'flac', track: 'system', spans: [{ start: 5, end: 8 }] });
  assert.match(lossless.json.name, /\(selection\)\.flac$/);
  assert.equal((await call('GET', lossless.json.url)).buffer.subarray(0, 4).toString(), 'fLaC');

  // One at a time, and deleting the meeting takes its exports along.
  const both = await Promise.all([make({ spans: [{ start: 0, end: 5 }] }), make({ spans: [{ start: 0, end: 5 }] })]);
  assert.deepEqual(both.map((r) => r.status).sort(), [200, 409]);
  assert.equal((await make({ spans: [] })).status, 400);
  assert.equal((await make({ spans: 'all' })).status, 400);
  assert.equal((await make({ spans: [{ start: total + 5, end: total + 9 }] })).status, 400);
  assert.equal((await make({ spans: [{ start: 0, end: 1 }], format: '../x' })).status, 400);
  assert.equal((await make({ spans: [{ start: 0, end: 1 }], format: 'constructor' })).status, 400);
  assert.equal((await make({ spans: [{ start: 0, end: 1 }], track: '../mic' })).status, 400);
  assert.equal((await call('GET', '/api/v2/clips/..%2f..%2fconfig.json')).status, 404);
  assert.equal((await fetch(`${BASE}${trimmed.json.url}`)).status, 401, 'an export needs the key like everything else');
  assert.deepEqual(sums(), before);

  const exportsDir = path.join(tmp, 'data', 'exports');
  const left = `${'a'.repeat(32)}.mp3.tmp`;
  fs.writeFileSync(path.join(exportsDir, left), 'left behind');
  fs.writeFileSync(path.join(exportsDir, 'mine.mp3'), 'not from nottee');
  assert.equal((await make({ spans: [{ start: 0, end: 1 }] })).status, 200);
  assert.ok(!fs.existsSync(path.join(exportsDir, left)));
  assert.equal((await call('DELETE', `/api/meetings/${id}`)).status, 200);
  assert.deepEqual(fs.readdirSync(exportsDir), ['mine.mp3']);
  fs.rmSync(path.join(exportsDir, 'mine.mp3'));
});

v2test('a line is highlighted with a kind and a note: the Markdown copy lists it, transcribing again keeps it, nothing else changes', async () => {
  const id = first.id;
  const md = () => fs.readFileSync(path.join(tmp, 'data', 'transcripts', stored(id).mdFile), 'utf8');
  const mark = (seq, body) => call('POST', `/api/v2/meetings/${id}/segments/${seq}/highlight`, body);

  const before = await view(id);
  assert.deepEqual(before.highlights, []);
  assert.ok(before.lines.every((l) => l.highlight === null));
  const line = before.lines[0];
  const segments = JSON.stringify(stored(id).segments);
  const entries = JSON.stringify(stored(id).entries);

  assert.equal((await mark(line.seq, { kind: 'nonsense' })).status, 400);
  assert.equal((await mark(99999, { kind: 'star' })).status, 404);
  assert.equal('highlights' in stored(id), false);

  const made = await mark(line.seq, { kind: 'decision', note: '  Ship   it on Friday ' });
  assert.equal(made.status, 200);
  assert.deepEqual(made.json.line.highlight, { kind: 'decision', note: 'Ship it on Friday', done: '' });
  assert.equal(made.json.highlights.length, 1);
  assert.equal(made.json.highlights[0].seq, line.seq);
  assert.equal(made.json.highlights[0].text, line.text);
  // The lines and Meet's captions are as they were.
  assert.equal(JSON.stringify(stored(id).segments), segments);
  assert.equal(JSON.stringify(stored(id).entries), entries);
  assert.match(md(), /## Highlights\n\n- \*\*Decision\*\* \(\d\d:\d\d:\d\d\) [^\n]*Note: Ship it on Friday\n\n## Transcript/);

  // A second mark on the same line replaces the first.
  const again = await mark(line.seq, { kind: 'action' });
  assert.equal(again.json.highlights.length, 1);
  assert.deepEqual(again.json.line.highlight, { kind: 'action', note: '', done: '' });
  assert.equal(stored(id).highlights.length, 1);

  // A highlighted line that is trimmed away leaves the Markdown copy.
  await call('PUT', `/api/v2/meetings/${id}/cuts`, { cuts: [{ start: line.start, end: line.end }] });
  assert.doesNotMatch(md(), /## Highlights/);
  assert.equal((await view(id)).highlights[0].cut, true);
  await call('PUT', `/api/v2/meetings/${id}/cuts`, { cuts: [] });
  assert.match(md(), /- \*\*Action item\*\*/);

  // Transcribing again keeps it on the line said at that moment.
  assert.equal((await call('POST', `/api/v2/meetings/${id}/transcribe`, {})).status, 200);
  const redone = await waitFor(async () => { const v = await view(id); return v.v2.state === 'done' && !v.job ? v : null; }, 'the highlighted meeting to be transcribed again');
  assert.equal(redone.highlights.length, 1);
  assert.equal(redone.highlights[0].kind, 'action');
  assert.equal(redone.lines.filter((l) => l.highlight).length, 1);

  // "none" takes it away.
  const gone = await mark(redone.highlights[0].seq, { kind: 'none' });
  assert.deepEqual(gone.json.highlights, []);
  assert.equal('highlights' in stored(id), false);
  assert.doesNotMatch(md(), /## Highlights/);
});

v2test('where two people talk at once is kept with the meeting and marks the lines; a meeting without it gets it when it is opened', async () => {
  const id = first.id;
  const md = () => fs.readFileSync(path.join(tmp, 'data', 'transcripts', stored(id).mdFile), 'utf8');

  // The transcription brought the list (the stand-in finds one stretch).
  const before = await view(id);
  assert.equal(before.overlaps.length, 1);
  assert.ok(before.overlaps[0].end - before.overlaps[0].start >= 0.5);
  assert.deepEqual(stored(id).overlaps, before.overlaps);
  assert.ok(before.lines.every((l) => typeof l.twoVoices === 'number'));
  const marked = before.lines.filter((l) => l.twoVoices > 0);
  assert.ok(marked.length >= 1, 'a line of the others is marked');
  assert.ok(marked.every((l) => l.track === 'system'));
  // It marks lines in the reader only: nothing people read elsewhere changes.
  assert.doesNotMatch(md(), /two voices/i);

  // A meeting transcribed before this existed has no list. Opening it starts
  // the search, and the lines themselves stay as they are.
  const segments = JSON.stringify(stored(id).segments);
  hub.store.mutate(id, (m) => { delete m.overlaps; });
  assert.equal('overlaps' in stored(id), false);
  const again = await waitFor(async () => { const v = await view(id); return v.overlaps ? v : null; }, 'the search for two voices in a meeting that had no list');
  assert.deepEqual(again.overlaps, before.overlaps);
  assert.deepEqual(again.lines.filter((l) => l.twoVoices > 0).map((l) => l.seq), marked.map((l) => l.seq));
  assert.equal(JSON.stringify(stored(id).segments), segments);
});

v2test('deleting a meeting moves its audio to the trash folder too', async () => {
  const dir = path.join(tmp, 'data', 'audio', first.id);
  assert.ok(fs.existsSync(dir));
  assert.equal((await call('DELETE', `/api/meetings/${first.id}`)).status, 200);
  assert.equal(fs.existsSync(dir), false);
  const trashed = fs.readdirSync(path.join(tmp, 'data', 'trash'));
  assert.ok(trashed.some((name) => name.startsWith(first.id) && name.endsWith('.audio')), trashed.join(', '));
});

v2test('deleting a meeting while it is recorded stops the recording first', async () => {
  const started = await call('POST', '/api/v2/record/start', { title: 'Wrong call' });
  assert.equal(started.status, 200, JSON.stringify(started.json));
  const id = started.json.id;
  await waitFor(async () => { const s = (await call('GET', '/api/v2/status')).json; return s.recording && s.recording.status && s.recording.status.elapsedS >= 5; }, 'the recording');
  assert.equal((await call('DELETE', `/api/meetings/${id}`)).status, 200);
  await waitFor(async () => !(await call('GET', '/api/v2/status')).json.recording, 'the recorder to stop');
  await waitFor(() => !fs.existsSync(path.join(tmp, 'data', 'audio', id)), 'the audio to leave the audio folder');
  assert.ok(fs.readdirSync(path.join(tmp, 'data', 'trash')).some((name) => name.startsWith(id) && name.endsWith('.audio')));
  assert.equal((await call('GET', `/api/v2/meetings/${id}`)).status, 404);
});

v2test('a second live meeting during a recording is marked as not recorded and the hub carries on', async () => {
  const started = await call('POST', '/api/v2/record/start', { title: 'First call' });
  assert.equal(started.status, 200, JSON.stringify(started.json));
  const firstId = started.json.id;
  await waitFor(async () => { const s = (await call('GET', '/api/v2/status')).json; return s.recording && s.recording.meetingId === firstId && s.recording.status; }, 'the first recording');

  const otherId = '20260305-1200-two-live-cccc';
  const live = { title: 'Second call', startedAt: new Date().toISOString(), status: 'live', entries: [] };
  for (let i = 0; i < 3; i += 1) assert.equal((await call('PUT', `/api/ingest/${otherId}`, live)).status, 200);
  const other = await waitFor(async () => { const v = await view(otherId); return v.v2 && v.v2.error ? v : null; }, 'the second meeting to be marked');
  assert.match(other.v2.error, /another meeting was being recorded/);
  assert.equal(other.v2.state, 'not-recorded');

  // The first recording is untouched and the hub still answers.
  const status = (await call('GET', '/api/v2/status')).json;
  assert.equal(status.recording.meetingId, firstId);
  // It keeps the captions Meet showed, and they are what people read.
  await call('PUT', `/api/ingest/${otherId}`, { ...live, status: 'ended', entries: [{ seq: 0, speaker: 'Alice', text: 'Only a caption', at: new Date().toISOString() }] });
  const summary = (await call('GET', '/api/meetings')).json.meetings.find((m) => m.id === otherId);
  assert.equal(summary.v2.state, 'not-recorded');
  assert.equal(summary.source, 'captions');
  assert.equal(summary.hasAudio, false);
  assert.match((await call('GET', `/api/meetings/${otherId}/export?format=txt`)).buffer.toString('utf8'), /Only a caption/);
  assert.equal((await call('POST', '/api/v2/record/stop', {})).status, 200);
  await waitFor(async () => !(await call('GET', '/api/v2/status')).json.recording, 'the recorder to stop');
});

// Record a short manual meeting whose next `hangs` transcription runs get stuck at 27%.
async function recordStuck(title, hangs) {
  const started = await call('POST', '/api/v2/record/start', { title });
  assert.equal(started.status, 200, JSON.stringify(started.json));
  const id = started.json.id;
  await waitFor(async () => { const s = (await call('GET', '/api/v2/status')).json; return s.recording && s.recording.status && s.recording.status.elapsedS >= 5; }, 'the recording');
  fs.writeFileSync(path.join(tmp, 'data', 'audio', id, 'hang.test'), String(hangs));
  assert.equal((await call('POST', '/api/v2/record/stop', {})).status, 200);
  await waitFor(async () => { const v = await view(id); return v.job && v.job.progress === 0.27 ? v : null; }, `the transcription of "${title}" to get stuck`);
  return id;
}

v2test('a transcription that stops getting anywhere is ended and tried once more', async () => {
  const id = await recordStuck('Stuck once', 1);
  // The reader is told how long nothing has moved.
  await waitFor(async () => (await view(id)).job.stalledS >= 2, 'the stall to be reported');
  // After the limit the engine ends the run and the hub starts a second one, which works.
  const retried = await waitFor(async () => { const v = await view(id); return v.job && v.job.attempt === 2 ? v : (v.v2.state === 'done' ? v : null); }, 'the second try', 20000);
  if (retried.v2.state !== 'done') assert.match(retried.v2.error, /made no progress .* trying once more/);
  const done = await waitFor(async () => { const v = await view(id); return v.v2.state === 'done' ? v : null; }, 'the transcript after the second try');
  assert.ok(done.lines.length > 0);
  assert.equal(done.v2.error, '');
});

v2test('a transcription process that crashes is tried once more, and a second crash says where it died', async () => {
  const record = async (title, crashes) => {
    const started = await call('POST', '/api/v2/record/start', { title });
    assert.equal(started.status, 200, JSON.stringify(started.json));
    const id = started.json.id;
    await waitFor(async () => { const s = (await call('GET', '/api/v2/status')).json; return s.recording && s.recording.status && s.recording.status.elapsedS >= 5; }, 'the recording');
    fs.writeFileSync(path.join(tmp, 'data', 'audio', id, 'crash.test'), String(crashes));
    assert.equal((await call('POST', '/api/v2/record/stop', {})).status, 200);
    return id;
  };
  // One crash: the second try works and nothing is left of the error.
  const once = await record('Crashes once', 1);
  const done = await waitFor(async () => { const v = await view(once); return v.v2.state === 'done' ? v : null; }, 'the transcript after one crash');
  assert.ok(done.lines.length > 0);
  assert.equal(done.v2.error, '');
  assert.equal(fs.readFileSync(path.join(tmp, 'data', 'audio', once, 'crash.test'), 'utf8'), '0');

  // Two crashes: it stops, and the reason names the step, the percentage and
  // what the process last wrote.
  const twice = await record('Crashes twice', 2);
  const failed = await waitFor(async () => { const v = await view(twice); return v.v2.state === 'error' ? v : null; }, 'the second crash');
  assert.match(failed.v2.error, /crashed at 41% while: Transcribing your microphone \(exit code 0x[0-9a-f]{8}\)/);
  assert.match(failed.v2.error, /stand-in crash/);
  assert.match(failed.v2.error, /second try/);
  assert.equal(failed.job, null);
  assert.equal((await call('GET', '/api/v2/status')).json.jobs.length, 0);
  // The recording is untouched and can be transcribed by hand.
  assert.ok(fs.existsSync(path.join(tmp, 'data', 'audio', twice, 'system.flac')));
  assert.equal((await call('POST', `/api/v2/meetings/${twice}/transcribe`, {})).status, 200);
  await waitFor(async () => { const v = await view(twice); return v.v2.state === 'done' ? v : null; }, 'the transcript by hand');
});

v2test('a transcription that is stuck twice stops with the reason, and can be stopped and restarted by hand', async () => {
  const id = await recordStuck('Stuck for good', 2);
  const failed = await waitFor(async () => { const v = await view(id); return v.v2.state === 'error' ? v : null; }, 'both tries to be given up', 30000);
  assert.match(failed.v2.error, /made no progress/);
  assert.match(failed.v2.error, /second try/);
  assert.equal(failed.job, null);
  const audio = path.join(tmp, 'data', 'audio', id);
  assert.ok(fs.readdirSync(audio).some((name) => name.endsWith('.flac')), 'the recording is kept');

  // Transcribe again, get stuck again, and stop it by hand.
  fs.writeFileSync(path.join(audio, 'hang.test'), '2');
  assert.equal((await call('POST', `/api/v2/meetings/${id}/transcribe`, {})).status, 200);
  await waitFor(async () => { const v = await view(id); return v.job && v.job.progress === 0.27; }, 'the third run to get stuck');
  assert.equal((await call('POST', `/api/v2/meetings/${id}/transcribe/stop`, {})).status, 200);
  const stopped = await view(id);
  assert.equal(stopped.v2.state, 'error');
  assert.equal(stopped.v2.stopped, true);
  assert.match(stopped.v2.error, /was stopped/);
  assert.equal(stopped.job, null);
  assert.equal((await call('GET', '/api/v2/status')).json.jobs.length, 0);
  assert.ok(fs.readdirSync(audio).some((name) => name.endsWith('.flac')));

  // Stuck once more; "Restart transcription" ends that run and the next one finishes.
  fs.writeFileSync(path.join(audio, 'hang.test'), '1');
  assert.equal((await call('POST', `/api/v2/meetings/${id}/transcribe`, {})).status, 200);
  await waitFor(async () => { const v = await view(id); return v.job && v.job.progress === 0.27; }, 'the fourth run to get stuck');
  assert.equal((await call('POST', `/api/v2/meetings/${id}/transcribe`, { restart: true })).status, 200);
  const done = await waitFor(async () => { const v = await view(id); return v.v2.state === 'done' ? v : null; }, 'the restarted transcription');
  assert.ok(done.lines.length > 0);
  assert.equal(done.v2.stopped, undefined);
});

const recStatus = async () => (await call('GET', '/api/v2/status')).json;
const audioFiles = (id) => fs.readdirSync(path.join(tmp, 'data', 'audio', id));

v2test('joining a meeting again while its first part is transcribed: that run ends and the whole recording is transcribed', async () => {
  const id = '20260306-1000-abc-defg-hij-rejn';
  const startedAt = new Date().toISOString();
  const push = (status) => call('PUT', `/api/ingest/${id}`, { code: 'abc-defg-hij', title: 'Left and joined again', startedAt, status, entries: [] });
  await push('live');
  await waitFor(async () => { const s = await recStatus(); return s.recording && s.recording.meetingId === id && s.recording.status && s.recording.status.elapsedS >= 5; }, 'the first part');
  fs.writeFileSync(path.join(tmp, 'data', 'audio', id, 'hang.test'), '1');
  await push('ended');
  await waitFor(async () => { const v = await view(id); return v.job && v.job.progress === 0.27; }, 'the transcription of the first part to be under way');
  const firstMs = stored(id).audio.durationMs;
  assert.ok(firstMs >= 5000);

  await push('live');
  await waitFor(async () => { const s = await recStatus(); return s.recording && s.recording.meetingId === id && s.recording.status && s.recording.status.elapsedS >= firstMs / 1000 + 5; }, 'the second part');
  assert.equal((await recStatus()).jobs.length, 0, 'the transcription of the first part alone was ended');
  assert.equal((await view(id)).v2.state, 'recording');

  await push('ended');
  const done = await waitFor(async () => { const v = await view(id); if (v.v2.state === 'error') throw new Error(v.v2.error); return v.v2.state === 'done' ? v : null; }, 'the transcript of the whole recording');
  assert.ok(done.lines.length > 0);
  assert.ok(stored(id).audio.durationMs >= firstMs + 4000, 'the second part is in the recording that was transcribed');
  assert.deepEqual(audioFiles(id).filter((name) => /\.part\d+\.flac$/.test(name)), []);
});

v2test('a meeting counts as labelled only once the owner has named every speaker', async () => {
  const id = '20260306-1100-abc-defg-hij-labl';
  const groups = (await runMeeting(id, { captions: false })).clusters;
  assert.ok(groups.length >= 2, 'the test needs two speaker groups');
  // A name nottee put there by voice, never confirmed by the owner.
  hub.store.mutate(id, (m) => {
    for (const c of Object.values(m.clusters)) { c.personId = null; c.labelSource = null; }
    const other = m.clusters[String(groups[1].id)];
    other.personId = 'p_00000000'; other.labelSource = 'auto'; other.confidence = 0.9;
  });
  assert.equal((await call('POST', `/api/v2/meetings/${id}/clusters/${groups[0].id}/name`, { name: 'Carol Example' })).status, 200);
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(stored(id).v2.labelledAt, undefined, 'an unconfirmed automatic name does not make the meeting labelled');
  assert.ok(audioFiles(id).includes('system.flac'), 'the audio is still lossless');
  hub.store.mutate(id, (m) => { const other = m.clusters[String(groups[1].id)]; other.personId = null; other.labelSource = null; });
  assert.equal((await call('POST', `/api/v2/meetings/${id}/clusters/${groups[1].id}/name`, { name: 'Dan Example' })).status, 200);
  assert.ok(stored(id).v2.labelledAt, `every speaker confirmed by the owner: labelled (${JSON.stringify(stored(id).clusters)})`);
});

v2test('when the engine dies during a recording, the recording goes on as a new part and both parts are kept', async () => {
  const started = await call('POST', '/api/v2/record/start', { title: 'Engine dies' });
  assert.equal(started.status, 200, JSON.stringify(started.json));
  const id = started.json.id;
  await waitFor(async () => { const s = await recStatus(); return s.recording && s.recording.status && s.recording.status.elapsedS >= 12; }, 'the first part');
  hub.v2.engine.child.kill();
  await waitFor(async () => { const s = await recStatus(); return s.engine.state === 'ready' && s.recording && s.recording.meetingId === id && s.recording.status && s.recording.status.elapsedS >= 20; }, 'the recording to go on with a new engine', 30000);
  assert.ok(audioFiles(id).some((name) => /\.part1\.flac$/.test(name)), 'the part the dead engine wrote is still on disk');
  assert.equal((await call('POST', '/api/v2/record/stop', {})).status, 200);
  const done = await waitFor(async () => { const v = await view(id); if (v.v2.state === 'error') throw new Error(v.v2.error); return v.v2.state === 'done' ? v : null; }, 'the transcript');
  const record = stored(id);
  assert.ok(record.audio.warnings.includes('engine-lost'));
  assert.equal(record.audio.warnings.filter((w) => w.endsWith('-unjoined')).length, 0, JSON.stringify(record.audio.warnings));
  assert.ok(record.audio.durationMs >= 20000, `both parts are in the recording (${record.audio.durationMs} ms)`);
  assert.deepEqual(audioFiles(id).filter((name) => /\.part\d+\.flac$/.test(name)), []);
  // The first part really holds sound, not silence: the waveform says so.
  const peaks = (await call('GET', `/api/v2/meetings/${id}/peaks`)).json;
  const early = (peaks.system || []).slice(25, 25 * 8);
  assert.ok(early.length > 0 && Math.max(...early) > 5, 'the first seconds of the recording hold sound');
  assert.ok(done.lines.length > 0);
});

v2test('a backup or a restore does not start while a meeting is being recorded', async () => {
  assert.equal((await call('PUT', '/api/settings', { backupDir: path.join(tmp, 'backups') })).status, 200);
  const started = await call('POST', '/api/v2/record/start', { title: 'While backing up' });
  assert.equal(started.status, 200, JSON.stringify(started.json));
  await waitFor(async () => { const s = await recStatus(); return s.recording && s.recording.status && s.recording.status.elapsedS >= 3; }, 'the recording');
  const check = (await call('POST', '/api/backup/check', { action: 'backup' })).json;
  assert.equal(check.ok, false);
  assert.ok(check.checks.some((c) => c.group === 'requirements' && c.level === 'block' && /being recorded/.test(c.text)));
  assert.equal((await call('POST', '/api/backup/run', { action: 'backup', confirmed: true })).status, 409);
  assert.equal(fs.existsSync(path.join(tmp, 'backups', 'nottee-backup')), false);
  // Nor can the data folder be moved from under the recording.
  const moved = await call('PUT', '/api/settings', { dataDir: path.join(tmp, 'other-data') });
  assert.equal(moved.status, 400);
  assert.match(moved.json.error, /data folder cannot be changed right now/);
  assert.equal(fs.existsSync(path.join(tmp, 'other-data')), false);
  assert.equal((await call('POST', '/api/v2/record/stop', {})).status, 200);
  await waitFor(async () => { const v = await view(started.json.id); return v.v2 && v.v2.state === 'done'; }, 'its transcript');
  // With the engine installed and nothing running, the checks pass and the recording is in the backup.
  const free = (await call('POST', '/api/backup/check', { action: 'backup' })).json;
  assert.equal(free.ok, true, JSON.stringify(free.checks.filter((c) => c.level === 'block')));
  assert.equal((await call('POST', '/api/backup/run', { action: 'backup', confirmed: true })).status, 202);
  await waitFor(async () => { const b = (await call('GET', '/api/backup')).json; return !b.job.running && b.job.endedAt ? b : null; }, 'the backup');
  assert.ok(fs.existsSync(path.join(tmp, 'backups', 'nottee-backup', 'data', 'audio', started.json.id, 'system.flac')));
  const manifest = JSON.parse(fs.readFileSync(path.join(tmp, 'backups', 'nottee-backup', 'backup.json'), 'utf8'));
  assert.ok(manifest.counts.recorded >= 1 && manifest.counts.people >= 1, JSON.stringify(manifest.counts));
  assert.equal(manifest.engine.version.length > 0, true);
});

v2test('a recording that could not be closed is not written off: its audio is collected when the engine is back', async () => {
  const started = await call('POST', '/api/v2/record/start', { title: 'Cannot be closed' });
  assert.equal(started.status, 200, JSON.stringify(started.json));
  const id = started.json.id;
  await waitFor(async () => { const s = await recStatus(); return s.recording && s.recording.status && s.recording.status.elapsedS >= 12; }, 'the recording');
  // The engine is gone at the moment the recording is to be closed.
  hub.v2.engine.child.kill();
  assert.equal((await call('POST', '/api/v2/record/stop', {})).status, 200);
  const seen = [];
  const done = await waitFor(async () => {
    const v = await view(id);
    if (v.v2 && !seen.includes(v.v2.state)) seen.push(v.v2.state);
    if (v.v2 && v.v2.state === 'error') throw new Error(v.v2.error);
    return v.v2 && v.v2.state === 'done' ? v : null;
  }, 'the transcript of the recording that could not be closed', 40000);
  assert.equal(seen.includes('not-recorded'), false, `the meeting was never written off (${seen.join(', ')})`);
  const record = stored(id);
  assert.equal(record.audio.system, 'system.flac');
  assert.ok(record.audio.durationMs >= 8000, `the audio recorded before is there (${record.audio.durationMs} ms)`);
  assert.deepEqual(audioFiles(id).filter((name) => /\.part\d+\.flac$/.test(name)), []);
  assert.ok(done.lines.length > 0);
});

v2test('a meeting that could not be recorded at first says so when its recording starts later', async () => {
  const started = await call('POST', '/api/v2/record/start', { title: 'Busy call' });
  assert.equal(started.status, 200, JSON.stringify(started.json));
  await waitFor(async () => { const s = await recStatus(); return s.recording && s.recording.meetingId === started.json.id && s.recording.status; }, 'the first recording');
  const lateId = '20260306-1300-late-start-dddd';
  const live = { title: 'Late call', startedAt: new Date().toISOString(), status: 'live', entries: [] };
  await call('PUT', `/api/ingest/${lateId}`, live);
  await waitFor(async () => { const v = await view(lateId); return v.v2 && v.v2.error ? v : null; }, 'the second meeting to be marked');
  assert.equal((await call('POST', '/api/v2/record/stop', {})).status, 200);
  // The meeting still runs: its next push starts the recording, part-way in.
  await waitFor(async () => {
    await call('PUT', `/api/ingest/${lateId}`, live);
    const s = await recStatus();
    return s.recording && s.recording.meetingId === lateId && s.recording.status && s.recording.status.elapsedS >= 5;
  }, 'the late recording');
  const during = stored(lateId);
  assert.ok(during.audio.warnings.includes('late-start'), JSON.stringify(during.audio));
  assert.match(during.v2.lateNote, /beginning of this meeting was not recorded.*another meeting was being recorded/);
  await call('PUT', `/api/ingest/${lateId}`, { ...live, status: 'ended' });
  await waitFor(async () => { const v = await view(lateId); return v.v2 && v.v2.state === 'done'; }, 'its transcript');
  assert.ok(stored(lateId).audio.warnings.includes('late-start'), 'the mark stays on the finished meeting');
  await waitFor(async () => { const v = await view(started.json.id); return v.v2 && v.v2.state === 'done'; }, 'the first transcript');
});

v2test('deleting a meeting while it is transcribed ends the transcription and moves its audio to the trash', async () => {
  const id = await recordStuck('Deleted while transcribing', 1);
  assert.equal((await call('DELETE', `/api/meetings/${id}`)).status, 200);
  await waitFor(() => !fs.existsSync(path.join(tmp, 'data', 'audio', id)), 'the audio to leave the audio folder');
  assert.ok(fs.readdirSync(path.join(tmp, 'data', 'trash')).some((name) => name.startsWith(id) && name.endsWith('.audio')));
  // Nothing is left running for it.
  await waitFor(async () => (await call('POST', '/api/backup/check', { action: 'backup' })).json.ok, 'the hub to be free again');
});

v2test('transcribing again keeps the confirmed names where the same person speaks, and takes the others back', async () => {
  const id = '20260307-1400-again-eeee';
  const done = await runMeeting(id, { seconds: 30 });
  const cluster = done.clusters[0];
  const named = await call('POST', `/api/v2/meetings/${id}/clusters/${cluster.id}/name`, { name: 'Carol Again' });
  assert.equal(named.status, 200, JSON.stringify(named.json));
  const person = named.json.person;
  const samplesOf = async () => (await call('GET', `/api/v2/people/${person.id}/samples`)).json.samples.filter((s) => s.meeting === id);
  assert.ok((await samplesOf()).length >= 1);
  assert.equal((await call('POST', `/api/v2/meetings/${id}/transcribe`, {})).status, 200);
  await waitFor(() => stored(id).v2.state === 'done', 'the second transcript');
  assert.deepEqual(Object.values(stored(id).clusters).filter((c) => c.personId === person.id).map((c) => c.labelSource), ['manual']);
  await waitFor(async () => (await samplesOf()).length >= 1, 'the voice to be known still');

  // A named group that nobody of the new text matches: its name and its samples go.
  hub.store.mutate(id, (m) => { m.turns = [{ start: 0, end: 600, cluster: Number(Object.entries(m.clusters).find(([, c]) => c.personId === person.id)[0]) }]; });
  assert.equal((await call('POST', `/api/v2/meetings/${id}/transcribe`, {})).status, 200);
  await waitFor(() => { const m = stored(id); return m.v2.state === 'done' && (m.v2.notes || []).some((n) => /names you had confirmed.*were cleared/.test(n)); }, 'the third transcript');
  assert.ok(Object.values(stored(id).clusters).every((c) => c.labelSource !== 'manual'));
  await waitFor(async () => (await samplesOf()).length === 0, 'the samples of the old name to be taken back');
});

v2test('the owner says how many people spoke, and the voices are sorted anew without transcribing', async () => {
  const id = '20260307-1500-count-eeee';
  const done = await runMeeting(id, { seconds: 30 });
  const send = (count) => call('POST', `/api/v2/meetings/${id}/speakers`, { count });
  const sorted = () => waitFor(async () => { const v = await view(id); return v.v2.state === 'done' ? v : null; }, 'the voices to be sorted');
  const words = (v) => v.lines.map((l) => l.text).join(' ');
  assert.equal(done.speakerCount, 0);
  for (const wrong of [-1, 21, 1.5, '2', null]) assert.equal((await send(wrong)).status, 400, String(wrong));

  // A check, a highlight and a name are there before.
  const checked = done.lines.filter((l) => l.track === 'system')[1];
  await call('POST', `/api/v2/meetings/${id}/segments/${checked.seq}/review`, { choice: 'edited', text: 'What was really said' });
  await call('POST', `/api/v2/meetings/${id}/segments/${checked.seq}/highlight`, { kind: 'star' });
  const named = await call('POST', `/api/v2/meetings/${id}/clusters/${done.clusters[0].id}/name`, { name: 'Gina Count' });
  assert.equal(named.status, 200);
  const before = await view(id);
  const finishedAt = stored(id).whisper.finishedAt;

  assert.equal((await send(1)).status, 200);
  assert.equal((await send(2)).status, 409, 'one at a time');
  const one = await sorted();
  assert.equal(one.clusters.length, 1);
  assert.equal(one.speakerCount, 1);
  assert.equal(words(one), words(before), 'the words are the same');
  assert.equal(stored(id).whisper.finishedAt, finishedAt, 'Whisper did not run');
  assert.equal(stored(id).segments.find((s) => s.review).review.text, 'What was really said');
  assert.equal(one.highlights.filter((h) => h.seq != null).length, 1);
  assert.equal(one.undo, null, 'a name given to the old groups cannot be undone into the new ones');
  assert.ok(one.v2.notes.some((n) => /were cleared/.test(n)));
  assert.deepEqual(stored(id).segments.map((s) => s.id), stored(id).segments.map((_, i) => i));
  await waitFor(async () => (await call('GET', `/api/v2/people/${named.json.person.id}/samples`)).json.samples.every((s) => s.meeting !== id), 'the samples of the old name to be taken back');
  assert.ok(!fs.existsSync(path.join(tmp, 'data', 'audio', id, 'regroup.json')), 'nothing is left behind');

  assert.equal((await send(2)).status, 200);
  assert.equal((await sorted()).clusters.length, 2);
  assert.equal((await send(0)).status, 200);
  assert.equal((await sorted()).speakerCount, 0);

  // Stopped, or stuck: the transcript and its speakers stay as they were.
  const hang = path.join(tmp, 'data', 'audio', id, 'hang.test');
  const same = stored(id);
  for (const stop of [true, false]) {
    fs.writeFileSync(hang, '1');
    assert.equal((await send(1)).status, 200);
    if (stop) assert.equal((await call('POST', `/api/v2/meetings/${id}/transcribe/stop`, {})).status, 200);
    const after = await sorted();
    assert.equal(after.v2.sorting, undefined);
    assert.deepEqual(stored(id).segments, same.segments);
    assert.deepEqual(stored(id).clusters, same.clusters);
    if (!stop) assert.match(after.v2.error, /speakers are as they were/);
    fs.rmSync(hang, { force: true });
  }
});

v2test('a line the owner gave to somebody stays theirs when the voices are sorted or transcribed again', async () => {
  const id = '20260307-1600-given-eeee';
  const done = await runMeeting(id, { seconds: 30 });
  assert.ok(done.lines.every((l) => typeof l.unsure === 'boolean'));
  const system = done.lines.filter((l) => l.track === 'system');
  const wrong = system[1];
  const other = done.clusters.find((c) => c.id !== wrong.cluster).id;
  assert.equal((await post(id, `segments/${wrong.seq}/move`, { cluster: other })).status, 200);

  // A doubtful line is settled by saying that it is right, and that can be undone.
  hub.store.mutate(id, (m) => { m.segments.find((s) => s.id === system[2].seq).unsure = true; });
  const lineOf = async (seq) => (await view(id)).lines.find((l) => l.seq === seq);
  assert.equal((await lineOf(system[2].seq)).unsure, true);
  assert.equal((await post(id, `segments/${system[2].seq}/move`, { cluster: system[2].cluster })).status, 200);
  assert.equal((await lineOf(system[2].seq)).unsure, false);
  assert.equal((await post(id, 'undo')).status, 200);
  assert.equal((await lineOf(system[2].seq)).unsure, true);

  // Whom a group holds, by a line of theirs that was not touched.
  const at = (m, line) => m.segments.find((s) => s.track === 'system' && Math.abs(s.start - line.start) < 0.3);
  const theirs = system.find((l) => l.cluster === other && l.seq !== wrong.seq && l.seq !== system[2].seq);
  const holds = (what) => {
    const m = stored(id);
    assert.equal(at(m, wrong).cluster, at(m, theirs).cluster, `${what}: the line is still the other person's`);
    assert.equal(at(m, wrong).moved, true, what);
  };
  const ended = () => waitFor(async () => (await view(id)).v2.state === 'done', 'the work to end');
  assert.equal((await post(id, 'speakers', { count: 2 })).status, 200);
  await ended();
  holds('sorted again');
  assert.equal((await post(id, 'transcribe', {})).status, 200);
  await ended();
  holds('transcribed again');

  // Another model cuts the text elsewhere: the line that lies inside the old
  // one is meant, and one that is gone is named.
  hub.store.mutate(id, (m) => {
    const line = at(m, wrong);
    line.start -= 1.5;
    line.end += 1.5;
    m.segments.push({ id: 999, track: 'system', start: 500, end: 502, text: 'gone', words: [], cluster: line.cluster, moved: true });
  });
  assert.equal((await post(id, 'transcribe', {})).status, 200);
  await ended();
  holds('cut elsewhere');
  assert.ok(stored(id).v2.notes.some((n) => /^1 line you had given to a speaker could not be found/.test(n)), JSON.stringify(stored(id).v2.notes));
});

v2test('a broken engine does not break caption capture', async () => {
  hub.v2.engine.child.kill();
  await waitFor(() => hub.v2.engine.state !== 'ready', 'the engine to be gone');
  const res = await call('PUT', '/api/ingest/20260304-1100-v1alive-bbbb', { title: 'Still works', startedAt: '2026-03-04T11:00:00.000Z', status: 'ended', entries: [{ seq: 0, speaker: 'Alice', text: 'Captions carry on', at: '2026-03-04T11:00:05.000Z' }] });
  assert.equal(res.status, 200);
  assert.equal((await call('GET', '/api/meetings?q=carry%20on')).json.meetings.length, 1);
});

/* ---------- undo, import (1.14) ---------- */

const post = (id, what, body = {}) => call('POST', `/api/v2/meetings/${id}/${what}`, body);
const people = async () => (await call('GET', '/api/v2/people')).json.people;

v2test('moved words go to another speaker, the voices follow, and it can be undone', async () => {
  const id = '20260308-0900-give-aaaa';
  const done = await runMeeting(id, { seconds: 30 });
  const [one, two] = done.clusters;
  assert.equal((await post(id, `clusters/${two.id}/name`, { name: 'Gita Give' })).status, 200);
  const gita = async () => (await people()).find((p) => p.name === 'Gita Give');
  const had = (await gita()).sampleCount;
  const before = stored(id);
  const line = done.lines.find((l) => l.track === 'system' && l.cluster === one.id && l.end - l.start > 1.2);
  const { lines } = (await call('GET', `/api/v2/meetings/${id}/words`)).json;
  const mine = lines.find((l) => l.seq === line.seq);
  assert.ok(mine && mine.words.length >= 1 && mine.cluster === one.id, JSON.stringify(mine));
  assert.ok(lines.some((l) => l.own), 'the owner\'s own words are shown too');
  const given = await post(id, 'words', { lines: [{ seq: mine.seq, start: mine.start, who: mine.words.map(() => two.id) }] });
  assert.equal(given.status, 200, JSON.stringify(given.json));
  assert.ok(given.json.learned >= 1);
  const after = stored(id);
  assert.equal(after.segments.find((s) => s.track === 'system' && s.start === line.start).cluster, two.id);
  assert.ok(after.turns.some((t) => t.cluster === two.id && t.start === line.start));
  assert.ok((await gita()).sampleCount > had, 'the person learned the voice of that part');
  const samples = JSON.parse(fs.readFileSync(path.join(tmp, 'data', 'audio', id, 'clusters.json'), 'utf8'));
  assert.ok(samples[two.id].some((s) => s.given));
  assert.ok(!(samples[one.id] || []).some((s) => Math.min(s.end, line.end) - Math.max(s.start, line.start) > 0.1), 'and the other speaker no longer has it');

  assert.equal((await post(id, 'undo')).status, 200);
  assert.deepEqual(stored(id).segments, before.segments);
  assert.deepEqual(stored(id).turns, before.turns);
  assert.equal((await gita()).sampleCount, had);
  assert.equal((await post(id, 'words', { lines: [] })).status, 400);
  assert.equal((await post(id, 'words', { lines: [{ seq: mine.seq, start: 1234, who: [two.id] }] })).status, 409);
  assert.equal((await post(id, 'words', { lines: [{ seq: mine.seq, start: mine.start, who: mine.words.map(() => '../x') }] })).status, 404);
  assert.equal((await call('DELETE', `/api/v2/people/${(await gita()).id}`)).status, 200);
});

v2test('the microphone\'s words can be somebody else\'s and the computer\'s the owner\'s, also after sorting and transcribing again', async () => {
  const id = '20260308-0915-mic-aaaa';
  const done = await runMeeting(id);
  const before = stored(id);
  const samples = () => fs.readFileSync(path.join(tmp, 'data', 'audio', id, 'clusters.json'), 'utf8');
  const heard = samples();
  const mic = done.lines.filter((l) => l.track === 'mic');
  const taken = done.lines.filter((l) => l.track === 'system').at(-1);
  const [one] = done.clusters;
  assert.ok(mic.length >= 2 && mic.every((l) => l.mine && l.speakerKey === 'self'), JSON.stringify(mic));
  const { lines } = (await call('GET', `/api/v2/meetings/${id}/words`)).json;
  const all = (line, who) => { const l = lines.find((x) => x.seq === line.seq); return { seq: l.seq, start: l.start, who: l.words.map(() => who) }; };

  // To somebody in the meeting, and to somebody who is heard at the microphone only.
  assert.equal((await post(id, 'words', { lines: [all(mic[0], one.id), all(mic[1], 'new:1')] })).status, 200);
  assert.equal(samples(), heard, 'the microphone teaches no voice');
  assert.deepEqual(stored(id).turns, before.turns);
  const guest = stored(id).segments.find((s) => s.start === mic[1].start && s.track === 'mic').cluster;
  const named = await post(id, `clusters/${guest}/name`, { name: 'Gus Guest' });
  assert.equal(named.status, 200, JSON.stringify(named.json));
  // And one of the others' lines is the owner's.
  assert.equal((await post(id, `segments/${taken.seq}/move`, { cluster: 'self' })).status, 200);
  const at = (line) => stored(id).segments.find((s) => s.track === line.track && Math.abs(s.start - line.start) < 0.3);
  const holds = async (what) => {
    const now = await view(id);
    const shown = (line) => now.lines.find((l) => l.seq === at(line).id);
    assert.equal(shown(mic[1]).speaker, 'Gus Guest', what);
    assert.equal(shown(mic[0]).cluster, shown(done.lines.find((l) => l.track === 'system' && l.cluster === one.id && l.seq !== taken.seq)).cluster, what);
    assert.deepEqual([shown(taken).speakerKey, at(taken).mine, at(taken).cluster], ['self', true, null], what);
    assert.equal(now.clusters.filter((c) => c.name === 'Gus Guest').length, 1, what);
    assert.ok(!now.v2.notes.some((n) => /could not be found/.test(n)), what);
  };
  await holds('moved');
  const ended = () => waitFor(async () => (await view(id)).v2.state === 'done', 'the work to end');
  assert.equal((await post(id, 'speakers', { count: 2 })).status, 200);
  await ended();
  await holds('sorted again');
  assert.equal((await post(id, 'transcribe', {})).status, 200);
  await ended();
  await holds('transcribed again');

  // Undone: the line is somebody else's again.
  assert.equal((await post(id, `segments/${at(mic[1]).id}/move`, { cluster: 'self' })).status, 200);
  assert.equal(at(mic[1]).cluster, null);
  assert.equal((await post(id, 'undo')).status, 200);
  await holds('undone');
  const again = await post(id, 'listen', { start: mic[0].start, end: mic[0].end, track: 'mic' });
  assert.equal(again.status, 200, JSON.stringify(again.json));
  assert.ok(again.json.options.length >= 1);
  assert.equal((await post(id, 'listen', { start: 1, end: 3, track: '../x' })).status, 400);
  // Joined with somebody else, the guest's words go along.
  const other = (await view(id)).clusters.find((c) => c.name !== 'Gus Guest');
  assert.equal((await post(id, `clusters/${at(mic[1]).cluster}/merge`, { into: other.id })).status, 200);
  assert.equal(at(mic[1]).cluster, other.id);
});

v2test('added lines stay through sorting and transcribing again, and a part can be heard again', async () => {
  const id = '20260308-0930-added-aaaa';
  const done = await runMeeting(id, { seconds: 30 });
  assert.equal((await call('GET', '/api/v2/status')).json.secondPass.chosen, false);
  // Whisper misses the longest line of the others from now on.
  const others = done.lines.filter((l) => l.track === 'system');
  const longest = others.reduce((best, l, i) => (l.end - l.start > others[best].end - others[best].start ? i : best), 0);
  fs.writeFileSync(path.join(tmp, 'data', 'audio', id, 'skip.test'), String(longest));
  const ended = () => waitFor(async () => (await view(id)).v2.state === 'done', 'the work to end');
  assert.equal((await call('PUT', '/api/v2/settings', { secondPass: false })).status, 200);
  assert.equal((await post(id, 'transcribe', {})).status, 200);
  await ended();
  const less = stored(id);
  assert.equal(less.segments.length, done.lines.length - 1);
  const { gaps } = (await call('GET', `/api/v2/meetings/${id}/words`)).json;
  assert.equal(gaps.length, 1, JSON.stringify(gaps));
  const [gap] = gaps;
  const heard = await post(id, 'listen', { start: gap.start, end: gap.end });
  assert.equal(heard.status, 200, JSON.stringify(heard.json));
  assert.ok(heard.json.options.length >= 1 && heard.json.model);
  assert.equal(stored(id).segments.length, less.segments.length, 'listening stores nothing');
  assert.equal((await post(id, 'listen', { start: 5, end: 90 })).status, 400);

  const added = { who: gap.cluster, words: [['Typed', gap.start, gap.start + 0.5], ['here.', gap.start + 0.5, gap.end]] };
  assert.equal((await post(id, 'words', { lines: [], added: [{ ...added, words: [['x', 5, 2]] }] })).status, 400);
  assert.equal((await post(id, 'words', { lines: [], added: [{ ...added, who: 77 }] })).status, 404);
  assert.equal((await post(id, 'words', { lines: [], added: [added] })).status, 200);
  const mine = () => stored(id).segments.filter((s) => s.added);
  const here = () => { const [one, ...more] = mine(); assert.equal(more.length, 0); assert.equal(one.text, 'Typed here.'); assert.ok(one.cluster != null); };
  here();
  assert.equal((await post(id, 'speakers', { count: 2 })).status, 200);
  await ended();
  here();
  assert.equal((await post(id, 'transcribe', {})).status, 200);
  await ended();
  here();
  // Whisper finds the line now: the new text wins, and the owner's is archived.
  fs.rmSync(path.join(tmp, 'data', 'audio', id, 'skip.test'));
  assert.equal((await post(id, 'transcribe', {})).status, 200);
  await ended();
  assert.equal(mine().length, 0);
  assert.ok(stored(id).reviewArchive.some((r) => r.choice === 'added' && r.text === 'Typed here.'));
  assert.match(stored(id).v2.notes.join(' '), /A line you had added was left out/);
  await call('PUT', '/api/v2/settings', { secondPass: true });
  assert.deepEqual((await call('GET', '/api/v2/status')).json.secondPass.on, true);
});

v2test('names, joined speakers, moved lines and corrected lines can be undone in turn, with the voices', async () => {
  const id = '20260308-1000-undo-ffff';
  const done = await runMeeting(id, { seconds: 30 });
  const before = stored(id);
  const library = await people();
  const [one, two] = done.clusters;
  const line = done.lines.find((l) => l.track === 'system');
  assert.equal(done.undo, null);
  assert.equal((await post(id, 'undo')).status, 409, 'nothing to undo yet');

  assert.equal((await post(id, `clusters/${one.id}/name`, { name: 'Erin Undo' })).status, 200);
  assert.equal((await post(id, `segments/${line.seq}/review`, { choice: 'edited', text: 'What was really said.' })).status, 200);
  assert.equal((await post(id, `segments/${line.seq}/move`, { cluster: 'new' })).status, 200);
  assert.equal((await post(id, `clusters/${two.id}/merge`, { into: one.id })).status, 200);
  assert.ok((await people()).some((p) => p.name === 'Erin Undo'));

  const undone = [];
  for (let i = 0; i < 4; i += 1) {
    const res = await post(id, 'undo');
    assert.equal(res.status, 200, JSON.stringify(res.json));
    undone.push(res.json.what);
    if (i === 1) assert.equal(stored(id).segments.find((s) => s.id === line.seq).review.text, 'What was really said.', 'only the last change goes');
  }
  assert.deepEqual(undone, ['joining two speakers', 'moving a line', 'the corrected line', 'the name Erin Undo']);
  const after = stored(id);
  const shape = (m) => m.segments.map((s) => [s.id, s.cluster, s.text, s.review || null, s.moved || null]);
  assert.deepEqual(shape(after), shape(before));
  assert.deepEqual(Object.keys(after.clusters), Object.keys(before.clusters));
  assert.deepEqual((await people()).map((p) => [p.name, p.sampleCount]), library.map((p) => [p.name, p.sampleCount]));
  assert.equal((await view(id)).undo, null);

  // The way forward again is the same request.
  const again = await post(id, `clusters/${one.id}/name`, { name: 'Erin Undo' });
  assert.equal(again.status, 200);
  // Deleting a person takes every way back to that voice with it.
  assert.equal((await call('DELETE', `/api/v2/people/${again.json.person.id}`)).status, 200);
  assert.equal((await post(id, 'undo')).status, 409);
});

async function importFile(bytes, headers = {}) {
  const res = await fetch(`${BASE}/api/v2/import`, { method: 'POST', body: bytes, headers: {
    'X-Nottee-Key': hub.key, 'Content-Type': 'application/octet-stream', 'X-Nottee-File': encodeURIComponent('Gespräch 1.wav'), 'X-Nottee-Title': '', 'X-Nottee-At': '2026-02-03T09:15:00.000Z', ...headers } });
  return { status: res.status, json: await res.json() };
}

v2test('a sound file is imported as a meeting and transcribed; a file without sound leaves nothing', async () => {
  const count = () => fs.readdirSync(path.join(tmp, 'data', 'meetings')).length + fs.readdirSync(path.join(tmp, 'data', 'audio')).length;
  const before = count();
  const refused = await importFile(Buffer.from('no sound here '.repeat(200)));
  assert.equal(refused.status, 400, JSON.stringify(refused.json));
  assert.match(refused.json.error, /cannot read this file/);
  assert.equal((await importFile(Buffer.from('x'), { 'Content-Type': 'text/plain' })).status, 415);
  assert.equal((await importFile(Buffer.from('x'), { 'X-Nottee-At': 'yesterday' })).status, 400);
  assert.equal((await importFile(Buffer.from('x'), { 'X-Nottee-Key': 'wrong' })).status, 401);
  assert.equal(count(), before, 'nothing is left of a refused file');

  const res = await importFile(fs.readFileSync(path.join(fake, 'system.wav')));
  assert.equal(res.status, 200, JSON.stringify(res.json));
  const { id } = res.json;
  assert.match(id, /^20260203-\d{4}-import-[0-9a-f]{6}$/);
  const v = await waitFor(async () => { const one = await view(id); return one.v2.state === 'done' ? one : null; }, 'the transcript of the imported file');
  assert.equal(v.title, 'Gespräch 1');
  assert.ok(v.lines.length > 0 && v.lines.every((l) => l.track === 'system'));
  assert.equal(v.audio.importedFrom, 'Gespräch 1.wav');
  assert.equal(Date.parse(v.endedAt) - Date.parse(v.startedAt), v.audio.durationMs);
  assert.equal(fs.existsSync(path.join(tmp, 'data', 'imports')), false, 'the copy is removed');
});

/* ---------- one recording, several meetings (1.15) ---------- */

v2test('what belongs to a part goes with it, with its times moved', () => {
  const { takePart } = require('../server/split.js');
  const at = (s) => new Date(Date.parse('2026-03-09T10:00:00.000Z') + s * 1000).toISOString();
  const seg = (id, track, start, end, cluster) => ({ id, track, start, end, text: `line ${id}`, words: [{ word: 'x', start, end }], cluster });
  const meeting = {
    id: 'whole-meeting', title: 'Whole', code: 'abc', startedAt: at(-3), endedAt: at(101), status: 'ended', mdFile: 'x.md', drive: { id: 'd' },
    audio: { startedAt: at(0), durationMs: 100000, mic: 'mic.flac', system: 'system.flac', format: 'flac', warnings: ['late-start', 'mic-lost'] },
    entries: [{ seq: 0, speaker: 'A', text: 'early', at: at(-2), end: at(-1) }, { seq: 1, speaker: 'A', text: 'one', at: at(20), end: at(90) }, { seq: 2, speaker: 'B', text: 'two', at: at(70), end: at(71) }],
    segments: [seg(0, 'system', 10, 20, 1), seg(1, 'system', 37, 47, 1), seg(2, 'mic', 39, 44, null), seg(3, 'system', 60, 62, 2)],
    turns: [{ start: 10, end: 47, cluster: 1 }, { start: 60, end: 62, cluster: 2 }],
    clusters: { 1: { seconds: 37, samples: 5, personId: 'p_1', labelSource: 'manual' }, 2: { seconds: 2, samples: 1 } },
    cuts: [{ start: 30, end: 50 }], overlaps: [], moments: [{ t: 41, at: at(41) }],
    highlights: [{ track: 'system', start: 37, end: 47, kind: 'action' }], reviewArchive: [{ track: 'mic', start: 80, end: 81, text: 'kept' }],
    minutes: { text: 'What was decided.' }, whisper: { model: 'medium' }, v2: { state: 'done' },
  };
  const parts = [{ start: 0, end: 40, title: 'First' }, { start: 40, end: 100, title: 'Second' }];
  const one = takePart(meeting, parts, 0, { id: 'part-one', withMinutes: false, samples: { 1: 3 }, tracks: { mic: 'mic.flac', system: 'system.flac' } });
  const two = takePart(meeting, parts, 1, { id: 'part-two', withMinutes: true, samples: { 1: 2, 2: 1 }, tracks: { mic: 'mic.opus', system: 'system.opus' } });
  // Line 1 lies 3 s before the border and 7 s after it; line 2 1 s and 4 s.
  assert.deepEqual(one.segments.map((s) => s.id), [0]);
  assert.deepEqual(two.segments.map((s) => [s.id, s.start, s.end, s.words[0].start]), [[1, 0, 7, 0], [2, 0, 4, 0], [3, 20, 22, 20]]);
  assert.deepEqual([one, two].map((m) => m.entries.map((e) => e.seq)), [[0, 1], [2]]);
  assert.deepEqual([one, two].map((m) => m.cuts), [[{ start: 30, end: 40 }], [{ start: 0, end: 10 }]]);
  assert.deepEqual([one, two].map((m) => Object.entries(m.clusters).map(([k, c]) => [k, c.seconds, c.samples])), [[['1', 30, 3]], [['1', 7, 2], ['2', 2, 1]]]);
  assert.deepEqual(two.highlights, [{ track: 'system', start: 0, end: 7, kind: 'action' }]);
  assert.deepEqual([two.moments[0].t, two.reviewArchive[0].start], [1, 40]);
  assert.deepEqual([one.startedAt, one.endedAt, two.startedAt, two.endedAt], [at(0), at(40), at(40), at(100)]);
  assert.deepEqual([one.audio.format, two.audio.format, one.audio.warnings, two.audio.warnings], ['flac', 'opus', ['late-start', 'mic-lost'], ['mic-lost']]);
  assert.deepEqual([one.minutes, two.minutes], [undefined, meeting.minutes]);
  assert.ok([one, two].every((m) => m.drive === undefined && m.mdFile === undefined && m.titleEdited));
  assert.equal(meeting.segments[1].start, 37, 'the meeting itself is not changed');
});

v2test('a split that was cut off is taken back at the next start, with nothing lost', () => {
  const at = (...names) => path.join(tmp, 'data', ...names);
  assert.equal(fs.readFileSync(at('audio', HALF_SPLIT, 'system.flac'), 'utf8'), 'the sound');
  assert.equal(stored(HALF_SPLIT).title, 'Half split');
  assert.deepEqual(fs.readdirSync(at('meetings')).filter((n) => n.includes('half-part')), []);
  assert.deepEqual(fs.readdirSync(at('audio')).filter((n) => n.includes('half-part')), []);
  assert.equal(fs.existsSync(at('splitting', HALF_SPLIT)), false);
});

v2test('a recording becomes two meetings, a later push does not bring the old one back, and it can be joined again', async () => {
  const id = '20260309-1000-split-gggg';
  const done = await runMeeting(id, { seconds: 45 });
  const cluster = done.clusters[0];
  const named = await post(id, `clusters/${cluster.id}/name`, { name: 'Fernando Split' });
  assert.equal(named.status, 200);
  const line = done.lines.at(-1);
  assert.equal((await post(id, `segments/${line.seq}/highlight`, { kind: 'action', note: 'later' })).status, 200);
  assert.equal((await call('PUT', `/api/meetings/${id}/minutes/draft`, { text: 'A draft.' })).status, 200);
  const whole = stored(id);
  const total = whole.audio.durationMs / 1000;
  const middle = done.lines[Math.floor(done.lines.length / 2)].start - 0.05;
  const samplesOf = async () => (await call('GET', `/api/v2/people/${named.json.person.id}/samples`)).json.samples;
  const samples = await samplesOf();
  assert.deepEqual([done.noSplit, done.splitFrom, done.joinedAgain], ['', null, []]);

  const split = (body) => post(id, 'split', body);
  const both = [{ keep: true, title: 'Morning' }, { keep: true, title: 'Afternoon' }];
  for (const wrong of [{}, { borders: [], parts: [both[0]] }, { borders: [middle], parts: [both[0]] }, { borders: [total + 5], parts: both, minutesTo: 0 }, { borders: [middle], parts: both }, { borders: [middle], parts: [{ keep: false }, { keep: false }], minutesTo: 0 }]) assert.equal((await split(wrong)).status, 400, JSON.stringify(wrong));
  assert.deepEqual(stored(id), whole, 'a refused split changes nothing');

  const res = await split({ borders: [middle], parts: both, minutesTo: 1 });
  assert.equal(res.status, 200, JSON.stringify(res.json));
  const [a, b] = res.json.ids.map(stored);
  assert.deepEqual([a.title, b.title, a.minutesDraft, b.minutesDraft.text], ['Morning', 'Afternoon', undefined, 'A draft.']);
  assert.equal(a.segments.length + b.segments.length, whole.segments.length);
  assert.equal(a.entries.length + b.entries.length, whole.entries.length);
  assert.equal(a.audio.durationMs + b.audio.durationMs, whole.audio.durationMs);
  assert.deepEqual([a.highlights || [], b.highlights].map((l) => l.length), [0, 1]);
  assert.equal((await call('GET', `/api/v2/meetings/${id}`)).status, 404);
  const sound = await call('GET', `/api/v2/meetings/${b.id}/audio/system`);
  assert.equal(sound.status, 200);
  assert.ok((await call('GET', `/api/v2/meetings/${b.id}/peaks`)).json.system.length > 0);
  const trash = fs.readdirSync(path.join(tmp, 'data', 'trash')).filter((n) => n.startsWith(id));
  assert.equal(trash.length, 2, 'the whole recording is in the trash');
  assert.ok((await samplesOf()).every((s) => s.meeting !== id), 'the voice samples follow');
  assert.equal(fs.existsSync(path.join(tmp, 'data', 'splitting', id)), false);
  const brief = (await view(a.id)).splitFrom;
  assert.deepEqual([brief.title, brief.parts, brief.there], [whole.title, 2, true]);

  // The extension pushes the old meeting once more: nothing is made anew.
  const count = async () => (await call('GET', '/api/meetings')).json.meetings.length;
  const before = await count();
  const again = await call('PUT', `/api/ingest/${id}`, { status: 'ended', startedAt: whole.startedAt, entries: whole.entries });
  assert.equal(again.status, 200);
  assert.equal(await count(), before);
  // A line that came late goes to the part it was said in.
  const lateLine = { seq: 5000, speaker: 'Bob Example', text: 'came late', at: new Date(Date.parse(b.startedAt) + 1000).toISOString() };
  await call('PUT', `/api/ingest/${id}`, { status: 'ended', entries: [...whole.entries, lateLine] });
  assert.equal(stored(b.id).entries.at(-1).text, 'came late');
  assert.equal(await count(), before);

  const joined = await post(a.id, 'join-again');
  assert.equal(joined.status, 200, JSON.stringify(joined.json));
  const back = stored(id);
  assert.deepEqual(back.entries.slice(0, -1), whole.entries);
  assert.equal(back.entries.at(-1).text, 'came late', 'what arrived after the split is kept');
  for (const key of ['segments', 'clusters', 'highlights', 'minutesDraft', 'audio']) assert.deepEqual(back[key], whole[key], key);
  assert.equal(await count(), before - 1);
  assert.equal((await call('GET', `/api/v2/meetings/${id}/audio/mic`)).status, 200);
  assert.deepEqual((await samplesOf()).map((s) => [s.meeting, s.start]).sort(), samples.map((s) => [s.meeting, s.start]).sort());
  assert.equal((await post(id, 'join-again')).status, 400);

  // A call that went on after the split is a meeting of its own.
  const second = await split({ borders: [middle], parts: [{ keep: false }, { keep: true, title: 'Only this' }], minutesTo: 1 });
  assert.equal(second.status, 200, JSON.stringify(second.json));
  assert.equal(second.json.ids.length, 1);
  const later = new Date(Date.parse(whole.audio.startedAt) + (total + 400) * 1000).toISOString();
  const more = { seq: 6000, speaker: 'Alice Example', text: 'the next meeting', at: later };
  const next = await call('PUT', `/api/ingest/${id}`, { code: 'abc-defg-hij', title: 'The next one', status: 'live', entries: [...whole.entries, more] });
  assert.equal(next.status, 200);
  assert.notEqual(next.json.id, id);
  await waitFor(async () => { const s = (await call('GET', '/api/v2/status')).json; return s.recording && s.recording.meetingId === next.json.id && s.recording.status && s.recording.status.elapsedS > 5; }, 'the next meeting to be recorded');
  const ended = await call('PUT', `/api/ingest/${id}`, { status: 'ended', entries: [...whole.entries, more, { ...more, seq: 6001, text: 'and its end' }] });
  assert.equal(ended.json.id, next.json.id);
  assert.deepEqual(stored(next.json.id).entries.map((e) => e.seq), [6000, 6001]);
  await waitFor(async () => (await view(next.json.id)).v2.state === 'done', 'its transcript');
});
