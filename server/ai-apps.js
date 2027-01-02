'use strict';
// Connects nottee's MCP server to the AI apps on this computer, each in the way
// that app offers itself:
//   - Claude opens a bundle (.mcpb) and shows its own installation window;
//   - VS Code, Cursor and LM Studio open a link and show what would be added;
//   - Claude Code and Codex have a command for it, which asks nothing, so the
//     window of nottee asks before it is run.
// nottee never writes into the settings of another program. It reads them only
// to say whether nottee is in there already.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile, spawn } = require('node:child_process');
const { zip } = require('./zip');

const fail = (status, message) => Object.assign(new Error(message), { status });
const SYSTEM = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32');

// What the bundle for Claude starts. Claude runs it with its own Node.js; it
// starts nottee's server, which stays where nottee is, so an update of nottee
// needs no new bundle.
const starter = (server) => `'use strict';
const { spawn } = require('node:child_process');
const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;
const child = spawn(${JSON.stringify(server.command)}, ${JSON.stringify(server.args)}, { env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
process.stdin.pipe(child.stdin);
child.stdin.on('error', () => {});
child.stdout.pipe(process.stdout);
child.stderr.pipe(process.stderr);
child.on('error', (err) => { console.error('nottee could not be started: ' + err.message); process.exitCode = 1; process.stdin.destroy(); });
child.on('close', (code) => { process.exitCode = code || 0; process.stdin.destroy(); });
`;

function bundle(server, version) {
  const manifest = {
    manifest_version: '0.3',
    name: 'nottee',
    display_name: 'nottee',
    version,
    description: 'Lets Claude list, search and read your nottee meeting transcripts and draft minutes.',
    author: { name: 'Nikhil John', url: 'https://nottee.nikz.in/' },
    server: {
      type: 'node',
      entry_point: 'server/index.js',
      mcp_config: { command: 'node', args: ['${__dirname}/server/index.js'], env: {} },
    },
    tools_generated: true,   // Claude asks the server itself
    compatibility: { platforms: ['win32'] },
  };
  return zip([
    { name: 'manifest.json', text: JSON.stringify(manifest, null, 2) },
    { name: 'server/index.js', text: starter(server) },
  ]);
}

const base64 = (value) => encodeURIComponent(Buffer.from(JSON.stringify(value), 'utf8').toString('base64'));
const LINKS = {
  vscode: (server) => `vscode:mcp/install?${encodeURIComponent(JSON.stringify({ name: 'nottee', ...server }))}`,
  cursor: (server) => `cursor://anysphere.cursor-deeplink/mcp/install?name=nottee&config=${base64(server)}`,
  lmstudio: (server) => `lmstudio://add_mcp?name=nottee&config=${base64(server)}`,
};

// The arguments for a .cmd file (npm installs those). cmd.exe reads the line,
// so every argument is quoted, and what it would change inside quotes is refused.
function throughCmd(file, args) {
  for (const arg of [file, ...args]) {
    if (/["%\r\n]/.test(arg)) throw fail(400, 'The path of nottee holds a character that this app\'s command cannot take. Use "Another app" below.');
  }
  return ['/d', '/s', '/c', `"${[file, ...args].map((arg) => `"${arg}"`).join(' ')}"`];
}

// Everything that touches the computer, so that a test can replace it.
const real = {
  env: process.env,
  home: os.homedir(),
  read(file) { try { return fs.readFileSync(file, 'utf8'); } catch { return ''; } },
  list(dir) { try { return fs.readdirSync(dir); } catch { return []; } },
  // lstat: the names Windows keeps for packaged apps cannot be followed.
  there(file) { try { fs.lstatSync(file); return true; } catch { return false; } },
  // The program Windows starts for a kind of link, '' when there is none. An
  // entry can outlive its program.
  handler: (scheme) => new Promise((resolve) => {
    execFile(path.join(SYSTEM, 'reg.exe'), ['query', `HKCR\\${scheme}\\shell\\open\\command`, '/ve'], { windowsHide: true, timeout: 5000 }, (err, out) => {
      const found = err ? null : /REG_(?:EXPAND_)?SZ\s+(?:"([^"]+)"|(\S+))/.exec(out);
      const file = found ? found[1] || found[2] : '';
      resolve(file && real.there(file) ? file : '');
    });
  }),
  open: (file, args) => new Promise((resolve, reject) => {
    const child = spawn(file, args, { detached: true, stdio: 'ignore' });
    child.once('error', reject);
    child.once('spawn', () => { child.unref(); resolve(); });
  }),
  run: (file, args) => new Promise((resolve) => {
    const batch = /\.(cmd|bat)$/i.test(file);
    execFile(batch ? path.join(SYSTEM, 'cmd.exe') : file, batch ? throughCmd(file, args) : args,
      { windowsHide: true, timeout: 60000, windowsVerbatimArguments: batch, cwd: os.homedir() },
      (err, out, errors) => resolve({ ok: !err, text: `${out}\n${errors}`.trim() }));
  }),
};

// For tests: every app counts as found, and what would be started is written
// to this file instead.
function dry(file) {
  const note = async (program, args) => { fs.appendFileSync(file, `${JSON.stringify([program, args])}\n`); return { ok: true, text: '' }; };
  return { ...real, read: () => '', list: () => [], there: () => true, handler: async (scheme) => `${scheme}.exe`, open: note, run: note };
}

function createAiApps({ server, version, folder, on = process.env.NOTTEE_AI_DRY ? dry(process.env.NOTTEE_AI_DRY) : real, platform = process.platform }) {
  const roaming = on.env.APPDATA || path.join(on.home, 'AppData', 'Roaming');
  const local = on.env.LOCALAPPDATA || path.join(on.home, 'AppData', 'Local');

  const program = (name) => {
    const dirs = [...String(on.env.PATH || on.env.Path || '').split(';'), path.join(on.home, '.local', 'bin'), path.join(roaming, 'npm')];
    for (const dir of dirs) {
      // Only full paths: a relative one would depend on where nottee runs.
      if (!/^[a-z]:[\\/]|^\\\\/i.test(dir.trim())) continue;
      for (const ending of ['.exe', '.cmd']) {
        const file = path.win32.join(dir.trim(), name + ending);
        if (on.there(file)) return file;
      }
    }
    return '';
  };
  const inJson = (file, key) => {
    // VS Code allows comments in its file; then it is simply not known.
    try { return Boolean(JSON.parse(on.read(file))[key].nottee); } catch { return false; }
  };
  const claude = async () => {
    const alias = path.join(local, 'Microsoft', 'WindowsApps', 'claude-desktop.exe');
    return on.there(alias) ? alias : on.handler('claude');
  };
  const command = async (file, args) => {
    const result = await on.run(file, args);
    if (!result.ok) throw fail(502, `It did not work: ${result.text.split(/\r?\n/).filter(Boolean).pop() || 'no reason was given'}`);
  };
  const link = (id) => async () => {
    await on.open(path.join(SYSTEM, 'rundll32.exe'), ['url.dll,FileProtocolHandler', LINKS[id](server)]);
  };

  // `asks`: the app shows a question of its own before anything is added.
  const APPS = [
    { id: 'claude', name: 'Claude', asks: true, find: claude,
      has: () => inJson(path.join(roaming, 'Claude', 'claude_desktop_config.json'), 'mcpServers')
        || on.list(path.join(roaming, 'Claude', 'Claude Extensions')).some((name) => /^local\.(mcpb|dxt)\..*\.nottee$/.test(name)),
      add: async (file) => {
        fs.mkdirSync(folder, { recursive: true });
        const made = path.join(folder, 'nottee.mcpb');
        fs.writeFileSync(made, bundle(server, version));
        await on.open(file, [made]);
      } },
    { id: 'claude-code', name: 'Claude Code', asks: false, find: async () => program('claude'),
      has: () => inJson(path.join(on.env.CLAUDE_CONFIG_DIR || on.home, '.claude.json'), 'mcpServers'),
      add: async (file) => {
        // It refuses a name it has, and the path may be an old one.
        await on.run(file, ['mcp', 'remove', '--scope', 'user', 'nottee']);
        await command(file, ['mcp', 'add', '--scope', 'user', 'nottee', '--', server.command, ...server.args]);
      } },
    { id: 'codex', name: 'Codex', asks: false, find: async () => program('codex'),
      has: () => /^\s*\[mcp_servers\.("?)nottee\1\]/m.test(on.read(path.join(on.env.CODEX_HOME || path.join(on.home, '.codex'), 'config.toml'))),
      add: (file) => command(file, ['mcp', 'add', 'nottee', '--', server.command, ...server.args]) },
    { id: 'vscode', name: 'VS Code', asks: true, find: () => on.handler('vscode'),
      has: () => inJson(path.join(roaming, 'Code', 'User', 'mcp.json'), 'servers'), add: link('vscode') },
    { id: 'cursor', name: 'Cursor', asks: true, find: () => on.handler('cursor'),
      has: () => inJson(path.join(on.home, '.cursor', 'mcp.json'), 'mcpServers'), add: link('cursor') },
    { id: 'lmstudio', name: 'LM Studio', asks: true, find: () => on.handler('lmstudio'),
      has: () => inJson(path.join(on.home, '.lmstudio', 'mcp.json'), 'mcpServers'), add: link('lmstudio') },
  ];

  async function view() {
    const apps = await Promise.all(APPS.map(async (app) => {
      const here = platform === 'win32' && Boolean(await app.find());
      return { id: app.id, name: app.name, asks: app.asks, here, connected: here && app.has() };
    }));
    return { apps };
  }

  async function connect(id, agreed) {
    const app = APPS.find((one) => one.id === id);
    if (!app) throw fail(404, 'nottee does not know this app.');
    if (agreed !== true) throw fail(400, 'Confirm it on the Settings page first.');
    const file = platform === 'win32' ? await app.find() : '';
    if (!file) throw fail(409, `${app.name} was not found on this computer.`);
    try {
      await app.add(file);
    } catch (err) {
      throw err.status ? err : fail(502, `${app.name} could not be opened: ${err.message}`);
    }
    return view();
  }

  return { view, connect };
}

module.exports = { createAiApps, bundle, throughCmd, LINKS, real };
