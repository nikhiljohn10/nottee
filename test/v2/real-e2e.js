'use strict';
// End-to-end run of v2 with the REAL models: Whisper on the GPU (or whatever
// the engine falls back to) and the sherpa-onnx speaker models. Run with:
//
//     npm run test:v2-real
//
// It needs engine\.venv and the models in data\models (engine\setup.cmd).
// Audio comes from fake devices (WAV files of Windows' built-in voices,
// played eight times faster than real time), so no microphone is used and
// nothing is played aloud. Everything is written to a temporary folder.
//
// Meeting 1: loudspeakers. Two remote people and the owner; the owner's
//            microphone also hears the remote people as an echo.
// Meeting 2: headphones. The same two remote voices say other sentences.
//
// Checked: every sentence is transcribed once, on the right track; the two
// remote voices are told apart; after naming them in meeting 1 they are
// recognised in meeting 2 without input.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..', '..');
const PYTHON = process.env.NOTTEE_ENGINE_PYTHON || path.join(ROOT, 'engine', '.venv', 'Scripts', 'python.exe');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nottee-real-'));
const fake = path.join(tmp, 'fake');
const speech = path.join(tmp, 'speech');
const PORT = 4403;
const BASE = `http://127.0.0.1:${PORT}`;
const SPEED = 8;

Object.assign(process.env, {
  NOTTEE_PORT: String(PORT), NOTTEE_DATA_DIR: path.join(tmp, 'data'), NOTTEE_CONFIG: path.join(tmp, 'config.json'),
  NOTTEE_ENGINE_PORT: '4404', NOTTEE_FAKE_AUDIO: fake, NOTTEE_FAKE_SPEED: String(SPEED),
  NOTTEE_MODELS_DIR: process.env.NOTTEE_MODELS_DIR || path.join(ROOT, 'data', 'models'),
  NOTTEE_V2_SETTLE_MS: '300', NOTTEE_V2_POLL_MS: '200',
});
delete process.env.NOTTEE_ENGINE_STUB;

const failures = [];
const check = (ok, what) => { console.log(`  ${ok ? 'ok    ' : 'FAILED'} ${what}`); if (!ok) failures.push(what); };
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let hubKey = '';   // the hub answers only to who holds its key (set once the hub is made)
const call = async (method, pathname, body) => {
  const res = await fetch(`${BASE}${pathname}`, { method, headers: { 'X-Nottee-Key': hubKey, ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`${method} ${pathname}: ${res.status} ${data.error || ''}`);
  return data;
};
const words = (text) => text.toLowerCase().replace(/[^a-z0-9 ]/g, ' ').split(/\s+/).filter(Boolean)
  .map((w) => ({ twelve: '12', nine: '9', three: '3' }[w] || w));

// How much of the expected sentence is in the line (0..1).
function coverage(expected, got) {
  const want = words(expected);
  const have = new Set(words(got));
  return want.filter((w) => have.has(w)).length / want.length;
}

function build(...flags) {
  const made = spawnSync(PYTHON, [path.join(__dirname, 'make_meeting.py'), speech, fake, ...flags], { encoding: 'utf8' });
  if (made.status !== 0) throw new Error(made.stderr);
  return JSON.parse(fs.readFileSync(path.join(fake, 'meeting.json'), 'utf8'));
}

async function record(id, title, fixture) {
  const startedAt = new Date().toISOString();
  const started = Date.now();
  await call('PUT', `/api/ingest/${id}`, { title, startedAt, status: 'live', entries: [] });
  for (;;) {
    const s = await call('GET', '/api/v2/status');
    if (s.recording && s.recording.status && s.recording.status.elapsedS >= fixture.seconds + 1) {
      check((s.recording.status.warnings || []).length === 0, `no recording warnings (${JSON.stringify(s.recording.status.warnings)})`);
      break;
    }
    if (Date.now() - started > 120000) throw new Error('the recording did not progress');
    await sleep(200);
  }
  await call('PUT', `/api/ingest/${id}`, { startedAt, status: 'ended', entries: [] });
  const queued = Date.now();
  for (;;) {
    const v = await call('GET', `/api/v2/meetings/${id}`);
    if (v.v2 && v.v2.state === 'error') throw new Error(`transcription failed: ${v.v2.error}`);
    if (v.v2 && v.v2.state === 'done') return { view: v, seconds: (Date.now() - queued) / 1000 };
    if (Date.now() - queued > 600000) throw new Error('the transcription did not finish in ten minutes');
    await sleep(300);
  }
}

// Each expected sentence must be found, once, on the right track.
function checkSentences(view, fixture) {
  const groups = { 'remote-a': new Map(), 'remote-b': new Map() };
  for (const expected of fixture.lines) {
    const track = expected.who === 'owner' ? 'mic' : 'system';
    // A line belongs to the sentence its middle falls into.
    const near = view.lines.filter((l) => (l.start + l.end) / 2 > expected.start - 0.5 && (l.start + l.end) / 2 < expected.end + 0.5);
    const onTrack = near.filter((l) => l.track === track);
    const text = onTrack.map((l) => l.text).join(' ');
    const share = coverage(expected.text, text);
    check(share >= 0.8, `${expected.who} at ${expected.start} s: "${text}" (${Math.round(share * 100)}% of the words)`);
    if (track === 'mic') {
      const own = new Set(words(expected.text));
      const foreign = words(text).filter((w) => !own.has(w));
      check(foreign.length < 2, `  and nothing the others said in it${foreign.length ? ` (not expected: ${foreign.join(' ')})` : ''}`);
    }
    const elsewhere = near.filter((l) => l.track !== track && coverage(expected.text, l.text) >= 0.5);
    check(elsewhere.length === 0, `  and not repeated on the other track${elsewhere.length ? `: "${elsewhere[0].text}"` : ''}`);
    if (track === 'system') {
      for (const l of onTrack) groups[expected.who].set(l.cluster, (groups[expected.who].get(l.cluster) || 0) + (l.end - l.start));
    }
  }
  return groups;
}

const mainGroup = (map) => [...map.entries()].sort((a, b) => b[1] - a[1])[0];

(async () => {
  if (!fs.existsSync(PYTHON)) throw new Error('engine\\.venv is not installed. Run engine\\setup.cmd first.');
  console.log(`Temporary folder: ${tmp}`);
  const made = spawnSync('powershell', ['-NoProfile', '-Command', fs.readFileSync(path.join(__dirname, 'make-speech.ps1'), 'utf8')], { encoding: 'utf8', env: { ...process.env, NOTTEE_SPEECH_OUT: speech } });
  if (!fs.existsSync(path.join(speech, 'lines.json'))) throw new Error(`no speech was made: ${made.stderr}`);

  const first = build();
  const { createHub } = require(path.join(ROOT, 'server', 'index.js'));
  const hub = createHub();
  hubKey = hub.key;
  await new Promise((resolve) => hub.server.listen(PORT, '127.0.0.1', resolve));
  try {
    for (;;) {
      const s = await call('GET', '/api/v2/status');
      if (s.engine.state === 'ready') {
        console.log(`Engine ready. GPU: ${s.engine.gpu ? `${s.engine.gpu.name}, driver ${s.engine.gpu.driver}` : 'none'}`);
        check(!s.engine.standIn, 'the real models are used');
        check(Object.values(s.engine.models).every(Boolean), `models installed (${JSON.stringify(s.engine.models)})`);
        break;
      }
      if (s.engine.state === 'failed' || s.engine.state === 'missing') throw new Error(s.engine.error);
      await sleep(300);
    }

    console.log('\nMeeting 1: loudspeakers (the microphone also hears the others)');
    const one = await record('20261201-1000-real-e2e-test-0001', 'Real e2e, loudspeakers', first);
    const w = one.view.whisper;
    console.log(`  ${first.seconds} s of audio transcribed in ${one.seconds.toFixed(1)} s = ${(first.seconds / one.seconds).toFixed(1)} x real time, on ${w.device} as ${w.computeType}`);
    check(w.device === 'cuda', `Whisper ran on the GPU (ran on ${w.device})`);
    check(one.view.echo.echo === true, `loudspeaker echo found (delay ${one.view.echo.delayMs} ms, ${one.view.echo.droppedLines} echoed lines dropped)`);
    const groups = checkSentences(one.view, first);
    const a = mainGroup(groups['remote-a']);
    const b = mainGroup(groups['remote-b']);
    check(a && b && a[0] !== b[0], `the two remote voices are different speakers (groups ${a && a[0]} and ${b && b[0]})`);
    check(groups['remote-a'].size === 1 && groups['remote-b'].size === 1, 'each remote voice is one speaker throughout');
    await call('POST', `/api/v2/meetings/${one.view.id}/clusters/${a[0]}/name`, { name: 'David Test' });
    await call('POST', `/api/v2/meetings/${one.view.id}/clusters/${b[0]}/name`, { name: 'Zira Test' });
    console.log('  named the two speakers: David Test, Zira Test');

    console.log('\nMeeting 2: headphones, the same voices saying other sentences');
    const second = build('--headphones', '--second');
    const two = await record('20261202-1000-real-e2e-test-0002', 'Real e2e, headphones', second);
    console.log(`  ${second.seconds} s of audio transcribed in ${two.seconds.toFixed(1)} s = ${(second.seconds / two.seconds).toFixed(1)} x real time`);
    check(two.view.echo.echo === false, `no echo with headphones (match ${two.view.echo.correlation})`);
    checkSentences(two.view, second);
    let right = 0;
    let total = 0;
    for (const expected of second.lines.filter((l) => l.who !== 'owner')) {
      const name = expected.who === 'remote-a' ? 'David Test' : 'Zira Test';
      for (const l of two.view.lines.filter((x) => x.track === 'system' && x.start < expected.end && x.end > expected.start)) {
        const seconds = Math.min(l.end, expected.end) - Math.max(l.start, expected.start);
        total += seconds;
        if (l.speaker === name && l.labelSource === 'auto') right += seconds;
      }
    }
    for (const c of two.view.clusters) console.log(`  speaker group ${c.id}: ${c.name}${c.labelSource ? ` (${c.labelSource}, ${Math.round(c.confidence * 100)}%)` : ''}${c.suggestion ? `, suggestion ${c.suggestion.name} ${Math.round(c.suggestion.score * 100)}%` : ''}`);
    const share = total ? right / total : 0;
    console.log(`  ${Math.round(share * 100)}% of the remote speech was labelled correctly by voice, without input`);
    check(share >= 0.9, 'both people are recognised in the second meeting');

    const md = fs.readFileSync(path.join(tmp, 'data', 'transcripts', JSON.parse(fs.readFileSync(path.join(tmp, 'data', 'meetings', `${two.view.id}.json`), 'utf8')).mdFile), 'utf8');
    check(/\*\*David Test\*\*/.test(md) && /\*\*Zira Test\*\*/.test(md) && /insurance/i.test(md), 'the Markdown transcript has the names and the words');
  } finally {
    await hub.close();
  }
  // NOTTEE_KEEP_TMP=1 keeps the two made-up meetings, for looking at them in the GUI.
  if (process.env.NOTTEE_KEEP_TMP) console.log(`\nKept: ${tmp}`);
  else fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  console.log(failures.length ? `\n${failures.length} check(s) FAILED:\n  ${failures.join('\n  ')}` : '\nAll checks passed.');
  process.exit(failures.length ? 1 : 0);
})().catch((err) => {
  console.error(`\nSTOPPED: ${err.message}`);
  process.exit(1);
});
