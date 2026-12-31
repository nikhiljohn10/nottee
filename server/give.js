'use strict';
// Who says which words. In the window the owner moves words from one speaker
// to another (server/public/words.js) and saves all of it at once; here the
// lines of the transcript are cut and given away accordingly. The words of the
// transcript never change, and neither do the owner's own lines. Where Whisper
// wrote nothing the owner can add words; such a line is marked `added`.
//
// Works on a meeting's record only; server/v2.js calls it, and lets the engine
// follow with the voice samples (engine/nottee_engine/teach.py).

const fail = (status, message) => Object.assign(new Error(message), { status });

const textOf = (words) => words.map((w) => w.word).join('').replace(/\s+/g, ' ').trim();
const round2 = (n) => Math.round(n * 100) / 100;

// The pieces of a line that can go to different people. A line whose text the
// owner corrected, or one without words of its own, is one piece: nobody can
// tell where in the sound its words are.
const corrected = (seg) => Boolean(seg.review && seg.review.text !== seg.text);
function piecesOf(seg) {
  const words = Array.isArray(seg.words) ? seg.words.filter((w) => String(w.word || '').trim()) : [];
  return words.length > 1 && !corrected(seg) ? words : null;
}

// What the window needs: every line with its pieces as [text, start, end].
function words(meeting) {
  return (meeting.segments || []).map((seg) => {
    const pieces = piecesOf(seg);
    return {
      seq: seg.id, start: seg.start, end: seg.end, origin: seg.added ? 'added' : seg.second ? 'second' : '', own: seg.track === 'mic', cluster: seg.track === 'mic' || seg.cluster == null ? null : seg.cluster,
      words: pieces ? pieces.map((w) => [String(w.word).trim(), w.start, w.end]) : [[String((seg.review && seg.review.text) || seg.text || '').trim(), seg.start, seg.end]],
    };
  }).filter((line) => line.words[0][0]);
}

// Where somebody speaks and no word is near: the parts that may be missing from
// the transcript. The same rule as skipped() in the engine's second.py. `options`
// is what its second pass heard there and was not sure of.
const GRID = 20;
const LEAST_S = 0.7;
const BESIDE_S = 0.25;
function gaps(meeting) {
  const turns = meeting.turns || [];
  if (!turns.length) return [];
  const size = Math.ceil(Math.max(...turns.map((t) => t.end)) * GRID) + 2;
  const open = new Uint8Array(size);
  for (const t of turns) open.fill(1, Math.floor(t.start * GRID), Math.floor(t.end * GRID));
  for (const seg of meeting.segments || []) {
    if (seg.track !== 'system') continue;
    for (const w of seg.words && seg.words.length ? seg.words : [seg]) open.fill(0, Math.max(0, Math.floor((w.start - BESIDE_S) * GRID)), Math.max(0, Math.floor((w.end + BESIDE_S) * GRID)));
  }
  const who = (start, end) => {
    const spoken = new Map();
    for (const t of turns) { const s = Math.min(t.end, end) - Math.max(t.start, start); if (s > 0) spoken.set(t.cluster, (spoken.get(t.cluster) || 0) + s); }
    return ([...spoken].sort((a, b) => b[1] - a[1])[0] || [null])[0];
  };
  const out = [];
  let from = -1;
  for (let i = 0; i < size; i += 1) {
    if (open[i] && from < 0) from = i;
    if (open[i] || from < 0) continue;
    if (i - from >= LEAST_S * GRID) out.push({ start: from / GRID, end: i / GRID, cluster: who(from / GRID, i / GRID), options: [] });
    from = -1;
  }
  for (const missed of meeting.missed || []) {
    const gap = out.find((g) => Math.min(g.end, missed.end) - Math.max(g.start, missed.start) > (missed.end - missed.start) / 2);
    if (gap) gap.options = missed.options || [];
  }
  return out;
}

// The turns say who speaks when (the colours of the waveform): the given
// stretches are taken out of every turn and become turns of the speaker.
// `cut` marks a turn that goes on from the one before it (regroup.py).
function giveTurns(turns, spans) {
  let out = turns.map((t) => ({ ...t }));
  for (const span of spans) {
    const next = [];
    for (const turn of out) {
      if (turn.start >= span.end || turn.end <= span.start) { next.push(turn); continue; }
      if (span.start - turn.start >= 0.15) next.push({ ...turn, end: span.start });
      if (turn.end - span.end >= 0.15) next.push({ ...turn, start: span.end, cut: true });
    }
    const goesOn = next.some((t) => Math.abs(t.end - span.start) < 0.02);
    next.push({ start: span.start, end: span.end, cluster: span.cluster, ...(goesOn ? { cut: true } : {}) });
    out = next;
  }
  return out.sort((a, b) => a.start - b.start || a.end - b.end);
}

const seconds = (turns, cluster) => turns.reduce((sum, t) => sum + (t.cluster === cluster ? t.end - t.start : 0), 0);

// Somebody who is not in the list yet: so nobody who is in it, whatever the voice sounds like.
const newGroup = (meeting, length) => ({
  seconds: Math.round(length * 10) / 10, samples: 0, personId: null, labelSource: null, confidence: 0, suggestion: null,
  rejected: [...new Set(Object.values(meeting.clusters || {}).map((c) => c.personId).filter(Boolean))],
});
const nextGroup = (meeting) => Math.max(-1, ...Object.keys(meeting.clusters || {}).map(Number)) + 1;

const CHANGED = 'The lines of this meeting have changed in the meantime. Close the editor and open it again.';

// A line the owner added: { who, words: [[text, start, end], ...] }.
function cleanAdded(one, total) {
  const said = Array.isArray(one && one.words) ? one.words : [];
  const list = said.map(([text, start, end]) => ({ word: ` ${String(text).replace(/\s+/g, ' ').trim()}`, start: round2(Number(start)), end: round2(Number(end)) }));
  const fine = list.length > 0 && list.length <= 400 && list.every((w, i) => w.word.length > 1 && w.word.length <= 200 && w.start >= 0 && w.end >= w.start && w.end <= total + 1 && (!i || w.start >= list[i - 1].start));
  if (!fine) throw fail(400, 'The words you added cannot be stored: their text or their times are not right.');
  return { track: 'system', start: list[0].start, end: Math.max(...list.map((w) => w.end)), text: textOf(list), words: list, moved: true, added: true };
}

// `changes`: [{ seq, start, who }], one entry of `who` for each piece of the
// line: a speaker group, 'new:<n>' for somebody new, or null for "as it is".
// `added`: lines the owner added, see cleanAdded().
function assign(meeting, changes, added = []) {
  if (!Array.isArray(changes) || !Array.isArray(added) || !(changes.length + added.length) || changes.length > 20000 || added.length > 2000) throw fail(400, 'Nothing was changed.');
  const wanted = new Map();
  const fresh = new Set();
  const check = (who) => {
    if (typeof who === 'string' && /^new:\d{1,2}$/.test(who)) fresh.add(who);
    else if (!Number.isInteger(who) || !(meeting.clusters || {})[String(who)]) throw fail(404, 'No such speaker in this meeting');
  };
  for (const change of changes) {
    const seg = (meeting.segments || []).find((s) => s.id === (change && change.seq));
    if (!seg || seg.track !== 'system' || wanted.has(seg.id) || Math.abs(seg.start - change.start) > 0.001) throw fail(409, CHANGED);
    const pieces = piecesOf(seg);
    if (!Array.isArray(change.who) || change.who.length !== (pieces ? pieces.length : 1)) throw fail(409, CHANGED);
    for (const who of change.who) if (who !== null) check(who);
    wanted.set(seg.id, { pieces, who: change.who });
  }
  const total = meeting.audio && meeting.audio.durationMs ? meeting.audio.durationMs / 1000 : 1e6;
  const more = added.map((one) => { check(one && one.who); return { ...cleanAdded(one, total), cluster: one.who }; });
  const stays = changes.every((c) => { const seg = meeting.segments.find((s) => s.id === c.seq); return c.who.every((w) => w === null || w === seg.cluster); });
  if (stays && !more.length) throw fail(400, 'Nothing was changed.');

  // Nothing was changed up to here: from now on nothing can fail.
  const groups = new Map();
  for (const key of [...fresh].sort()) {
    const next = nextGroup(meeting);
    meeting.clusters = { ...(meeting.clusters || {}), [String(next)]: newGroup(meeting, 0) };
    groups.set(key, next);
  }
  const spans = [];
  let moved = 0;
  for (const line of more) {
    if (groups.has(line.cluster)) line.cluster = groups.get(line.cluster);
    line.id = Infinity;
    if (line.end > line.start) spans.push({ start: line.start, end: line.end, cluster: line.cluster });
  }
  meeting.segments = [...meeting.segments, ...more].flatMap((seg) => {
    const own = wanted.get(seg.id);
    if (!own) return [seg];
    const to = own.who.map((who) => (who === null ? seg.cluster : groups.has(who) ? groups.get(who) : who));
    if (to.every((c) => c === seg.cluster)) return [seg];
    const runs = [];
    to.forEach((cluster, i) => { const last = runs[runs.length - 1]; if (last && last.cluster === cluster) last.to = i + 1; else runs.push({ cluster, from: i, to: i + 1 }); });
    return runs.map(({ cluster, from, to: end }) => {
      const part = { ...seg, cluster };
      if (own.pieces && runs.length > 1) {
        const mine = own.pieces.slice(from, end);
        Object.assign(part, { text: textOf(mine), words: mine, start: from === 0 ? seg.start : mine[0].start, end: end === own.pieces.length ? seg.end : mine[mine.length - 1].end });
        part.end = Math.max(part.start, part.end);
        if (seg.review) part.review = { ...seg.review, text: part.text, whisper: part.text, captions: '' };
      }
      if (cluster === seg.cluster) return part;
      part.moved = true; // the owner's word, kept when the voices are sorted again
      delete part.unsure;
      moved += 1;
      if (part.end > part.start) spans.push({ start: part.start, end: part.end, cluster });
      return part;
    });
  }).sort((a, b) => a.start - b.start || (a.track < b.track ? -1 : a.track > b.track ? 1 : (a.id === b.id ? 0 : a.id - b.id))).map((s, i) => ({ ...s, id: i }));
  const before = meeting.turns || [];
  meeting.turns = giveTurns(before, spans);
  for (const key of Object.keys(meeting.clusters)) {
    const group = meeting.clusters[key];
    const change = seconds(meeting.turns, Number(key)) - seconds(before, Number(key));
    if (Math.abs(change) > 0.001) group.seconds = Math.max(0, Math.round(((group.seconds || 0) + change) * 10) / 10);
  }
  return { moved, added: more.length, created: [...groups.values()], spans: spans.map((s) => ({ start: round2(s.start), end: round2(s.end), cluster: s.cluster })) };
}

module.exports = { words, gaps, assign, newGroup, nextGroup };
