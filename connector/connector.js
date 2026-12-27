'use strict';
// The connector between nottee's browser extension and the hub, for the one
// click that connects them. The browser starts it (native messaging) for the
// extensions named in chromium.json and firefox.json and for nobody else, and
// talks to it over its standard input and output: a 4-byte length, then JSON.
//
//   extension -> { type: 'connect', id, name, open }
//   connector -> { type: 'starting' | 'waiting' }                  (repeated)
//             -> { type: 'connected', key, url } | { type: 'refused' }
//             -> { type: 'unanswered' } | { type: 'error', code }
//
// It carries no captions. It asks the hub for the owner's yes, brings nottee's
// window to the front, and hands the extension its key after the yes. It gives
// the hub's key to nothing that has not proved it is this user's hub.
// Standard output is the browser's: log nothing there.

const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const config = require('../server/config.js');

const ROOT = path.resolve(__dirname, '..');
const MAX_MESSAGE = 65536;
const START_WAIT_MS = 45000;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Who may call: the same lists the browser goes by.
function allowedCallers() {
  const read = (file) => JSON.parse(fs.readFileSync(path.join(__dirname, file), 'utf8'));
  return [...read('chromium.json').allowed_origins, ...read('firefox.json').allowed_extensions];
}

function send(message) {
  const body = Buffer.from(JSON.stringify(message), 'utf8');
  const head = Buffer.alloc(4);
  head.writeUInt32LE(body.length, 0);
  return new Promise((resolve) => process.stdout.write(Buffer.concat([head, body]), () => resolve()));
}

// Calls onMessage for every whole message in the stream; onBad for one that
// is not one of ours.
function reader(onMessage, onBad) {
  let buffer = Buffer.alloc(0);
  return (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    while (buffer.length >= 4) {
      const size = buffer.readUInt32LE(0);
      if (size > MAX_MESSAGE) { onBad(); return; }
      if (buffer.length < 4 + size) return;
      let message;
      try { message = JSON.parse(buffer.subarray(4, 4 + size).toString('utf8')); } catch { onBad(); return; }
      buffer = buffer.subarray(4 + size);
      onMessage(message);
    }
  };
}

function start(program, args) {
  const child = spawn(program, args, { detached: true, stdio: 'ignore', windowsHide: false });
  child.on('error', () => {});
  child.unref();
}

// nottee's window: starts the app, or brings the running one to the front.
// Through Explorer, so that the app does not belong to the browser: Firefox
// ends everything a connector started when the connector ends.
function showApp() {
  if (process.env.NOTTEE_CONNECTOR_QUIET) return false;   // tests open nothing
  const app = path.join(ROOT, 'app', 'nottee.exe');
  if (process.platform !== 'win32' || !fs.existsSync(app)) return false;
  start(path.join(process.env.SystemRoot || 'C:\\Windows', 'explorer.exe'), [app]);
  return true;
}

async function connect(message, cancelled) {
  const { port } = config.load();
  const url = `http://127.0.0.1:${port}`;
  const readKey = () => { try { return fs.readFileSync(config.keyFilePath(port), 'utf8').trim(); } catch { return ''; } };
  // 'ours', 'other' (another program has the port) or 'none'.
  const who = async () => {
    const key = readKey();
    try { return key && await config.hubHoldsKey(url, key) ? 'ours' : 'other'; } catch { return 'none'; }
  };
  const call = async (method, route, body) => {
    const res = await fetch(`${url}${route}`, {
      method,
      headers: { 'X-Nottee-Key': readKey(), 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) throw new Error(`The hub answered ${res.status}`);
    return res.json();
  };

  let hub = await who();
  let shown = false;
  if (hub === 'none') {
    // A browser that starts must not start nottee: only the owner's click does.
    if (message.open !== true) return { type: 'error', code: 'not-running' };
    shown = showApp();
    if (!shown) return { type: 'error', code: 'not-running' };
    const until = Date.now() + START_WAIT_MS;
    while (hub !== 'ours' && Date.now() < until && !cancelled()) {
      await send({ type: 'starting' });
      await sleep(1000);
      hub = await who();
    }
    if (hub === 'none') return { type: 'error', code: 'not-running' };
  }
  if (hub !== 'ours') return { type: 'error', code: 'not-yours' };
  if (cancelled()) return null;

  const { ticket, windows } = await call('POST', '/api/pair/requests', { id: String(message.id || ''), name: String(message.name || '') });
  const route = `/api/pair/requests/${ticket}`;
  if (!shown && !showApp() && !windows && !process.env.NOTTEE_CONNECTOR_QUIET) {
    // nottee without its app and with no page open: open the page.
    const { url: page } = await call('POST', '/api/enter-code', {});
    if (/^http:\/\/127\.0\.0\.1:\d{1,5}\/enter\?code=[0-9a-f]+$/.test(page)) start(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'rundll32.exe'), ['url.dll,FileProtocolHandler', page]);
  }
  for (let turn = 0; ; turn += 1) {
    if (cancelled()) { await call('DELETE', route).catch(() => {}); return null; }
    // Said again and again: a background script that hears nothing is put
    // to sleep by the browser.
    if (turn % 20 === 0) await send({ type: 'waiting' });
    const answer = await call('POST', `${route}/collect`, {});
    if (answer.state === 'allowed') return { type: 'connected', key: answer.key, url };
    if (answer.state === 'refused') return { type: 'refused' };
    if (answer.state === 'gone') return { type: 'unanswered' };
    await sleep(500);
  }
}

function main() {
  let gone = false;
  let busy = false;
  const leave = () => { gone = true; if (!busy) process.exit(0); };
  process.stdout.on('error', leave);
  process.stdin.on('end', leave);
  process.stdin.on('error', leave);
  const callers = allowedCallers();
  if (!process.argv.slice(2).some((arg) => callers.includes(arg))) process.exit(1);
  process.stdin.on('data', reader(async (message) => {
    if (busy || !message || message.type !== 'connect') return;
    busy = true;
    let answer;
    try {
      answer = await connect(message, () => gone);
    } catch {
      answer = { type: 'error', code: 'failed' };
    }
    if (answer && !gone) await send(answer);
    process.exit(0);
  }, () => process.exit(1)));
}

if (require.main === module) main();
module.exports = { reader, allowedCallers };
