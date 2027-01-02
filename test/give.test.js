'use strict';
// Moving words from one speaker to another: what happens to the lines and the
// turns. No engine and no hub; test/v2.test.js runs it with both.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { words, gaps, assign, applySilences, mute, unmute } = require('../server/give.js');
const v2view = require('../server/v2view.js');

const spoken = (text, start, each) => text.split(' ').map((w, i) => ({ word: ` ${w}`, start: start + i * each, end: start + (i + 1) * each - 0.05 }));
const group = (seconds, personId = null) => ({ seconds, samples: 1, personId, labelSource: null, confidence: 0, suggestion: null, rejected: [] });
const line = (id, text, start, each, cluster, more = {}) => { const list = spoken(text, start, each); return { id, track: 'system', start, end: list.at(-1).end, text, words: list, cluster, whole: id, ...more }; };
const meeting = () => ({
  segments: [
    line(0, 'Did they win? Yes 48 to 10. And you?', 3, 0.5, 0, { unsure: true }),
    { id: 1, track: 'mic', start: 5, end: 6, text: 'Mine', words: [], cluster: null },
    line(2, 'That is right.', 9, 0.5, 1),
  ],
  clusters: { 0: group(4.5, 'p1'), 1: group(1.5) },
  turns: [{ start: 3, end: 7.5, cluster: 0 }, { start: 9, end: 10.5, cluster: 1 }],
});
const lines = (m) => m.segments.filter((s) => s.track === 'system').map((s) => [s.cluster, s.text]);
const who = (n, ...parts) => { const out = new Array(n).fill(null); for (const [from, to, target] of parts) out.fill(target, from, to); return out; };

test('the window gets every line with its words', () => {
  const all = words(meeting());
  assert.deepEqual(all.map((l) => [l.seq, l.own, l.mine, l.cluster, l.words.length]), [[0, false, false, 0, 9], [1, true, true, null, 1], [2, false, false, 1, 3]]);
  assert.deepEqual(all[0].words[3], ['Yes', 4.5, 4.95]);
});

test('one save: one line goes to three people, two of them new, and another line as a whole', () => {
  const m = meeting();
  const done = assign(m, [{ seq: 0, start: 3, who: who(9, [3, 7, 1], [7, 9, 'new:1']) }, { seq: 2, start: 9, who: who(3, [0, 3, 'new:2']) }]);
  assert.deepEqual(lines(m), [[0, 'Did they win?'], [1, 'Yes 48 to 10.'], [2, 'And you?'], [3, 'That is right.']]);
  assert.deepEqual(m.segments.map((s) => s.id), [0, 1, 2, 3, 4]);
  assert.deepEqual([done.moved, done.created], [3, [2, 3]]);
  const given = m.segments.find((s) => s.text.startsWith('Yes'));
  assert.ok(given.moved && !given.unsure);
  assert.ok(m.segments[0].unsure && !m.segments[0].moved, 'what stays is as it was');
  assert.deepEqual(m.turns.map((t) => t.cluster), [0, 1, 2, 3]);
  const total = Object.values(m.clusters).reduce((sum, c) => sum + c.seconds, 0);
  assert.ok(Math.abs(total - 6) < 0.2, `no time is lost or counted twice: ${total}`);
  assert.deepEqual(m.clusters[2].rejected, ['p1'], 'somebody new is nobody of this meeting');
  assert.equal(m.segments.filter((s) => s.track === 'mic').length, 1);
});

test('single words here and there', () => {
  const m = meeting();
  assign(m, [{ seq: 0, start: 3, who: who(9, [0, 1, 1], [8, 9, 1]) }]);
  assert.deepEqual(lines(m), [[1, 'Did'], [0, 'they win? Yes 48 to 10. And'], [1, 'you?'], [1, 'That is right.']]);
});

test('what cannot be done changes nothing', () => {
  const m = meeting();
  const before = JSON.stringify(m);
  const refuse = (changes, why) => assert.throws(() => assign(m, changes), why);
  refuse([], /Nothing was changed/);
  refuse([{ seq: 0, start: 3, who: who(9) }], /Nothing was changed/);
  refuse([{ seq: 0, start: 3, who: who(9, [0, 1, 0]) }], /Nothing was changed/);
  refuse([{ seq: 0, start: 3, who: who(8, [0, 1, 1]) }], /have changed/);
  refuse([{ seq: 0, start: 3.5, who: who(9, [0, 1, 1]) }], /have changed/);
  refuse([{ seq: 1, start: 5, who: ['self'] }], /Nothing was changed/);
  refuse([{ seq: 1, start: 5, who: [7] }], /No such speaker/);
  refuse([{ seq: 0, start: 3, who: who(9, [0, 1, 7]) }], /No such speaker/);
  refuse([{ seq: 0, start: 3, who: who(9, [0, 1, 'new:x']) }], /No such speaker/);
  assert.equal(JSON.stringify(m), before);
});

test('a checked line passes its check on; a corrected one moves only as a whole', () => {
  const m = meeting();
  m.segments[0].review = { choice: 'whisper', text: m.segments[0].text, whisper: m.segments[0].text, captions: '', at: 'x' };
  assign(m, [{ seq: 0, start: 3, who: who(9, [3, 7, 1]) }]);
  assert.equal(m.segments[0].review.text, 'Did they win?');
  const other = meeting();
  other.segments[0].review = { choice: 'edited', text: 'Did we win?', whisper: '', captions: '', at: 'x' };
  assert.deepEqual(words(other)[0].words, [['Did we win?', 3, other.segments[0].end]]);
  assign(other, [{ seq: 0, start: 3, who: [1] }]);
  assert.deepEqual([other.segments[0].cluster, other.segments[0].text, other.segments[0].review.text], [1, 'Did they win? Yes 48 to 10. And you?', 'Did we win?']);
});

test('added words become lines of their own, in their place', () => {
  const m = meeting();
  m.turns.push({ start: 7.9, end: 8.8, cluster: 0 });
  m.missed = [{ start: 8, end: 8.7, options: [{ text: 'Me too', words: [] }] }];
  assert.deepEqual(gaps(m).map((g) => [g.start, g.end, g.cluster, g.options.length]), [[7.9, 8.75, 0, 1]]);
  const done = assign(m, [], [{ who: 'new:1', words: [['Me', 8, 8.3], ['too', 8.3, 8.7]] }]);
  assert.deepEqual([done.moved, done.added, done.created], [0, 1, [2]]);
  const line = m.segments.find((s) => s.added);
  assert.deepEqual([line.text, line.cluster, line.start, line.end, line.moved], ['Me too', 2, 8, 8.7, true]);
  assert.deepEqual(m.segments.map((s) => s.id), [0, 1, 2, 3]);
  assert.deepEqual(gaps(m), []);
  const before = JSON.stringify(m);
  for (const words of [[], [['', 1, 2]], [['a', 2, 1]], [['a', 'x', 2]], [['b', 3, 4], ['a', 1, 2]]]) assert.throws(() => assign(m, [], [{ who: 0, words }]), /cannot be stored/);
  assert.throws(() => assign(m, [], [{ who: null, words: [['a', 1, 2]] }]), /No such speaker/);
  assert.equal(JSON.stringify(m), before);
});

const texts = (m) => v2view.lines(m).map((l) => l.text);

test('words given to nobody leave every text, stay in the record, and come back', () => {
  const m = { ...meeting(), whisper: { model: 'medium', task: 'translate' }, startedAt: '2026-12-20T10:00:00.000Z', highlights: [{ track: 'system', start: 9, end: 10.45, kind: 'star' }] };
  assign(m, [{ seq: 0, start: 3, who: who(9, [3, 7, 'silent']) }, { seq: 1, start: 5, who: ['silent'] }, { seq: 2, start: 9, who: who(3, [0, 3, 'silent']) }]);
  assert.deepEqual(texts(m), ['Did they win?', 'And you?']);
  assert.deepEqual(m.segments.filter((s) => s.silent).map((s) => s.text), ['Yes 48 to 10.', 'Mine', 'That is right.']);
  assert.equal(m.silences.length, 3);
  assert.ok(!m.turns.some((t) => t.cluster === 1 || t.cluster == null), 'nobody speaks there');
  assert.deepEqual(v2view.highlightList(m, v2view.lines(m)), []);
  assert.doesNotMatch(JSON.stringify([v2view.asCaptionShape(m, {}).entries, v2view.textVersion(m, 'transcribed').entries]), /48|Mine|right/);
  const all = words(m);
  assert.deepEqual(all.filter((l) => l.silent).length, 3, 'the editor still has them');

  // Given back to whoever it was, and to somebody else.
  const line = (text) => all.find((l) => l.words[0][0] === text);
  assign(m, [{ seq: line('Yes').seq, start: line('Yes').start, who: who(4, [0, 4, 1]) }, { seq: line('Mine').seq, start: 5, who: ['said'] }, { seq: line('That').seq, start: 9, who: who(3, [0, 3, 'said']) }]);
  assert.deepEqual(texts(m), ['Did they win?', 'Yes 48 to 10.', 'Mine', 'And you?', 'That is right.']);
  assert.equal(m.silences, undefined);
  assert.ok(m.turns.some((t) => t.cluster === 1 && t.start === 9), JSON.stringify(m.turns));
});

test('words from the microphone go to somebody else, and words from the computer to the owner; the track stays', () => {
  const m = meeting();
  m.segments[1] = { ...line(1, 'Mine and hers', 5, 0.3, null), track: 'mic' };
  m.whisper = { model: 'medium', task: 'translate' };
  m.startedAt = '2026-12-20T10:00:00.000Z';
  const turns = JSON.stringify(m.turns);
  const done = assign(m, [{ seq: 1, start: 5, who: who(3, [1, 3, 1]) }]);
  const mic = () => m.segments.filter((s) => s.track === 'mic').map((s) => [s.cluster, s.text, Boolean(s.moved)]);
  assert.deepEqual(mic(), [[null, 'Mine', false], [1, 'and hers', true]]);
  assert.deepEqual([done.moved, done.spans, done.quiet], [1, [], []], 'no voice is learned from another microphone');
  assert.equal(JSON.stringify(m.turns), turns);
  const shown = v2view.lines(m, { myName: 'Ann' });
  assert.deepEqual(shown.filter((l) => l.track === 'mic').map((l) => [l.speaker, l.mine]), [['Ann', true], ['Speaker 2', false]]);
  // Somebody who is heard at the microphone only.
  const hers = m.segments.find((s) => s.text === 'and hers');
  assert.deepEqual(assign(m, [{ seq: hers.id, start: hers.start, who: who(2, [0, 2, 'new:1']) }]).created, [2]);
  assert.deepEqual([m.clusters[2].seconds, mic()[1][0]], [0, 2]);
  // Silent and back, it is still hers; given back, it is the owner's as before.
  const silent = (w) => { const s = m.segments.find((x) => x.text === 'and hers'); return assign(m, [{ seq: s.id, start: s.start, who: [w, w] }]); };
  silent('silent');
  silent('said');
  assert.deepEqual([mic()[1], m.silences], [[2, 'and hers', true], undefined]);
  silent('self');
  assert.deepEqual(mic()[1], [null, 'and hers', false]);

  const taken = assign(m, [{ seq: m.segments.find((s) => s.cluster === 1).id, start: 9, who: who(3, [0, 3, 'self']) }]);
  const own = m.segments.find((s) => s.text === 'That is right.');
  assert.deepEqual([own.track, own.mine, own.cluster, own.moved], ['system', true, null, true]);
  assert.deepEqual([taken.spans, taken.quiet.length], [[], 1], 'it leaves the voice samples of whoever had it');
  assert.ok(!m.turns.some((t) => t.cluster === 1));
  assert.equal(v2view.lines(m, { myName: 'Ann' }).find((l) => l.text === 'That is right.').speakerKey, 'self');
  assign(m, [{ seq: own.id, start: 9, who: who(3, [0, 3, 1]) }]);
  const back = m.segments.find((s) => s.text === 'That is right.');
  assert.deepEqual([back.cluster, back.mine, m.turns.some((t) => t.cluster === 1)], [1, undefined, true]);
});

test('words can be added to the microphone\'s track', () => {
  const m = meeting();
  const turns = JSON.stringify(m.turns);
  const done = assign(m, [], [{ who: 'self', track: 'mic', words: [['Yes', 8, 8.4]] }, { who: 1, track: 'mic', words: [['Hi', 8.5, 8.7]] }]);
  assert.deepEqual([done.added, done.spans], [2, []]);
  assert.deepEqual(m.segments.filter((s) => s.added).map((s) => [s.track, s.cluster, s.text]), [['mic', null, 'Yes'], ['mic', 1, 'Hi']]);
  assert.equal(JSON.stringify(m.turns), turns);
  assert.throws(() => assign(m, [], [{ who: 'self', track: 'both', words: [['Yes', 8, 8.4]] }]), /no track/);
});

test('a new text is silent where the old one was', () => {
  const m = meeting();
  m.silences = [{ start: 4.5, end: 6.45, track: 'system' }];
  applySilences(m);
  assert.deepEqual(m.segments.filter((s) => s.silent).map((s) => s.text), ['Yes 48 to 10.']);
  assert.deepEqual(m.silences, [{ start: 4.5, end: 6.45, track: 'system' }], 'the places do not grow');
  const once = JSON.stringify(m);
  applySilences(m);
  assert.equal(JSON.stringify(m), once);
  m.silences = [];
  applySilences(m);
  assert.ok(!m.segments.some((s) => s.silent), 'and not where it is not any more');
});

test('a muted part takes its words along when that is wanted, and gives them back', () => {
  const m = { ...meeting(), audio: { durationMs: 20000 } };
  mute(m, { start: 4.5, end: 6.5, track: 'both', words: false });
  assert.deepEqual([m.mutes.length, m.silences, m.segments.length], [1, undefined, 3]);
  mute(m, { start: 4.5, end: 6.5, track: 'both', words: true });
  assert.equal(m.mutes.length, 1, 'not twice');
  assert.deepEqual(m.segments.filter((s) => s.silent).map((s) => s.text), ['Yes 48 to 10.', 'Mine']);
  unmute(m, { start: 5, end: 5.2 });
  assert.deepEqual([m.mutes, m.silences, m.segments.filter((s) => s.silent).length], [undefined, undefined, 0]);
  assert.throws(() => unmute(m, { start: 5, end: 6 }), /Nothing is muted/);
  assert.throws(() => mute(m, { start: 5, end: 5, track: 'both' }), /Select a part/);
  assert.throws(() => mute(m, { start: 5, end: 6, track: 'x' }), /Choose/);
});

test('Meet\'s captions of a muted part go too', () => {
  const at = (s) => new Date(Date.parse('2026-12-20T10:00:00.000Z') + s * 1000).toISOString();
  const entry = (seq, s, text) => ({ seq, speaker: 'Dana', text, at: at(s), end: at(s + 2) });
  const m = { ...meeting(), whisper: { model: 'medium', task: 'translate' }, startedAt: at(0), audio: { startedAt: at(0), durationMs: 40000 }, entries: [entry(0, 6, 'my password is lemon'), entry(1, 30, 'see you tomorrow')] };
  mute(m, { start: 5, end: 7.5, track: 'both', words: true });
  assert.deepEqual([...v2view.silentCaptions(m)], [0]);
  assert.deepEqual(v2view.textVersion(m, 'captions').entries.map((e) => e.seq), [1]);
});

test('a line that is one piece goes as a whole when a part of it is muted', () => {
  // The owner typed its text, so nobody knows where in the sound its words are.
  const typed = () => { const m = { ...meeting(), audio: { durationMs: 20000 } }; m.segments[0].review = { choice: 'edited', text: 'my password is lemon', whisper: m.segments[0].text, captions: '' }; return m; };
  const silent = (m) => m.segments.filter((s) => s.silent).map((s) => s.id);
  const m = typed();
  mute(m, { start: 3.1, end: 3.8, track: 'both', words: true });
  assert.deepEqual(silent(m), [0]);
  unmute(m, { start: 3.1, end: 3.8 });
  assert.deepEqual(silent(m), []);
  mute(m, { start: 3.1, end: 3.8, track: 'both', words: false });
  assert.deepEqual(silent(m), [], 'the words stay when only the sound is muted');
  // The same in a new text, where the typed line was carried over.
  const next = typed();
  next.mutes = [{ start: 3.1, end: 3.8, track: 'both', words: true }];
  next.silences = [{ start: 3.1, end: 3.8, track: 'both' }];
  applySilences(next);
  assert.deepEqual(silent(next), [0]);
});

test('no part of the download holds what is silent', () => {
  const at = (s) => new Date(Date.parse('2026-12-20T10:00:00.000Z') + s * 1000).toISOString();
  const m = {
    ...meeting(), whisper: { model: 'medium', task: 'translate' }, startedAt: at(0), audio: { startedAt: at(0), durationMs: 40000 },
    entries: [{ seq: 0, speaker: 'Dana', text: 'my password is lemon', at: at(6), end: at(8) }, { seq: 1, speaker: 'Dana', text: 'that is right', at: at(10), end: at(11) }],
    original: [{ start: 3, end: 20, track: 'system', text: 'a long line with lemon in it' }, { start: 21, end: 22, track: 'system', text: 'later' }],
    highlights: [{ track: 'system', start: 3, end: 7.45, kind: 'star', note: 'mine', text: 'Did they win? lemon And you?' }],
  };
  m.segments[2].review = { choice: 'whisper', text: 'That is right.', whisper: 'That is right.', captions: 'my password is lemon' };
  assert.equal(v2view.withoutSilent(m), m, 'nothing is left out while nothing is silent');
  mute(m, { start: 5, end: 6.5, track: 'both', words: true });
  const out = v2view.withoutSilent(m);
  assert.ok(!JSON.stringify(out).includes('lemon'), JSON.stringify(out));
  assert.deepEqual([out.highlights[0].note, out.original.length, out.entries.length], ['mine', 1, 1]);
  assert.ok(JSON.stringify(m).includes('lemon'), 'the record keeps it');
  assert.ok(!v2view.lines(m, { captions: true }).some((l) => l.caption.includes('lemon')), 'nor is it offered as the caption of the next line');
});

test('a part can be muted with its words before there is a transcript', () => {
  const at = (s) => new Date(Date.parse('2026-12-20T10:00:00.000Z') + s * 1000).toISOString();
  const m = { startedAt: at(0), audio: { startedAt: at(0), durationMs: 40000 }, entries: [{ seq: 0, speaker: 'Dana', text: 'my password is lemon', at: at(6), end: at(8) }, { seq: 1, speaker: 'Dana', text: 'bye', at: at(30), end: at(31) }] };
  assert.equal(v2view.spokenCaptions(m), m);
  mute(m, { start: 5, end: 7.5, track: 'both', words: true });
  assert.deepEqual(v2view.spokenCaptions(m).entries.map((e) => e.text), ['bye']);
  m.segments = meeting().segments;
  Object.assign(m, { clusters: meeting().clusters, turns: meeting().turns });
  applySilences(m);
  assert.ok(m.segments.some((s) => s.silent), 'the text that comes later is silent there');
});
