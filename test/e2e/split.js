'use strict';
// Splitting a recording in a real browser: the panel, the places it offers,
// the split itself with the real engine process (stand-in models, no GPU, no
// audio device), playing a part, and putting the recording back together.
// Needs engine\.venv. Run like menus.js (see run.js for CHROME_PATH).
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { chromium } = require('playwright');

const ROOT = path.resolve(__dirname, '../..');
const PYTHON = process.env.NOTTEE_ENGINE_PYTHON || path.join(ROOT, 'engine', '.venv', 'Scripts', 'python.exe');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nottee-split-'));
const PORT = 4386;
const HUB = `http://127.0.0.1:${PORT}`;
const ID = '20261220-1700-abc-defg-hij-split';
Object.assign(process.env, {
  NOTTEE_PORT: String(PORT), NOTTEE_DATA_DIR: path.join(tmp, 'data'), NOTTEE_CONFIG: path.join(tmp, 'config.json'), NOTTEE_ENGINE_PORT: '4385',
  NOTTEE_ENGINE_STUB: '1', NOTTEE_FAKE_AUDIO: tmp, NOTTEE_ENGINE_PYTHON: PYTHON, NOTTEE_SETUP_CMD: path.join(tmp, 'none', 'setup.cmd'),
});

// Ten minutes: sound, 200 seconds of silence, sound again.
const MAKE_SOUND = `
import sys, json; sys.path.insert(0, r'${path.join(ROOT, 'engine')}')
import numpy as np, pathlib
from nottee_engine.tracks import write_flac, PEAKS_PER_SECOND
out = pathlib.Path(sys.argv[1]); out.mkdir(parents=True)
t = np.arange(600 * 16000) / 16000
data = (np.sin(t * 2 * np.pi * 220) * 8000 * ((t < 200) | (t >= 400))).astype(np.int16)
peaks = {name: write_flac(out / f'{name}.flac', [data])[1] for name in ('mic', 'system')}
(out / 'peaks.json').write_text(json.dumps({'perSecond': PEAKS_PER_SECOND, 'max': 255, **peaks}))
(out / 'recording.json').write_text(json.dumps({'startedAt': '2026-12-20T10:00:00.000Z', 'parts': [{'part': 1, 'offsetS': 0}, {'part': 2, 'offsetS': 400}]}))
`;
const line = (id, track, start, end, text, cluster = null) => ({ id, track, start, end, text, words: [], cluster, personId: null, labelSource: null, confidence: 0 });
const group = () => ({ seconds: 10, samples: 1, personId: null, labelSource: null, confidence: 0, suggestion: null, rejected: [] });
const meeting = {
  id: ID, platform: 'google-meet', code: 'abc-defg-hij', title: 'Supplier call', status: 'ended',
  createdAt: '2026-12-20T10:00:00.000Z', startedAt: '2026-12-20T10:00:00.000Z', updatedAt: '2026-12-20T10:10:00.000Z', endedAt: '2026-12-20T10:10:00.000Z',
  entries: [], speakerAliases: {}, minutes: { text: 'The order goes out on Friday.', approvedAt: '2026-12-20T11:00:00.000Z' },
  audio: { startedAt: '2026-12-20T10:00:00.000Z', sampleRate: 16000, mic: 'mic.flac', system: 'system.flac', format: 'flac', durationMs: 600000, devices: {}, warnings: [] },
  v2: { state: 'done', error: '', notes: [] }, transcriptSource: 'whisper', original: [], overlaps: [],
  whisper: { model: 'medium', language: 'auto', detected: 'en', task: 'translate', notes: [], finishedAt: '2026-12-20T10:12:00Z' },
  segments: [line(0, 'system', 5, 9, 'The price is fine.', 0), line(1, 'mic', 180, 190, 'Then send the order.'), line(2, 'system', 410, 420, 'Welcome to the second call.', 1)],
  clusters: { 0: group(), 1: group() }, cuts: [], highlights: [],
};

(async () => {
  const folder = (name) => path.join(tmp, 'data', name);
  fs.mkdirSync(folder('meetings'), { recursive: true });
  fs.writeFileSync(path.join(folder('meetings'), `${ID}.json`), JSON.stringify(meeting));
  const made = spawnSync(PYTHON, ['-c', MAKE_SOUND, path.join(folder('audio'), ID)], { encoding: 'utf8' });
  assert.equal(made.status, 0, made.stderr);
  const { createHub } = require('../../server/index.js');
  const hub = createHub();
  await new Promise((done) => hub.server.listen(PORT, '127.0.0.1', done));
  const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH || undefined });
  const step = (text) => console.log(`  ok  ${text}`);
  const shot = async (page, name) => { if (process.env.NOTTEE_SHOTS) await page.screenshot({ path: path.join(process.env.NOTTEE_SHOTS, `${name}.png`) }); };
  try {
    const page = await (await browser.newContext({ viewport: { width: 1440, height: 900 } })).newPage();
    page.setDefaultTimeout(8000);
    const errors = [];
    page.on('pageerror', (err) => { errors.push(err.message); console.error(err); });
    page.on('dialog', (dialog) => dialog.accept());
    await page.goto(hub.enterUrl());
    for (let i = 0; i < 100 && hub.v2.engine.state !== 'ready'; i += 1) await page.waitForTimeout(200);
    assert.equal(hub.v2.engine.state, 'ready');
    await page.goto(`${HUB}/#/m/${ID}`);
    const at = async (seconds) => { const box = await page.locator('canvas.wave').boundingBox(); return { x: (seconds / 600) * box.width, y: 60 }; };
    const menu = async (seconds, text) => {
      await page.locator('canvas.wave').click({ button: 'right', position: await at(seconds) });
      await page.locator('.menu:visible > [role^="menuitem"]', { hasText: text }).click();
    };

    const parts = (n) => page.waitForFunction((count) => document.querySelectorAll('.split-part').length === count, n);

    await page.click('#split-open');
    assert.ok(await page.locator('#split-go').isDisabled(), 'nothing to split yet');
    await page.locator('.split-offers button', { hasText: 'left and joined again' }).click();
    await parts(3);
    assert.equal(await page.locator('.split-part.off').count(), 1, 'the quiet part is left out');
    assert.equal(await page.locator('.split-offers').count(), 0, 'the place is used');
    assert.doesNotMatch(await page.locator('#list-tools').textContent(), /false/);
    await shot(page, 'split-panel');
    await page.evaluate(() => { document.documentElement.dataset.theme = 'dark'; document.querySelector('.split-list').scrollIntoView(); });
    await shot(page, 'split-list');
    await page.locator('button', { hasText: 'Remove this border' }).first().click();
    await parts(2);
    await page.locator('#split-panel button', { hasText: 'Cancel' }).click();
    await page.waitForSelector('#split-panel', { state: 'detached' });
    step('the panel: the place that is offered, taking a border away, Cancel');

    // The page is drawn again after Cancel: wait until it stands still.
    await page.waitForLoadState('networkidle');
    await page.waitForTimeout(300);
    const canvas = await page.locator('canvas.wave').boundingBox();
    const [from, to] = [await at(100), await at(300)];
    await page.mouse.move(canvas.x + from.x, canvas.y + 60);
    await page.mouse.down();
    await page.mouse.move(canvas.x + to.x, canvas.y + 60, { steps: 5 });
    await page.mouse.up();
    await menu(200, 'Make this part a meeting of its own');
    await parts(3);
    await page.locator('#split-panel button', { hasText: 'Cancel' }).click();
    await parts(0);
    await page.keyboard.press('Escape');
    await menu(350, 'Split the meeting here');
    await parts(2);
    const names = page.locator('.split-part input[type="text"]');
    await names.nth(1).fill('Second call');
    // The page is drawn again while a name is typed (another meeting changed).
    await page.evaluate(() => window.dispatchEvent(new window.Event('hashchange')));
    await page.waitForTimeout(400);
    assert.equal(await names.nth(1).inputValue(), 'Second call');
    await page.selectOption('#split-minutes', '1');
    await page.click('#split-go');
    await page.waitForFunction((id) => /^#\/m\//.test(window.location.hash) && !window.location.hash.includes(id), ID);
    await page.waitForSelector('#split-origin');
    const list = JSON.parse(await page.evaluate(() => fetch('/api/meetings').then((r) => r.text()))).meetings;
    assert.deepEqual(list.map((m) => m.title).sort(), ['Second call', 'Supplier call']);
    const second = list.find((m) => m.title === 'Second call');
    await page.goto(`${HUB}/#/m/${second.id}`);
    await page.waitForFunction(() => /Welcome to the second call/.test(document.querySelector('main').textContent));
    assert.match(await page.locator('main').textContent(), /The order goes out on Friday/);
    await page.click('#play');
    await page.waitForFunction(() => /^0:0[1-9]/.test(document.getElementById('wave-time').textContent));
    await shot(page, 'split-part');
    step('a selection and a place from the menu, the split, playing the second part');

    // While it is played: the page has to let go of the file first.
    await page.locator('#split-origin button').click();
    await page.waitForFunction((id) => window.location.hash === `#/m/${id}`, ID);
    await page.waitForSelector('canvas.wave');
    const back = JSON.parse(fs.readFileSync(path.join(folder('meetings'), `${ID}.json`), 'utf8'));
    assert.deepEqual(back.segments.map((s) => s.start), [5, 180, 410]);
    assert.deepEqual(fs.readdirSync(folder('meetings')), [`${ID}.json`]);
    await page.waitForTimeout(700);
    assert.equal(await page.locator('#list .item').count(), 1);
    step('the recording is put back together');
    assert.deepEqual(errors, []);
    console.log('split: all passed');
  } finally {
    await browser.close();
    await hub.close();
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
})().then(() => process.exit(0), (err) => { console.error(err); process.exit(1); });
