'use strict';
// Changing between the texts of two models, in a real browser against a real
// hub with one made-up recorded meeting (no engine and no audio file needed).
// Run with the other browser tests: npm run test:e2e (see run.js for CHROME_PATH).
// NOTTEE_SHOTS=<folder> keeps pictures of the page.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { chromium } = require('playwright');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nottee-versions-'));
const PORT = 4392;
const HUB = `http://127.0.0.1:${PORT}`;
const ID = '20261220-1700-abc-defg-hij-text';
const FOLDER = path.join(tmp, 'data', 'audio', ID);
Object.assign(process.env, {
  NOTTEE_PORT: String(PORT), NOTTEE_DATA_DIR: path.join(tmp, 'data'), NOTTEE_CONFIG: path.join(tmp, 'config.json'),
  NOTTEE_ENGINE_PYTHON: path.join(tmp, 'none', 'python.exe'), NOTTEE_SETUP_CMD: path.join(tmp, 'none', 'setup.cmd'),
});

const line = (id, start, end, text, cluster) => ({ id, track: 'system', start, end, text, words: [], cluster });
const group = () => ({ seconds: 4, samples: 1, personId: null, labelSource: null, confidence: 0, suggestion: null, rejected: [] });
const text = (model, lines, groups) => ({
  whisper: { model, language: 'auto', detected: 'en', task: 'translate', notes: [], finishedAt: '2026-12-20T10:02:00Z' },
  segments: lines, clusters: Object.fromEntries(groups.map((g) => [g, group()])), turns: [], original: [],
});
const meeting = {
  id: ID, platform: 'google-meet', code: 'abc-defg-hij', title: 'Supplier call', status: 'ended',
  createdAt: '2026-12-20T10:00:00.000Z', startedAt: '2026-12-20T10:00:00.000Z', updatedAt: '2026-12-20T10:01:00.000Z', endedAt: '2026-12-20T10:01:00.000Z',
  entries: [{ seq: 0, speaker: 'Monique', text: 'The price is fine', at: '2026-12-20T10:00:05.000Z', end: '2026-12-20T10:00:09.000Z' }], speakerAliases: {},
  audio: { startedAt: '2026-12-20T10:00:00.000Z', sampleRate: 16000, mic: null, system: 'system.flac', format: 'flac', durationMs: 40000, devices: {}, warnings: [] },
  v2: { state: 'done', error: '', notes: [] }, transcriptSource: 'whisper', overlaps: [], cuts: [], highlights: [],
  ...text('medium', [line(0, 5, 9, 'The price is fine.', 0), line(1, 20, 26, 'I will do it on Friday.', 1)], [0, 1]),
  versions: [{ key: 'large-v3-translate', model: 'large-v3', task: 'translate', finishedAt: '2026-12-21T10:02:00Z', lines: 1 }],
};

(async () => {
  fs.mkdirSync(path.join(tmp, 'data', 'meetings'), { recursive: true });
  fs.mkdirSync(FOLDER, { recursive: true });
  fs.writeFileSync(path.join(tmp, 'data', 'meetings', `${ID}.json`), JSON.stringify(meeting));
  fs.writeFileSync(path.join(FOLDER, 'version.large-v3-translate.json'), JSON.stringify({ format: 1, notes: [], labelled: false, ...text('large-v3', [line(0, 5, 26, 'The price is right, and Friday it is.', 0)], [0]) }));
  const { createHub } = require('../../server/index.js');
  const hub = createHub();
  await new Promise((done) => hub.server.listen(PORT, '127.0.0.1', done));
  const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH || undefined });
  const step = (words) => console.log(`  ok  ${words}`);
  try {
    const page = await (await browser.newContext({ viewport: { width: 1280, height: 720 } })).newPage();
    page.setDefaultTimeout(5000);
    const errors = [];
    page.on('pageerror', (err) => errors.push(err.message));
    const shot = async (name) => { if (process.env.NOTTEE_SHOTS) await page.screenshot({ path: path.join(process.env.NOTTEE_SHOTS, `${name}.png`) }); };
    const field = page.locator('#which-version');
    await page.goto(hub.enterUrl());
    await page.goto(`${HUB}/#/m/${ID}`);
    await page.waitForSelector('#l1');
    assert.deepEqual(await field.locator('option').allTextContents(), ['Whisper large-v3, in English (1 line)', 'Whisper medium, in English (2 lines)']);
    assert.equal(await field.inputValue(), 'medium-translate');
    await shot('versions-medium');

    await field.selectOption('large-v3-translate');
    await page.waitForFunction(() => document.querySelector('#l0') && document.querySelector('#l0').textContent.includes('Friday it is'));
    assert.equal(await page.locator('#l1').count(), 0);
    assert.equal(await field.inputValue(), 'large-v3-translate');
    assert.match(await page.locator('.facts-list').textContent(), /Whisper large-v3/);
    await shot('versions-large');
    step('the text of the other model is shown, with its own lines');

    await page.locator('#text-tab-captions').click();
    assert.equal(await field.count(), 0, 'captions were written by no model');
    assert.doesNotMatch(await page.locator('#meet-text').textContent(), /null|undefined/);
    await page.locator('#text-tab-final').click();
    await field.selectOption('medium-translate');
    await page.waitForSelector('#l1');
    step('and back again, with nothing lost');

    await page.locator('button', { hasText: 'Transcribe again' }).first().click();
    const says = page.locator('form.panel p[role="status"]');
    await page.locator('#re-task').selectOption('transcribe');
    assert.match(await says.textContent(), /text you have now is kept/);
    await shot('versions-again');
    step('"Transcribe again" says what happens to the text that is there');

    await page.setViewportSize({ width: 840, height: 560 });
    const box = await field.boundingBox();
    assert.ok(box && box.x >= 0 && box.x + box.width <= 840, 'the choice fits into the smallest window');
    await shot('versions-small');

    // The box about a transcription has room above it, and so has the reason of one that failed.
    let phase = { state: 'transcribing', error: '', notes: [] };
    await page.route(`**/api/v2/meetings/${ID}`, async (route) => {
      const answer = await route.fetch();
      await route.fulfill({ response: answer, json: { ...await answer.json(), v2: phase } });
    });
    for (const [state, box, width, height] of [['transcribing', '#reader-job', 1280, 720], ['transcribing', '#reader-job', 840, 560], ['error', '#meet-top > .banner.warn', 1280, 720]]) {
      phase = { state, error: state === 'error' ? 'The graphics card ran out of memory.' : '', notes: [] };
      await page.setViewportSize({ width, height });
      await page.reload();
      await page.waitForSelector(box);
      const gap = await page.evaluate((to) => document.querySelector(to).getBoundingClientRect().top - document.querySelector('#meet-top .actions').getBoundingClientRect().bottom, box);
      assert.ok(gap >= 8, `${state} at ${width} px: ${gap} px between the buttons and the box`);
      const under = await page.evaluate((to) => document.querySelector('.wave-box').getBoundingClientRect().top - document.querySelector(to).getBoundingClientRect().bottom, box);
      assert.ok(under >= 8, `${state} at ${width} px: ${under} px between the box and the recording`);
      await shot(`versions-${state}-${width}`);
    }
    step('the box about a transcription keeps its distance from the buttons and the recording');

    // The sound without the echo: the button, its progress, and the change back to the original.
    await page.unroute(`**/api/v2/meetings/${ID}`);
    const played = [];
    page.on('request', (r) => { if (/audio\/system/.test(r.url())) played.push(/sound=clean/.test(r.url())); });
    await page.setViewportSize({ width: 1280, height: 720 });
    await page.route('**/api/v2/status', async (route) => { const answer = await route.fetch(); await route.fulfill({ response: answer, json: { ...await answer.json(), cleaning: working } }); });
    let working = null;
    await page.route(`**/api/v2/meetings/${ID}`, async (route) => { const answer = await route.fetch(); await route.fulfill({ response: answer, json: { ...await answer.json(), noClean: '' } }); });
    await page.route('**/clean', (route) => { working = { id: ID, progress: 0.4, step: 'Removing the room sound from the other voices' }; return route.fulfill({ json: { ok: true } }); });
    await page.reload();
    await page.waitForSelector('#clean-start');
    await page.click('#clean-start');
    await page.waitForSelector('#reader-clean');
    assert.match(await page.locator('#reader-clean').textContent(), /other voices \(40%\)/);
    assert.equal(await page.locator('#clean-start').count(), 0);
    await shot('clean-works');
    working = null;
    hub.store.mutate(ID, (m) => { m.audio.clean = { mic: null, system: 'system.clean.opus', at: '2026-12-21T10:00:00.000Z' }; });
    await page.reload();
    await page.waitForSelector('#which-sound');
    assert.equal(await page.locator('#which-sound').inputValue(), 'clean');
    assert.equal(played.at(-1), true, 'the copy is what plays');
    await shot('clean-done');
    await page.locator('#which-sound').selectOption('original');
    await page.waitForFunction(() => document.querySelector('#which-sound').value === 'original');
    await page.waitForTimeout(300);
    assert.equal(played.at(-1), false, 'and the original, when it is chosen');
    assert.ok(await page.locator('#clean-remove').count());
    step('the sound without the echo and the original can be changed for each other');
    assert.deepEqual(errors, []);
    step('nothing broke on the page');

    // In the app's window: the panel with the text reaches the top, and the app is
    // told so, because it paints the window's buttons (a stand-in for the app here).
    const own = await browser.newContext({ viewport: { width: 1280, height: 720 } });
    await own.addInitScript(() => {
      window.told = [];
      window.chrome = Object.assign(window.chrome || {}, { webview: {
        postMessage: (m) => window.told.push(m),
        addEventListener: (type, answer) => setTimeout(() => answer({ data: { height: 48, right: 144 } }), 100),
      } });
    });
    const app = await own.newPage();
    app.setDefaultTimeout(5000);
    const told = (panel) => app.waitForFunction((want) => { const last = window.told.filter((m) => 'panel' in m).at(-1); return last && last.panel === want; }, panel);
    await app.goto(hub.enterUrl());
    await app.goto(`${HUB}/#/m/${ID}`);
    await app.waitForSelector('#l1');
    await told(true);
    const place = await app.evaluate(() => ['#meet-text', '#text-tab-final', 'h1.title'].map((s) => document.querySelector(s).getBoundingClientRect().top));
    assert.equal(place[0], 0, 'the panel reaches the top of the window');
    assert.ok(place[1] >= 48 && place[2] >= 48, `nothing lies under the window's buttons: ${place}`);
    await app.locator('.meet-fold').click();
    await told(false);
    await app.locator('.meet-unfold').click();
    await told(true);
    await app.evaluate(() => { window.location.hash = '#/settings'; });
    await told(false);
    step('the top of the app\'s window has one colour with what is under it');
  } finally {
    await browser.close();
    await hub.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
