'use strict';
// Connecting the MCP server to AI apps. Nothing is opened and no program's
// settings are touched: everything that reaches the computer is replaced.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const { spawn } = require('node:child_process');
const { createAiApps, bundle, throughCmd, LINKS, real } = require('../server/ai-apps');

const server = { command: 'C:\\Program Files\\nodejs\\node.exe', args: ['X:\\Program Files\\nottee & co\\mcp\\server.js'] };

// The texts in a ZIP file, by the sizes in each header.
function unzip(data) {
  const files = {};
  for (let at = 0; data.readUInt32LE(at) === 0x04034b50;) {
    const packed = data.readUInt32LE(at + 18);
    const name = data.readUInt16LE(at + 26);
    const from = at + 30 + name + data.readUInt16LE(at + 28);
    files[data.toString('utf8', at + 30, at + 30 + name)] = zlib.inflateRawSync(data.subarray(from, from + packed)).toString('utf8');
    at = from + packed;
  }
  return files;
}

function fake(extra = {}) {
  const calls = [];
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'nottee-ai-'));
  const on = {
    env: { PATH: 'relative;C:\\tools', APPDATA: 'C:\\r', LOCALAPPDATA: 'C:\\l' }, home: 'C:\\me',
    read: () => '', list: () => [], there: (file) => file.startsWith('C:\\tools\\') && file.endsWith('.cmd'),
    handler: async (scheme) => (scheme === 'lmstudio' ? '' : `C:\\${scheme}.exe`),
    open: async (...call) => { calls.push(call); }, run: async (...call) => { calls.push(call); return { ok: true, text: '' }; },
    ...extra,
  };
  return { calls, folder, apps: createAiApps({ server, version: '9.9.9', folder, on, platform: 'win32' }) };
}

test('the links carry the server as each app expects it', () => {
  const vscode = JSON.parse(decodeURIComponent(LINKS.vscode(server).replace('vscode:mcp/install?', '')));
  assert.deepEqual(vscode, { name: 'nottee', ...server });
  for (const id of ['cursor', 'lmstudio']) {
    const url = new URL(LINKS[id](server));
    assert.equal(url.searchParams.get('name'), 'nottee');
    assert.deepEqual(JSON.parse(Buffer.from(url.searchParams.get('config'), 'base64').toString('utf8')), server);
  }
});

test('the apps that are there are found, and those that have nottee', async () => {
  const { apps } = fake({ read: (file) => (file.endsWith('config.toml') ? '[mcp_servers.nottee]\ncommand = "x"\n' : file.endsWith('mcp.json') ? '{"servers":{}}' : '') });
  const list = Object.fromEntries((await apps.view()).apps.map((app) => [app.id, app]));
  assert.deepEqual(Object.values(list).filter((app) => !app.here).map((app) => app.id), ['lmstudio']);
  assert.deepEqual(Object.values(list).filter((app) => app.connected).map((app) => app.id), ['codex']);
});

test('nothing is started without a yes, for an unknown app or for one that is not there', async () => {
  const { apps, calls } = fake();
  await assert.rejects(apps.connect('vscode'), { status: 400 });
  await assert.rejects(apps.connect('vscode', 'yes'), { status: 400 });
  await assert.rejects(apps.connect('notepad', true), { status: 404 });
  await assert.rejects(apps.connect('lmstudio', true), { status: 409 });
  assert.deepEqual(calls, []);
});

test('the commands of Claude Code and Codex', async () => {
  const { apps, calls } = fake();
  await apps.connect('claude-code', true);
  await apps.connect('codex', true);
  const tail = ['nottee', '--', server.command, ...server.args];
  assert.deepEqual(calls, [
    ['C:\\tools\\claude.cmd', ['mcp', 'remove', '--scope', 'user', 'nottee']],
    ['C:\\tools\\claude.cmd', ['mcp', 'add', '--scope', 'user', ...tail]],
    ['C:\\tools\\codex.cmd', ['mcp', 'add', ...tail]],
  ]);
});

test('a command that fails gives its reason', async () => {
  const { apps } = fake({ run: async () => ({ ok: false, text: 'first\nno space left' }) });
  await assert.rejects(apps.connect('codex', true), /no space left/);
});

test('an argument cannot become a command of its own', () => {
  assert.throws(() => throughCmd('C:\\a.cmd', ['x" & calc & "']), { status: 400 });
  assert.throws(() => throughCmd('C:\\a.cmd', ['%PATH%']), { status: 400 });
});

test('a .cmd file gets its arguments unchanged', { skip: process.platform !== 'win32' }, async () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'nottee ai & '));
  fs.writeFileSync(path.join(folder, 'show.js'), 'console.log(JSON.stringify(process.argv.slice(2)))');
  // As npm writes them.
  fs.writeFileSync(path.join(folder, 'show.cmd'), `@ECHO off\r\n"${process.execPath}" "%~dp0\\show.js" %*\r\n`);
  const args = ['add', '--', ...server.args, 'C:\\a^b (1)\\!x!'];
  const result = await real.run(path.join(folder, 'show.cmd'), args);
  assert.deepEqual(JSON.parse(result.text), args);
});

test('Claude gets a bundle that starts nottee\'s own server', async () => {
  const { apps, calls, folder } = fake();
  await apps.connect('claude', true);
  assert.deepEqual(calls, [['C:\\claude.exe', [path.join(folder, 'nottee.mcpb')]]]);
  const files = unzip(fs.readFileSync(path.join(folder, 'nottee.mcpb')));
  const manifest = JSON.parse(files['manifest.json']);
  assert.equal(manifest.version, '9.9.9');
  assert.ok(files[manifest.server.entry_point]);

  // The program in it, started as Claude would, with the real server behind it.
  const mine = { command: process.execPath, args: [path.join(__dirname, '..', 'mcp', 'server.js')] };
  const program = path.join(folder, 'index.js');
  fs.writeFileSync(program, unzip(bundle(mine, '9.9.9'))['server/index.js']);
  const child = spawn(process.execPath, [program], {
    env: { ...process.env, NOTTEE_CONFIG: path.join(folder, 'nottee.config.json'), NOTTEE_DATA_DIR: path.join(folder, 'data') }, stdio: ['pipe', 'pipe', 'inherit'],
  });
  let out = '';
  child.stdout.on('data', (chunk) => { out += chunk; });
  child.stdin.end('{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18"}}\n{"jsonrpc":"2.0","id":2,"method":"tools/list"}\n');
  const code = await new Promise((resolve) => child.on('close', resolve));
  const answers = out.trim().split('\n').map((line) => JSON.parse(line));
  assert.equal(code, 0);
  assert.equal(answers[0].result.serverInfo.name, 'nottee');
  assert.equal(answers[1].result.tools.length, 5);
});
