'use strict';
// Who says which words. In the window the owner moves words from one speaker
// to another (server/public/words.js) and saves all of it at once; here the
// lines of the transcript are cut and given away accordingly. The words of the
// transcript never change, and a line stays on the track it was recorded on: words
// from the microphone can be somebody else's, and words from the computer's sound
// the owner's own (`mine`; see isMine() in v2view.js). Where Whisper
// wrote nothing the owner can add words; such a line is marked `added`. Words can
// also be given to nobody: such a line is `silent`, and nobody reads it any more
// (server/v2view.js leaves it out), but it stays in the record and can be given
// back. `meeting.silences` keeps the places, so that a new text is silent there too.
//
// Works on a meeting's record only; server/v2.js calls it, and lets the engine
// follow with the voice samples (engine/nottee_engine/teach.py).

const { isMine } = require('./v2view');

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
      seq: seg.id, start: seg.start, end: seg.end, origin: seg.added ? 'added' : seg.second ? 'second' : '', silent: Boolean(seg.silent), own: seg.track === 'mic', mine: isMine(seg), cluster: seg.cluster == null ? null : seg.cluster,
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

// Stretches of time { start, end, track } without another one.
function without(list, gone) {
  return (list || []).flatMap((s) => {
    const same = !gone.track || !s.track || s.track === 'both' || gone.track === 'both' || s.track === gone.track;
    if (!same || s.end <= gone.start || s.start >= gone.end) return [s];
    return [{ ...s, end: gone.start }, { ...s, start: gone.end }].filter((p) => p.end - p.start > 0.01);
  });
}
const onTrack = (span, track) => !span.track || span.track === 'both' || span.track === track;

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
    if (span.cluster != null) next.push({ start: span.start, end: span.end, cluster: span.cluster, ...(goesOn ? { cut: true } : {}) });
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

// A line the owner added: { who, track, words: [[text, start, end], ...] }.
function cleanAdded(one, total) {
  const said = Array.isArray(one && one.words) ? one.words : [];
  const list = said.map(([text, start, end]) => ({ word: ` ${String(text).replace(/\s+/g, ' ').trim()}`, start: round2(Number(start)), end: round2(Number(end)) }));
  const fine = list.length > 0 && list.length <= 400 && list.every((w, i) => w.word.length > 1 && w.word.length <= 200 && w.start >= 0 && w.end >= w.start && w.end <= total + 1 && (!i || w.start >= list[i - 1].start));
  if (!fine) throw fail(400, 'The words you added cannot be stored: their text or their times are not right.');
  const track = one.track === undefined ? 'system' : one.track;
  if (track !== 'mic' && track !== 'system') throw fail(400, 'The words you added name no track.');
  return { track, start: list[0].start, end: Math.max(...list.map((w) => w.end)), text: textOf(list), words: list, moved: true, added: true };
}

// Who says a line, as `who` names them.
const sayer = (seg) => (isMine(seg) ? 'self' : seg.cluster);
function giveLine(seg, who) {
  seg.cluster = who === 'self' ? null : who;
  delete seg.mine;
  if (who === 'self' && seg.track !== 'mic') seg.mine = true;
}

// `changes`: [{ seq, start, who }], one entry of `who` for each piece of the
// line: a speaker group, 'self' for the owner, 'new:<n>' for somebody new, 'silent' for nobody, 'said'
// to give a silent word back to whoever had it, or null for "as it is".
// `added`: lines the owner added, see cleanAdded().
function assign(meeting, changes, added = []) {
  if (!Array.isArray(changes) || !Array.isArray(added) || !(changes.length + added.length) || changes.length > 20000 || added.length > 2000) throw fail(400, 'Nothing was changed.');
  const wanted = new Map();
  const fresh = new Set();
  const check = (who) => {
    if (who === 'self') return;
    if (typeof who === 'string' && /^new:\d{1,2}$/.test(who)) fresh.add(who);
    else if (!Number.isInteger(who) || !(meeting.clusters || {})[String(who)]) throw fail(404, 'No such speaker in this meeting');
  };
  for (const change of changes) {
    const seg = (meeting.segments || []).find((s) => s.id === (change && change.seq));
    if (!seg || wanted.has(seg.id) || Math.abs(seg.start - change.start) > 0.001) throw fail(409, CHANGED);
    const pieces = piecesOf(seg);
    if (!Array.isArray(change.who) || change.who.length !== (pieces ? pieces.length : 1)) throw fail(409, CHANGED);
    for (const who of change.who) {
      if (who === null || who === 'silent' || who === 'said') continue;
      check(who);
    }
    wanted.set(seg.id, { pieces, who: change.who });
  }
  const total = meeting.audio && meeting.audio.durationMs ? meeting.audio.durationMs / 1000 : 1e6;
  const more = added.map((one) => { check(one && one.who); return { line: cleanAdded(one, total), who: one.who }; });
  const stays = changes.every((c) => { const seg = meeting.segments.find((s) => s.id === c.seq); return c.who.every((w) => w === null || (w === 'silent' ? Boolean(seg.silent) : !seg.silent && (w === 'said' || w === sayer(seg)))); });
  if (stays && !more.length) throw fail(400, 'Nothing was changed.');

  // Nothing was changed up to here: from now on nothing can fail.
  const groups = new Map();
  for (const key of [...fresh].sort()) {
    const next = nextGroup(meeting);
    meeting.clusters = { ...(meeting.clusters || {}), [String(next)]: newGroup(meeting, 0) };
    groups.set(key, next);
  }
  const spans = [];
  const quiet = [];
  const loud = [];
  let moved = 0;
  const taken = [];   // from the computer's sound to the owner: nobody else's voice
  // The turns and the voice samples are those of the computer's sound. Words from
  // the microphone change neither: another microphone makes another voice.
  const follow = (part, who) => {
    if (part.track !== 'system' || !(part.end > part.start)) return;
    spans.push({ start: part.start, end: part.end, cluster: who === 'self' ? null : who });
    if (who === 'self') taken.push({ start: part.start, end: part.end });
  };
  for (const { line, who } of more) {
    giveLine(line, groups.has(who) ? groups.get(who) : who);
    line.id = Infinity;
    follow(line, sayer(line));
  }
  meeting.segments = [...meeting.segments, ...more.map((m) => m.line)].flatMap((seg) => {
    const own = wanted.get(seg.id);
    if (!own) return [seg];
    const was = Boolean(seg.silent);
    const before = sayer(seg);
    const to = own.who.map((who) => ({ cluster: who === null || who === 'silent' || who === 'said' ? before : groups.has(who) ? groups.get(who) : who, silent: who === null ? was : who === 'silent' }));
    if (to.every((t) => t.cluster === before && t.silent === was)) return [seg];
    const runs = [];
    to.forEach(({ cluster, silent }, i) => { const last = runs[runs.length - 1]; if (last && last.cluster === cluster && last.silent === silent) last.to = i + 1; else runs.push({ cluster, silent, from: i, to: i + 1 }); });
    return runs.map(({ cluster, silent, from, to: end }) => {
      const part = { ...seg };
      if (own.pieces && runs.length > 1) {
        const mine = own.pieces.slice(from, end);
        Object.assign(part, { text: textOf(mine), words: mine, start: from === 0 ? seg.start : mine[0].start, end: end === own.pieces.length ? seg.end : mine[mine.length - 1].end });
        part.end = Math.max(part.start, part.end);
        if (seg.review) part.review = { ...seg.review, text: part.text, whisper: part.text, captions: '' };
      }
      if (silent !== was) {
        (silent ? quiet : loud).push({ start: part.start, end: Math.max(part.end, part.start + 0.05), track: seg.track });
        if (silent) part.silent = true;
        else delete part.silent;
        if (cluster === before) {
          moved += 1;
          if (!silent) follow(part, cluster);
          else if (seg.track === 'system' && part.end > part.start) spans.push({ start: part.start, end: part.end, cluster: null });
          return part;
        }
      }
      if (cluster === before) return part;
      giveLine(part, cluster);
      part.moved = true; // the owner's word, kept when the voices are sorted again
      if (part.track === 'mic' && cluster === 'self' && !part.added) delete part.moved; // back where it was
      delete part.unsure;
      moved += 1;
      follow(part, cluster);
      return part;
    });
  }).sort((a, b) => a.start - b.start || (a.track < b.track ? -1 : a.track > b.track ? 1 : (a.id === b.id ? 0 : a.id - b.id))).map((s, i) => ({ ...s, id: i }));
  for (const span of [...quiet, ...loud]) meeting.silences = without(meeting.silences, span);
  meeting.silences = [...(meeting.silences || []), ...quiet].sort((a, b) => a.start - b.start);
  if (!meeting.silences.length) delete meeting.silences;
  const turns = meeting.turns || [];
  meeting.turns = giveTurns(turns, spans);
  for (const key of Object.keys(meeting.clusters)) {
    const group = meeting.clusters[key];
    const change = seconds(meeting.turns, Number(key)) - seconds(turns, Number(key));
    if (Math.abs(change) > 0.001) group.seconds = Math.max(0, Math.round(((group.seconds || 0) + change) * 10) / 10);
  }
  return { moved, added: more.length, created: [...groups.values()], quiet: [...quiet.filter((s) => s.track === 'system'), ...taken].map(({ start, end }) => ({ start, end })), spans: spans.filter((s) => s.cluster != null).map((s) => ({ start: round2(s.start), end: round2(s.end), cluster: s.cluster })) };
}

// The changes that make a text silent exactly where `spans` say, for assign(). Of a
// line that is one piece nobody knows where its words are: once a part of it is
// muted with its words, all of it goes. Better too much than a word that stays.
function silenceChanges(meeting, spans, only = null) {
  const out = [];
  for (const seg of meeting.segments || []) {
    const mine = spans.filter((s) => onTrack(s, seg.track));
    const pieces = piecesOf(seg);
    const touches = (s) => onTrack(s, seg.track) && Math.min(s.end, seg.end) - Math.max(s.start, seg.start) > 0.05;
    const muted = !pieces && (meeting.mutes || []).some((m) => m.words && touches(m));
    const who = (pieces || [seg]).map((w) => {
      const middle = (w.start + w.end) / 2;
      if (!pieces && (muted || (only && touches(only)))) {
        const quiet = muted || mine.some((s) => middle >= s.start && middle < s.end);
        return quiet === Boolean(seg.silent) ? null : quiet ? 'silent' : 'said';
      }
      if (only && !(onTrack(only, seg.track) && middle >= only.start && middle < only.end)) return null;
      const silent = mine.some((s) => middle >= s.start && middle < s.end);
      return silent === Boolean(seg.silent) ? null : silent ? 'silent' : 'said';
    });
    if (who.some((w) => w !== null)) out.push({ seq: seg.id, start: seg.start, who });
  }
  return out;
}

// A text that is new here (another model, transcribed again) gets the silences
// of the recording.
function applySilences(meeting) {
  const spans = meeting.silences || [];
  const changes = silenceChanges(meeting, spans);
  if (!changes.length) return;
  assign(meeting, changes);
  if (spans.length) meeting.silences = spans;
  else delete meeting.silences;
}

// "Mute": the sound of a stretch is not played and not exported; the recording is
// not changed. `words`: what is said there is silent too, in every text.
function mute(meeting, { start, end, track, words: hide }) {
  const total = meeting.audio && meeting.audio.durationMs ? meeting.audio.durationMs / 1000 : 0;
  const span = { start: round2(Math.max(0, start)), end: round2(Math.min(total, end)), track };
  if (!['both', 'mic', 'system'].includes(track)) throw fail(400, 'Choose "both", "mic" or "system".');
  if (!(span.end - span.start >= 0.05)) throw fail(400, 'Select a part of the recording first.');
  if ((meeting.mutes || []).length >= 2000) throw fail(400, 'This recording has too many muted parts.');
  meeting.mutes = [...without(meeting.mutes, span), { ...span, words: Boolean(hide) }].sort((a, b) => a.start - b.start);
  if (!hide) return;
  const silences = [...without(meeting.silences, span), span].sort((a, b) => a.start - b.start);
  const changes = silenceChanges(meeting, silences, span);
  if (changes.length) assign(meeting, changes);
  meeting.silences = silences;
}

function unmute(meeting, { start, end }) {
  const gone = (meeting.mutes || []).filter((m) => m.end > start && m.start < end);
  if (!gone.length) throw fail(404, 'Nothing is muted there.');
  meeting.mutes = meeting.mutes.filter((m) => !gone.includes(m));
  if (!meeting.mutes.length) delete meeting.mutes;
  for (const span of gone.filter((m) => m.words)) {
    const silences = without(meeting.silences, span);
    const changes = silenceChanges(meeting, silences, span);
    if (changes.length) assign(meeting, changes);
    if (silences.length) meeting.silences = silences;
    else delete meeting.silences;
  }
}

// A recording that is put back together keeps what was made silent in its parts.
// `parts`: [{ meeting, start }], where each part began in the whole.
function keepSilent(meeting, parts) {
  for (const { meeting: part, start } of parts) {
    for (const key of ['silences', 'mutes']) {
      for (const one of part[key] || []) {
        const span = { ...one, start: round2(one.start + start), end: round2(one.end + start) };
        // The words of a muted part stay out when either of the two says so.
        if (key === 'mutes') span.words = Boolean(span.words) || (meeting.mutes || []).some((m) => m.words && m.end > span.start && m.start < span.end);
        meeting[key] = [...without(meeting[key], span), span].sort((a, b) => a.start - b.start);
      }
    }
  }
  if (meeting.segments) applySilences(meeting);
}

module.exports = { words, gaps, assign, giveLine, applySilences, keepSilent, mute, unmute, newGroup, nextGroup };
