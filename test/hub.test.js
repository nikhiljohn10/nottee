'use strict';
// Hub tests: storage, API, security guards, Google Drive flow (against a local
// stand-in for Google's endpoints) and the MCP server. Run with: npm test

const test = require('node:test');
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
    headers: body === undefined ? headers : { 'Content-Type': 'application/json', ...headers },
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
    // No recording engine in these tests: the hub must work without one.
    NOTTEE_ENGINE_PYTHON: path.join(tmp, 'no-engine', 'python.exe'),
    NOTTEE_ENGINE_PORT: '4395',
    NOTTEE_SETUP_CMD: path.join(tmp, 'folder with space', 'fake setup.cmd'),
    NOTTEE_FAKE_BROWSERS: path.join(tmp, 'browsers.json'),
    NOTTEE_GOOGLE_AUTH_URL: `http://127.0.0.1:${gPort}/auth`,
    NOTTEE_GOOGLE_TOKEN_URL: `http://127.0.0.1:${gPort}/token`,
    NOTTEE_GOOGLE_DRIVE_URL: `http://127.0.0.1:${gPort}/drive`,
    NOTTEE_GOOGLE_UPLOAD_URL: `http://127.0.0.1:${gPort}/upload`,
  });
  // Two stand-in browsers: "opening" one writes the address it was given to a file.
  fs.writeFileSync(path.join(tmp, 'opened.js'), "require('fs').writeFileSync(process.argv[2], process.argv[3]);");
  fs.writeFileSync(path.join(tmp, 'browsers.json'), JSON.stringify([
    { id: 'chrome', name: 'Chrome', family: 'chromium', clients: ['chrome'], exe: process.execPath, args: [path.join(tmp, 'opened.js'), path.join(tmp, 'opened.txt')], page: 'chrome://extensions' },
    { id: 'firefox', name: 'Firefox', family: 'firefox', clients: ['firefox'], exe: process.execPath, args: [path.join(tmp, 'opened.js'), path.join(tmp, 'opened.txt')], page: 'about:debugging#/runtime/this-firefox' },
  ]));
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
  child.stdin.end();
  await new Promise((resolve) => child.on('close', resolve));
  const replies = new Map(out.trim().split('\n').map((line) => JSON.parse(line)).map((m) => [m.id, m]));
  assert.equal(replies.size, 7, 'one reply per request, none for the notification');
  assert.equal(replies.get(0).error.code, -32601, 'newer clients are told to fall back to initialize');
  assert.equal(replies.get(1).result.protocolVersion, '2025-06-18');
  assert.deepEqual(replies.get(2).result.tools.map((t) => t.name), ['list_meetings', 'get_transcript', 'search_transcripts']);
  assert.match(replies.get(3).result.content[0].text, /Launch planning: April\?.*id: 20260302-0900-abc-defg-hij-t001/);
  assert.match(replies.get(4).result.content[0].text, /Sam Rivera: Morning\. The launch moves to April 14th\./);
  assert.match(replies.get(5).result.content[0].text, /^# Launch planning: April\?/);
  assert.equal(replies.get(6).result.isError, true);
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
    ['POST', '/api/v2/setup/start', { agreed: true }], ['POST', '/api/setup/browsers/chrome/open', {}],
  ]) {
    const res = await call(method, route, body, ext);
    assert.equal(res.status, 403, `${method} ${route} must be closed to extensions`);
  }
  assert.equal((await call('GET', '/api/meetings/extonly00001')).status, 200, 'the meeting is still there');
});

// The engine setup and the browser list on the Setup page. A stand-in for
// engine\setup.cmd and for the browsers: nothing is installed or opened.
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
  // No engine came out of the stand-in, and the hub says so.
  assert.equal((await call('GET', '/api/v2/status')).json.engine.state, 'missing');

  fs.writeFileSync(path.join(path.dirname(script), 'fail.txt'), '');
  assert.equal((await call('POST', '/api/v2/setup/start', { agreed: true })).status, 200);
  run = await ended();
  assert.equal(run.exitCode, 1);
  assert.equal(run.error, 'no Python.');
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
  assert.equal(run.error, 'The setup was stopped.');
  fs.rmSync(path.join(path.dirname(script), 'wait.txt'));
});

test('the Setup page lists the browsers found and opens only their own extensions page', async () => {
  const data = (await call('GET', '/api/settings')).json;
  assert.deepEqual(data.browsers.map((b) => [b.id, b.family, b.page]), [['chrome', 'chromium', 'chrome://extensions'], ['firefox', 'firefox', 'about:debugging#/runtime/this-firefox']]);
  assert.equal(JSON.stringify(data.browsers).includes('opened.js'), false, 'no program path reaches the page');
  assert.equal(data.browsers[1].seen, null, 'no Firefox extension has checked in');
  await call('GET', '/api/health', undefined, { 'X-Nottee-Client': 'firefox/1.2.3' });
  assert.equal((await call('GET', '/api/settings')).json.browsers[1].seen.version, '1.2.3');
  assert.equal((await call('POST', '/api/setup/browsers/opera/open', {})).status, 404);
  assert.equal((await call('POST', '/api/setup/browsers/chrome/open', { page: 'https://example.com' })).status, 200);
  const out = path.join(tmp, 'opened.txt');
  for (let i = 0; i < 50 && !fs.existsSync(out); i += 1) await new Promise((r) => setTimeout(r, 100));
  assert.equal(fs.readFileSync(out, 'utf8'), 'chrome://extensions');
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
