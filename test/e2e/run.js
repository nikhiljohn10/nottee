#!/usr/bin/env node
'use strict';
// End-to-end test: real Chromium + the real extension + a real hub, against a
// stand-in Meet page (mock-meet.html) served at https://meet.google.com/...
//
//   npm i -D playwright && npx playwright install chromium
//   node test/e2e/run.js
//
// Set CHROME_PATH to use a specific Chromium / Chrome for Testing binary.
// NOTTEE_SHOTS=<folder> saves pictures of the popup and of Settings there;
// NOTTEE_KEEP_TMP=1 keeps the temporary hub folder afterwards.
// (Regular Google Chrome no longer accepts --load-extension; use Chromium.)

const { chromium } = require('playwright');
const { spawn, spawnSync } = require('node:child_process');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..', '..');
const EXT = path.join(ROOT, 'extension', 'chromium');
const PORT = 4398;
const HUB = `http://127.0.0.1:${PORT}`;
const SHOTS = process.env.NOTTEE_SHOTS || '';

// The connector is registered for the test browser only (Chromium and
// Chrome for Testing), never for the owner's Chrome, and what was there is
// put back at the end. An entry that leads nowhere stands for a PC without
// nottee: the test browser would otherwise find one that is installed.
const CONNECTOR_KEYS = ['HKCU\\Software\\Chromium', 'HKCU\\Software\\Google\\Chrome for Testing'].map((k) => `${k}\\NativeMessagingHosts\\in.nikz.nottee`);
const reg = (...args) => spawnSync('reg.exe', args, { encoding: 'utf8', windowsHide: true });
const setConnector = (file) => { for (const key of CONNECTOR_KEYS) reg('add', key, '/ve', '/d', path.join(ROOT, 'connector', file), '/f'); };
function hideConnector() {
  const before = CONNECTOR_KEYS.map((key) => (/REG_SZ\s+(.*?)\r?\n/.exec(reg('query', key, '/ve').stdout || '') || [])[1] || '');
  const undo = () => CONNECTOR_KEYS.forEach((key, i) => { if (before[i]) reg('add', key, '/ve', '/d', before[i], '/f'); else reg('delete', key, '/f'); });
  setConnector('not-there.json');
  return undo;
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(label, check, timeout = 20000) {
  const started = Date.now();
  let last;
  while (Date.now() - started < timeout) {
    try {
      last = await check();
      if (last) return last;
    } catch (err) {
      last = err;
    }
    await sleep(250);
  }
  throw new Error(`Timed out waiting for: ${label} (last: ${last instanceof Error ? last.message : JSON.stringify(last)})`);
}

// The hub answers only to who holds its key. A test hub keeps the key next
// to its settings file.
let keyFile = '';
const hubKey = () => { try { return fs.readFileSync(keyFile, 'utf8').trim(); } catch { return ''; } };

async function hubJson(pathname) {
  const res = await fetch(`${HUB}${pathname}`, { headers: { 'X-Nottee-Key': hubKey() } });
  if (!res.ok) throw new Error(`hub ${res.status}`);
  return res.json();
}

function startHub(tmp) {
  const child = spawn(process.execPath, [path.join(ROOT, 'server', 'index.js')], {
    env: { ...process.env, NOTTEE_PORT: String(PORT), NOTTEE_DATA_DIR: path.join(tmp, 'data'), NOTTEE_CONFIG: path.join(tmp, 'config.json'), NOTTEE_ENGINE_PYTHON: path.join(tmp, 'no-engine', 'python.exe'), NOTTEE_ENGINE_PORT: '4393' },
    stdio: 'ignore',
  });
  return child;
}

(async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nottee-e2e-'));
  keyFile = path.join(tmp, 'hub.key');
  let hub = startHub(tmp);
  let context;
  let undoConnector = () => {};
  const step = (text) => console.log(`  ok  ${text}`);
  try {
    await until('hub to start', () => hubJson('/api/health'));

    if (process.platform === 'win32') undoConnector = hideConnector();
    context = await chromium.launchPersistentContext(path.join(tmp, 'profile'), {
      executablePath: process.env.CHROME_PATH || undefined,
      headless: false,
      // The browser starts the connector with its own environment.
      env: { ...process.env, NOTTEE_PORT: String(PORT), NOTTEE_CONFIG: path.join(tmp, 'config.json'), NOTTEE_CONNECTOR_QUIET: '1' },
      args: ['--headless=new', `--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`, '--no-proxy-server'],
    });
    await context.route('https://meet.google.com/**', (route) => route.fulfill({
      contentType: 'text/html',
      body: fs.readFileSync(path.join(__dirname, 'mock-meet.html'), 'utf8'),
    }));
    const worker = context.serviceWorkers()[0] || await context.waitForEvent('serviceworker');
    const extensionId = new URL(worker.url()).host;
    await worker.evaluate((hubUrl) => chrome.storage.local.set({ settings: { hubUrl, capture: true, autoCaptions: true } }), HUB);
    step(`extension loaded (${extensionId})`);

    /* --- 0. pairing: through the popup, as the owner does it --- */
    const pairing = await context.newPage();
    await pairing.setViewportSize({ width: 372, height: 560 });
    await pairing.goto(`chrome-extension://${extensionId}/popup.html`);
    await until('popup says that this browser is not paired', async () => /not connected to it yet/.test(await pairing.locator('#hub').textContent()));
    assert.equal(await pairing.locator('#pairing').isVisible(), true);
    if (SHOTS) await pairing.screenshot({ path: path.join(SHOTS, 'popup-not-paired.png') });
    // No connector registered: the popup says so and offers the code.
    await until('popup offers the code without the connector', async () => /found no installed nottee/.test(await pairing.locator('#connect-text').textContent()) && pairing.locator('#pair-code').isVisible());
    await pairing.fill('#pair-code', '0'.repeat(32));
    await pairing.click('#pair');
    await until('a wrong code is refused', async () => /did not accept that code/.test(await pairing.locator('#pair-result').textContent()));
    const { code } = await (await fetch(`${HUB}/api/pair/code`, { method: 'POST', headers: { 'X-Nottee-Key': hubKey(), 'Content-Type': 'application/json' }, body: '{}' })).json();
    await pairing.fill('#pair-code', code);
    await pairing.click('#pair');
    await until('popup says that it is paired', async () => /^Connected to nottee\./.test(await pairing.locator('#hub').textContent()));
    assert.equal(await pairing.locator('#pairing').isVisible(), false);
    assert.equal((await hubJson('/api/health')).pairedExtensions, 1);
    if (SHOTS) await pairing.screenshot({ path: path.join(SHOTS, 'popup-paired.png') });
    step('without the connector, the browser was paired by pasting the code into the popup');

    /* --- 0b. the usual way: one click in nottee's window --- */
    if (process.platform === 'win32') {
      const [{ id: extId }] = (await hubJson('/api/settings')).paired;
      await fetch(`${HUB}/api/pair/${extId}`, { method: 'DELETE', headers: { 'X-Nottee-Key': hubKey() } });
      await worker.evaluate(() => chrome.storage.local.remove(['pair', 'connect', 'hub']));
      setConnector('chromium.json');
      const windowPage = await context.newPage();
      await windowPage.setViewportSize({ width: 1100, height: 760 });
      const way = await (await fetch(`${HUB}/api/enter-code`, { method: 'POST', headers: { 'X-Nottee-Key': hubKey(), 'Content-Type': 'application/json' }, body: '{}' })).json();
      await windowPage.goto(way.url);
      const asks = async () => { await windowPage.waitForSelector('dialog.connect', { timeout: 20000 }); await sleep(900); };

      await pairing.reload();
      await until('the popup offers Connect', () => pairing.locator('#connect').isEnabled());
      await pairing.click('#connect');
      await asks();
      assert.equal(await windowPage.locator('#connect-h').textContent(), 'Connect Chrome to nottee?');
      await until('popup points at the window', async () => /press Connect in the nottee window/.test(await pairing.locator('#connect-text').textContent()));
      if (SHOTS) { await windowPage.screenshot({ path: path.join(SHOTS, 'connect-question.png') }); await pairing.screenshot({ path: path.join(SHOTS, 'popup-waiting.png') }); }
      assert.equal(await worker.evaluate(async () => Boolean((await chrome.storage.local.get('pair')).pair)), false, 'nothing is given before the yes');
      await windowPage.click('dialog.connect button:has-text("Not now")');
      await until('popup says that nothing was shared', async () => /You chose "Not now"/.test(await pairing.locator('#connect-text').textContent()));
      assert.equal((await hubJson('/api/health')).pairedExtensions, 0);
      // After "Not now" the extension does not ask again by itself.
      await worker.evaluate('housekeeping()');
      await sleep(1500);
      assert.equal(await windowPage.locator('dialog.connect').count(), 0);
      step('"Not now" in the window connects nothing, and the question does not come back by itself');

      // As right after the extension was added: it asks without any click.
      await worker.evaluate(() => chrome.storage.local.remove('connect'));
      await worker.evaluate('housekeeping()');
      await asks();
      await windowPage.click('dialog.connect button.primary');
      await until('popup says that it is connected', async () => /^Connected to nottee\./.test(await pairing.locator('#hub').textContent()));
      assert.equal((await hubJson('/api/health')).pairedExtensions, 1);
      if (SHOTS) await pairing.screenshot({ path: path.join(SHOTS, 'popup-connected.png') });
      await windowPage.close();
      await context.clearCookies();   // a later step checks a browser that was not let in
      step('a new extension asked by itself, and one click in the window connected it');
    }
    await pairing.close();

    /* --- 1. lobby: nothing is captured before you are in the call --- */
    const page = await context.newPage();
    await page.goto('https://meet.google.com/abc-defg-hij');
    await sleep(2500);
    assert.equal((await hubJson('/api/meetings')).meetings.length, 0, 'no meeting while in the lobby');
    step('lobby is ignored');

    /* --- 2. join: captions get switched on, meeting appears live --- */
    await page.evaluate(() => window.mock.join());
    await until('captions switched on by the extension', () => page.evaluate(() => document.getElementById('cc').getAttribute('aria-pressed') === 'true'));
    await sleep(2500);
    assert.equal(await page.evaluate(() => window.captionToggles), 1, 'captions toggled exactly once');
    step('captions switched on once, not toggled back off');

    const say = (speaker, text) => page.evaluate(([s, t]) => { window.mock.turn(s, t); }, [speaker, text]);
    const update = (text) => page.evaluate((t) => { window.mock.update(t); }, text);

    await say('Alice Chen', 'Hello');
    await sleep(300);
    await update('Hello everyone');
    await sleep(300);
    await update('Hello everyone, can you hear me?');
    await sleep(500);
    await say('You', 'Yes loud');
    await sleep(300);
    await update('Yes, loud and clear.');
    await sleep(500);
    await say('Alice Chen', 'Great. Lets talk about the Q3 budjet');
    await sleep(300);
    await update('Great. Let’s talk about the Q3 budget.');

    const live = await until('live meeting with 3 lines on the hub', async () => {
      const { meetings } = await hubJson('/api/meetings');
      if (meetings[0] && meetings[0].entryCount === 3) return meetings[0];
      const local = await worker.evaluate(() => chrome.storage.local.get(null));
      throw new Error(`hub has ${JSON.stringify(meetings.map((m) => [m.status, m.entryCount]))}, extension has ${JSON.stringify(local.index)} hub=${JSON.stringify(local.hub)}`);
    });
    assert.equal(live.status, 'live');
    assert.equal(live.title, 'Weekly product sync');
    assert.equal(live.code, 'abc-defg-hij');
    step('live meeting reached the hub with title and code');

    /* --- 3. reload mid-meeting: same transcript continues --- */
    await page.reload();
    await page.evaluate(() => window.mock.join());
    await until('captions on after reload', () => page.evaluate(() => document.getElementById('cc').getAttribute('aria-pressed') === 'true'));
    await say('Bob Martin', 'Sorry, my tab crashed. I am back.');
    // More turns than the page keeps on screen, to prove scrolled-away lines survive.
    for (let i = 1; i <= 4; i += 1) {
      await sleep(250);
      await say(i % 2 ? 'Alice Chen' : 'Bob Martin', `Point number ${i} about the roadmap.`);
    }
    await until('8 lines in one meeting', async () => {
      const { meetings } = await hubJson('/api/meetings');
      return meetings.length === 1 && meetings[0].entryCount === 8;
    });
    step('reload resumed the same meeting, scrolled-away lines kept');

    /* --- 4. leave: meeting is closed and written to disk --- */
    await page.evaluate(() => window.mock.leave());
    const ended = await until('meeting ended on the hub', async () => {
      const { meetings } = await hubJson('/api/meetings');
      return meetings[0].status === 'ended' && meetings[0];
    });
    const { meeting } = await hubJson(`/api/meetings/${ended.id}`);
    assert.deepEqual(meeting.entries.map((e) => [e.speaker, e.text]).slice(0, 4), [
      ['Alice Chen', 'Hello everyone, can you hear me?'],
      ['You', 'Yes, loud and clear.'],
      ['Alice Chen', 'Great. Let’s talk about the Q3 budget.'],
      ['Bob Martin', 'Sorry, my tab crashed. I am back.'],
    ]);
    assert.deepEqual(meeting.entries.map((e) => e.seq), [0, 1, 2, 3, 4, 5, 6, 7]);
    const md = fs.readFileSync(path.join(tmp, 'data', 'transcripts', ended.mdFile), 'utf8');
    assert.match(md, /^# Weekly product sync/);
    assert.match(md, /\*\*Sam Rivera\*\* \(\d\d:\d\d:\d\d\)\s+Yes, loud and clear\./, '"You" is replaced by the join-screen name');
    assert.doesNotMatch(md, /budjet/, 'Meet\'s own correction replaced the first guess');
    step(`ended meeting saved as "${ended.mdFile}"`);

    /* --- 5. web GUI and popup --- */
    const gui = await context.newPage();
    await gui.setViewportSize({ width: 1280, height: 900 });
    // A browser is let in through an address that works once, as nottee
    // itself opens it. Without that the page says so and shows nothing.
    await gui.goto(`${HUB}/#/m/${ended.id}`);
    await gui.waitForSelector('text=Open this page through nottee');
    const way = await (await fetch(`${HUB}/api/enter-code`, { method: 'POST', headers: { 'X-Nottee-Key': hubKey(), 'Content-Type': 'application/json' }, body: '{}' })).json();
    await gui.goto(way.url);
    await gui.goto(`${HUB}/#/m/${ended.id}`);
    await gui.reload();
    await gui.waitForSelector('.script .line');
    assert.equal(await gui.locator('.script .line').count(), 8);
    assert.equal(await gui.locator('h1.title').textContent(), 'Weekly product sync');
    if (SHOTS) await gui.screenshot({ path: path.join(SHOTS, 'gui-reader.png') });
    // The text panel: the first text there is, and a reason for one that is missing.
    assert.equal(await gui.locator('.meet-tabs [aria-selected="true"]').textContent(), 'Captions');
    await gui.click('#text-tab-final');
    assert.match(await gui.locator('.no-text').textContent(), /not recorded|not transcribed/);
    await gui.click('#text-tab-captions');
    // Its width: with the arrow keys, kept over a reload, set back with Home.
    const textWidth = async () => Math.round((await gui.locator('#meet-text').boundingBox()).width);
    const before = await textWidth();
    await gui.press('.meet-bar.text', 'Shift+ArrowLeft');
    await gui.waitForFunction((was) => document.getElementById('meet-text').offsetWidth === was + 64, before);
    await gui.waitForFunction(async () => (await (await fetch('/api/settings')).json()).settings.appearance.layout.textWidth > 0);
    await gui.reload();
    await gui.waitForSelector('.script .line');
    assert.equal(await textWidth(), before + 64);
    await gui.press('.meet-bar.text', 'Home');
    await gui.waitForFunction((was) => document.getElementById('meet-text').offsetWidth === was, before);
    await gui.fill('#search', 'budget');
    await gui.waitForSelector('.item-hit mark');
    if (SHOTS) await gui.screenshot({ path: path.join(SHOTS, 'gui-search.png') });
    step('web GUI shows the transcript and finds "budget"');

    // Settings lists the connected browser and gives out a code for another.
    // The address of the old Setup page leads there.
    await gui.goto(`${HUB}/#/setup`);
    await gui.waitForURL(/#\/settings$/);
    // What is typed in one tab stays while another is used and redrawn.
    await gui.fill('#myName', 'Typed, not saved');
    await gui.waitForSelector('#tab-recording .tab-mark.unsaved');
    await gui.press('#tab-recording', 'ArrowRight');
    assert.equal(await gui.evaluate(() => window.location.hash), '#/settings/connections');
    assert.equal(await gui.locator('[role=tabpanel]:visible').count(), 1, 'one tab is shown');
    await gui.waitForSelector('text=Disconnect');
    await gui.click('summary:has-text("Use a pairing code instead")');
    await gui.click('button:has-text("Show a code")');
    await gui.waitForSelector('#pair-code');
    assert.match(await gui.locator('#pair-code').textContent(), /^[0-9a-f]{32}$/);
    if (SHOTS) { await gui.locator('#pair-code').scrollIntoViewIfNeeded(); await gui.screenshot({ path: path.join(SHOTS, 'gui-setup-pairing.png') }); }
    assert.equal(await gui.inputValue('#myName'), 'Typed, not saved');
    // In a narrow window the logo, the menu and the recording box stay.
    const size = gui.viewportSize();
    for (const width of [824, 420]) {
      await gui.setViewportSize({ width, height: 640 });
      for (const part of ['.wordmark', '[data-nav="settings"]', '#recbar', '#main']) assert.ok(await gui.locator(part).isVisible(), `${part} at ${width}`);
      assert.equal(await gui.locator('#list').isVisible(), width === 824);
      assert.equal(await gui.locator('.nav-home').isVisible(), width === 420);
    }
    await gui.setViewportSize(size);
    step('Settings: tabs by keyboard, the connected browser, a code for another, and what was typed is kept');

    const popup = await context.newPage();
    await popup.setViewportSize({ width: 372, height: 560 });
    await popup.goto(`chrome-extension://${extensionId}/popup.html`);
    await until('popup shows the hub as connected', async () => (await popup.locator('#hub').textContent()).startsWith('Connected'));
    await popup.waitForSelector('#recent .m-title');
    if (SHOTS) await popup.screenshot({ path: path.join(SHOTS, 'popup.png') });
    step('popup reports the hub as connected');

    /* --- 6. hub not running: the meeting waits in the browser, then syncs --- */
    hub.kill();
    await sleep(800);
    const page2 = await context.newPage();
    await page2.goto('https://meet.google.com/xyz-uvwx-rst');
    await page2.evaluate(() => window.mock.join());
    await until('captions on in second meeting', () => page2.evaluate(() => document.getElementById('cc').getAttribute('aria-pressed') === 'true'));
    await page2.evaluate(() => { window.mock.turn('Dana Okafor', 'This one happens while the hub is switched off.'); });
    await sleep(4500);
    await page2.evaluate(() => window.mock.leave());
    await until('second meeting held in the browser', async () => {
      const { index } = await worker.evaluate(() => chrome.storage.local.get('index'));
      const item = index.find((m) => m.code === 'xyz-uvwx-rst');
      return item && item.status === 'ended' && item.dirty && item.entryCount === 1;
    });
    await popup.reload();
    await until('popup says the hub is not running', async () => (await popup.locator('#hub').textContent()).includes('not running'));
    if (SHOTS) await popup.screenshot({ path: path.join(SHOTS, 'popup-offline.png') });
    hub = startHub(tmp);
    await until('hub to restart', () => hubJson('/api/health'));
    await popup.reload(); // opening the popup re-checks the hub and pushes what is waiting
    await until('second meeting delivered after the hub came back', async () => {
      const { meetings } = await hubJson('/api/meetings');
      const found = meetings.find((m) => m.code === 'xyz-uvwx-rst');
      return found && found.status === 'ended' && found.entryCount === 1;
    });
    step('meeting captured while the hub was down arrived once it was back');

    /* --- 7. capture switched off --- */
    await worker.evaluate((hubUrl) => chrome.storage.local.set({ settings: { hubUrl, capture: false, autoCaptions: true } }), HUB);
    const page3 = await context.newPage();
    await page3.goto('https://meet.google.com/off-offf-off');
    await page3.evaluate(() => window.mock.join());
    await sleep(3500);
    assert.equal(await page3.evaluate(() => window.captionToggles || 0), 0, 'captions untouched when capture is off');
    assert.equal((await hubJson('/api/meetings')).meetings.length, 2, 'no meeting created when capture is off');
    step('nothing is captured when capture is switched off');

    /* --- 8. captions button not found: the shortcut is never pressed blind --- */
    await worker.evaluate((hubUrl) => chrome.storage.local.set({ settings: { hubUrl, capture: true, autoCaptions: true } }), HUB);
    const page4 = await context.newPage();
    await page4.goto('https://meet.google.com/nob-uttn-nob');
    await page4.evaluate(() => window.mock.join({ button: false }));
    await until('the meeting without a captions button to reach the hub', async () => (await hubJson('/api/meetings')).meetings.some((m) => m.code === 'nob-uttn-nob'));
    await sleep(7000);
    assert.equal(await page4.evaluate(() => window.captionKeys || 0), 0, 'the captions shortcut is not pressed when the state cannot be read');
    step('captions are left alone when their state cannot be read');

    /* --- 9. the hub address must be on this computer --- */
    const refused = await popup.evaluate(() => chrome.runtime.sendMessage({ type: 'nottee:set-settings', settings: { hubUrl: 'https://example.com' } }));
    assert.match(String(refused.error), /must be on this computer/);
    const kept = await popup.evaluate(() => chrome.runtime.sendMessage({ type: 'nottee:status' }));
    assert.equal(kept.settings.hubUrl, 'http://127.0.0.1:4398', 'a refused address changes nothing');
    const local = await popup.evaluate(() => chrome.runtime.sendMessage({ type: 'nottee:set-settings', settings: { hubUrl: 'http://localhost:4398/some/path/' } }));
    assert.equal(local.settings.hubUrl, 'http://localhost:4398');
    await worker.evaluate(() => chrome.storage.local.set({ settings: { hubUrl: 'http://192.168.1.20:4317', capture: true, autoCaptions: true } }));
    const stored = await popup.evaluate(() => chrome.runtime.sendMessage({ type: 'nottee:status' }));
    assert.equal(stored.settings.hubUrl, 'http://127.0.0.1:4317', 'an address on another machine stored earlier is not used');
    step('the hub address is refused unless it is on this computer');

    console.log('\nAll end-to-end checks passed.');
  } finally {
    undoConnector();
    if (context) await context.close().catch(() => {});
    hub.kill();
    if (!process.env.NOTTEE_KEEP_TMP) fs.rmSync(tmp, { recursive: true, force: true });
  }
})().catch((err) => {
  console.error(`\nFAILED: ${err.stack || err}`);
  process.exit(1);
});
