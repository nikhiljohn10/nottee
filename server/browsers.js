'use strict';
// Which browsers are installed on this PC, and how to open each one's
// extensions page.
//
// nottee cannot install its extension by itself. Chrome and Edge install
// without the owner's clicks only extensions that are published in their
// stores (and then through a registry key that needs administrator rights),
// Chrome ignores --load-extension since version 137, and Firefox refuses an
// extension Mozilla has not signed. So this module only finds the browsers
// and opens the page where the owner chooses "Load unpacked".

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync, spawn } = require('node:child_process');

const APP_PATHS = 'SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths';
// `clients` are the names the extension reports itself under (X-Nottee-Client).
const KNOWN = [
  { id: 'chrome', name: 'Google Chrome', family: 'chromium', clients: ['chrome'], exe: 'chrome.exe', page: 'chrome://extensions',
    dirs: [['ProgramFiles', 'Google\\Chrome\\Application'], ['ProgramFiles(x86)', 'Google\\Chrome\\Application'], ['LOCALAPPDATA', 'Google\\Chrome\\Application']] },
  { id: 'edge', name: 'Microsoft Edge', family: 'chromium', clients: ['edge'], exe: 'msedge.exe', page: 'edge://extensions',
    dirs: [['ProgramFiles(x86)', 'Microsoft\\Edge\\Application'], ['ProgramFiles', 'Microsoft\\Edge\\Application']] },
  { id: 'brave', name: 'Brave', family: 'chromium', clients: ['brave'], exe: 'brave.exe', page: 'brave://extensions',
    dirs: [['ProgramFiles', 'BraveSoftware\\Brave-Browser\\Application'], ['ProgramFiles(x86)', 'BraveSoftware\\Brave-Browser\\Application'], ['LOCALAPPDATA', 'BraveSoftware\\Brave-Browser\\Application']] },
  { id: 'vivaldi', name: 'Vivaldi', family: 'chromium', clients: [], exe: 'vivaldi.exe', page: 'vivaldi://extensions',
    dirs: [['LOCALAPPDATA', 'Vivaldi\\Application'], ['ProgramFiles', 'Vivaldi\\Application']] },
  { id: 'firefox', name: 'Firefox', family: 'firefox', clients: ['firefox'], exe: 'firefox.exe', page: 'about:debugging#/runtime/this-firefox',
    dirs: [['ProgramFiles', 'Mozilla Firefox'], ['ProgramFiles(x86)', 'Mozilla Firefox']] },
];
const CACHE_MS = 5 * 60000;
let cache = { at: 0, list: [] };

// The "App Paths" entry Windows keeps for a program, for installs in an
// unusual folder. Read with reg.exe: the hub has no dependencies.
function appPath(exe) {
  for (const hive of ['HKCU', 'HKLM']) {
    try {
      const out = execFileSync('reg.exe', ['query', `${hive}\\${APP_PATHS}\\${exe}`, '/ve'], { encoding: 'utf8', timeout: 3000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
      const match = out.match(/REG_SZ\s+(.+)/);
      const file = match ? match[1].trim().replace(/^"|"$/g, '') : '';
      if (file && path.isAbsolute(file) && fs.existsSync(file)) return file;
    } catch { /* no such key */ }
  }
  return '';
}

function find(browser) {
  for (const [variable, sub] of browser.dirs) {
    const base = process.env[variable];
    if (!base) continue;
    const file = path.join(base, sub, browser.exe);
    if (fs.existsSync(file)) return file;
  }
  return process.platform === 'win32' ? appPath(browser.exe) : '';
}

// Tests give a JSON file instead: [{ id, name, family, clients, exe, args, page }].
function fake() {
  try {
    const list = JSON.parse(fs.readFileSync(process.env.NOTTEE_FAKE_BROWSERS, 'utf8'));
    return (Array.isArray(list) ? list : []).filter((b) => b && typeof b.id === 'string' && typeof b.exe === 'string')
      .map((b) => ({ id: b.id, name: String(b.name || b.id), family: b.family === 'firefox' ? 'firefox' : 'chromium', clients: Array.isArray(b.clients) ? b.clients.map(String) : [], file: b.exe, args: Array.isArray(b.args) ? b.args.map(String) : [], page: String(b.page || 'about:blank') }));
  } catch { return []; }
}

function detect() {
  if (process.env.NOTTEE_FAKE_BROWSERS) return fake();
  if (Date.now() - cache.at < CACHE_MS) return cache.list;
  const list = [];
  for (const browser of KNOWN) {
    const file = find(browser);
    if (file) list.push({ id: browser.id, name: browser.name, family: browser.family, clients: browser.clients, file, args: [], page: browser.page });
  }
  cache = { at: Date.now(), list };
  return list;
}

// What the GUI may see: no file paths of programs.
function publicList(clients = {}) {
  return detect().map((b) => {
    const seen = b.clients.map((name) => clients[name]).find(Boolean) || null;
    return { id: b.id, name: b.name, family: b.family, page: b.page, tellsApart: b.clients.length > 0, seen };
  });
}

// Open the browser at its extensions page. Only a browser from detect() and
// only its own fixed page: nothing from the request reaches the command line.
function openExtensionsPage(id) {
  const browser = detect().find((b) => b.id === id);
  if (!browser) throw Object.assign(new Error('That browser was not found on this computer.'), { status: 404 });
  const child = spawn(browser.file, [...browser.args, browser.page], { detached: true, stdio: 'ignore', windowsHide: false });
  child.on('error', () => {});
  child.unref();
  return { ok: true, name: browser.name, page: browser.page };
}

module.exports = { detect, publicList, openExtensionsPage };
