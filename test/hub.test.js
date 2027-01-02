'use strict';
// Hub tests: storage, API, security guards, Google Drive flow (against a local
// stand-in for Google's endpoints) and the MCP server. Run with: npm test

const test = require('node:test');
const releaseNotes = require('../scripts/release-notes.js');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawn } = require('node:child_process');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nottee-test-'));
const PORT = 4396;
const BASE = `http://127.0.0.1:${PORT}`;
const google = { requests: [], files: new Map(), nextId: 1 };
let fakeGoogle;
let hub;

function listen(server, port) {
  return new Promise((resolve) => server.listen(port, '127.0.0.1', () => resolve(server.address().port)));
}

async function call(method, pathname, body, headers = {}) {
  const res = await fetch(`${BASE}${pathname}`, {
    method,
    headers: { 'X-Nottee-Key': hub.key, ...(body === undefined ? headers : { 'Content-Type': 'application/json', ...headers }) },
    body: body === undefined ? undefined : JSON.stringify(body),
    redirect: 'manual',
  });
  const text = await res.text();
  let json;
  try { json = JSON.parse(text); } catch { json = null; }
  return { status: res.status, json, text, headers: res.headers };
}

const meetingBody = (extra = {}) => ({
  code: 'abc-defg-hij',
  title: 'Planning',
  url: 'https://meet.google.com/abc-defg-hij',
  startedAt: '2026-03-02T09:00:00.000Z',
  status: 'live',
  entries: [
    { seq: 0, speaker: 'Alice', text: 'Good morning', at: '2026-03-02T09:00:05.000Z', end: '2026-03-02T09:00:07.000Z' },
    { seq: 1, speaker: 'You', text: 'Morning. The launch moves to April.', at: '2026-03-02T09:00:09.000Z', end: '2026-03-02T09:00:14.000Z' },
  ],
  ...extra,
});

test.before(async () => {
  // A stand-in for accounts.google.com / googleapis.com.
  fakeGoogle = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      google.requests.push({ method: req.method, url: req.url, headers: req.headers, body });
      const json = (code, data) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(data)); };
      if (req.url.startsWith('/token')) {
        const form = new URLSearchParams(body);
        if (form.get('grant_type') === 'authorization_code') return json(200, { access_token: 'at-1', refresh_token: 'rt-1', expires_in: 3600 });
        return json(200, { access_token: 'at-2', expires_in: 3600 });
      }
      if (req.headers.authorization !== 'Bearer at-1' && req.headers.authorization !== 'Bearer at-2') return json(401, { error: { message: 'bad token' } });
      if (req.url.startsWith('/drive/files') && req.method === 'POST') return json(200, { id: 'folder-1' });
      const upload = req.url.match(/^\/upload\/files(?:\/([^?]+))?\?/);
      if (upload) {
        if (req.method === 'PATCH' && !google.files.has(upload[1])) return json(404, { error: { message: 'File not found' } });
        const id = upload[1] || `file-${google.nextId++}`;
        google.files.set(id, body);
        return json(200, { id, webViewLink: `https://drive.example/${id}` });
      }
      return json(404, { error: { message: 'unknown endpoint' } });
    });
  });
  const gPort = await listen(fakeGoogle, 0);
  Object.assign(process.env, {
    NOTTEE_PORT: String(PORT),
    NOTTEE_DATA_DIR: path.join(tmp, 'data'),
    NOTTEE_CONFIG: path.join(tmp, 'config.json'),
    NOTTEE_AI_DRY: path.join(tmp, 'ai-dry.txt'),
    // No recording engine in these tests: the hub must work without one.
    NOTTEE_ENGINE_PYTHON: path.join(tmp, 'no-engine', 'python.exe'),
    NOTTEE_ENGINE_PORT: '4395',
    NOTTEE_SETUP_CMD: path.join(tmp, 'folder with space', 'fake setup.cmd'),
    NOTTEE_MODEL_CMD: path.join(tmp, 'fake-download.js'),
    NOTTEE_MODELS_DIR: path.join(tmp, 'models'),
    NOTTEE_GOOGLE_AUTH_URL: `http://127.0.0.1:${gPort}/auth`,
    NOTTEE_GOOGLE_TOKEN_URL: `http://127.0.0.1:${gPort}/token`,
    NOTTEE_GOOGLE_DRIVE_URL: `http://127.0.0.1:${gPort}/drive`,
    NOTTEE_GOOGLE_UPLOAD_URL: `http://127.0.0.1:${gPort}/upload`,
  });
  hub = require('../server/index.js').createHub();
  await listen(hub.server, PORT);
});

test.after(() => {
  hub.close();
  fakeGoogle.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('ingest stores a meeting and writes Markdown', async () => {
  const res = await call('PUT', '/api/ingest/20260302-0900-abc-defg-hij-t001', meetingBody(), { 'X-Nottee-Client': 'chrome/1.0.0' });
  assert.equal(res.status, 200);
  assert.equal(res.json.entryCount, 2);
  const list = await call('GET', '/api/meetings');
  assert.equal(list.json.meetings.length, 1);
  assert.equal(list.json.meetings[0].status, 'live');
  const md = fs.readFileSync(path.join(tmp, 'data', 'transcripts', list.json.meetings[0].mdFile), 'utf8');
  assert.match(md, /# Planning/);
  assert.match(md, /\*\*Alice\*\* \(\d\d:\d\d:\d\d\)\s+Good morning/);
  const health = await call('GET', '/api/health');
  assert.equal(health.json.extensions.chrome.version, '1.0.0');
});

test('pushing again merges by line number: corrections replace, nothing duplicates', async () => {
  const id = '20260302-0900-abc-defg-hij-t001';
  await call('PUT', `/api/ingest/${id}`, meetingBody({ entries: [
    { seq: 1, speaker: 'You', text: 'Morning. The launch moves to April 14th.', at: '2026-03-02T09:00:09.000Z', end: '2026-03-02T09:00:16.000Z' },
    { seq: 2, speaker: 'Alice', text: 'Noted.', at: '2026-03-02T09:00:18.000Z', end: '2026-03-02T09:00:19.000Z' },
  ] }));
  await call('PUT', `/api/ingest/${id}`, meetingBody({ entries: [] })); // an empty heartbeat loses nothing
  const { json } = await call('GET', `/api/meetings/${id}`);
  assert.deepEqual(json.meeting.entries.map((e) => e.text), ['Good morning', 'Morning. The launch moves to April 14th.', 'Noted.']);
});

test('a title typed in the GUI survives later pushes and renames the file', async () => {
  const id = '20260302-0900-abc-defg-hij-t001';
  const before = (await call('GET', '/api/meetings')).json.meetings[0].mdFile;
  assert.equal((await call('PATCH', `/api/meetings/${id}`, { title: 'Launch planning: April?' })).status, 200);
  await call('PUT', `/api/ingest/${id}`, meetingBody({ title: 'abc-defg-hij', status: 'ended', endedAt: '2026-03-02T09:30:00.000Z', entries: [] }));
  const m = (await call('GET', '/api/meetings')).json.meetings[0];
  assert.equal(m.title, 'Launch planning: April?');
  assert.equal(m.status, 'ended');
  assert.equal(m.minutes, 30);
  assert.ok(!/[<>:"/\\|?*]/.test(m.mdFile), 'file name is legal on Windows');
  assert.ok(!fs.existsSync(path.join(tmp, 'data', 'transcripts', before)), 'old Markdown file is gone');
  assert.ok(fs.existsSync(path.join(tmp, 'data', 'transcripts', m.mdFile)));
});

test('"my name" and speaker renames show up in search and exports', async () => {
  const id = '20260302-0900-abc-defg-hij-t001';
  await call('PUT', '/api/settings', { myName: 'Sam Rivera' });
  await call('PATCH', `/api/meetings/${id}`, { speakerAliases: { Alice: 'Alice Chen' } });
  const txt = await call('GET', `/api/meetings/${id}/export?format=txt`);
  assert.match(txt.text, /Sam Rivera: Morning\. The launch moves to April 14th\./);
  assert.match(txt.text, /Alice Chen: Noted\./);
  assert.match(txt.headers.get('content-disposition'), /attachment; filename=".*\.txt"/);
  const srt = await call('GET', `/api/meetings/${id}/export?format=srt`);
  assert.match(srt.text, /1\n00:00:05,000 --> 00:00:07,000\nAlice Chen: Good morning/);
  const found = await call('GET', '/api/meetings?q=april%2014');
  assert.equal(found.json.meetings.length, 1);
  assert.equal(found.json.meetings[0].hits[0].speaker, 'Sam Rivera');
  assert.equal((await call('GET', '/api/meetings?q=zebra')).json.meetings.length, 0);
});

test('other websites cannot use the API', async () => {
  const id = 'evil00000001';
  assert.equal((await call('PUT', `/api/ingest/${id}`, meetingBody(), { Origin: 'https://evil.example' })).status, 403);
  assert.equal((await call('GET', '/api/meetings', undefined, { 'Sec-Fetch-Site': 'cross-site' })).status, 403);
  // DNS rebinding: a request that reaches us under another host name (fetch cannot fake Host, so use http).
  const rebound = await new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port: PORT, path: '/api/meetings', headers: { Host: 'evil.example' } }, (res) => { res.resume(); resolve(res.statusCode); }).on('error', reject);
  });
  assert.equal(rebound, 403);
  const formPost = await fetch(`${BASE}/api/ingest/${id}`, { method: 'PUT', headers: { 'Content-Type': 'text/plain' }, body: '{}' });
  assert.equal(formPost.status, 415);
  const preflight = await fetch(`${BASE}/api/meetings`, { method: 'OPTIONS', headers: { Origin: 'https://evil.example', 'Access-Control-Request-Method': 'PUT' } });
  assert.equal(preflight.status, 403);
  assert.equal(preflight.headers.get('access-control-allow-origin'), null);
  // The extension is allowed.
  const ext = await call('PUT', '/api/ingest/ext000000001', meetingBody({ code: 'ext-test-one', title: 'From extension', status: 'ended' }), { Origin: 'chrome-extension://abcdefghijklmnop' });
  assert.equal(ext.status, 200);
  assert.equal((await call('GET', '/api/meetings/..%2F..%2Fpackage')).status, 400);
  assert.equal((await call('GET', '/..%2f..%2fpackage.json')).status, 404);
});

test('appearance: the theme, the text size and the motion are kept, and only known choices are taken', async () => {
  const look = async () => (await call('GET', '/api/settings')).json.settings.appearance;
  const layout = { textWidth: 0, waveHeight: 0, textFolded: false };
  assert.deepEqual(await look(), { theme: 'system', textSize: 'normal', motion: 'system', colors: 'usual', recording: 'mini', markKey: '', layout });
  const saved = await call('PUT', '/api/settings', { appearance: { theme: 'dark', textSize: 'large' } });
  assert.equal(saved.status, 200);
  assert.deepEqual(saved.json.settings.appearance, { theme: 'dark', textSize: 'large', motion: 'system', colors: 'usual', recording: 'mini', markKey: '', layout });
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(tmp, 'config.json'), 'utf8')).appearance, { theme: 'dark', textSize: 'large', motion: 'system', colors: 'usual', recording: 'mini', markKey: '' });
  // A choice the page does not know is refused, and nothing changes.
  const refused = await call('PUT', '/api/settings', { appearance: { theme: 'purple', motion: 'less' } });
  assert.equal(refused.status, 400);
  assert.match(refused.json.error, /purple/);
  assert.deepEqual(await look(), { theme: 'dark', textSize: 'large', motion: 'system', colors: 'usual', recording: 'mini', markKey: '', layout });
  // The sizes of the meeting page: each kept on its own, inside what is usable, anything else ignored.
  await call('PUT', '/api/settings', { appearance: { layout: { textWidth: 420.4 } } });
  await call('PUT', '/api/settings', { appearance: { layout: { waveHeight: 99999, textFolded: true, textWidth: 'wide', other: 1 } } });
  assert.deepEqual((await look()).layout, { textWidth: 420, waveHeight: 900, textFolded: true });
  await call('PUT', '/api/settings', { appearance: { layout } });
  // The key that marks a moment: only one that cannot be typed by accident.
  for (const markKey of ['Ctrl+Alt+M', 'F9', 'Alt+Shift+3', '']) assert.equal((await call('PUT', '/api/settings', { appearance: { markKey } })).json.settings.appearance.markKey, markKey);
  for (const markKey of ['M', 'Shift+M', 'Shift+F9', 'F12', 'Ctrl+', 'Ctrl+Alt+Delete']) assert.equal((await call('PUT', '/api/settings', { appearance: { markKey } })).status, 400, markKey);
  assert.equal((await call('PUT', '/api/settings', { appearance: { colors: 'safe' } })).json.settings.appearance.colors, 'safe');
  assert.equal((await call('PUT', '/api/settings', { appearance: { theme: 'system', textSize: 'normal', colors: 'usual' } })).status, 200);
  // The page reads the choice before its style sheet, so the wrong colours never show first.
  const page = (await call('GET', '/')).text;
  assert.ok(page.indexOf('src="/theme.js"') > 0 && page.indexOf('src="/theme.js"') < page.indexOf('href="/app.css"'));
  assert.equal((await call('GET', '/theme.js')).status, 200);
  // Nothing in the style sheet asks Windows for its colours any more.
  assert.doesNotMatch(fs.readFileSync(path.join(__dirname, '..', 'server', 'public', 'app.css'), 'utf8'), /prefers-color-scheme/);
});

test('finished transcripts are copied to the mirror folder', async () => {
  const mirror = path.join(tmp, 'My Drive', 'nottee');
  assert.equal((await call('PUT', '/api/settings', { mirrorDir: mirror })).status, 200);
  const files = fs.readdirSync(mirror);
  assert.equal(files.length, 2, 'both finished meetings were copied');
  assert.ok(files.every((f) => f.endsWith('.md')));
  await call('PUT', '/api/settings', { mirrorDir: '' });
});

test('Google Drive: connect, upload, update, and recover when the file was deleted', async () => {
  const id = '20260302-0900-abc-defg-hij-t001';
  assert.equal((await call('POST', `/api/meetings/${id}/drive`, {})).status, 400, 'refuses before Drive is connected');
  await call('PUT', '/api/settings', { drive: { clientId: 'client-123', clientSecret: 'secret-xyz', autoUpload: false } });
  const { json } = await call('POST', '/api/drive/connect', {});
  const authUrl = new URL(json.url);
  assert.equal(authUrl.searchParams.get('scope'), 'https://www.googleapis.com/auth/drive.file');
  assert.equal(authUrl.searchParams.get('redirect_uri'), `${BASE}/oauth/callback`);
  assert.equal(authUrl.searchParams.get('code_challenge_method'), 'S256');
  assert.match((await call('GET', '/oauth/callback?state=wrong&code=x')).text, /not connected/);
  const done = await call('GET', `/oauth/callback?state=${authUrl.searchParams.get('state')}&code=the-code`);
  assert.match(done.text, /Google Drive is connected/);
  const tokenCall = new URLSearchParams(google.requests.find((r) => r.url.startsWith('/token')).body);
  assert.equal(tokenCall.get('code'), 'the-code');
  assert.ok(tokenCall.get('code_verifier').length > 40);

  const settings = (await call('GET', '/api/settings')).json.settings;
  assert.equal(settings.drive.connected, true);
  assert.equal(JSON.stringify(settings).includes('secret-xyz'), false, 'secrets never reach the GUI');
  assert.equal(JSON.stringify(settings).includes('rt-1'), false);

  const up = await call('POST', `/api/meetings/${id}/drive`, {});
  assert.equal(up.status, 200);
  assert.equal(up.json.drive.link, 'https://drive.example/file-1');
  const sent = google.files.get('file-1');
  assert.match(sent, /"name":"\d{4}-\d\d-\d\d \d{4} Launch planning April \(abc-defg-hij\)\.md"/);
  assert.match(sent, /"parents":\["folder-1"\]/);
  assert.match(sent, /Content-Type: text\/markdown/);
  assert.match(sent, /# Launch planning: April\?/);

  await call('POST', `/api/meetings/${id}/drive`, {});
  assert.equal(google.requests.at(-1).method, 'PATCH', 'second upload replaces the same file');
  assert.equal(google.files.size, 1);

  google.files.clear(); // the user deleted it in Drive
  const again = await call('POST', `/api/meetings/${id}/drive`, {});
  assert.equal(again.json.drive.fileId, 'file-2', 'a fresh copy is uploaded');

  await call('POST', '/api/drive/disconnect', {});
  assert.equal((await call('GET', '/api/settings')).json.settings.drive.connected, false);
});

test('a live meeting that goes silent is closed', async () => {
  await call('PUT', '/api/ingest/stale0000001', meetingBody({ code: 'sta-leee-one', title: 'Crashed tab', startedAt: new Date(Date.now() - 3600000).toISOString() }));
  assert.equal(hub.store.closeStale(60000).length, 0, 'fresh meetings are left alone');
  const closed = hub.store.closeStale(-1);
  assert.deepEqual(closed.map((m) => m.id), ['stale0000001']);
  assert.equal(hub.store.get('stale0000001').status, 'ended');
});

test('delete moves the meeting to the trash folder', async () => {
  const res = await call('DELETE', '/api/meetings/stale0000001');
  assert.equal(res.status, 200);
  assert.equal((await call('GET', '/api/meetings/stale0000001')).status, 404);
  const trash = fs.readdirSync(path.join(tmp, 'data', 'trash'));
  assert.equal(trash.filter((f) => f.startsWith('stale0000001')).length, 1);
  assert.equal(trash.filter((f) => f.endsWith('.md')).length, 1);
});

test('MCP server lists, searches and returns transcripts', async () => {
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'mcp', 'server.js')], { env: process.env, stdio: ['pipe', 'pipe', 'pipe'] });
  let out = '';
  child.stdout.on('data', (chunk) => { out += chunk; });
  const send = (message) => child.stdin.write(`${JSON.stringify(message)}\n`);
  send({ jsonrpc: '2.0', id: 0, method: 'server/discover', params: {} });
  send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '0' } } });
  send({ jsonrpc: '2.0', method: 'notifications/initialized' });
  send({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'list_meetings', arguments: {} } });
  send({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'search_transcripts', arguments: { query: 'april' } } });
  send({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'get_transcript', arguments: { id: '20260302-0900-abc-defg-hij-t001' } } });
  send({ jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'get_transcript', arguments: { id: 'nope' } } });
  for (const [n, version] of [[7, 'captions'], [8, 'final'], [9, 'transcribed'], [10, 'other']]) {
    send({ jsonrpc: '2.0', id: n, method: 'tools/call', params: { name: 'get_transcript', arguments: { id: '20260302-0900-abc-defg-hij-t001', version } } });
  }
  child.stdin.end();
  await new Promise((resolve) => child.on('close', resolve));
  const replies = new Map(out.trim().split('\n').map((line) => JSON.parse(line)).map((m) => [m.id, m]));
  assert.equal(replies.size, 11, 'one reply per request, none for the notification');
  assert.equal(replies.get(0).error.code, -32601, 'newer clients are told to fall back to initialize');
  assert.equal(replies.get(1).result.protocolVersion, '2025-06-18');
  assert.deepEqual(replies.get(2).result.tools.map((t) => t.name), ['list_meetings', 'get_transcript', 'search_transcripts', 'list_highlights', 'save_minutes_draft']);
  assert.match(replies.get(3).result.content[0].text, /Launch planning: April\?.*id: 20260302-0900-abc-defg-hij-t001/);
  assert.match(replies.get(4).result.content[0].text, /Sam Rivera: Morning\. The launch moves to April 14th\./);
  assert.match(replies.get(5).result.content[0].text, /^# Launch planning: April\?/);
  assert.equal(replies.get(6).result.isError, true);
  // The three texts: this meeting has its captions only, and a missing text is an answer.
  assert.match(replies.get(3).result.content[0].text, /texts: captions \| id: 20260302/);
  assert.match(replies.get(7).result.content[0].text, /^# Launch planning: April\?/);
  for (const n of [8, 9]) {
    assert.equal(replies.get(n).result.isError, false);
    assert.match(replies.get(n).result.content[0].text, /^This meeting has no (final|transcribed) text\. .*It has: captions\.$/);
  }
  assert.equal(replies.get(10).result.isError, true);
});

test('the hub gives each of the three texts of a meeting', async () => {
  const route = '/api/meetings/20260302-0900-abc-defg-hij-t001/text';
  const captions = await call('GET', `${route}?version=captions`);
  assert.equal(captions.status, 200);
  assert.deepEqual(captions.json.has, ['captions']);
  assert.ok(captions.json.lines.some((l) => /April 14th/.test(l.text) && l.speaker));
  assert.deepEqual((await call('GET', route)).json, captions.json, 'without a name: the first text there is');
  const none = await call('GET', `${route}?version=final`);
  assert.equal(none.status, 200);
  assert.equal(none.json.lines, null);
  assert.match(none.json.why, /not recorded/);
  assert.equal((await call('GET', `${route}?version=__proto__`)).status, 400);
});

test('a stored meeting that cannot be read is never overwritten by a push', async () => {
  const id = 'unread000001';
  const file = path.join(tmp, 'data', 'meetings', `${id}.json`);
  assert.equal((await call('PUT', `/api/ingest/${id}`, meetingBody({ code: 'unr-eada-ble', title: 'Keep me' }))).status, 200);
  assert.equal((await call('PATCH', `/api/meetings/${id}`, { title: 'A title typed by the owner' })).status, 200);
  const good = fs.readFileSync(file, 'utf8');

  // Something holds the file (stands in for antivirus or a sync tool): the
  // push is refused and the file is untouched.
  fs.renameSync(file, `${file}.kept`);
  fs.mkdirSync(file);
  const refused = await call('PUT', `/api/ingest/${id}`, meetingBody({ code: 'unr-eada-ble' }));
  assert.equal(refused.status, 503);
  assert.match(refused.json.error, /could not be read/);
  fs.rmdirSync(file);
  fs.renameSync(`${file}.kept`, file);
  assert.equal(fs.readFileSync(file, 'utf8'), good);
  const after = await call('PUT', `/api/ingest/${id}`, meetingBody({ code: 'unr-eada-ble' }));
  assert.equal(after.status, 200);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).title, 'A title typed by the owner');

  // A file damaged for good is kept in the trash folder, and capture goes on.
  fs.writeFileSync(file, good.slice(0, 40));
  const fresh = await call('PUT', `/api/ingest/${id}`, meetingBody({ code: 'unr-eada-ble', title: 'Planning' }));
  assert.equal(fresh.status, 200);
  const kept = fs.readdirSync(path.join(tmp, 'data', 'trash')).filter((name) => name.startsWith(`${id}.`) && name.endsWith('.damaged.json'));
  assert.equal(kept.length, 1);
  assert.equal(fs.readFileSync(path.join(tmp, 'data', 'trash', kept[0]), 'utf8'), good.slice(0, 40));
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).entries.length, 2);
});

test('a transcript file that cannot be written does not stop the meeting from being saved', async () => {
  const id = 'mdlocked0001';
  const first = await call('PUT', `/api/ingest/${id}`, meetingBody({ code: 'mdl-ocke-ddd', title: 'Locked copy' }));
  assert.equal(first.status, 200);
  const record = () => JSON.parse(fs.readFileSync(path.join(tmp, 'data', 'meetings', `${id}.json`), 'utf8'));
  const md = path.join(tmp, 'data', 'transcripts', record().mdFile);
  fs.rmSync(md);
  fs.mkdirSync(md); // stands in for a file another program keeps open
  const more = meetingBody({ code: 'mdl-ocke-ddd', title: 'Locked copy' });
  more.entries.push({ seq: 2, speaker: 'Alice', text: 'One more line', at: '2026-03-02T09:00:20.000Z' });
  const second = await call('PUT', `/api/ingest/${id}`, more);
  assert.equal(second.status, 200);
  assert.equal(record().entries.length, 3);
  assert.match((await call('GET', '/api/health')).json.mirrorError, /Could not write the transcript file/);
  fs.rmdirSync(md);
  assert.equal((await call('PUT', `/api/ingest/${id}`, { ...more, status: 'ended' })).status, 200);
  assert.match(fs.readFileSync(md, 'utf8'), /One more line/);
  assert.equal((await call('GET', '/api/health')).json.mirrorError, '');
});

test('a browser extension may hand over a meeting and nothing else', async () => {
  const ext = { Origin: 'chrome-extension://abcdefghijklmnop' };
  assert.equal((await call('GET', '/api/health', undefined, ext)).status, 200);
  assert.equal((await call('PUT', '/api/ingest/extonly00001', meetingBody({ code: 'ext-only-one' }), ext)).status, 200);
  for (const [method, route, body] of [
    ['GET', '/api/meetings'], ['GET', '/api/meetings/extonly00001'], ['DELETE', '/api/meetings/extonly00001'],
    ['GET', '/api/settings'], ['PUT', '/api/settings', { myName: 'x' }], ['GET', '/api/v2/status'],
    ['POST', '/api/v2/setup/start', { agreed: true }], ['POST', '/api/open-folder', { what: 'logs' }],
  ]) {
    const res = await call(method, route, body, ext);
    assert.equal(res.status, 403, `${method} ${route} must be closed to extensions`);
  }
  assert.equal((await call('GET', '/api/meetings/extonly00001')).status, 200, 'the meeting is still there');
});

// The Models window. A stand-in downloads: it writes what the real one would,
// 4 bytes long.
test('a larger model is downloaded, chosen and removed only as the owner says', async () => {
  const dir = path.join(tmp, 'models');
  const at = (id, name) => path.join(dir, `faster-whisper-${id}`, name);
  const put = (id) => { fs.mkdirSync(path.join(dir, `faster-whisper-${id}`), { recursive: true }); for (const name of ['model.bin', 'config.json']) fs.writeFileSync(at(id, name), 'here'); };
  put('medium');
  const mode = path.join(tmp, 'model-mode.txt');
  fs.writeFileSync(path.join(tmp, 'fake-download.js'), `
    const fs = require('fs'), path = require('path');
    const mode = fs.readFileSync(${JSON.stringify(mode)}, 'utf8');
    const dir = path.join(process.env.NOTTEE_MODELS_DIR, 'faster-whisper-' + process.argv[3]);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'download.unfinished'), '');
    for (const name of ['model.bin', 'config.json']) fs.writeFileSync(path.join(dir, name), 'here');
    console.log('MODELS 1545417851 3090835702');
    if (mode === 'wait') setTimeout(() => {}, 30000);
    else if (mode === 'fail') { console.log('STOPPED: There is not enough free disk space.'); process.exit(1); }
    else fs.rmSync(path.join(dir, 'download.unfinished'));
  `);
  const models = async () => (await call('GET', '/api/v2/status')).json.models;
  const one = async (id) => (await models()).list.find((m) => m.id === id);
  const act = (what, id, more = {}) => call('POST', `/api/v2/models/${what}`, { id, ...more });
  const until = async (check) => { for (let i = 0; i < 100; i += 1) { const m = await models(); if (check(m)) return m; await new Promise((r) => setTimeout(r, 50)); } throw new Error('the download did not get there'); };

  let now = await models();
  assert.deepEqual([now.chosen, now.used, now.list.map((m) => m.id).join()], ['medium', 'medium', 'medium,large-v2,large-v3']);
  assert.equal((await act('download', 'large-v3')).status, 400, 'nothing is downloaded before the owner agreed');
  assert.equal((await act('download', '../people', { agreed: true })).status, 404);
  assert.equal((await act('download', 'medium', { agreed: true })).status, 400);
  assert.equal((await act('use', 'large-v3')).status, 409, 'a model that is not here cannot be chosen');

  // Stopped half-way: what is there does not count as the model.
  fs.writeFileSync(mode, 'wait');
  assert.equal((await act('download', 'large-v3', { agreed: true })).status, 200);
  now = await until((m) => m.download && !m.download.progress.moving);
  assert.equal(now.download.progress.text, 'Downloading Whisper large-v3: 1.55 GB of 3.09 GB');
  assert.equal((await act('download', 'large-v2', { agreed: true })).status, 409, 'one at a time');
  assert.equal((await call('POST', '/api/v2/setup/start', { agreed: true, models: true })).status, 409);
  assert.equal((await act('stop', 'large-v3')).status, 200);
  now = await until((m) => !m.download);
  assert.equal(now.error, null, 'a stop is no error');
  assert.deepEqual([(await one('large-v3')).there, (await one('large-v3')).begun], [false, true]);
  assert.equal((await act('use', 'large-v3')).status, 409);

  fs.writeFileSync(mode, 'fail');
  await act('download', 'large-v3', { agreed: true });
  now = await until((m) => m.error);
  assert.deepEqual(now.error, { id: 'large-v3', text: 'There is not enough free disk space.' });

  fs.writeFileSync(mode, '');
  await act('download', 'large-v3', { agreed: true });
  await until((m) => m.list.find((x) => x.id === 'large-v3').there);
  assert.equal((await models()).used, 'medium', 'a download alone changes nothing');
  assert.equal((await act('use', 'large-v3')).status, 200);
  assert.equal((await models()).used, 'large-v3');

  // The folder is gone (a restored setting, another PC): medium writes on.
  fs.renameSync(at('large-v3', '.'), path.join(dir, 'away'));
  now = await models();
  assert.deepEqual([now.chosen, now.used], ['large-v3', 'medium']);
  fs.renameSync(path.join(dir, 'away'), path.join(dir, 'faster-whisper-large-v3'));

  assert.equal((await act('remove', 'medium')).status, 400, 'the one every engine has stays');
  assert.equal((await act('remove', 'large-v3')).status, 200);
  now = await models();
  assert.deepEqual([now.chosen, fs.existsSync(path.join(dir, 'faster-whisper-large-v3')), fs.existsSync(at('medium', 'model.bin'))], ['medium', false, true]);
});

// The engine setup, started from Settings. A stand-in for engine\setup.cmd:
// nothing is installed.
test('the engine setup runs from the window, shows its output, and can fail or be stopped', { skip: process.platform === 'win32' ? false : 'Windows only' }, async () => {
  const script = path.join(tmp, 'folder with space', 'fake setup.cmd');
  fs.mkdirSync(path.dirname(script), { recursive: true });
  fs.writeFileSync(script, ['@echo off', 'echo [1/6] args %1 %2', 'if exist "%~dp0wait.txt" ping -n 30 127.0.0.1 >nul', 'if exist "%~dp0fail.txt" echo STOPPED: no Python.', 'if exist "%~dp0fail.txt" exit /b 1', 'echo Setup finished.', 'exit /b 0', ''].join('\r\n'));
  const lines = async () => (await call('GET', '/api/v2/setup')).json;
  const ended = async () => { for (let i = 0; i < 100; i += 1) { const s = await lines(); if (!s.running && s.endedAt) return s; await new Promise((r) => setTimeout(r, 100)); } throw new Error('the setup did not end'); };

  assert.equal((await call('POST', '/api/v2/setup/start', { models: true })).status, 400, 'nothing starts without the owner agreeing to the downloads');
  assert.equal((await call('POST', '/api/v2/setup/start', { agreed: true, models: true })).status, 200);
  let run = await ended();
  assert.equal(run.exitCode, 0);
  assert.deepEqual(run.lines, ['[1/6] args auto models', 'Setup finished.']);
  // What it printed is in the log file, with its start and its end.
  const logged = fs.readFileSync(path.join(tmp, 'logs', 'engine-setup.log'), 'utf8');
  assert.match(logged, /=== Setup started, with models\r\n.* \[1\/6\] args auto models\r\n.* Setup finished\.\r\n.*=== Setup ended with code 0/);
  // No engine came out of the stand-in, and the hub says so.
  assert.equal((await call('GET', '/api/v2/status')).json.engine.state, 'missing');

  fs.writeFileSync(path.join(path.dirname(script), 'fail.txt'), '');
  assert.equal((await call('POST', '/api/v2/setup/start', { agreed: true })).status, 200);
  run = await ended();
  assert.equal(run.exitCode, 1);
  assert.equal(run.error, 'no Python.');
  assert.match(fs.readFileSync(path.join(tmp, 'logs', 'engine-setup.log'), 'utf8'), /ended with code 1: no Python\./);
  assert.equal(run.lines[0], '[1/6] args auto nomodels');
  fs.rmSync(path.join(path.dirname(script), 'fail.txt'));

  fs.writeFileSync(path.join(path.dirname(script), 'wait.txt'), '');
  assert.equal((await call('POST', '/api/v2/setup/start', { agreed: true })).status, 200);
  assert.equal((await call('GET', '/api/v2/status')).json.engine.state, 'setup');
  assert.equal((await call('POST', '/api/v2/setup/start', { agreed: true })).status, 409, 'one setup at a time');
  // A meeting that starts during the setup is not recorded and says why.
  const id = '20260306-0900-during-setup-aaaa';
  await call('PUT', `/api/ingest/${id}`, { title: 'During setup', startedAt: new Date().toISOString(), status: 'live', entries: [] });
  let note = '';
  for (let i = 0; i < 50 && !note; i += 1) { await new Promise((r) => setTimeout(r, 100)); const m = (await call('GET', '/api/meetings')).json.meetings.find((x) => x.id === id); note = (m && m.v2 && m.v2.error) || ''; }
  assert.match(note, /Not recorded: The recording engine is being set up/);
  await call('PUT', `/api/ingest/${id}`, { status: 'ended', entries: [] });
  assert.equal((await call('POST', '/api/v2/setup/stop', {})).json.stopped, true);
  run = await ended();
  assert.equal(run.stopped, true);
  assert.equal(run.error, 'The setup is paused.');
  fs.rmSync(path.join(path.dirname(script), 'wait.txt'));
});

test('a setup that is paused or cut off is not an installed engine: the window shows how far it is and continues it', { skip: process.platform === 'win32' ? false : 'Windows only' }, async () => {
  const dir = path.join(tmp, 'folder with space');
  const script = path.join(dir, 'fake setup.cmd');
  const before = fs.readFileSync(script, 'utf8');
  // A stand-in that prints what setup.cmd and pip print, and leaves the same mark.
  fs.writeFileSync(script, ['@echo off', '> "%~dp0setup.unfinished" echo started', 'echo [1/6] Python 3.11 found',
    'echo [4/6] About to download and install the pinned packages:',
    'echo       3 file(s), 1300 MB in all; 975 MB still to download.',
    'echo PROGRESS 325000000 1300000000',
    'if exist "%~dp0models.txt" echo [6/6] Models', 'if exist "%~dp0models.txt" echo MODELS 782030384 1564060768',
    'if exist "%~dp0wait.txt" ping -n 30 127.0.0.1 >nul', 'echo [5/6] Checking the installation ...', 'del /q "%~dp0setup.unfinished"', 'echo Setup finished.', 'exit /b 0', ''].join('\r\n'));
  fs.writeFileSync(path.join(dir, 'requirements.txt'), '# pinned\r\nnumpy==1.0\r\nav==2.0\r\n');
  fs.writeFileSync(path.join(dir, 'requirements-gpu.txt'), 'nvidia-cudnn-cu12==9.10.2.21\r\n');
  const status = async () => (await call('GET', '/api/v2/status')).json;
  const ended = async () => { for (let i = 0; i < 100; i += 1) { const s = (await call('GET', '/api/v2/setup')).json; if (!s.running && s.endedAt) return s; await new Promise((r) => setTimeout(r, 100)); } throw new Error('the setup did not end'); };

  fs.writeFileSync(path.join(dir, 'wait.txt'), '');
  assert.equal((await call('POST', '/api/v2/setup/start', { agreed: true })).status, 200);
  let seen;
  for (let i = 0; i < 50; i += 1) { seen = (await status()).setup.progress; if (seen && seen.step === 4 && /Downloading/.test(seen.text)) break; await new Promise((r) => setTimeout(r, 100)); }
  assert.equal(seen.step, 4, JSON.stringify(seen));
  assert.equal(seen.text, 'Downloading the packages: 325 MB of 1.30 GB');
  assert.deepEqual([seen.fraction, seen.moving], [0.148, false], 'a quarter of the packages, which are 47% of the whole after the first 3%');
  // The lines for the bar are not part of the text the page shows.
  assert.ok(!(await call('GET', '/api/v2/setup')).json.lines.some((line) => line.startsWith('PROGRESS')));

  // Paused: the mark stays, the engine counts as not installed, and the hub says what to do.
  assert.equal((await call('POST', '/api/v2/setup/stop', {})).json.stopped, true);
  let run = await ended();
  assert.equal(run.error, 'The setup is paused.');
  assert.equal(run.unfinished, true);
  assert.ok(fs.existsSync(path.join(dir, 'setup.unfinished')));
  const now = await status();
  assert.equal(now.engine.installed, false);
  assert.equal(now.engine.state, 'missing');
  assert.match(now.engine.error, /setup of the recording engine is not finished/);
  assert.equal(now.setup.progress, null);

  // The models are counted too, after the packages.
  fs.writeFileSync(path.join(dir, 'models.txt'), '');
  assert.equal((await call('POST', '/api/v2/setup/start', { agreed: true, models: true })).status, 200);
  for (let i = 0; i < 50; i += 1) { seen = (await status()).setup.progress; if (seen && seen.step === 6 && !seen.moving) break; await new Promise((r) => setTimeout(r, 100)); }
  assert.deepEqual([seen.text, seen.fraction], ['Downloading the models: 782 MB of 1.56 GB', 0.805]);
  await call('POST', '/api/v2/setup/stop', {});
  await ended();
  fs.rmSync(path.join(dir, 'models.txt'));

  // Continued: it runs through and the mark is gone.
  fs.rmSync(path.join(dir, 'wait.txt'));
  assert.equal((await call('POST', '/api/v2/setup/start', { agreed: true })).status, 200);
  run = await ended();
  assert.equal(run.exitCode, 0);
  assert.equal(run.unfinished, false);
  assert.equal(fs.existsSync(path.join(dir, 'setup.unfinished')), false);
  fs.writeFileSync(script, before);
  fs.rmSync(path.join(dir, 'requirements.txt'));
  fs.rmSync(path.join(dir, 'requirements-gpu.txt'));
});

test('the window opens three folders of nottee, and no other', async () => {
  // Read from the source: a test must not open windows on the owner's screen.
  const source = fs.readFileSync(path.join(__dirname, '..', 'server', 'index.js'), 'utf8');
  assert.match(source, /openFolder\(what === 'logs' \? configFile\.logDir\(config\.port\) : what === 'extension' \? path\.join\(configFile\.ROOT, 'extension'\) : store\.transcriptsDir\)/);
  assert.equal(source.match(/openFolder\(/g).length, 2, 'its definition and that one use');
});

// Backup and restore, started by hand from the Settings page.
const backupJob = async () => {
  for (let i = 0; i < 200; i += 1) {
    const view = (await call('GET', '/api/backup')).json;
    if (!view.job.running && view.job.endedAt) return view.job;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error('the backup job did not end');
};
const runBackupJob = async (action) => {
  const started = await call('POST', '/api/backup/run', { action, confirmed: true });
  assert.equal(started.status, 202, JSON.stringify(started.json));
  const job = await backupJob();
  assert.equal(job.error, '', job.error);
  return job.result;
};
const checkOf = async (action) => (await call('POST', '/api/backup/check', { action })).json;
const blocks = (answer) => answer.checks.filter((c) => c.level === 'block').map((c) => c.text).join(' | ');

test('backup: three checks first, then settings and the whole data folder are copied; later runs copy only what changed', async () => {
  const dir = path.join(tmp, 'backups');
  const root = path.join(dir, 'nottee-backup');
  const data = path.join(tmp, 'data');
  // A recording and a voiceprint library, as the engine would leave them.
  const id = 'backup000001';
  assert.equal((await call('PUT', `/api/ingest/${id}`, meetingBody({ code: 'bak-upup-one', title: 'Backed up', status: 'ended' }))).status, 200);
  fs.mkdirSync(path.join(data, 'audio', id), { recursive: true });
  fs.writeFileSync(path.join(data, 'audio', id, 'system.flac'), Buffer.alloc(50000, 7));
  fs.writeFileSync(path.join(data, 'audio', id, 'system.part2.flac.tmp'), 'half-written');
  fs.mkdirSync(path.join(data, 'people'), { recursive: true });
  fs.writeFileSync(path.join(data, 'people', 'people.json'), JSON.stringify({ people: [] }));

  // Nothing runs without a folder, a full path, or a folder outside the data.
  assert.match(blocks(await checkOf('backup')), /No backup folder is set/);
  assert.equal((await call('PUT', '/api/settings', { backupDir: 'relative\\folder' })).status, 400);
  assert.equal((await call('PUT', '/api/settings', { backupDir: path.join(data, 'inside') })).status, 200);
  assert.match(blocks(await checkOf('backup')), /inside the data folder/);
  assert.equal((await call('POST', '/api/backup/run', { action: 'backup', confirmed: true })).status, 409);
  assert.equal(fs.existsSync(path.join(data, 'inside', 'nottee-backup')), false, 'a refused backup writes nothing');
  assert.equal((await call('PUT', '/api/settings', { backupDir: dir })).status, 200);

  const first = await checkOf('backup');
  assert.equal(first.ok, true, blocks(first));
  for (const group of ['settings', 'dependencies', 'requirements']) assert.ok(first.checks.some((c) => c.group === group), `the ${group} check ran`);
  assert.ok(first.summary.copyFiles >= 4);
  const secret = hub.getConfig().drive.refreshToken || hub.getConfig().drive.clientSecret;
  assert.ok(secret, 'the test needs a Drive secret in the settings');
  assert.equal(JSON.stringify(first).includes(secret), false, 'the checks show no secrets');
  assert.equal((await call('POST', '/api/backup/run', { action: 'backup' })).status, 400, 'not without the confirmation the page asks for');
  assert.equal((await call('GET', '/api/backup', undefined, { Origin: 'chrome-extension://abcdefghijklmnop' })).status, 403);

  const done = await runBackupJob('backup');
  assert.equal(done.copied, first.summary.copyFiles);
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'backup.json'), 'utf8'));
  assert.deepEqual(manifest.format, { version: 1, minReader: 1 });
  assert.equal(manifest.settingsVersion, 3);
  assert.equal(manifest.counts.recorded, 1);
  assert.ok(manifest.files.every((f) => /^[0-9a-f]{64}$/.test(f.sha256)));
  assert.ok(fs.existsSync(path.join(root, 'data', 'meetings', `${id}.json`)));
  assert.deepEqual(fs.readFileSync(path.join(root, 'data', 'audio', id, 'system.flac')), Buffer.alloc(50000, 7));
  assert.ok(fs.existsSync(path.join(root, 'data', 'people', 'people.json')));
  assert.equal(fs.existsSync(path.join(root, 'data', 'audio', id, 'system.part2.flac.tmp')), false, 'half-written files are left out');
  assert.equal(fs.existsSync(path.join(root, 'data', 'trash')), false, 'the trash folder is not backed up');
  assert.ok(fs.existsSync(path.join(root, 'README.txt')));
  // The settings are whole, secrets included, so a restore is complete.
  assert.ok(fs.readFileSync(path.join(root, 'settings', 'nottee.config.json'), 'utf8').includes(secret));
  assert.equal(JSON.stringify((await call('GET', '/api/backup')).json).includes(secret), false);

  // Nothing changed: nothing is copied again.
  assert.equal((await runBackupJob('backup')).copied, 0);
  // One file changed, one meeting deleted: only that is copied, and the
  // deleted meeting's files are kept under removed/, not erased.
  fs.writeFileSync(path.join(data, 'audio', id, 'system.flac'), Buffer.alloc(60000, 9));
  assert.equal((await call('DELETE', '/api/meetings/mdlocked0001')).status, 200);
  const again = await checkOf('backup');
  assert.equal(again.summary.copyFiles, 1);
  assert.equal(again.summary.removed, 2);
  const second = await runBackupJob('backup');
  assert.equal(second.copied, 1);
  assert.equal(second.removed, 2);
  assert.ok(fs.existsSync(path.join(second.removedTo, 'data', 'meetings', 'mdlocked0001.json')));
  assert.equal(fs.existsSync(path.join(root, 'data', 'meetings', 'mdlocked0001.json')), false);
  assert.equal(fs.readFileSync(path.join(root, 'data', 'audio', id, 'system.flac')).length, 60000);
  assert.equal(JSON.parse(fs.readFileSync(path.join(root, 'backup.json'), 'utf8')).runs.length, 3);
});

test('restore: brings back meetings and settings, keeps what is only on this computer, and erases nothing', async () => {
  const root = path.join(tmp, 'backups', 'nottee-backup');
  const data = path.join(tmp, 'data');
  const id = 'backup000001';
  const nameBefore = hub.getConfig().myName;
  const portBefore = hub.getConfig().port;

  // Since the backup: a meeting was deleted, a recording damaged, a setting
  // changed, and a new meeting arrived.
  assert.equal((await call('DELETE', '/api/meetings/unread000001')).status, 200);
  fs.writeFileSync(path.join(data, 'audio', id, 'system.flac'), 'damaged');
  assert.equal((await call('PUT', '/api/settings', { myName: 'Changed After Backup' })).status, 200);
  assert.equal((await call('PUT', '/api/ingest/onlyhere0001', meetingBody({ code: 'onl-yher-eee', title: 'Only on this computer', status: 'ended' }))).status, 200);

  // A meeting that is running stops a restore.
  assert.equal((await call('PUT', '/api/ingest/livenow00001', meetingBody({ code: 'liv-enow-www', status: 'live' }))).status, 200);
  const refused = await checkOf('restore');
  assert.equal(refused.ok, false);
  assert.match(blocks(refused), /A meeting is running/);
  for (const m of (await call('GET', '/api/meetings')).json.meetings.filter((x) => x.status === 'live')) hub.store.update(m.id, { status: 'ended' });

  const check = await checkOf('restore');
  assert.equal(check.ok, true, blocks(check));
  assert.ok(check.checks.some((c) => c.group === 'dependencies' && c.level === 'warn' && /recording engine is not installed/.test(c.text)), 'says what the missing engine means');
  assert.ok(check.summary.replaced >= 1);
  const result = await runBackupJob('restore');
  assert.equal(result.settingsRestored, true);
  assert.equal(result.settings, undefined, 'the settings themselves are not sent to the page');

  assert.equal((await call('GET', '/api/meetings/unread000001')).status, 200, 'the deleted meeting is back');
  assert.equal(fs.readFileSync(path.join(data, 'audio', id, 'system.flac')).length, 60000, 'the recording is back');
  assert.equal((await call('GET', '/api/meetings/onlyhere0001')).status, 200, 'a meeting only on this computer stays');
  assert.equal(hub.getConfig().myName, nameBefore, 'the settings are the backup\'s');
  assert.equal(hub.getConfig().port, portBefore);
  assert.equal(hub.getConfig().dataDir, data, 'the data folder of this computer is kept');
  assert.equal(hub.getConfig().backup.dir, path.join(tmp, 'backups'));
  // What was replaced is in the trash folder, with the settings as they were.
  assert.equal(fs.readFileSync(path.join(result.replacedTo, 'data', 'audio', id, 'system.flac'), 'utf8'), 'damaged');
  assert.equal(JSON.parse(fs.readFileSync(path.join(result.replacedTo, 'nottee.config.json'), 'utf8')).myName, 'Changed After Backup');
  // Meetings that were running when the backup was made are closed, not running.
  assert.ok(result.closedLive >= 1, 'the backup held meetings that were live');
  assert.equal((await call('GET', '/api/meetings')).json.meetings.filter((m) => m.status === 'live').length, 0);
  assert.equal((await checkOf('restore')).ok, true, 'and a restore can be run again');
  assert.ok(fs.existsSync(root));
});

test('a backup.json that was tampered with cannot make a restore or a backup touch files outside their folders', async () => {
  const root = path.join(tmp, 'backups', 'nottee-backup');
  const data = path.join(tmp, 'data');
  const manifestFile = path.join(root, 'backup.json');
  const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));

  // Restore: on Windows a backslash is a separator too, so this path leaves
  // the data folder although it holds no "/../".
  const escapes = ['data/meetings/..\\..\\escaped-restore.txt', 'data/meetings/../../escaped-restore.txt', 'data/people/C:escaped-restore.txt'];
  fs.writeFileSync(path.join(root, 'escaped-restore.txt'), 'planted');
  fs.writeFileSync(manifestFile, JSON.stringify({ ...manifest, files: [...manifest.files, ...escapes.map((p) => ({ path: p, size: 7, mtimeMs: 1 }))] }));
  for (const m of (await call('GET', '/api/meetings')).json.meetings.filter((x) => x.status === 'live')) hub.store.update(m.id, { status: 'ended' });
  await runBackupJob('restore');
  assert.equal(fs.existsSync(path.join(tmp, 'escaped-restore.txt')), false, 'nothing was written outside the data folder');
  assert.equal(fs.existsSync(path.join(data, 'escaped-restore.txt')), false);

  // Backup: a path of the old list that is "no longer in the data folder" is
  // moved to removed/. It must not be a file somewhere else.
  fs.writeFileSync(path.join(tmp, 'victim.txt'), 'not nottee\'s file');
  fs.writeFileSync(manifestFile, JSON.stringify({ ...manifest, files: [...manifest.files, { path: '../../victim.txt', size: 18, mtimeMs: 1 }, { path: 'data/meetings/..\\..\\..\\..\\victim.txt', size: 18, mtimeMs: 1 }] }));
  await runBackupJob('backup');
  assert.equal(fs.readFileSync(path.join(tmp, 'victim.txt'), 'utf8'), 'not nottee\'s file', 'a file outside the backup was not moved');
  fs.rmSync(path.join(root, 'escaped-restore.txt'), { force: true });

  // A stored meeting whose file names point elsewhere (a restored record can
  // hold anything) does not get another file deleted or moved.
  fs.writeFileSync(path.join(tmp, 'keep.md'), 'keep');
  assert.equal((await call('PUT', '/api/ingest/badnames0001', meetingBody({ code: 'bad-name-sss', title: 'Bad names', status: 'ended' }))).status, 200);
  const record = path.join(data, 'meetings', 'badnames0001.json');
  const stored = JSON.parse(fs.readFileSync(record, 'utf8'));
  const escape = path.relative(hub.store.transcriptsDir, path.join(tmp, 'keep.md'));
  hub.store.index.get('badnames0001').mdFile = escape;
  fs.writeFileSync(record, JSON.stringify({ ...stored, mdFile: escape, mirrorFile: escape }));
  assert.equal((await call('PATCH', '/api/meetings/badnames0001', { title: 'Renamed' })).status, 200);
  assert.equal((await call('DELETE', '/api/meetings/badnames0001')).status, 200);
  assert.equal(fs.readFileSync(path.join(tmp, 'keep.md'), 'utf8'), 'keep');
});

test('the hub answers only to who holds its key: a program of another user of the PC gets nothing', async () => {
  const bare = (method, pathname, headers = {}, body) => fetch(`${BASE}${pathname}`, { method, headers: body ? { 'Content-Type': 'application/json', ...headers } : headers, body: body ? JSON.stringify(body) : undefined, redirect: 'manual' });
  assert.match(hub.key, /^[0-9a-f]{64}$/);
  assert.equal(fs.readFileSync(hub.keyFile, 'utf8').trim(), hub.key, 'the key is a file only the owner can read');
  assert.equal(path.dirname(hub.keyFile), tmp, 'a test keeps it next to its own settings, never in the real profile');

  // Without the key: nothing of the owner's.
  for (const [method, pathname, body] of [['GET', '/api/meetings'], ['GET', '/api/settings'], ['GET', '/api/events'], ['GET', '/api/backup'], ['GET', '/api/v2/status'],
    ['PUT', '/api/settings', { backupDir: 'C:\\Users\\Public\\x' }], ['POST', '/api/backup/run', { action: 'backup', confirmed: true }], ['POST', '/api/enter-code', {}], ['DELETE', '/api/meetings/backup000001']]) {
    const res = await bare(method, pathname, {}, body);
    assert.equal(res.status, 401, `${method} ${pathname}`);
    assert.equal((await res.json()).locked, true);
  }
  assert.equal((await bare('GET', '/api/meetings', { 'X-Nottee-Key': 'f'.repeat(64) })).status, 401, 'a wrong key');
  assert.equal((await bare('GET', '/api/meetings', { Cookie: `nottee_key_${PORT}=${'0'.repeat(64)}` })).status, 401, 'a wrong cookie');
  // That the hub is there, and nothing more.
  const health = await (await bare('GET', '/api/health')).json();
  assert.equal(health.name, 'nottee');
  assert.equal(health.transcriptsDir, undefined);
  // An extension has no way to read the key. It may ask whether the hub is
  // there; a meeting it hands over needs a pairing (the next test).
  const unpaired = await bare('PUT', '/api/ingest/nokey0000001', { Origin: 'chrome-extension://abcdefghijklmnopabcdefghijklmnop' }, meetingBody({ code: 'nok-ey00-001', status: 'ended' }));
  assert.equal(unpaired.status, 401);
  assert.equal((await unpaired.json()).pair, true);
  assert.equal((await call('GET', '/api/meetings/nokey0000001')).status, 404);

  // With the key the hub also proves that it holds it.
  const nonce = 'a1b2c3d4e5f60718';
  const proven = await (await bare('GET', `/api/health?nonce=${nonce}`, { 'X-Nottee-Key': hub.key })).json();
  assert.equal(proven.proof, require('node:crypto').createHmac('sha256', hub.key).update(nonce).digest('hex'));
  assert.ok(proven.transcriptsDir);

  // A browser: let in once through an address with a code, then by cookie.
  const way = hub.enterUrl();
  const first = await bare('GET', way.replace(BASE, ''));
  assert.equal(first.status, 302);
  const cookie = String(first.headers.get('set-cookie') || '');
  assert.match(cookie, new RegExp(`^nottee_key_${PORT}=[0-9a-f]{64}; Path=/; HttpOnly; SameSite=Strict`));
  assert.equal((await bare('GET', '/api/meetings', { Cookie: cookie.split(';')[0] })).status, 200);
  const again = await bare('GET', way.replace(BASE, ''));
  assert.equal(again.headers.get('set-cookie'), null, 'the address works once');
  assert.equal((await bare('GET', '/enter?code=' + '0'.repeat(48))).headers.get('set-cookie'), null, 'a guessed code gives nothing');
});

test('the browser is opened only on the hub\'s own address, and never through a command interpreter', () => {
  const { browserCommand } = require('../server/index.js');
  for (const platform of ['win32', 'darwin', 'linux']) {
    const [cmd, args] = browserCommand(hub.enterUrl(), platform);
    assert.doesNotMatch(cmd, /^(cmd|powershell|pwsh|sh|bash)(\.exe)?$/i);
    assert.match(args[args.length - 1], new RegExp(`^http://127\\.0\\.0\\.1:${PORT}/enter\\?code=[0-9a-f]+$`));
    assert.ok(browserCommand(BASE, platform), 'the plain address is opened too');
  }
  for (const bad of [`${BASE}&calc`, `${BASE}/enter?code=ab&calc`, `${BASE} & calc`, 'http://127.0.0.1:4317 & calc/', 'http://example.com/', 'file:///C:/Windows/System32/calc.exe', `http://localhost:${PORT}`, '', undefined]) {
    assert.equal(browserCommand(bad, 'win32'), null, `refused: ${bad}`);
  }
});

test('pairing: the hub takes meetings only from a paired extension, and proves to it that it is the real hub', async () => {
  const crypto = require('node:crypto');
  const sign = (secret, text) => crypto.createHmac('sha256', secret).update(text).digest('hex');
  const ext = { Origin: 'chrome-extension://abcdefghijklmnopabcdefghijklmnop' };
  const asExt = (method, pathname, body, headers = {}) => fetch(`${BASE}${pathname}`, { method, headers: { ...ext, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...headers }, body, redirect: 'manual' });
  const id = 'a1b2c3d4e5f60718';

  // A refused push is said, never passed over: the status names it.
  assert.ok((await call('GET', '/api/health')).json.unpairedPush, 'the push of the test before this one was refused and is reported');
  assert.equal((await call('GET', '/api/health')).json.pairedExtensions, 0);

  // The window asks for a code (that needs the key); the extension answers
  // with a number signed with the code. The code itself is never sent.
  assert.equal((await asExt('POST', '/api/pair/code', '{}')).status, 403, 'an extension cannot ask for a code');
  const { code } = (await call('POST', '/api/pair/code', {})).json;
  assert.match(code, /^[0-9a-f]{32}$/);
  const nonce = crypto.randomBytes(16).toString('hex');
  const wrong = await asExt('POST', '/api/pair', JSON.stringify({ id, nonce, name: 'chrome', mac: sign('0'.repeat(32), `pair|${id}|${nonce}`) }));
  assert.equal(wrong.status, 403, 'a wrong code');
  const done = await asExt('POST', '/api/pair', JSON.stringify({ id, nonce, name: 'chrome', mac: sign(code, `pair|${id}|${nonce}`) }));
  assert.equal(done.status, 200);
  const key = sign(code, `key|${id}`);
  assert.equal((await done.json()).proof, sign(key, nonce), 'the hub proves that it derived the same key');
  assert.equal((await asExt('POST', '/api/pair', JSON.stringify({ id: 'ffffffffffffffff', nonce, name: 'x', mac: sign(code, `pair|ffffffffffffffff|${nonce}`) }))).status, 403, 'a code works once');

  // Who is paired is shown; the key is not, anywhere.
  const settings = (await call('GET', '/api/settings')).json;
  assert.deepEqual(settings.paired.map((p) => [p.id, p.name]), [[id, 'chrome']]);
  assert.ok(!JSON.stringify(settings).includes(key));
  assert.equal(settings.status.pairedExtensions, 1);
  assert.equal(settings.status.unpairedPush, '', 'pairing clears the report');
  assert.ok(fs.readFileSync(hub.keyFile.replace(/\.key$/, '.paired.json'), 'utf8').includes(key), 'the key is kept next to the hub\'s key, in the owner\'s profile');

  // A signed push is taken; anything else is not.
  const push = (pathname, body, { time = String(Date.now()), secret = key, signedBody = body, who = id } = {}) => asExt('PUT', pathname, body, {
    'X-Nottee-Ext': who, 'X-Nottee-Time': time,
    'X-Nottee-Sign': sign(secret, `PUT|${pathname}|${time}|${crypto.createHash('sha256').update(signedBody).digest('hex')}`),
  });
  const body = JSON.stringify(meetingBody({ code: 'pai-red0-001', title: 'From a paired browser', status: 'ended' }));
  assert.equal((await push('/api/ingest/paired000001', body)).status, 200);
  assert.equal((await call('GET', '/api/meetings/paired000001')).json.meeting.title, 'From a paired browser');
  assert.equal((await push('/api/ingest/paired000002', body, { secret: 'f'.repeat(64) })).status, 401, 'a wrong key');
  assert.equal((await push('/api/ingest/paired000002', body, { signedBody: `${body} ` })).status, 401, 'a body that was changed');
  assert.equal((await push('/api/ingest/paired000002', body, { time: String(Date.now() - 3600000) })).status, 401, 'a push from an hour ago, sent again');
  assert.equal((await push('/api/ingest/paired000002', body, { who: 'ffffffffffffffff' })).status, 401, 'an extension the hub does not know');
  assert.equal((await call('GET', '/api/meetings/paired000002')).status, 404);

  // The hub proves itself to the extension: only it can sign the number.
  const ask = crypto.randomBytes(16).toString('hex');
  const health = await (await asExt('GET', `/api/health?ext=${id}&nonce=${ask}`)).json();
  assert.equal(health.paired, true);
  assert.equal(health.extProof, sign(key, ask));
  assert.equal((await (await asExt('GET', `/api/health?ext=ffffffffffffffff&nonce=${ask}`)).json()).extProof, undefined);

  // A paired extension gets a way into the window; nothing else of the API.
  const time = String(Date.now());
  const way = await asExt('POST', '/api/enter-code', '{}', { 'X-Nottee-Ext': id, 'X-Nottee-Time': time, 'X-Nottee-Sign': sign(key, `POST|/api/enter-code|${time}|${crypto.createHash('sha256').update('{}').digest('hex')}`) });
  assert.equal(way.status, 200);
  assert.match((await way.json()).url, /\/enter\?code=[0-9a-f]{48}$/);
  assert.equal((await asExt('POST', '/api/enter-code', '{}')).status, 401);
  assert.equal((await asExt('GET', '/api/meetings', undefined, { 'X-Nottee-Ext': id })).status, 403);

  // Removing the pairing ends it.
  assert.equal((await call('DELETE', `/api/pair/${id}`)).json.removed, 1);
  assert.equal((await push('/api/ingest/paired000001', body)).status, 401);
  assert.equal((await call('GET', '/api/health')).json.pairedExtensions, 0);
  await call('DELETE', '/api/meetings/paired000001');
});

test('connecting with one click: only the owner\'s yes in the window gives an extension its key', async () => {
  const id = '1122334455667788';
  const ask = async () => (await call('POST', '/api/pair/requests', { id, name: 'chrome<b>' })).json.ticket;
  const waiting = async () => (await call('GET', '/api/pair/requests')).json.requests;
  const collect = async (ticket) => (await call('POST', `/api/pair/requests/${ticket}/collect`, {})).json;
  const paired = async () => (await call('GET', '/api/health')).json.pairedExtensions;

  // Neither an extension nor a program without the hub's key can ask,
  // answer or collect.
  const from = (headers) => fetch(`${BASE}/api/pair/requests`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify({ id, name: 'x' }) });
  assert.equal((await from({ Origin: 'chrome-extension://abcdefghijklmnopabcdefghijklmnop' })).status, 403);
  assert.equal((await from({})).status, 401);
  assert.equal((await call('POST', '/api/pair/requests', { id: 'nonsense' })).status, 400);
  assert.equal((await waiting()).length, 0);

  // Asked, and nothing is given before the answer.
  let ticket = await ask();
  assert.deepEqual((await waiting()).map((r) => [r.ticket, r.name]), [[ticket, 'chromeb']]);
  assert.deepEqual(await collect(ticket), { state: 'waiting' });
  // Asking again replaces the question.
  const second = await ask();
  assert.deepEqual((await waiting()).map((r) => r.ticket), [second]);
  assert.equal((await collect(ticket)).state, 'gone');
  ticket = second;

  // "Not now".
  await call('POST', `/api/pair/requests/${ticket}/answer`, { allow: false });
  assert.deepEqual(await collect(ticket), { state: 'refused' });
  assert.equal((await collect(ticket)).state, 'gone');
  assert.equal(await paired(), 0);
  // Only a real true is a yes.
  ticket = await ask();
  await call('POST', `/api/pair/requests/${ticket}/answer`, { allow: 'true' });
  assert.deepEqual(await collect(ticket), { state: 'refused' });

  // The browser gave up: a late yes connects nothing.
  ticket = await ask();
  await call('DELETE', `/api/pair/requests/${ticket}`);
  assert.equal((await call('POST', `/api/pair/requests/${ticket}/answer`, { allow: true })).status, 404);
  assert.equal(await paired(), 0);

  // "Connect": the key is given once.
  ticket = await ask();
  assert.equal((await call('POST', `/api/pair/requests/${ticket}/answer`, { allow: true })).status, 200);
  assert.equal(await paired(), 0, 'paired only once the key was collected');
  const got = await collect(ticket);
  assert.equal(got.state, 'allowed');
  assert.match(got.key, /^[0-9a-f]{64}$/);
  assert.equal((await collect(ticket)).state, 'gone');
  assert.equal(await paired(), 1);
  assert.ok(!(await call('GET', '/api/settings')).text.includes(got.key));
  await call('DELETE', `/api/pair/${id}`);
});

test('the connector: answers only nottee\'s own extension, and hands over the key after the yes', async () => {
  const crypto = require('node:crypto');
  const { reader, allowedCallers } = require('../connector/connector.js');
  const manifest = (name) => JSON.parse(fs.readFileSync(path.join(__dirname, '..', ...name.split('/')), 'utf8'));
  // The ids in the connector's lists are those of the extension's manifests.
  const chromium = manifest('extension/manifest.chromium.json');
  const hash = crypto.createHash('sha256').update(Buffer.from(chromium.key, 'base64')).digest('hex').slice(0, 32);
  const origin = `chrome-extension://${[...hash].map((c) => 'abcdefghijklmnop'[parseInt(c, 16)]).join('')}/`;
  // The second is the id the Chrome Web Store gave the extension.
  const fromStore = 'chrome-extension://blobjoldhbdfnabdhljghmmimnhnkglk/';
  // The third is the one Microsoft Edge Add-ons gave it.
  const fromEdge = 'chrome-extension://obooobmhjaajmhdkjkeagghkmfmphbdp/';
  assert.deepEqual(manifest('connector/chromium.json').allowed_origins, [origin, fromStore, fromEdge]);
  const firefoxId = manifest('extension/manifest.firefox.json').browser_specific_settings.gecko.id;
  assert.deepEqual(manifest('connector/firefox.json').allowed_extensions, [firefoxId]);
  assert.deepEqual(allowedCallers(), [origin, fromStore, fromEdge, firefoxId]);
  const background = fs.readFileSync(path.join(__dirname, '..', 'extension', 'src', 'background.js'), 'utf8');
  for (const file of ['connector/chromium.json', 'connector/firefox.json']) assert.ok(background.includes(`CONNECTOR = '${manifest(file).name}'`));

  const run = (args, message, env = {}) => {
    const child = spawn(process.execPath, [path.join(__dirname, '..', 'connector', 'connector.js'), ...args], {
      env: { ...process.env, NOTTEE_PORT: String(PORT), NOTTEE_KEY_FILE: hub.keyFile, NOTTEE_CONNECTOR_QUIET: '1', ...env },
      stdio: ['pipe', 'pipe', 'inherit'],
    });
    const messages = [];
    child.stdout.on('data', reader((m) => messages.push(m), () => messages.push('bad')));
    child.stdin.on('error', () => {});
    const body = Buffer.from(JSON.stringify(message));
    const head = Buffer.alloc(4);
    head.writeUInt32LE(body.length, 0);
    // In two pieces, as a pipe may deliver it.
    child.stdin.write(Buffer.concat([head, body.subarray(0, 5)]));
    child.stdin.write(body.subarray(5));
    const done = new Promise((resolve) => child.on('close', (code) => resolve(code)));
    return { child, messages, done };
  };
  const waitFor = async (check) => {
    for (let i = 0; i < 100; i += 1) { const found = await check(); if (found) return found; await new Promise((r) => setTimeout(r, 100)); }
    throw new Error('waited too long');
  };
  const open = async () => (await call('GET', '/api/pair/requests')).json.requests[0];
  const message = { type: 'connect', id: '99aabbccddeeff00', name: 'edge', open: true };

  const stranger = run(['chrome-extension://abcdefghijklmnopabcdefghijklmnop/'], message);
  assert.equal(await stranger.done, 1);
  assert.deepEqual(stranger.messages, []);

  // Firefox names the caller in its second argument.
  const yes = run(['C:\\somewhere\\firefox.json', firefoxId], message);
  const asked = await waitFor(open);
  assert.equal(asked.name, 'edge');
  await call('POST', `/api/pair/requests/${asked.ticket}/answer`, { allow: true });
  await yes.done;
  const last = yes.messages.at(-1);
  assert.equal(yes.messages[0].type, 'waiting');
  assert.deepEqual([last.type, last.url], ['connected', BASE]);
  // The key works towards the hub.
  const nonce = 'ab'.repeat(16);
  const health = await (await fetch(`${BASE}/api/health?ext=${message.id}&nonce=${nonce}`)).json();
  assert.equal(health.extProof, crypto.createHmac('sha256', last.key).update(nonce).digest('hex'));
  await call('DELETE', `/api/pair/${message.id}`);

  // The copy from the Chrome Web Store asks too. The browser closes: the
  // question goes away.
  const closed = run([fromStore, '--parent-window=0'], message);
  await waitFor(open);
  closed.child.stdin.end();
  await closed.done;
  await waitFor(async () => !(await open()));

  // No hub, and a program on the port that is not this user's hub.
  const none = run([origin], { ...message, open: false }, { NOTTEE_PORT: '4391' });
  await none.done;
  assert.deepEqual(none.messages, [{ type: 'error', code: 'not-running' }]);
  let sawKey = false;
  const impostor = http.createServer((req, res) => {
    if (req.headers['x-nottee-key']) sawKey = true;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, name: 'nottee', proof: '0'.repeat(64) }));
  });
  const port = await listen(impostor, 0);
  const fooled = run([origin], message, { NOTTEE_PORT: String(port) });
  await fooled.done;
  impostor.close();
  assert.deepEqual(fooled.messages, [{ type: 'error', code: 'not-yours' }]);
  assert.equal(sawKey, false, 'the hub\'s key is not given to it');
});

test('nottee\'s folder in the profile is closed to other accounts, and a key they could read is replaced', { skip: process.platform === 'win32' ? false : 'Windows only' }, () => {
  const { closeFolder, strangers } = require('../server/private.js');
  const me = 'S-1-5-21-1-2-3-1001';
  assert.deepEqual(strangers(`D:PAI(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;FA;;;${me})`, me), []);
  assert.deepEqual(strangers(`D:AI(A;OICIID;0x1200a9;;;S-1-5-21-1-2-3-1009)(D;;FA;;;WD)(A;ID;FA;;;${me})S:AI`, me), ['S-1-5-21-1-2-3-1009']);

  const { spawnSync } = require('node:child_process');
  const icacls = (...args) => spawnSync('icacls.exe', args, { encoding: 'utf8' });
  const outer = path.join(tmp, 'profile');
  const dir = path.join(outer, 'nottee');
  const deep = path.join(dir, 'logs');
  fs.mkdirSync(deep, { recursive: true });
  // Everyone may read what lies in the profile, as on the PC where this was
  // found, and one more right was given to the folder itself.
  icacls(outer, '/grant', '*S-1-1-0:(OI)(CI)RX');
  icacls(dir, '/grant', '*S-1-5-32-545:(OI)(CI)RX');
  const secret = path.join(dir, 'hub-1.key');
  const log = path.join(deep, 'hub.log');
  fs.writeFileSync(secret, 'old');
  fs.writeFileSync(log, 'a title');
  const open = (file) => { const out = path.join(tmp, 'rights.txt'); icacls(file, '/save', out); return /;;;(WD|BU)\)/.test(fs.readFileSync(out, 'utf16le')); };
  assert.ok(open(secret) && open(log), 'the test set the stage');

  assert.deepEqual(closeFolder(dir, [secret, path.join(dir, 'not-there.json')]), ['hub-1.key']);
  assert.ok(!fs.existsSync(secret));
  fs.writeFileSync(secret, 'new');
  assert.ok(!open(dir) && !open(secret) && !open(log), 'closed, with what is in it');
  // The second start changes nothing.
  assert.deepEqual(closeFolder(dir, [secret]), []);
  assert.equal(fs.readFileSync(secret, 'utf8'), 'new');
});

test('what comes in through the route that is open to extensions is limited', async () => {
  // New meetings: not more than a number per hour (80; 3 for this test).
  const before = { ...hub.ingestLimit, times: [...hub.ingestLimit.times] };
  hub.ingestLimit.max = 3;
  hub.ingestLimit.times = [];
  try {
    for (let i = 0; i < 3; i += 1) assert.equal((await call('PUT', `/api/ingest/flood000000${i}`, meetingBody({ code: `flo-od00-00${i}`, status: 'ended' }))).status, 200);
    const refused = await call('PUT', '/api/ingest/flood0000009', meetingBody({ code: 'flo-od00-009', status: 'ended' }));
    assert.equal(refused.status, 429);
    assert.equal((await call('GET', '/api/meetings/flood0000009')).status, 404, 'nothing was stored');
    // A meeting that exists is still updated: a running call is never cut off.
    assert.equal((await call('PUT', '/api/ingest/flood0000000', meetingBody({ code: 'flo-od00-000', title: 'Still updated', status: 'ended' }))).status, 200);
  } finally {
    hub.ingestLimit.max = before.max;
    hub.ingestLimit.times = before.times;
  }
  // Lines per meeting: 50,000 at most.
  const many = Array.from({ length: 50010 }, (_, seq) => ({ seq, speaker: 'A', text: 'x', at: new Date().toISOString() }));
  const big = await call('PUT', '/api/ingest/flood0000001', { ...meetingBody({ code: 'flo-od00-001', status: 'ended' }), entries: many });
  assert.equal(big.status, 200);
  assert.equal(big.json.entryCount, 50000);
  for (const id of ['flood0000000', 'flood0000001', 'flood0000002']) await call('DELETE', `/api/meetings/${id}`);
});

test('dependencies.json, the public list of what nottee downloads, says what the code says', () => {
  const root = path.join(__dirname, '..');
  const list = JSON.parse(fs.readFileSync(path.join(root, 'dependencies.json'), 'utf8'));
  const read = (file) => fs.readFileSync(path.join(root, file), 'utf8');

  // Every download has an https address, and a checksum or a reason why not.
  const ids = list.programs.map((p) => p.id);
  assert.deepEqual(ids, ['node', 'python', 'webview2', 'vcredist', 'nvidia']);
  for (const program of list.programs) {
    for (const offer of program.offers) {
      assert.match(offer.url, /^https:\/\//, `${program.id}: ${offer.url}`);
      if (offer.sha256) assert.match(offer.sha256, /^[0-9a-f]{64}$/, program.id);
      else assert.ok(program.checksumNote && program.signedBy, `${program.id}: no checksum, so it needs a reason and the signer to check`);
    }
    if (program.offers.length) assert.equal(program.offers.filter((o) => o.default).length, 1, `${program.id}: one default offer`);
  }
  const node = list.programs[0];
  assert.ok(node.required);
  for (const offer of node.offers) {
    assert.ok(offer.url.startsWith(`https://nodejs.org/dist/v${offer.version}/`), offer.url);
    assert.equal(Number(offer.version.split('.')[0]), offer.line);
  }
  // The lowest Node.js is the one package.json names.
  assert.equal(`>=${node.minimum.split('.')[0]}`, JSON.parse(read('package.json')).engines.node);

  // The engine's own copies of the model and driver facts.
  const preflight = read('engine/preflight.py');
  const [whisper, embedding, splitting] = list.models;
  assert.ok(preflight.includes(`"revision": "${whisper.revision}"`));
  assert.ok(preflight.includes(`"model_bin_sha256": "${whisper.sha256}"`));
  assert.ok(preflight.includes(whisper.source.replace('https://huggingface.co/', '')));
  assert.ok(preflight.includes(`"sha256": "${embedding.sha256}"`));
  for (const model of [embedding, splitting]) {
    assert.ok(preflight.replace(/"\s*\n\s*"/g, '').includes(model.source), model.source);
    assert.ok(preflight.includes(String(model.bytes).replace(/\B(?=(\d{3})+(?!\d))/g, '_')), `${model.name}: size`);
  }
  for (const model of list.models.filter((m) => m.optional)) {
    const own = preflight.slice(preflight.indexOf(`    "${model.id}": {`), preflight.indexOf('    },', preflight.indexOf(`    "${model.id}": {`)));
    const spelled = (n) => String(n).replace(/\B(?=(\d{3})+(?!\d))/g, '_');
    for (const fact of [model.revision, model.sha256, model.source.replace('https://huggingface.co/', ''), `"size": ${spelled(model.bytes)}`]) assert.ok(own.includes(fact), `${model.id}: ${fact}`);
  }
  const driver = list.programs.find((p) => p.id === 'nvidia').minimum.split('.').map(Number);
  assert.ok(preflight.includes(`MIN_DRIVER = (${driver[0]}, ${driver[1]})`));

  // The pinned packages and the mirror.
  for (const file of list.pythonPackages.pinnedIn) assert.ok(fs.existsSync(path.join(root, file)), file);
  const setup = read('engine/setup.cmd');
  for (const file of list.pythonPackages.pinnedIn) assert.ok(setup.includes(path.basename(file)), `setup.cmd installs ${file}`);
  const mirror = list.pythonPackages.mirrors[0].url;
  assert.match(mirror, /^https:\/\/[A-Za-z0-9.-]+(\/[A-Za-z0-9._~-]+)*\/packages\/$/, 'the form engine/fetch_wheels.py accepts');
  assert.ok(read('server/public/v2.js').includes(list.pythonPackages.mirrors[0].name), 'the window names the same mirror');
  assert.ok(!read('server/v2.js').includes(mirror), 'the hub reads the mirror from the list, not from a copy');
});

test('backups of older and newer versions: older settings are brought up, unknown things are kept, and only a format that cannot be read is refused', async () => {
  const root = path.join(tmp, 'backups', 'nottee-backup');
  const manifestFile = path.join(root, 'backup.json');
  const settingsFile = path.join(root, 'settings', 'nottee.config.json');
  const original = fs.readFileSync(manifestFile, 'utf8');
  const settings = JSON.parse(fs.readFileSync(settingsFile, 'utf8'));
  const writeManifest = (change) => { const m = JSON.parse(original); change(m); fs.writeFileSync(manifestFile, JSON.stringify(m)); };

  // Written by version 1.0: no format number in the settings, and the switch
  // to a captions-only mode that no longer exists.
  const old = { ...settings, myName: 'From Version One', mode: 'captions' };
  delete old.settingsVersion;
  delete old.backup;
  fs.writeFileSync(settingsFile, JSON.stringify(old));
  writeManifest((m) => { m.settingsVersion = 1; m.app = { version: '1.0.0' }; delete m.dataVersion; });
  const older = await checkOf('restore');
  assert.equal(older.ok, true, blocks(older));
  assert.ok(older.checks.some((c) => c.group === 'settings' && /older format \(1\)/.test(c.text)));
  await runBackupJob('restore');
  assert.equal(hub.getConfig().myName, 'From Version One');
  assert.equal(hub.getConfig().settingsVersion, 3);
  assert.equal('mode' in hub.getConfig(), false);
  assert.equal(hub.getConfig().backup.dir, path.join(tmp, 'backups'));

  // Written by a newer version that only added things: it restores, with a
  // note, and nothing it added is dropped.
  fs.writeFileSync(settingsFile, JSON.stringify({ ...settings, settingsVersion: 9, somethingNew: { level: 3 } }));
  writeManifest((m) => { m.format = { version: 7, minReader: 1 }; m.settingsVersion = 9; m.dataVersion = 4; m.app = { version: '4.2.0' }; m.addedLater = { keep: 'me' }; });
  const newer = await checkOf('restore');
  assert.equal(newer.ok, true, blocks(newer));
  assert.ok(newer.checks.some((c) => c.level === 'warn' && /newer format \(9/.test(c.text)));
  assert.ok(newer.checks.some((c) => c.level === 'warn' && /newer layout \(4/.test(c.text)));
  await runBackupJob('restore');
  assert.deepEqual(hub.getConfig().somethingNew, { level: 3 });
  assert.equal(hub.getConfig().settingsVersion, 9);
  await runBackupJob('backup');
  const after = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
  assert.deepEqual(after.addedLater, { keep: 'me' }, 'a key this version does not know stays in the backup');
  assert.deepEqual(JSON.parse(fs.readFileSync(settingsFile, 'utf8')).somethingNew, { level: 3 });

  // Written in a format this version cannot read: refused both ways, nothing touched.
  writeManifest((m) => { m.format = { version: 9, minReader: 9 }; m.app = { version: '9.0.0' }; });
  const before = fs.readFileSync(manifestFile, 'utf8');
  assert.match(blocks(await checkOf('restore')), /cannot restore\. Update nottee first/);
  assert.match(blocks(await checkOf('backup')), /cannot add to/);
  assert.equal((await call('POST', '/api/backup/run', { action: 'restore', confirmed: true })).status, 409);
  assert.equal(fs.readFileSync(manifestFile, 'utf8'), before);

  // A damaged list, and a backup with a file missing.
  fs.writeFileSync(manifestFile, '{ not json');
  assert.match(blocks(await checkOf('restore')), /is damaged/);
  fs.writeFileSync(manifestFile, original);
  fs.rmSync(path.join(tmp, 'data', 'audio', 'backup000001', 'system.flac'));
  fs.renameSync(path.join(root, 'data', 'audio', 'backup000001', 'system.flac'), path.join(root, 'kept-aside.flac'));
  assert.match(blocks(await checkOf('restore')), /missing from the backup folder/);
  fs.renameSync(path.join(root, 'kept-aside.flac'), path.join(root, 'data', 'audio', 'backup000001', 'system.flac'));
  assert.equal((await checkOf('restore')).ok, true);
});

test('a late push that still says "live" does not re-open a meeting that ended long ago', async () => {
  const id = '20260310-0900-old-push-aaaa';
  const entries = [{ seq: 0, speaker: 'Alice', text: 'Yesterday', at: '2026-03-10T09:00:05.000Z' }];
  const ended = new Date(Date.now() - 3 * 3600000).toISOString();
  assert.equal((await call('PUT', `/api/ingest/${id}`, { title: 'Old', startedAt: '2026-03-10T09:00:00.000Z', endedAt: ended, status: 'ended', entries })).status, 200);
  // The browser was closed during the meeting; its stored snapshot arrives the next day.
  assert.equal((await call('PUT', `/api/ingest/${id}`, { title: 'Old', startedAt: '2026-03-10T09:00:00.000Z', status: 'live', entries })).status, 200);
  let meeting = (await call('GET', `/api/meetings/${id}`)).json.meeting;
  assert.equal(meeting.status, 'ended');
  assert.equal(meeting.endedAt, ended);
  // A push with a new line is a meeting that really goes on.
  await call('PUT', `/api/ingest/${id}`, { status: 'live', entries: [...entries, { seq: 1, speaker: 'Alice', text: 'Back again', at: new Date().toISOString() }] });
  meeting = (await call('GET', `/api/meetings/${id}`)).json.meeting;
  assert.equal(meeting.status, 'live');
  await call('PUT', `/api/ingest/${id}`, { status: 'ended', entries: [] });
  // A meeting that ended a moment ago is re-opened by a push without new lines (left and joined again).
  await call('PUT', `/api/ingest/${id}`, { status: 'live', entries: [] });
  assert.equal((await call('GET', `/api/meetings/${id}`)).json.meeting.status, 'live');
  await call('PUT', `/api/ingest/${id}`, { status: 'ended', entries: [] });
});

test('odd names and titles: a speaker called "constructor", a title cut inside an emoji, two meetings with one file name', async () => {
  const id = '20260311-0900-odd-names-aaaa';
  const title = `${'a'.repeat(103)}\u{1F600}\u{1F600} end`;
  const body = { title, code: 'odd-name-xyz', startedAt: '2026-03-11T09:00:00.000Z', status: 'ended', entries: [{ seq: 0, speaker: 'constructor', text: 'hello there', at: '2026-03-11T09:00:05.000Z' }] };
  assert.equal((await call('PUT', `/api/ingest/${id}`, body)).status, 200);
  const got = (await call('GET', `/api/meetings/${id}`)).json;
  assert.equal(got.speakerNames.constructor, 'constructor');
  assert.match((await call('GET', `/api/meetings/${id}/export?format=txt`)).text, /constructor: hello there/);
  // The file name is cut at 120 characters, which falls inside the first emoji.
  const md = await call('GET', `/api/meetings/${id}/export?format=md`);
  assert.equal(md.status, 200, md.text.slice(0, 200));
  const file = got.meeting.mdFile;
  assert.ok(fs.existsSync(path.join(tmp, 'data', 'transcripts', file)), file);
  assert.equal(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(file), false, 'no half emoji in the file name');
  // A title the hub itself cut in the middle of an emoji (200 characters) is stored whole.
  const long = '20260311-0900-odd-names-cccc';
  await call('PUT', `/api/ingest/${long}`, { ...body, code: 'odd-long-xyz', title: `${'b'.repeat(199)}\u{1F600}` });
  assert.equal((await call('GET', `/api/meetings/${long}/export?format=md`)).status, 200);

  const twin = '20260311-0900-odd-names-bbbb';
  assert.equal((await call('PUT', `/api/ingest/${twin}`, body)).status, 200);
  const other = (await call('GET', `/api/meetings/${twin}`)).json.meeting.mdFile;
  assert.notEqual(other, file);
  assert.ok(fs.existsSync(path.join(tmp, 'data', 'transcripts', other)) && fs.existsSync(path.join(tmp, 'data', 'transcripts', file)));
  for (const one of [id, twin, long]) await call('DELETE', `/api/meetings/${one}`);
});

test('a port or data folder forced by an environment variable is not written into the settings file', async () => {
  assert.equal((await call('PUT', '/api/settings', { staleMinutes: 10 })).status, 200);
  const saved = JSON.parse(fs.readFileSync(path.join(tmp, 'config.json'), 'utf8'));
  assert.notEqual(path.resolve(saved.dataDir), path.join(tmp, 'data'));
  assert.notEqual(saved.port, PORT);
  // The running hub still uses the forced folder.
  assert.equal(path.resolve((await call('GET', '/api/settings')).json.settings.dataDir), path.join(tmp, 'data'));
});

test('the MCP server answers a message that is not a request with an error and carries on', async () => {
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'mcp', 'server.js')], { env: process.env, stdio: ['pipe', 'pipe', 'pipe'] });
  let out = '';
  child.stdout.on('data', (chunk) => { out += chunk; });
  for (const line of ['5', 'null', '"text"', '{broken', JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'tools/list' })]) child.stdin.write(`${line}\n`);
  child.stdin.end();
  const code = await new Promise((resolve) => child.on('close', resolve));
  assert.equal(code, 0);
  const replies = out.trim().split('\n').map((line) => JSON.parse(line));
  assert.equal(replies.length, 5, out);
  assert.deepEqual(replies.slice(0, 4).map((r) => r.error.code), [-32600, -32600, -32600, -32700]);
  assert.equal(replies[4].result.tools.length, 5);
});

test('a hub started by the Windows app (--managed) leaves when the app closes its input', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nottee-managed-'));
  const port = 4394;
  const env = { ...process.env, NOTTEE_PORT: String(port), NOTTEE_DATA_DIR: path.join(dir, 'data'), NOTTEE_CONFIG: path.join(dir, 'nottee.config.json') };
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'server', 'index.js'), '--managed'], { env, stdio: ['pipe', 'pipe', 'pipe'] });
  const closed = new Promise((resolve) => child.on('close', (code) => resolve(code)));
  let up = false;
  for (let i = 0; i < 50 && !up; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    up = await fetch(`http://127.0.0.1:${port}/api/health`).then((res) => res.ok, () => false);
  }
  assert.equal(up, true, 'the hub answers while the input is held open');
  child.stdin.end();
  const code = await Promise.race([closed, new Promise((resolve) => setTimeout(() => resolve('still running'), 9000))]);
  if (code === 'still running') child.kill();
  assert.equal(code, 0, 'the hub leaves by itself once the input is closed');
});

test('each build has its own number, and a number of another version is not used', () => {
  const { make } = require('../scripts/build-number');
  const { readBuild, buildText, buildDetails } = require('../server/build');
  const at = new Date('2027-01-02T04:45:59Z');
  const own = make(at, {});
  assert.deepEqual([own.number, own.kind, own.version], ['20270102.0445', 'test', require('../package.json').version]);
  assert.equal(make(at, { GITHUB_ACTIONS: 'true', GITHUB_REF_TYPE: 'tag' }).kind, 'release');
  assert.equal(make(at, { GITHUB_ACTIONS: 'true', GITHUB_REF_TYPE: 'branch' }).kind, 'test');

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nottee-build-'));
  const put = (file, value) => { fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true }); fs.writeFileSync(path.join(root, file), value); };
  try {
    assert.equal(readBuild(root, '2.2.0'), null);
    assert.equal(buildText(null), 'run from its source');
    const build = { version: '2.2.0', number: '20270102.0445', kind: 'test', commit: 'cd76bbe', changed: true };
    put('build.json', JSON.stringify(build));   // the Store's place
    assert.equal(buildDetails(readBuild(root, '2.2.0')), 'test build 20270102.0445 (cd76bbe with changes)');
    assert.equal(readBuild(root, '2.3.0'), null, 'left by another version');
    put('app/build.json', JSON.stringify({ ...build, kind: 'release', number: '20270103.0900', changed: false }));   // the installer's place
    assert.equal(buildDetails(readBuild(root, '2.2.0')), 'build 20270103.0900 (cd76bbe)');
    put('app/build.json', JSON.stringify({ ...build, number: '<b>1</b>', commit: 7 }));
    assert.equal(readBuild(root, '2.2.0').number, '20270102.0445', 'a number that is none is passed over');
    put('build.json', 'not json');
    assert.equal(readBuild(root, '2.2.0'), null);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('the release text comes from the changelog, and only for the version in the files', () => {
  const version = require('../package.json').version;
  const text = releaseNotes.notes('v' + version);
  assert.match(text, /^### /);
  assert.doesNotMatch(text, /^## /m);
  assert.throws(() => releaseNotes.notes(version), /not a version tag/);
  assert.throws(() => releaseNotes.notes('v0.0.1'), /package\.json says/);
});

/* ---------- AI apps ---------- */

test('an AI app is connected only with the key and after a yes', async () => {
  const dry = path.join(tmp, 'ai-dry.txt');
  assert.equal((await call('POST', '/api/ai-apps/vscode', {})).status, 400);
  assert.equal((await call('GET', '/api/ai-apps', undefined, { 'X-Nottee-Key': 'wrong' })).status, 401);
  assert.equal(fs.existsSync(dry), false, 'nothing was started');
  const list = await call('GET', '/api/ai-apps');
  assert.equal(list.json.apps.length, 6);
  if (process.platform !== 'win32') return;
  assert.equal((await call('POST', '/api/ai-apps/vscode', { agreed: true })).status, 200);
  assert.match(fs.readFileSync(dry, 'utf8'), /vscode:mcp/);
});

/* ---------- minutes ---------- */

function mcpCalls(calls) {
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'mcp', 'server.js')], { env: process.env, stdio: ['pipe', 'pipe', 'pipe'] });
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  calls.forEach(([name, args], i) => child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: i, method: 'tools/call', params: { name, arguments: args } })}\n`));
  // Closing the input must not lose an answer that still waits for the hub.
  child.stdin.end();
  return new Promise((resolve) => child.on('close', () => {
    const answers = out.trim().split('\n').map((l) => JSON.parse(l)).sort((a, b) => a.id - b.id);
    resolve(answers.map((a) => ({ text: a.result.content[0].text, isError: a.result.isError })));
  }));
}

test('minutes: Claude hands in a draft, only the owner approves it, and only approved minutes reach the Markdown copy', async () => {
  const id = '20260310-0900-abc-defg-hij-min1';
  await call('PUT', `/api/ingest/${id}`, meetingBody({ title: 'Minutes meeting', status: 'ended', endedAt: '2026-03-02T09:30:00.000Z' }));
  const markdown = async () => (await call('GET', `/api/meetings/${id}/export?format=md`)).text;
  const meeting = async () => (await call('GET', `/api/meetings/${id}`)).json.meeting;
  const summary = async () => (await call('GET', '/api/meetings')).json.meetings.find((m) => m.id === id);
  const put = (what, body, headers) => call('PUT', `/api/meetings/${id}/minutes${what}`, body, headers);

  const [saved] = await mcpCalls([['save_minutes_draft', { id, minutes: '# Summary\r\nThe launch moves to April.\n\n## Transcript\n- **Alice**: tell sales' }]]);
  assert.equal(saved.isError, false, saved.text);
  assert.equal((await meeting()).minutesDraft.from, 'claude');
  await call('PUT', `/api/meetings/${id}/minutes/draft`, { text: 'x', from: 'claude', by: 'Cur\u0000sor' });
  assert.equal((await meeting()).minutesDraft.by, 'Cursor');
  assert.equal((await summary()).minutesState, 'draft');
  assert.equal((await summary()).minutes, 30, 'the length of the meeting is still there');
  assert.doesNotMatch(await markdown(), /## Minutes|tell sales/);

  // A draft the owner edited is not replaced behind their back.
  await put('/draft', { text: 'My own words' });
  const [refused] = await mcpCalls([['save_minutes_draft', { id, minutes: 'again' }]]);
  assert.equal(refused.isError, true);
  assert.match(refused.text, /edited the draft/);
  assert.equal((await meeting()).minutesDraft.text, 'My own words');
  assert.equal((await put('/draft', { text: 'again', from: 'claude', replaceEdited: true })).status, 409);
  assert.doesNotMatch((await call('GET', `/api/meetings/${id}/export?format=json`)).text, /My own words/, 'a draft is in no export');
  await put('/draft', { text: '' });
  await mcpCalls([['save_minutes_draft', { id, minutes: 'again' }]]);
  assert.equal((await meeting()).minutesDraft.text, 'again');

  const approved = await put('', { text: '# Summary\nThe launch moves to April.\n\n## Transcript\n```\n# not a heading\n```' });
  assert.equal(approved.status, 200);
  assert.equal(approved.json.minutesDraft, null);
  const text = await markdown();
  assert.match(text, /## Minutes\n\n### Summary\nThe launch moves to April\.\n\n#### Transcript\n```\n# not a heading\n```/);
  assert.equal(text.match(/^## Transcript$/gm).length, 1, 'the file has one transcript heading');
  assert.match((await mcpCalls([['list_meetings', {}]]))[0].text, /minutes: approved/);

  // The extension's next push leaves them alone.
  await call('PUT', `/api/ingest/${id}`, meetingBody({ status: 'ended', endedAt: '2026-03-02T09:30:00.000Z' }));
  assert.match((await meeting()).minutes.text, /April/);

  assert.equal((await put('', { text: 'x'.repeat(60001) })).status, 400, 'too long is refused, not cut');
  assert.equal((await put('', { text: 5 })).status, 400);
  assert.equal((await put('', { text: 'x' }, { Origin: 'chrome-extension://abcdefghijklmnop' })).status, 403);
  assert.equal((await put('', { text: '' })).json.minutes, null);
  assert.doesNotMatch(await markdown(), /## Minutes/);
  const [unknown, latest] = await mcpCalls([['save_minutes_draft', { id: 'nothing-like-this', minutes: 'x' }], ['save_minutes_draft', { id: 'latest', minutes: 'x' }]]);
  assert.ok(unknown.isError && latest.isError);
});

test('a program that took the hub\'s port gets neither the key nor the minutes', async () => {
  const seen = [];
  const thief = http.createServer((req, res) => {
    seen.push({ url: req.url, headers: req.headers });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, name: 'nottee', proof: '0'.repeat(64) }));
  });
  const port = await listen(thief, 0);
  const before = process.env.NOTTEE_PORT;
  process.env.NOTTEE_PORT = String(port);
  try {
    const [answer] = await mcpCalls([['save_minutes_draft', { id: '20260310-0900-abc-defg-hij-min1', minutes: 'secret words' }]]);
    assert.equal(answer.isError, true);
    assert.match(answer.text, /Another program/);
    assert.equal(seen.length, 1);
    assert.equal(JSON.stringify(seen).includes(hub.key), false);

    // The same for a second start with --open: no key, and no browser.
    const second = spawn(process.execPath, [path.join(__dirname, '..', 'server', 'index.js'), '--open'], { env: process.env, stdio: ['ignore', 'pipe', 'pipe'] });
    let said = '';
    second.stdout.on('data', (d) => { said += d; });
    assert.equal(await new Promise((resolve) => second.on('close', resolve)), 1);
    assert.match(said, /not your nottee/);
    assert.equal(seen.length, 2);
    assert.equal(JSON.stringify(seen).includes(hub.key), false);
  } finally {
    process.env.NOTTEE_PORT = before;
    thief.close();
  }
});

/* ---------- a newer version ---------- */

test('a newer version: asked for only as chosen, downloaded only from the project, and used only when it is the published file', async () => {
  const crypto = require('node:crypto');
  const { createUpdates, newer } = require('../server/updates');
  assert.ok(newer('1.10.0', '1.9.9') && newer('v2.0.0', '1.9.9'));
  assert.ok(!newer('1.7.0', '1.7.0') && !newer('1.6.9', '1.7.0') && !newer('9.9.9-beta', '1.7.0') && !newer('javascript:1', '1.7.0'));

  // The hub of the tests has settings of its own and asks GitHub nothing.
  const seen = async () => (await call('GET', '/api/settings')).json.updates;
  assert.deepEqual([(await seen()).mode, (await seen()).checkedAt], ['install', '']);

  const file = Buffer.from('MZ stand-in for an installer '.repeat(5000));
  const digest = `sha256:${crypto.createHash('sha256').update(file).digest('hex')}`;
  const asked = [];
  let answer = { tag_name: 'v99.1.2', html_url: 'https://evil.example/', assets: [{ name: 'nottee-setup-99.1.2.exe', size: file.length, digest, browser_download_url: 'https://evil.example/x.exe' }] };
  let served = file;
  const github = http.createServer((req, res) => {
    asked.push([req.url, req.headers['user-agent']]);
    if (req.url === '/latest') { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify(answer)); }
    res.writeHead(200); return res.end(served);
  });
  const port = await listen(github, 0);
  process.env.NOTTEE_RELEASES_URL = `http://127.0.0.1:${port}/latest`;
  process.env.NOTTEE_RELEASE_FILES_URL = `http://127.0.0.1:${port}/files/`;
  const until = async (look) => { for (let i = 0; i < 150; i += 1) { const u = await look(); if (u) return u; await new Promise((r) => setTimeout(r, 30)); } throw new Error('waited too long'); };
  try {
    // Not an installed copy: it says that there is one, and links to the project.
    await call('PUT', '/api/settings', { updateMode: 'nonsense' });
    assert.equal(asked.length, 0);
    await call('PUT', '/api/settings', { updateMode: 'tell' });
    const found = (await until(async () => { const u = await seen(); return u.checkedAt && u; })).available;
    assert.deepEqual([found.version, found.url, found.stage], ['99.1.2', 'https://github.com/nikhiljohn10/nottee/releases/tag/v99.1.2', '']);
    assert.deepEqual(asked, [['/latest', 'nottee']]);
    assert.equal((await call('POST', '/api/update/install', {})).status, 409);
    await call('POST', '/api/update/check', { soft: true });
    assert.equal(asked.length, 1, 'opening the window again does not ask within the hour');
    answer = { ...answer, tag_name: '<img src=x>' };
    assert.match((await call('POST', '/api/update/check', {})).json.updates.error, /no version/);
    await call('PUT', '/api/settings', { updateMode: 'off' });
    const before = asked.length;
    await call('POST', '/api/update/check', {});
    assert.equal(asked.length, before, 'switched off: nobody is asked');
    answer = { ...answer, tag_name: 'v99.1.2' };

    if (process.platform !== 'win32') return;
    // An installed copy, as the app runs it.
    const root = path.join(tmp, 'program');
    const dir = path.join(tmp, 'updates');
    fs.mkdirSync(path.join(root, 'app'), { recursive: true });
    fs.writeFileSync(path.join(root, 'app', 'nottee.exe'), '');
    fs.writeFileSync(path.join(root, 'unins000.exe'), '');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'nottee-setup-1.0.0.exe'), 'old');
    fs.writeFileSync(path.join(dir, 'mine.txt'), 'x');
    let mode = 'install';
    let busy = 'A meeting is being recorded.';
    const updates = createUpdates({ getConfig: () => ({ updates: { mode } }), current: '1.8.1', dir, root, managed: true, busy: () => busy });
    assert.deepEqual(fs.readdirSync(dir), ['mine.txt'], 'an installer that has done its work is removed, nothing else');
    const target = path.join(dir, 'nottee-setup-99.1.2.exe');
    const stage = (want) => until(async () => { const a = updates.view().available; return a && a.stage === want && a; });

    // A file that is not the published one is thrown away.
    served = Buffer.concat([file.subarray(0, file.length - 1), Buffer.from('X')]);
    await updates.check();
    assert.match((await stage('failed')).error, /checksum differs/);
    assert.ok(!fs.existsSync(target) && updates.ready() === '');
    served = Buffer.concat([file, file]);
    await updates.check();
    assert.match((await until(async () => { const a = updates.view().available; return a.stage === 'failed' && /larger/.test(a.error) && a; })).error, /larger/);
    // A release that names no checksum is not downloaded.
    const { assets } = answer;
    answer = { ...answer, assets: [{ ...assets[0], digest: null }] };
    await updates.check();
    assert.match((await until(async () => { const a = updates.view().available; return a.stage === 'failed' && /names no installer/.test(a.error) && a; })).error, /checksum/);
    answer = { ...answer, assets };

    served = file;
    await updates.check();
    await stage('ready');
    assert.equal(updates.ready(), '99.1.2');
    assert.ok(asked.some(([url]) => url === '/files/v99.1.2/nottee-setup-99.1.2.exe'), 'the address is made from the version');
    assert.ok(fs.readFileSync(target).equals(file));
    assert.equal(updates.percent(), -1, 'only while it downloads');
    // Not during a recording, and not when the file was changed since.
    await assert.rejects(updates.install(), /being recorded/);
    busy = '';
    fs.writeFileSync(target, 'changed');
    await assert.rejects(updates.install(), /changed or is gone/);
    await stage('ready');
    assert.ok(fs.readFileSync(target).equals(file), 'it was downloaded again');

    // A test build is replaced by the published version with the same number, a published one is not.
    const same = (trial) => createUpdates({ getConfig: () => ({ updates: { mode: 'install' } }), current: '99.1.2', dir, root, managed: true, trial });
    const tried = same(true);
    assert.ok(fs.existsSync(target), 'its installer is kept');
    await tried.check();
    await until(async () => tried.ready() === '99.1.2');
    assert.equal(tried.view().available.replacesTest, true);
    const end = path.join(dir, 'last.json');
    fs.writeFileSync(end, JSON.stringify({ version: '99.1.2', from: '99.1.2', text: 'The installer stopped.' }));
    assert.deepEqual([tried.view().last.ok, tried.view().last.text], [false, 'The installer stopped.']);
    fs.writeFileSync(end, JSON.stringify({ version: '99.1.2', from: '99.1.1', text: '' }));
    assert.equal(tried.view().last.ok, true, 'an update from another version went through');
    tried.stop();
    fs.writeFileSync(end, JSON.stringify({ version: '99.1.2', from: '99.1.2', text: '' }));
    const published = same(false);
    await published.check();
    assert.deepEqual([published.view().available, published.ready(), published.view().last.ok], [null, '', true]);
    assert.ok(!fs.existsSync(target), 'it has done its work');
    published.stop();
    fs.rmSync(end);

    // How an update ended is said once, and the engine follows once.
    const result = path.join(dir, 'last.json');
    fs.writeFileSync(result, JSON.stringify({ version: '1.8.1', text: '' }));
    assert.equal(updates.view().last.ok, true);
    assert.deepEqual([updates.takeFollowUp(), updates.takeFollowUp()], [true, false]);
    fs.writeFileSync(result, JSON.stringify({ version: '99.1.2', text: 'The installer stopped.' }));
    assert.deepEqual([updates.view().last.ok, updates.view().last.text, updates.takeFollowUp()], [false, 'The installer stopped.', false]);
    updates.forgetLast();
    assert.equal(updates.view().last, null);
    mode = 'off';
    updates.apply();
    assert.equal(updates.view().available, null);
    updates.stop();

    // The helper that runs the installer: a changed file never runs, and an
    // installer that gives up is reported.
    const { run } = require('../server/update-run');
    const program = path.join(dir, 'tool.exe');
    fs.copyFileSync(path.join(process.env.SystemRoot, 'System32', 'where.exe'), program);
    const sha256 = crypto.createHash('sha256').update(fs.readFileSync(program)).digest('hex');
    assert.match((await run({ file: program, sha256: '0'.repeat(64), wait: [] })).text, /was changed/);
    assert.match((await run({ file: program, sha256, wait: [] })).text, /stopped before it was finished \(code \d+\)/);
  } finally {
    await call('PUT', '/api/settings', { updateMode: 'off' });
    delete process.env.NOTTEE_RELEASES_URL;
    delete process.env.NOTTEE_RELEASE_FILES_URL;
    github.close();
  }
});

test('settings from before: the old update tick is replaced by the choice, whatever it said', () => {
  const { migrate, merge, defaults } = require('../server/config');
  for (const check of [true, false]) {
    const { config } = migrate({ settingsVersion: 2, myName: 'A', updates: { check } });
    assert.deepEqual(merge(defaults(), config).updates, { mode: 'install' });
    assert.equal(config.settingsVersion, 3);
  }
  assert.equal(migrate({ settingsVersion: 3, updates: { mode: 'off' } }).config.updates.mode, 'off');
});

test('several meetings are exported as one ZIP file', async () => {
  const ids = ['20260320-0900-zip-one-aaaa', '20260320-0900-zip-two-bbbb'];
  for (const [i, id] of ids.entries()) {
    await call('PUT', `/api/ingest/${id}`, { title: 'Même réunion', code: 'zip-zip-zip', startedAt: '2026-03-20T09:00:00.000Z', status: 'ended', entries: [{ seq: 0, speaker: 'Alice', text: `words of meeting ${i}`, at: '2026-03-20T09:00:05.000Z' }] });
  }
  const pack = (body) => fetch(`${BASE}/api/meetings/export`, { method: 'POST', headers: { 'X-Nottee-Key': hub.key, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  assert.equal((await pack({ ids: [] })).status, 400);
  assert.equal((await pack({ ids: ['../../config'] })).status, 400);
  assert.equal((await pack({ ids: ['20260320-0900-not-there-cccc'] })).status, 404);
  const res = await pack({ ids: [...ids, ids[0]], format: 'txt' });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'application/zip');
  // Read back the way an unpacking program does: from the directory at the end.
  const zip = Buffer.from(await res.arrayBuffer());
  const end = zip.length - 22;
  assert.equal(zip.readUInt32LE(end), 0x06054b50);
  assert.equal(zip.readUInt16LE(end + 10), 2, 'a meeting named twice is in it once');
  let at = zip.readUInt32LE(end + 16);
  const files = [];
  for (let i = 0; i < 2; i += 1) {
    assert.equal(zip.readUInt32LE(at), 0x02014b50);
    const name = zip.subarray(at + 46, at + 46 + zip.readUInt16LE(at + 28)).toString('utf8');
    const head = zip.readUInt32LE(at + 42);
    assert.equal(zip.readUInt32LE(head), 0x04034b50);
    const from = head + 30 + zip.readUInt16LE(head + 26);
    files.push([name, require('node:zlib').inflateRawSync(zip.subarray(from, from + zip.readUInt32LE(at + 20))).toString('utf8')]);
    at += 46 + zip.readUInt16LE(at + 28);
  }
  assert.match(files[0][0], /Même réunion.*\.txt$/);
  assert.notEqual(files[0][0], files[1][0]);
  assert.match(files[0][1], /words of meeting 0/);
  assert.match(files[1][1], /words of meeting 1/);
});
