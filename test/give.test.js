'use strict';
// Moving words from one speaker to another: what happens to the lines and the
// turns. No engine and no hub; test/v2.test.js runs it with both.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { words, gaps, assign } = require('../server/give.js');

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
  assert.deepEqual(all.map((l) => [l.seq, l.own, l.cluster, l.words.length]), [[0, false, 0, 9], [1, true, null, 1], [2, false, 1, 3]]);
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
  refuse([{ seq: 1, start: 5, who: [1] }], /have changed/);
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
