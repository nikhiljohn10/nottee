'use strict';
// The menus of the right mouse button, in a real browser against a real hub
// with one made-up recorded meeting (no engine and no audio file are needed).
// Run with the other browser test: npm run test:e2e (see run.js for CHROME_PATH).
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { chromium } = require('playwright');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nottee-menus-'));
const PORT = 4387; // its own: run.js uses 4398
const HUB = `http://127.0.0.1:${PORT}`;
const ID = '20261220-1700-abc-defg-hij-menu';
Object.assign(process.env, {
  NOTTEE_PORT: String(PORT), NOTTEE_DATA_DIR: path.join(tmp, 'data'), NOTTEE_CONFIG: path.join(tmp, 'config.json'),
  NOTTEE_ENGINE_PYTHON: path.join(tmp, 'none', 'python.exe'), NOTTEE_SETUP_CMD: path.join(tmp, 'none', 'setup.cmd'),
});

const line = (id, track, start, end, text, cluster = null) => ({ id, track, start, end, text, words: [], cluster, personId: null, labelSource: null, confidence: 0 });
const group = (captionHint) => ({ seconds: 4, samples: 1, personId: null, labelSource: null, confidence: 0, suggestion: null, rejected: [], captionHint });
const meeting = {
  id: ID, platform: 'google-meet', code: 'abc-defg-hij', title: 'Supplier call', status: 'ended',
  createdAt: '2026-12-20T10:00:00.000Z', startedAt: '2026-12-20T10:00:00.000Z', updatedAt: '2026-12-20T10:01:00.000Z', endedAt: '2026-12-20T10:01:00.000Z',
  entries: [{ seq: 0, speaker: 'Monique', text: 'The price is fine', at: '2026-12-20T10:00:05.000Z', end: '2026-12-20T10:00:09.000Z' }], speakerAliases: {},
  audio: { startedAt: '2026-12-20T10:00:00.000Z', sampleRate: 16000, mic: 'mic.flac', system: 'system.flac', format: 'flac', durationMs: 40000, devices: {}, warnings: [] },
  v2: { state: 'done', error: '', notes: [] }, transcriptSource: 'whisper', original: [], overlaps: [],
  whisper: { model: 'medium', language: 'auto', detected: 'en', task: 'translate', notes: [], finishedAt: '2026-12-20T10:02:00Z' },
  segments: [line(0, 'system', 5, 9, 'The price is fine.', 0), line(1, 'mic', 12, 16, 'Then send the order.'), line(2, 'system', 20, 26, 'I will do it on Friday.', 1)],
  clusters: { 0: group('Monique'), 1: group('') }, cuts: [{ start: 30, end: 35 }], highlights: [],
};
const person = (id, name) => ({ id, name, color: '#2b4cd9', sampleCount: 1, confirmed: 0, rejected: 0, threshold: null, createdAt: '2026-12-20T10:00:00.000Z' });

(async () => {
  fs.mkdirSync(path.join(tmp, 'data', 'meetings'), { recursive: true });
  fs.mkdirSync(path.join(tmp, 'data', 'people'), { recursive: true });
  fs.writeFileSync(path.join(tmp, 'data', 'meetings', `${ID}.json`), JSON.stringify(meeting));
  fs.writeFileSync(path.join(tmp, 'data', 'people', 'people.json'), JSON.stringify({ rev: 1, autoThreshold: 0.62, suggestThreshold: 0.5, people: [person('p1', 'Arjun'), person('p2', 'Fernando')] }));
  const { createHub } = require('../../server/index.js');
  const hub = createHub();
  await new Promise((done) => hub.server.listen(PORT, '127.0.0.1', done));
  const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH || undefined });
  const stored = () => JSON.parse(fs.readFileSync(path.join(tmp, 'data', 'meetings', `${ID}.json`), 'utf8'));
  const step = (text) => console.log(`  ok  ${text}`);
  try {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, permissions: ['clipboard-read', 'clipboard-write'] });
    const page = await context.newPage();
    page.setDefaultTimeout(5000);
    const errors = [];
    page.on('pageerror', (err) => errors.push(err.message));
    let answer = null; // what the next question of the page gets; null is Cancel
    let asked = '';
    page.on('dialog', (dialog) => { asked = dialog.message(); return answer == null ? dialog.dismiss() : dialog.accept(answer); });

    const items = () => page.locator('body > .menu > [role^="menuitem"]').allTextContents();
    const has = async (...texts) => { const all = await items(); for (const text of texts) assert.ok(all.some((one) => one.startsWith(text)), `“${text}” is missing in: ${all.join(' | ')}`); };
    const choose = async (...texts) => {
      for (const text of texts) await page.locator('.menu:visible > [role^="menuitem"]', { hasText: text }).last().click();
      assert.equal(await page.locator('body > .menu').count(), 0, 'the menu closes');
    };
    const on = (selector) => page.locator(selector).first().click({ button: 'right', position: { x: 6, y: 6 } });
    const clip = () => page.evaluate(() => navigator.clipboard.readText());
    const sum = () => page.locator('#trim-sum').textContent();

    await page.goto(hub.enterUrl());
    await page.goto(`${HUB}/#/m/${ID}`);
    await page.waitForSelector('#l2');
    const wave = await page.locator('canvas.wave').boundingBox();
    const at = (seconds, y = 60) => [wave.x + (wave.width * seconds) / 40, wave.y + y];
    const onWave = (seconds, y) => page.mouse.click(...at(seconds, y), { button: 'right' });

    await onWave(18.5);
    await has('Play from 0:18', 'Select from the start to here', 'Zoom in here', 'Speed', 'Skip silence');
    assert.equal(await page.locator('.menu [aria-disabled="true"]', { hasText: 'Select the line said here' }).count(), 1);
    await choose('Select from the start to here');
    assert.match(await page.locator('#trim-sel').textContent(), /0:00\.0 to 0:1[78]/);
    await onWave(10);
    await has('Play the selection', 'Play it in a loop', 'Copy its text (2 lines)', 'Mark its lines', 'Export it as audio', 'Cut it away');
    await choose('Copy its text');
    assert.match(await clip(), /^0:05 .*: The price is fine\.\r?\n0:12 .*: Then send the order\.$/);
    await onWave(10);
    await choose('Mark its lines', 'Decision');
    await page.waitForFunction(() => document.querySelectorAll('.line.marked').length === 2);
    assert.deepEqual(stored().highlights.map((mark) => mark.kind), ['decision', 'decision']);
    await onWave(10);
    await choose('Cut it away');
    assert.match(await sum(), /2 cuts/);
    step('waveform: an empty place and a selection');

    await onWave(32);
    await has('Play through it', 'Bring this part back');
    await choose('Bring everything back');
    assert.match(await sum(), /No cuts/);
    await page.click('#trim-discard');
    const lanes = await page.evaluate(() => [...document.querySelectorAll('.lane-name')].map((node) => node.offsetTop + node.offsetHeight / 2));
    await onWave(22, lanes[2]);
    await has('Play this line', 'Hear only Speaker 2', 'Name this speaker');
    await choose('Skip Speaker 2');
    assert.equal(await page.locator('.chip.skipped').count(), 1);
    await on('canvas.wave-over');
    await has('Zoom here', 'Show the whole meeting');
    await page.keyboard.press('Escape');
    step('waveform: a cut, a speaker\'s lane and the strip');

    await on('#l2 p');
    await has('Play from 0:20', 'Copy the text', 'Check this line', 'Mark as', 'Said by', 'Cut away');
    await choose('Said by', 'Speaker 1');
    await page.waitForFunction(() => document.querySelector('#l2 .who span').textContent === 'Speaker 1');
    await on('#l0 p');
    await choose('Check this line', 'Whisper is closer');
    await page.waitForSelector('#l0 .review.done');
    await on('#l0 .who > span');
    await has('Name them Monique, as Meet showed');
    await choose('Name this speaker');
    await page.waitForFunction(() => document.activeElement.id === 'name-input');
    await page.keyboard.press('Escape');
    await page.click('#text-tab-transcribed');
    await on('#t1 p');
    await choose('Show it in the final text');
    assert.equal(await page.locator('.meet-tabs [aria-selected="true"]').textContent(), 'Final');
    step('lines, a speaker\'s name and the tabs');

    // The keyboard: Shift+F10 opens it, Space chooses, and the page hears nothing of it.
    await page.locator('canvas.wave').focus();
    await page.keyboard.press('Shift+F10');
    await page.keyboard.press('Space');
    assert.equal(await page.locator('body > .menu').count(), 0);
    await page.keyboard.press('k');
    await page.locator('canvas.wave').focus();
    await page.keyboard.press('Control+a');
    assert.match(await page.locator('#trim-sel').textContent(), /0:00\.0 to 0:40\.0/);
    await page.keyboard.press('Shift+Space');
    assert.equal(await page.locator('#play').textContent(), 'Pause', 'the selection plays in a loop');
    await page.keyboard.press('Space');
    await onWave(10);
    await choose('Clear the selection');
    await page.keyboard.press('Shift+End');
    assert.match(await page.locator('#trim-sel').textContent(), /to 0:40\.0/);
    await page.keyboard.press('Escape');
    step('the same menu with the keyboard, and the keys for a selection');

    answer = 'Supplier call, second try';
    await on('#list .item');
    await has('Open', 'Download the text', 'Export the audio', 'Transcribe again', 'Delete');
    await choose('Rename');
    await page.waitForFunction(() => document.querySelector('#list .item-title').textContent.includes('second try'));
    answer = null;
    await on('#list .item');
    await choose('Delete');
    assert.match(asked, /^Delete “Supplier call, second try”/);
    assert.ok(fs.existsSync(path.join(tmp, 'data', 'meetings', `${ID}.json`)), 'Cancel deletes nothing');
    await page.goto(`${HUB}/#/people`);
    await page.waitForSelector('.person');
    await on('.person');
    await choose('Same person as', 'Fernando');
    assert.match(asked, /^Merge “Arjun” into “Fernando”/);
    await on('.person');
    await choose('Delete the person');
    assert.match(asked, /^Delete “Arjun”/);
    await page.goto(`${HUB}/#/actions`);
    await page.locator('.show-row button', { hasText: 'Decisions' }).click();
    await on('.act-list > li p');
    await choose('Open the meeting at this line');
    await page.waitForSelector('#l0');
    step('the list, People and Actions; what removes something asks first');

    await page.goto(`${HUB}/#/settings/appearance`);
    await page.selectOption('#look-colors', 'safe');
    await page.goto(`${HUB}/#/m/${ID}`);
    await page.waitForFunction(() => document.querySelector('#l1') && document.querySelector('#l1').style.getPropertyValue('--c') === '#0072b2');
    step('the colours for colour-blind readers');

    // The key for "Mark this moment" is taken from the keyboard. In a browser
    // the page of the app's strip leads to the normal page.
    await page.goto(`${HUB}/#/settings/appearance`);
    await page.locator('#look-key').press('m');
    assert.equal(await page.inputValue('#look-key'), '', 'a letter alone is not taken');
    await page.locator('#look-key').press('Control+Alt+m');
    await page.waitForFunction(() => document.querySelector('#look-key').value === 'Ctrl+Alt+M');
    await page.click('button:has-text("No key")');
    await page.waitForFunction(() => document.querySelector('#look-key').value === '');
    await page.goto(`${HUB}/mini.html`);
    await page.waitForSelector('#list');
    step('the key that marks a moment, and no strip in a browser');
    // Find in this meeting.
    await page.goto(`${HUB}/#/m/${ID}`);
    await page.waitForSelector('#l2');
    await page.locator('canvas.wave').focus();
    await page.keyboard.press('Control+f');
    await page.keyboard.type('the');
    const count = () => page.locator('.find-count').textContent();
    assert.equal(await count(), '1 of 3');
    assert.deepEqual(await page.locator('.meet-tabs .tab').evaluateAll((all) => all.map((tab) => tab.dataset.hits)), ['3', '3', '1']);
    assert.equal(await page.evaluate(() => window.CSS.highlights.get('find').size), 3);
    await page.keyboard.press('Enter');
    assert.equal(await count(), '2 of 3');
    await page.keyboard.press('Enter');
    await page.keyboard.press('Enter');
    assert.equal(await count(), '1 of 3', 'after the last comes the first');
    await page.click('#text-tab-captions');
    assert.equal(await count(), '1 of 1');
    await page.locator('.find input').fill('zebra');
    assert.equal(await count(), 'Not in this text');
    await page.locator('.find input').press('Escape');
    assert.equal(await page.locator('.find').isVisible(), false);
    assert.equal(await page.evaluate(() => window.CSS.highlights.has('find')), false);
    await page.click('#text-tab-final');
    step('find in a meeting: the count, the tabs, the marks');

    // Undo and redo go through trims and lines in the order they were made.
    const text = (id) => page.locator(`#${id} > div > p`).first().textContent();
    const was = await text('l2');
    await page.locator('#l2').click({ button: 'right' });
    await choose('Check this line', 'Type what was said');
    await page.locator('#l2 textarea, #l2 input[type="text"]').first().fill('I will do it on Monday.');
    await page.locator('#l2 textarea, #l2 input[type="text"]').first().press('Control+Enter');
    await page.waitForFunction(() => document.querySelector('#l2 > div > p').textContent.includes('Monday'));
    await page.locator('#l1').click({ button: 'right' });
    await choose('Cut away');
    const cuts = await sum();
    await page.locator('canvas.wave').focus();
    await page.keyboard.press('Control+z');
    assert.notEqual(await sum(), cuts, 'the trim goes first');
    assert.match(await text('l2'), /Monday/);
    await page.keyboard.press('Control+z');
    await page.waitForFunction((old) => document.querySelector('#l2 > div > p').textContent === old, was);
    assert.match(await page.locator('#toast').textContent(), /^Undone: the corrected line/);
    await page.keyboard.press('Control+y');
    await page.waitForFunction(() => document.querySelector('#l2 > div > p').textContent.includes('Monday'));
    await page.waitForFunction(() => !document.querySelector('#trim-redo').disabled);
    await page.keyboard.press('Control+y');
    assert.equal(await sum(), cuts, 'and the trim comes back after it');
    await page.click('#trim-discard');
    step('undo and redo: a trim and a corrected line, in order');

    // Several meetings at once.
    for (const [i, title] of ['Second call', 'Third call'].entries()) hub.store.ingest({ id: `2026122${i + 1}-0900-many-many-aaaa`, title, status: 'ended', startedAt: `2026-12-2${i + 1}T09:00:00.000Z`, endedAt: `2026-12-2${i + 1}T09:10:00.000Z`, entries: [{ seq: 0, speaker: 'Fernando', text: 'good morning', at: `2026-12-2${i + 1}T09:00:05.000Z` }] });
    await page.waitForFunction(() => document.querySelectorAll('#list .item').length === 3);
    const chosen = () => page.locator('#list .item.chosen').count();
    const here = page.url();
    await page.locator('#list .item').nth(0).click({ modifiers: ['Control'] });
    await page.locator('#list .item').nth(2).click({ modifiers: ['Shift'] });
    assert.equal(await chosen(), 3);
    assert.equal(page.url(), here, 'choosing opens nothing');
    await page.locator('#list .item').nth(2).click();
    assert.equal(await chosen(), 2);
    const [download] = await Promise.all([page.waitForEvent('download'), page.locator('#list-tools select').selectOption('txt')]);
    assert.equal(download.suggestedFilename(), 'nottee meetings.zip');
    await page.locator('#list .item').nth(0).click({ button: 'right' });
    await has('Download the text of 2 meetings', 'Select nothing', 'Delete 2 meetings');
    await choose('Delete 2 meetings');
    assert.match(asked, /^Delete 2 meetings\?/);
    assert.equal(await page.locator('#list .item').count(), 3, 'Cancel deletes nothing');
    answer = '';
    await page.locator('#list-tools button', { hasText: 'Delete' }).click();
    await page.waitForFunction(() => document.querySelectorAll('#list .item').length === 1);
    answer = null;
    assert.equal(fs.readdirSync(path.join(tmp, 'data', 'trash')).filter((name) => name.endsWith('.json')).length, 2);
    assert.equal(await page.locator('#list.picking').count(), 0);
    step('several meetings: choose, download, delete into the trash');

    // Import a file. There is no engine here: the page says why it failed.
    await page.click('#list-tools a');
    await page.waitForSelector('#import-file');
    await page.setInputFiles('#import-file', { name: 'Team_call.mp3', mimeType: 'audio/mpeg', buffer: Buffer.from('not a sound') });
    assert.equal(await page.inputValue('#import-title'), 'Team call');
    assert.match(await page.inputValue('#import-at'), /^\d{4}-\d\d-\d\dT\d\d:\d\d/);
    await page.click('.import-form button[type="submit"]');
    await page.waitForSelector('.banner.warn');
    assert.match(await page.locator('.banner.warn').textContent(), /engine/);
    assert.equal(await page.inputValue('#import-title'), 'Team call', 'what was typed is kept');
    step('the page for importing a file');
    assert.deepEqual(errors, []);
    console.log('\nThe menus work.');
  } finally {
    await browser.close();
    await hub.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
