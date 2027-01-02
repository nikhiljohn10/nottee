'use strict';
// "Edit transcript": moving words from one speaker's track to another's, in a real
// browser against a real hub with one made-up recorded meeting (no engine: what
// the voices learn is in test/v2.test.js).
// Also the lists of the choices, which the page draws itself.
// Run with the other browser tests: npm run test:e2e (see run.js for CHROME_PATH).
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { chromium } = require('playwright');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nottee-give-'));
const PORT = 4388;
const HUB = `http://127.0.0.1:${PORT}`;
const ID = '20261220-1800-abc-defg-hij-give';
Object.assign(process.env, {
  NOTTEE_PORT: String(PORT), NOTTEE_DATA_DIR: path.join(tmp, 'data'), NOTTEE_CONFIG: path.join(tmp, 'config.json'), NOTTEE_CONNECTOR_QUIET: '1',
  NOTTEE_ENGINE_PYTHON: path.join(tmp, 'none', 'python.exe'), NOTTEE_SETUP_CMD: path.join(tmp, 'none', 'setup.cmd'),
});
const words = (text, start, each) => text.split(' ').map((w, i) => ({ word: ` ${w}`, start: start + i * each, end: start + (i + 1) * each - 0.05 }));
const line = (id, text, start, each, cluster) => { const list = words(text, start, each); return { id, track: 'system', start, end: list.at(-1).end, text, words: list, cluster }; };
const group = (seconds) => ({ seconds, samples: 1, personId: null, labelSource: null, confidence: 0, suggestion: null, rejected: [] });
const meeting = {
  id: ID, platform: 'google-meet', code: 'abc-defg-hij', title: 'Three voices', status: 'ended',
  createdAt: '2026-12-20T10:00:00.000Z', startedAt: '2026-12-20T10:00:00.000Z', updatedAt: '2026-12-20T10:01:00.000Z', endedAt: '2026-12-20T10:01:00.000Z',
  entries: [], speakerAliases: {}, v2: { state: 'done', error: '', notes: [] }, transcriptSource: 'whisper', overlaps: [], cuts: [], highlights: [],
  audio: { startedAt: '2026-12-20T10:00:00.000Z', sampleRate: 16000, mic: null, system: 'system.flac', format: 'flac', durationMs: 40000, devices: {}, warnings: [] },
  whisper: { model: 'medium', language: 'auto', detected: 'en', task: 'translate', notes: [], finishedAt: '2026-12-20T10:02:00Z' },
  segments: [line(0, 'Did they win? Yes, twelve to ten. Where was it?', 10, 1, 0), line(1, 'In the old hall.', 25, 1, 1), { id: 2, track: 'mic', start: 21, end: 24, text: 'And who told you that?', words: [], cluster: null }],
  clusters: { 0: group(10), 1: group(4) }, turns: [{ start: 10, end: 20, cluster: 0 }, { start: 25, end: 29, cluster: 1 }, { start: 31, end: 34, cluster: 1 }, { start: 36, end: 38, cluster: 0 }],
  missed: [{ start: 31, end: 34, options: [{ text: 'We ship on Friday.', words: words('We ship on Friday.', 31.2, 0.6) }, { text: 'Wish on Friday.', words: words('Wish on Friday.', 31.2, 0.6) }] }], original: [],
};

// The same people with the microphone recorded: a guest speaks into it too, and the
// owner is heard once in the computer's sound.
const MIC = '20261220-1900-abc-defg-hij-mics';
const own = (id, text, start, each) => ({ ...line(id, text, start, each, null), track: 'mic' });
const withMic = {
  ...meeting, id: MIC, title: 'Two at one microphone', missed: [], audio: { ...meeting.audio, mic: 'mic.flac' },
  segments: [own(0, 'Good morning all. Hello from Gus.', 3, 0.7), line(1, 'Did they win? Yes, twelve to ten.', 10, 1, 0), own(2, 'Really, twelve?', 13, 1), line(3, 'In the old hall.', 25, 1, 1)],
};

(async () => {
  fs.mkdirSync(path.join(tmp, 'data', 'meetings'), { recursive: true });
  fs.writeFileSync(path.join(tmp, 'data', 'meetings', `${ID}.json`), JSON.stringify(meeting));
  fs.mkdirSync(path.join(tmp, 'data', 'audio', ID), { recursive: true });
  const loud = (from, to) => Array.from({ length: 1000 }, (_, i) => (i / 25 >= from && i / 25 < to ? Math.round(60 + 150 * Math.abs(Math.sin(i * 0.9) * Math.cos(i * 0.37))) : 2));
  fs.writeFileSync(path.join(tmp, 'data', 'audio', ID, 'peaks.json'), JSON.stringify({ perSecond: 25, mic: loud(21, 24), system: loud(10, 20).map((v, i) => Math.max(v, loud(25, 29)[i])) }));
  fs.writeFileSync(path.join(tmp, 'data', 'meetings', `${MIC}.json`), JSON.stringify(withMic));
  fs.mkdirSync(path.join(tmp, 'data', 'audio', MIC), { recursive: true });
  fs.writeFileSync(path.join(tmp, 'data', 'audio', MIC, 'peaks.json'), JSON.stringify({ perSecond: 25, mic: loud(3, 7).map((v, i) => Math.max(v, loud(13, 15)[i], loud(20, 22)[i])), system: loud(10, 17).map((v, i) => Math.max(v, loud(25, 29)[i])) }));
  const { createHub } = require('../../server/index.js');
  const hub = createHub();
  await new Promise((done) => hub.server.listen(PORT, '127.0.0.1', done));
  const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH || undefined });
  const step = (text) => console.log(`  ok  ${text}`);
  try {
    const page = await (await browser.newContext({ viewport: { width: 1280, height: 900 } })).newPage();
    page.setDefaultTimeout(5000);
    const errors = [];
    page.on('pageerror', (err) => { errors.push(err.message); console.error(err); });
    const shot = async (name) => { if (process.env.NOTTEE_SHOTS) await page.screenshot({ path: path.join(process.env.NOTTEE_SHOTS, `${name}.png`) }); };
    const stored = () => JSON.parse(fs.readFileSync(path.join(tmp, 'data', 'meetings', `${ID}.json`), 'utf8')).segments.filter((s) => s.track === 'system').map((s) => [s.cluster, s.text]);
    await page.goto(hub.enterUrl());
    await page.goto(`${HUB}/#/m/${ID}`);
    await page.waitForSelector('#l1');
    await page.click('#words-open');
    await page.waitForSelector('.we-word');
    await page.waitForTimeout(400);
    const word = (text) => page.locator('.we-word', { hasText: new RegExp(`^${text.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&')}$`) }).first();
    const lane = (key) => page.locator(`.we-row[data-lane="${key}"]`);
    const marked = () => page.locator('.we-word.on').evaluateAll((list) => list.sort((a, b) => a.dataset.word - b.dataset.word).map((n) => n.textContent));
    const middle = async (node) => { const b = await node.boundingBox(); return [b.x + b.width / 2, b.y + b.height / 2]; };
    const drag = async (from, to, steps = 8) => { await page.mouse.move(...from); await page.mouse.down(); await page.mouse.move(...to, { steps }); await page.mouse.up(); };
    const see = async (text) => { // brings a word to the middle, as the strip under the tracks does
      const at = Number(/\d+/.exec(text)[0]);
      const box = await page.locator('.we-over').boundingBox();
      await page.mouse.click(box.x + (at / 40) * box.width, box.y + 12);
      await page.waitForTimeout(700);
    };
    assert.equal(await page.locator('.we-row').count(), 4, 'you, two speakers, and somebody new');

    // Drag across three words, then down to the other speaker: no sideways move.
    await see('14 s');
    await drag(await middle(word('Yes,')), await middle(word('ten.')));
    assert.deepEqual(await marked(), ['Yes,', 'twelve', 'to', 'ten.']);
    const before = await word('twelve').boundingBox();
    const [x, y] = await middle(word('twelve'));
    await page.mouse.move(x, y);
    await page.mouse.down();
    const target = (await middle(lane('c:1')))[1];
    await page.mouse.move(x + 3, target - 12, { steps: 6 });
    assert.equal(await page.locator('.we-row.over').getAttribute('data-lane'), 'c:1');
    await shot('words-drag');
    await page.mouse.move(x + 3, target, { steps: 3 });
    await page.mouse.up();
    await page.waitForTimeout(450);
    const after = await word('twelve').boundingBox();
    assert.ok(Math.abs(after.x - before.x) < 1.5 && after.y > before.y + 30, `it only moved down: ${JSON.stringify([before, after])}`);
    assert.equal(await page.locator('.we-count').textContent(), '4 words moved, not saved');
    step('words are selected and dragged to another track, straight down');

    // A click on a name: only that speaker is heard, by the tracks as they are now.
    const hears = (t) => page.evaluate(async (now) => { const m = await import('/words.js'); return [m.soloTrack('20261220-1800-abc-defg-hij-give'), m.skipTo('20261220-1800-abc-defg-hij-give', now)]; }, t);
    assert.deepEqual(await hears(5), ['', null]);
    await page.locator('.we-name[data-lane="c:1"] .we-hear').click();
    await shot('words-alone');
    assert.deepEqual(await hears(14), ['system', null], 'the moved words are theirs already');
    assert.ok(Math.abs((await hears(5))[1] - 12.9) < 0.01);
    assert.ok(Math.abs((await hears(18))[1] - 24.9) < 0.01, 'what others say is passed over');
    assert.equal((await hears(30))[1], 40, 'and it ends after their last word');
    assert.match(await page.locator('.we-count').textContent(), /^4 words moved/, 'no word is moved by it');
    await page.locator('.we-name[data-lane="own"] .we-hear').click();
    assert.deepEqual((await hears(22)), ['mic', null]);
    await page.locator('.we-name[data-lane="own"] .we-hear').click();
    assert.deepEqual(await hears(5), ['', null], 'a second click brings everybody back');

    // More of it before anything is saved: by number, by arrow keys, over the waveform.
    await see('18 s');
    const box = await page.locator('.we-sound').boundingBox();
    const [a] = await middle(word('Where'));
    const [b] = await middle(word('it?'));
    await drag([a - 10, box.y + 60], [b + 10, box.y + 60]);
    assert.deepEqual(await marked(), ['Where', 'was', 'it?']);
    await page.locator('.we-name[data-lane="new:1"] .we-give').click();
    await page.waitForTimeout(400);
    assert.equal(await page.locator('.we-row').count(), 5, 'there is room for one more new speaker');
    assert.deepEqual(stored(), [[0, meeting.segments[0].text], [1, meeting.segments[1].text]], 'nothing is stored before Save');
    await shot('words-edit');
    await page.keyboard.press('Control+z');
    assert.match(await page.locator('.we-count').textContent(), /^4 words/);
    await page.keyboard.press('Control+y');
    assert.match(await page.locator('.we-count').textContent(), /^7 words/);
    await page.keyboard.press('ArrowUp');
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('ArrowRight');
    await page.waitForTimeout(700); // the recording glides there
    assert.deepEqual(await marked(), ['In'], 'the own words in between are passed over');
    step('several moves before one save, with undo, numbers and arrow keys');

    // Another page and back: what is not saved is still there.
    await page.evaluate(() => { window.location.hash = '#/settings'; });
    await page.waitForSelector('[data-page="settings"]');
    await page.goBack();
    await page.waitForSelector('.we-word');
    await page.waitForFunction(() => /^7 words/.test(document.querySelector('.we-count').textContent));
    await page.click('#we-save');
    await page.waitForSelector('#word-editor', { state: 'detached' });
    await page.waitForSelector('#l4');
    assert.deepEqual(stored(), [[0, 'Did they win?'], [1, 'Yes, twelve to ten.'], [2, 'Where was it?'], [1, 'In the old hall.']]);
    await page.waitForSelector('canvas.wave');
    step('one Save cuts the line for three people');

    await page.locator('.toast button, #toast button, button:visible', { hasText: /^Undo$/ }).first().click();
    await page.waitForSelector('#l4', { state: 'detached' });
    assert.deepEqual(stored(), [[0, meeting.segments[0].text], [1, meeting.segments[1].text]]);
    step('Undo puts the line together again');

    // Parts where somebody speaks and nothing is written: a suggestion, then
    // Whisper once more, then typed.
    await page.route('**/listen', (route) => route.fulfill({ json: { model: route.request().postDataJSON().model, sure: true, options: [{ text: 'Good.', words: [{ word: ' Good.', start: 36.4, end: 37 }] }] } }));
    await page.waitForLoadState('networkidle');
    await page.waitForTimeout(400);
    await page.click('#words-open');
    await page.waitForSelector('.we-word');
    assert.equal(await page.locator('#we-gap').textContent(), '2 parts without words');
    await page.keyboard.press('g');
    const first = await page.locator('.we-add-head strong').textContent();
    await page.keyboard.press('g');
    assert.notEqual(await page.locator('.we-add-head strong').textContent(), first, 'G again goes to the next part');
    await page.click('#we-gap');
    assert.equal(await page.locator('.we-add-head strong').textContent(), first, 'and after the last one to the first');
    await page.waitForSelector('.we-option');
    await page.waitForTimeout(700);
    await shot('words-gap');
    assert.deepEqual(await page.locator('.we-option > span').allTextContents(), ['We ship on Friday.', 'Wish on Friday.']);
    assert.equal(await page.locator('.we-pick[aria-pressed="true"]').textContent(), 'Speaker 2', 'the voice says who it is');
    assert.ok(await page.locator('#we-add').isDisabled(), 'nothing is added without a choice');
    await page.locator('.we-option').first().click();
    await page.click('#we-add');
    await page.waitForTimeout(500);
    assert.ok(await word('Friday.').isVisible());
    assert.equal(await page.locator('.we-count').textContent(), '4 words added, not saved');
    await page.keyboard.press('Control+z');
    assert.equal(await page.locator('#we-gap').textContent(), '2 parts without words');
    await page.keyboard.press('Control+y');
    await page.waitForTimeout(500);
    // One of the added words belongs to somebody else.
    await word('Friday.').click();
    await page.keyboard.press('1');
    await page.keyboard.press('g');
    await page.waitForFunction(() => /0:36/.test(document.querySelector('.we-add-head').textContent));
    // The keyboard stays with the tracks: G goes on, a number says who it is, A types.
    const focused = () => page.evaluate(() => document.activeElement.id === 'we-text');
    const head = () => page.locator('.we-add-head strong').textContent();
    assert.equal(await focused(), false, 'G does not put the cursor into the field');
    await page.keyboard.press('g');
    assert.match(await head(), /0:36/, 'the only part left');
    assert.equal(await page.locator('#we-text').inputValue(), '', 'and no letter is typed');
    await page.keyboard.press('2');
    assert.equal(await page.locator('.we-pick[aria-pressed="true"]').textContent(), 'Speaker 2');
    await page.keyboard.press('1');
    assert.equal(await page.locator('.we-pick[aria-pressed="true"]').textContent(), 'Speaker 1');
    await page.keyboard.press('a');
    assert.equal(await focused(), true);
    assert.equal(await page.locator('#we-text').inputValue(), '');
    await page.click('#we-listen');
    await page.waitForSelector('.we-option');
    assert.match(await page.locator('.we-add .hint').textContent(), /nearly the same/);
    await page.locator('#we-text').fill('Good, thank you.');
    await page.waitForTimeout(500);
    await shot('words-listen');
    await page.keyboard.press('Enter');
    await page.waitForTimeout(500);
    assert.ok(await page.locator('#we-gap').isHidden(), 'no part is left');
    assert.equal(await page.locator('.we-count').textContent(), '7 words added, not saved');
    await page.click('#we-save');
    await page.waitForSelector('#word-editor', { state: 'detached' });
    assert.deepEqual(stored().slice(2), [[1, 'We ship on'], [0, 'Friday.'], [0, 'Good, thank you.']]);
    await page.waitForSelector('.line .tag');
    assert.equal(await page.locator('.line .tag', { hasText: /^added$/ }).count(), 3);
    await page.click('#trim-undo');
    await page.waitForFunction(() => document.querySelectorAll('.line').length === 3);
    assert.equal(stored().length, 2);
    step('missing words are taken from a suggestion, heard again and corrected, and saved');

    // Words that belong to nobody: they leave the transcript and stay here, faint.
    await page.waitForLoadState('networkidle');
    await page.waitForTimeout(400);
    await page.click('#words-open');
    await page.waitForSelector('.we-word');
    await see('14 s');
    await drag(await middle(word('Yes,')), await middle(word('ten.')));
    await page.keyboard.press('Delete');
    await page.waitForTimeout(400);
    assert.equal(await page.locator('.we-count').textContent(), '4 words silenced, not saved');
    assert.equal(await page.locator('.we-word.silent').count(), 4);
    assert.equal(await page.locator('#we-silence').textContent(), 'Not silent');
    await shot('words-silent');
    await page.click('#we-save');
    await page.waitForSelector('#word-editor', { state: 'detached' });
    assert.doesNotMatch(await page.locator('#meet-text').textContent(), /twelve/);
    assert.match(await page.locator('#meet-text').textContent(), /Did they win\?/);
    await page.click('#words-open');
    await page.waitForSelector('.we-word');
    await see('14 s');
    await word('twelve').dblclick();
    await page.keyboard.press('2');
    await page.waitForTimeout(300);
    assert.equal(await page.locator('.we-word.silent').count(), 0, 'a speaker brings them back');
    await page.keyboard.press('Control+z');
    await page.click('#we-cancel');
    await page.waitForSelector('#word-editor', { state: 'detached' });
    await page.click('#trim-undo');
    await page.waitForFunction(() => /twelve/.test(document.querySelector('#meet-text').textContent));

    // A muted part, with its words.
    const wave = await page.locator('canvas.wave').boundingBox();
    const at = (s) => wave.x + (s / 40) * wave.width;
    await page.keyboard.down('Alt');
    await drag([at(13), wave.y + 50], [at(17), wave.y + 50]);
    await page.keyboard.up('Alt');
    await page.click('#mute-sel');
    await page.waitForSelector('#mute-panel');
    assert.ok(await page.locator('#mute-words').isChecked(), 'the words go too, unless the owner says no');
    await shot('mute-panel');
    await page.click('#mute-go');
    await page.waitForSelector('#mute-panel', { state: 'detached' });
    await page.waitForFunction(() => !/twelve/.test(document.querySelector('#meet-text').textContent));
    assert.equal(await page.locator('#mute-sel').textContent(), 'Bring sound back');
    await shot('mute-done');
    await page.click('#mute-sel');
    await page.waitForFunction(() => /twelve/.test(document.querySelector('#meet-text').textContent));
    await page.locator('.speakers .sp-silence').first().click();
    await page.waitForFunction(() => !/Did they win/.test(document.querySelector('#meet-text').textContent));
    await page.click('#trim-undo');
    await page.waitForFunction(() => /Did they win/.test(document.querySelector('#meet-text').textContent));
    await page.keyboard.press('Escape');
    step('words and sound are silenced, for a part or a whole speaker, and brought back');

    // From the menu of a line, then smaller and in the light.
    await page.locator('#l0').click({ button: 'right' });
    await page.locator('.menu:visible > [role^="menuitem"]', { hasText: 'More than one person speaks' }).click();
    await page.waitForFunction(() => document.querySelectorAll('.we-word.on').length > 0);
    await page.keyboard.press('Escape');
    assert.deepEqual(await marked(), []);
    await word('win?').dblclick();
    assert.ok((await marked()).length >= 5, 'a double-click takes all they said in one go');
    await word('win?').click({ button: 'right' });
    await page.locator('.menu:visible > [role^="menuitem"]', { hasText: 'Said by Speaker 2' }).waitFor();
    await page.keyboard.press('Escape');
    for (let i = 0; i < 3; i += 1) await page.click('#we-out');
    await page.waitForTimeout(700);
    assert.ok(await page.locator('.we-stage.far').count(), 'far away the words are blocks');
    await shot('words-far');
    for (let i = 0; i < 3; i += 1) await page.click('#we-in');
    await page.waitForTimeout(700);
    await page.setViewportSize({ width: 840, height: 560 });
    await page.waitForTimeout(500);
    const narrow = await page.locator('#word-editor').boundingBox();
    assert.ok(narrow.x >= 0 && narrow.x + narrow.width <= 840, 'it fits into the smallest window');
    await shot('words-small');
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.keyboard.press('Escape');
    await page.keyboard.press('Escape');
    await page.waitForSelector('#word-editor', { state: 'detached' });
    step('the menu, the zoom, a small window, and closing without a question when nothing moved');

    // The page is drawn again after the change: wait until it stands still.
    await page.waitForLoadState('networkidle');
    await page.waitForTimeout(400);
    // The list of a choice opens right under it, whatever the text size.
    for (const size of ['', 'large']) {
      await page.evaluate((to) => { if (to) document.documentElement.dataset.size = to; }, size);
      const list = page.locator('#export-audio');
      await list.scrollIntoViewIfNeeded();
      await list.click();
      await page.waitForFunction(() => document.querySelector('#export-audio').matches(':open'));
      await page.waitForTimeout(150);
      const [field, option] = [await list.boundingBox(), await list.locator('option').nth(1).boundingBox()];
      assert.ok(option && option.height > 0, 'the page draws the list itself');
      assert.ok(Math.abs(option.x - field.x) < 30, `the list starts at ${option.x}, its field at ${field.x}`);
      const away = Math.min(Math.abs(option.y - (field.y + field.height)), Math.abs(field.y - (option.y + option.height)));
      assert.ok(away < 220, `the list is ${away} px away`);
      await shot(`list-${size || 'normal'}`);
      await page.keyboard.press('Escape');
    }
    step('the lists open at their fields');
    // The microphone's track: its words go to somebody else, and the others' to the owner.
    await page.goto(`${HUB}/#/m/${MIC}`);
    await page.waitForFunction(() => /Good morning/.test((document.querySelector('#meet-text') || {}).textContent));
    await page.waitForLoadState('networkidle');
    await page.waitForTimeout(400);
    const kept = () => JSON.parse(fs.readFileSync(path.join(tmp, 'data', 'meetings', `${MIC}.json`), 'utf8')).segments.map((g) => [g.track, g.mine ? 'self' : g.cluster, g.text]);
    await page.click('#words-open');
    await page.waitForSelector('.we-word');
    await see('5 s');
    assert.equal(await page.locator('.we-source').count(), 2, 'both sounds are in the picture');
    // A drag over the microphone's sound takes its words only.
    const sound = await page.locator('.we-sound').boundingBox();
    const over = async (from, to, y) => { const [x0] = await middle(word(from)); const [x1] = await middle(word(to)); await drag([x0 - 12, sound.y + y], [x1 + 12, sound.y + y]); };
    await over('Hello', 'Gus.', 50);
    assert.deepEqual(await marked(), ['Hello', 'from', 'Gus.']);
    const [gx, gy] = await middle(word('from'));
    await drag([gx, gy], [gx, (await middle(lane('new:1')))[1]]);
    await page.waitForTimeout(450);
    assert.equal(await page.locator('.we-count').textContent(), '3 words moved, not saved');
    assert.equal(await page.locator('.we-word.other').count(), 3, 'they are marked as from the microphone');
    await shot('mic-given');
    await see('13 s');
    await over('win?', 'twelve', 100);
    assert.deepEqual(await marked(), ['win?', 'Yes,', 'twelve'], 'and over the computer\'s sound only the others');
    await over('Really,', 'twelve?', 50);
    assert.deepEqual(await marked(), ['Really,', 'twelve?']);
    // Somebody heard on both tracks: the sound follows.
    await page.keyboard.press('2');
    await page.waitForTimeout(400);
    const both = (t) => page.evaluate(async ([id, now]) => { const m = await import('/words.js'); return [m.soloTrack(id, now), m.skipTo(id, now)]; }, [MIC, t]);
    await page.locator('.we-name[data-lane="c:1"] .we-hear').click();
    assert.deepEqual([await both(14), await both(26)], [['mic', null], ['system', null]]);
    await page.locator('.we-name[data-lane="c:1"] .we-hear').click();
    // The owner was heard in the computer's sound.
    await see('27 s');
    await word('old').dblclick();
    await page.keyboard.press('0');
    await page.waitForTimeout(400);
    await shot('mic-taken');
    // Words that are missing on the microphone's track.
    await see('21 s');
    const px = (await page.locator('.we-sound').boundingBox());
    await drag([px.x + px.width / 2 - 60, px.y + 50], [px.x + px.width / 2 + 60, px.y + 50]);
    await page.keyboard.press('a');
    assert.match(await page.locator('.we-add-head strong').textContent(), /your microphone$/);
    assert.equal(await page.locator('.we-pick[aria-pressed="true"]').textContent(), 'Me');
    const asked = page.waitForRequest('**/listen');
    await page.click('#we-listen');
    assert.equal((await asked).postDataJSON().track, 'mic');
    await page.waitForSelector('.we-option');
    await page.locator('#we-text').fill('I see.');
    await shot('mic-add');
    await page.keyboard.press('Enter');
    await page.waitForTimeout(400);
    await page.click('#we-save');
    await page.waitForSelector('#word-editor', { state: 'detached' });
    assert.deepEqual(kept(), [['mic', null, 'Good morning all.'], ['mic', 2, 'Hello from Gus.'], ['system', 0, 'Did they win? Yes, twelve to ten.'], ['mic', 1, 'Really, twelve?'], ['mic', null, 'I see.'], ['system', 'self', 'In the old hall.']]);
    await page.waitForFunction(() => document.querySelectorAll('.line .who').length === 6);
    assert.deepEqual(await page.locator('.line .who > span:first-child').allTextContents(), ['Me', 'Speaker 1', 'Speaker 2', 'Speaker 3', 'Me', 'Me']);
    await shot('mic-saved');
    // One line, from its menu and back.
    await page.locator('#l1').click({ button: 'right' });
    await page.locator('.menu:visible > [role^="menuitem"]', { hasText: /^Said by/ }).hover();
    await page.locator('.menu:visible [role^="menuitem"]', { hasText: /^You$/ }).click();
    await page.waitForFunction(() => /^Me/.test(document.querySelector('#l1 .who').textContent));
    assert.deepEqual(kept()[1], ['mic', null, 'Hello from Gus.']);
    await page.click('#trim-undo');
    await page.waitForFunction(() => !/^Me/.test(document.querySelector('#l1 .who').textContent));
    await page.click('#trim-undo');
    await page.waitForFunction(() => document.querySelectorAll('.line .who').length === 4);
    assert.deepEqual(kept(), withMic.segments.map((g) => [g.track, g.cluster, g.text]));
    step('words from the microphone go to others, and others\' to the owner; added, saved and undone');

    // The setting: off without a graphics card, and the owner's choice is kept.
    await page.goto(`${HUB}/#/settings/recording`);
    const second = page.locator('#v2-second');
    await second.waitFor();
    assert.equal(await second.isChecked(), false);
    await page.reload();   // the page may be there before the hub has said how things are
    await second.waitFor();
    await page.waitForTimeout(400);
    assert.doesNotMatch(await page.locator('body').textContent(), /Cannot read properties/);
    await second.check();
    await page.locator('button:visible', { hasText: /^Save/ }).first().click();
    await page.waitForTimeout(500);
    assert.equal(JSON.parse(fs.readFileSync(path.join(tmp, 'config.json'), 'utf8')).engine.secondPass, true);
    step('the second pass is off without a graphics card and can be switched on');
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
    await hub.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  console.log('words: all passed');
  process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
