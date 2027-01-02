'use strict';
// v2 (recording) view of a meeting: turns Whisper segments and speaker groups
// into the same shape v1 uses for caption lines, so Markdown, search, exports,
// Drive and the MCP server work on either source.
//
// This file only reads. It needs no engine and no Python: a recorded meeting
// stays readable when the engine is absent. Caption `entries` are never
// changed by anything in here.

const fs = require('node:fs');
const path = require('node:path');

const peopleCache = new Map(); // dataDir -> { mtimeMs, people: Map }

// The names in the voiceprint library. Only names and colours are read here;
// the voice data itself stays in the .npz files the engine owns.
function loadPeople(dataDir) {
  const file = path.join(dataDir, 'people', 'people.json');
  let stat;
  try {
    stat = fs.statSync(file);
  } catch {
    return { people: new Map(), rev: 0 };
  }
  const cached = peopleCache.get(dataDir);
  if (cached && cached.mtimeMs === stat.mtimeMs) return cached;
  let data = {};
  try {
    data = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch { /* half-written file: the next read catches up */ }
  const entry = {
    mtimeMs: stat.mtimeMs,
    rev: Number(data.rev) || 0,
    autoThreshold: data.autoThreshold,
    suggestThreshold: data.suggestThreshold,
    people: new Map((Array.isArray(data.people) ? data.people : []).map((p) => [p.id, p])),
  };
  peopleCache.set(dataDir, entry);
  return entry;
}

function hasTranscript(meeting) {
  return Boolean(meeting && meeting.whisper && Array.isArray(meeting.segments));
}

function selfName(meeting, myName) {
  return myName || meeting.selfName || 'Me';
}

// `track` says where the sound of a line was recorded, and not who spoke: the owner
// can give words from their microphone to somebody else (then the line has a speaker
// group) and take words from the computer's sound as their own (then it is `mine`).
const isMine = (seg) => Boolean(seg.mine) || (seg.track === 'mic' && seg.cluster == null);

// "Speaker 1", "Speaker 2" in the order they first speak.
function clusterNumbers(meeting) {
  const order = new Map();
  for (const seg of meeting.segments || []) {
    if (seg.cluster == null) continue;
    if (!order.has(seg.cluster)) order.set(seg.cluster, order.size + 1);
  }
  for (const key of Object.keys(meeting.clusters || {})) {
    const id = Number(key);
    if (!order.has(id)) order.set(id, order.size + 1);
  }
  return order;
}

function clusterInfo(meeting, cluster) {
  return (meeting.clusters && meeting.clusters[String(cluster)]) || {};
}

// Who a line belongs to: its speaker group decides. (The copies of personId,
// confidence and labelSource on the line itself are written from the group.)
function speakerOf(meeting, seg, people, myName, numbers) {
  if (isMine(seg)) return { key: 'self', name: selfName(meeting, myName), personId: null, labelSource: 'self', confidence: 1 };
  if (seg.cluster == null) return { key: 'unknown', name: 'Unknown speaker', personId: null, labelSource: null, confidence: 0 };
  const info = clusterInfo(meeting, seg.cluster);
  if (info.personId && people.has(info.personId)) {
    return { key: `p:${info.personId}`, name: people.get(info.personId).name, personId: info.personId, labelSource: info.labelSource || 'manual', confidence: info.confidence == null ? 1 : info.confidence };
  }
  return { key: `c:${seg.cluster}`, name: `Speaker ${numbers.get(seg.cluster) || '?'}`, personId: null, labelSource: null, confidence: 0 };
}

// What Meet calls the person at this computer, in the languages seen so far.
const SELF_WORDS = require('./format').SELF_LABELS;

// When each caption was on screen, in seconds from the start of the
// recording, in time order. The end Meet reports cannot be trusted: in a real
// meeting some captions "ended" half an hour after they began. So a caption
// ends at the latest when the next one starts, and never lasts longer than
// its words could take to say.
function captionSpans(meeting) {
  const base = Date.parse((meeting.audio && meeting.audio.startedAt) || meeting.startedAt);
  if (Number.isNaN(base)) return [];
  const spans = [];
  for (const e of meeting.entries || []) {
    const text = String(e.text || '').trim();
    const from = (Date.parse(e.at) - base) / 1000;
    if (!text || !Number.isFinite(from)) continue;
    const until = (Date.parse(e.end || e.at) - base) / 1000;
    const words = text.split(/\s+/).length;
    spans.push({ entry: e, text, name: String(e.speaker || '').trim(), from, to: Math.min(Number.isFinite(until) ? until : from, from + words * 0.6 + 2) });
  }
  spans.sort((a, b) => a.from - b.from);
  for (let i = 0; i < spans.length; i += 1) {
    const next = i + 1 < spans.length ? spans[i + 1].from : Infinity;
    spans[i].to = Math.max(spans[i].from, Math.min(spans[i].to, next));
  }
  return spans;
}

// Meet's captions placed on the recording's clock, each given to the one
// transcript line it overlaps most. A caption carries the time it appeared on
// screen, which is roughly a second after the words were spoken, so the
// placement is approximate. Reads only; `entries` are not changed.
function alignCaptions(meeting, myName = '') {
  const out = [];
  const mine = String(myName || '').trim().toLowerCase();
  const segments = hasTranscript(meeting) ? meeting.segments : [];
  for (const span of captionSpans(meeting)) {
    const { entry: e, text, name } = span;
    const shown = span.from;
    const from = Math.max(0, shown - 1.5);
    const to = Math.max(span.to, shown + 1) - 0.3;
    const self = SELF_WORDS.has(name.toLowerCase()) || (mine !== '' && name.toLowerCase() === mine);
    let best = null;
    let bestScore = 0;
    for (const seg of segments) {
      // Your own captions belong to your track, everyone else's to the other: Meet
      // names a caption after the microphone it came from, whoever spoke into it.
      if ((seg.track === 'mic') !== self) continue;
      const overlap = Math.min(seg.end + 0.5, to) - Math.max(seg.start - 0.5, from);
      if (overlap > bestScore) { bestScore = overlap; best = seg; }
    }
    out.push({ seq: e.seq, speaker: name, self, text, start: Math.round(from * 100) / 100, end: Math.round(Math.max(to, from) * 100) / 100, line: best ? best.id : null });
  }
  return out.sort((a, b) => a.start - b.start);
}

/* ---------- silence ---------- */

// Words the owner gave to nobody (server/give.js). They stay in the record, and
// everything that shows or hands out a text leaves them out: this file does it for
// all of them. "Edit transcript" alone still shows them.
const spoken = (meeting) => (meeting.segments || []).filter((s) => !s.silent);

const silentShare = (meeting, start, end, track) => {
  let inside = 0;
  for (const s of (meeting && meeting.silences) || []) if (!s.track || s.track === 'both' || s.track === track) inside += Math.max(0, Math.min(s.end, end) - Math.max(s.start, start));
  return inside;
};

// Meet's captions that say what is silent, as a set of their numbers. A caption is
// long and only roughly in its place. So it goes when most of it is silent; where
// the owner muted something with its words, already when it covers most of that.
function silentCaptions(meeting, myName = '') {
  const out = new Set();
  if (!meeting || !(meeting.silences || []).length) return out;
  const muted = (meeting.mutes || []).filter((m) => m.words);
  for (const c of alignCaptions(meeting, myName)) {
    const track = c.self ? 'mic' : 'system';
    const covers = muted.some((m) => (m.track === 'both' || m.track === track) && Math.min(m.end, c.end) - Math.max(m.start, c.start) >= (m.end - m.start) / 2);
    if (covers || silentShare(meeting, c.start, c.end, track) > (c.end - c.start) / 2) out.add(c.seq);
  }
  return out;
}

// The text as spoken, without what is silent. Its lines are never cut, so a line
// goes when any part of it is.
const spokenOriginal = (meeting) => (meeting.original || []).filter((l) => silentShare(meeting, l.start, l.end, l.track) <= 0.05);

// The record for the JSON download: nowhere in it what the owner made silent.
// A highlight holds a copy of its line from when it was marked, and a checked line
// holds the caption that Meet showed for it.
function withoutSilent(meeting, myName = '') {
  if (!(meeting.silences || []).length) return meeting;
  const hidden = silentCaptions(meeting, myName);
  const out = { ...meeting };
  if (out.segments) out.segments = spoken(meeting).map((s) => (s.review ? { ...s, review: { ...s.review, captions: '' } } : s));
  out.entries = (out.entries || []).filter((e) => !hidden.has(e.seq));
  if (out.original) out.original = spokenOriginal(meeting);
  if (out.highlights) {
    out.highlights = out.highlights.filter((h) => { const seg = highlightLine(meeting.segments, h); return !(seg && seg.silent); })
      .map((h) => (silentShare(meeting, h.start, h.end, h.track) > 0.05 ? { ...h, text: '' } : h));
  }
  delete out.missed;
  delete out.reviewArchive;
  return out;
}

// The captions of a meeting that has no transcript, without what is silent.
function spokenCaptions(meeting, myName = '') {
  const hidden = silentCaptions(meeting, myName);
  return hidden.size ? { ...meeting, entries: meeting.entries.filter((e) => !hidden.has(e.seq)) } : meeting;
}

/* ---------- trimming ---------- */

// The owner can trim a recording: stretches of it (the wait before the
// meeting, silence, small talk) are marked as cut. A cut is only a pair of
// times on `meeting.cuts`, in seconds from the start of the recording. The
// audio files, the Whisper segments and the caption entries are not changed
// by it, so removing the cut brings everything back.

// A list of cuts made safe to store: inside the recording, in time order,
// overlapping ones joined. Throws on anything that is not a list of spans.
function cleanCuts(list, totalSeconds) {
  if (!Array.isArray(list)) throw new Error('The cuts must be a list.');
  if (list.length > 2000) throw new Error('Too many cuts.');
  const total = Math.max(0, Number(totalSeconds) || 0);
  const spans = [];
  for (const item of list) {
    const start = Number(item && item.start);
    const end = Number(item && item.end);
    if (!Number.isFinite(start) || !Number.isFinite(end)) throw new Error('A cut needs a start and an end in seconds.');
    const from = Math.round(Math.max(0, Math.min(start, end)) * 100) / 100;
    const to = Math.round(Math.min(total, Math.max(start, end)) * 100) / 100;
    if (to - from >= 0.05) spans.push({ start: from, end: to });
  }
  spans.sort((a, b) => a.start - b.start);
  const out = [];
  for (const span of spans) {
    const last = out[out.length - 1];
    if (last && span.start <= last.end + 0.01) last.end = Math.max(last.end, span.end);
    else out.push(span);
  }
  return out;
}

function cutsOf(meeting) {
  return Array.isArray(meeting && meeting.cuts) ? meeting.cuts : [];
}

// How many seconds of the recording lie inside cuts.
function cutSeconds(cuts, from = 0, to = Infinity) {
  let sum = 0;
  for (const cut of cuts) sum += Math.max(0, Math.min(cut.end, to) - Math.max(cut.start, from));
  return sum;
}

// A line is trimmed away when more than half of it lies inside cuts.
function isCut(cuts, start, end) {
  if (!cuts.length) return false;
  if (end - start < 0.02) return cuts.some((cut) => start >= cut.start && start < cut.end);
  return cutSeconds(cuts, start, end) > (end - start) / 2;
}

/* ---------- highlights ---------- */

// The owner can mark a line as worth finding again: a plain highlight, a
// decision, an action item or a question, with a short note. A highlight is
// kept on `meeting.highlights` with the track and the times of its line and
// not with the line's number, so it is still there after the meeting was
// transcribed again. The segments and the caption entries are not changed.
const HIGHLIGHT_KINDS = ['star', 'decision', 'action', 'question'];
const HIGHLIGHT_LABELS = { star: 'Highlight', decision: 'Decision', action: 'Action item', question: 'Question' };

function highlightsOf(meeting) {
  return Array.isArray(meeting && meeting.highlights) ? meeting.highlights.filter((h) => h && HIGHLIGHT_KINDS.includes(h.kind)) : [];
}

// The line a highlight belongs to: the one on the same track that shares the
// most time with it, and at least half of the shorter of the two.
function highlightLine(segments, highlight) {
  let best = null;
  let bestScore = 0;
  for (const seg of segments || []) {
    if (seg.track !== highlight.track) continue;
    if (seg.start === highlight.start && seg.end === highlight.end) return seg;
    const overlap = Math.min(seg.end, highlight.end) - Math.max(seg.start, highlight.start);
    const needed = Math.min(seg.end - seg.start, highlight.end - highlight.start) / 2;
    if (overlap > bestScore && overlap >= needed) { bestScore = overlap; best = seg; }
  }
  return best;
}

// Line number -> its highlight.
function highlightMap(meeting) {
  const map = new Map();
  if (!hasTranscript(meeting)) return map;
  for (const highlight of highlightsOf(meeting)) {
    const seg = highlightLine(meeting.segments, highlight);
    if (seg && !map.has(seg.id)) map.set(seg.id, highlight);
  }
  return map;
}

// A highlight that can be settled: an action item is done, a question answered.
const canBeDone = (kind) => kind === 'action' || kind === 'question';
// What names a highlight within its meeting.
const highlightKey = (h) => `${h.track}:${h.start}:${h.end}`;

// The highlights of one meeting for a list. One whose line is gone (the
// meeting was transcribed again and nothing fits) is still listed, with the
// text it had. `lines` are the meeting's lines as lines() gives them.
function highlightList(meeting, shown) {
  return highlightsOf(meeting).filter((h) => { const seg = highlightLine(meeting.segments, h); return !(seg && seg.silent); }).map((h) => {
    const seg = highlightLine(meeting.segments, h);
    const line = seg ? shown.find((l) => l.seq === seg.id) : null;
    return { key: highlightKey(h), seq: line ? line.seq : null, track: h.track, start: line ? line.start : h.start, end: line ? line.end : h.end, kind: h.kind, note: h.note || '', done: h.done || '', text: line ? line.text : silentShare(meeting, h.start, h.end, h.track) > 0.05 ? '' : h.text || '', speaker: line ? line.speaker : '', cut: line ? line.cut : false };
  });
}

// The highlights of every meeting, newest meeting first. Lines that are
// trimmed away are left out, as in the Markdown copy.
function allHighlights(store, { myName = '' } = {}) {
  const out = [];
  for (const summary of store.list()) {
    if (summary.source !== 'recording') continue;
    const meeting = store.get(summary.id);
    if (!meeting || !highlightsOf(meeting).length) continue;
    for (const mark of highlightList(meeting, lines(meeting, { myName, dataDir: store.dataDir }))) {
      if (!mark.cut) out.push({ ...mark, meeting: summary.id, title: summary.title, startedAt: summary.startedAt });
    }
  }
  return out;
}

// `captions: true` also gives each line the text Meet showed for it. That
// costs a pass over every caption, so only the reader asks for it.
// Every line says whether it is trimmed away (`cut`); the reader shows those
// greyed out, everything else leaves them out (see asCaptionShape).
// `raw: true` gives what Whisper wrote and nothing of the owner's: no checked
// text, no names, no trim, no highlights (the "transcribed" text, see below).
function lines(meeting, { myName = '', dataDir = '', captions = false, raw = false } = {}) {
  if (!hasTranscript(meeting)) return [];
  const cuts = raw ? [] : cutsOf(meeting);
  const marked = raw ? new Map() : highlightMap(meeting);
  const shown = new Map();
  if (captions) {
    const hidden = silentCaptions(meeting, myName);
    for (const c of alignCaptions(meeting, myName)) {
      if (c.line != null && !hidden.has(c.seq)) shown.set(c.line, shown.has(c.line) ? `${shown.get(c.line)} ${c.text}` : c.text);
    }
  }
  const { people } = dataDir && !raw ? loadPeople(dataDir) : { people: new Map() };
  const numbers = clusterNumbers(meeting);
  const base = Date.parse((meeting.audio && meeting.audio.startedAt) || meeting.startedAt);
  const at = (seconds) => (Number.isNaN(base) ? meeting.startedAt : new Date(base + Math.round(seconds * 1000)).toISOString());
  return spoken(meeting).map((seg) => {
    const who = speakerOf(meeting, seg, people, myName, numbers);
    // A line the owner checked by ear reads as they left it. Whisper's own
    // text stays on the segment.
    const review = !raw && seg.review && typeof seg.review.text === 'string' ? seg.review : null;
    const line = {
      seq: seg.id, track: seg.track, mine: isMine(seg), start: seg.start, end: seg.end, at: at(seg.start), endAt: at(seg.end),
      text: review ? review.text : seg.text, cluster: seg.cluster == null ? null : seg.cluster,
      speaker: who.name, speakerKey: who.key, personId: who.personId, labelSource: who.labelSource, confidence: who.confidence,
      cut: isCut(cuts, seg.start, seg.end),
      highlight: marked.has(seg.id) ? { kind: marked.get(seg.id).kind, note: marked.get(seg.id).note || '', done: marked.get(seg.id).done || '' } : null,
    };
    if (captions) {
      line.whisperText = seg.text;
      line.group = seg.cluster == null ? who.name : `Speaker ${numbers.get(seg.cluster) || '?'}`;
      line.caption = shown.get(seg.id) || '';
      line.unsure = Boolean(seg.unsure);
      // Where the words come from, when not from the first pass of Whisper.
      line.origin = seg.added ? 'added' : seg.second ? 'second' : '';
      line.review = review ? { choice: review.choice, at: review.at } : null;
    }
    return line;
  });
}

// The meeting as v1 code expects it: `entries` holds the Whisper lines.
// The stored meeting is not touched; this is a copy for reading. Lines the
// owner trimmed away are left out here, which keeps them out of the Markdown,
// search, the exports, Drive and the MCP server.
function asCaptionShape(meeting, options) {
  const kept = lines(meeting, options).filter((line) => !line.cut);
  const entries = kept.map((line) => ({ seq: line.seq, speaker: line.speaker, text: line.text, at: line.at, end: line.endAt }));
  // The highlighted lines, for the list at the top of the Markdown copy.
  const highlightLines = kept.filter((line) => line.highlight).map((line) => ({ kind: line.highlight.kind, label: HIGHLIGHT_LABELS[line.highlight.kind], done: line.highlight.done, note: line.highlight.note, speaker: line.speaker, text: line.text, at: line.at }));
  const whisper = meeting.whisper || {};
  const english = whisper.task === 'translate' ? ', written in English' : '';
  return {
    ...meeting,
    entries,
    highlightLines,
    speakerAliases: {},
    selfName: '',
    sourceLine: `Recorded and transcribed on this computer by nottee (Whisper ${whisper.model || 'medium'}${english})`,
    emptyLine: 'Nothing was said in this recording.',
  };
}

/* ---------- the three texts of a meeting ---------- */

// Decisions R5 and R6 in docs/PLAN-2.0.md. A meeting has up to three texts,
// and each of them may be missing:
//   final        the transcript with the owner's checks, names and trim
//   transcribed  what Whisper wrote, never changed by the owner
//   captions     what Google Meet showed
// The order is the priority: whoever wants "the text of the meeting" gets the
// first one that exists. store.effective() follows the same order.
const TEXTS = ['final', 'transcribed', 'captions'];
const TEXT_LABELS = { final: 'final text', transcribed: 'transcribed text', captions: 'captions' };

function textsOf(meeting) {
  const has = [];
  if (hasTranscript(meeting)) has.push('final', 'transcribed');
  if (((meeting && meeting.entries) || []).some((e) => String(e.text || '').trim())) has.push('captions');
  return has;
}

// One of the three, in the shape of a caption meeting, or null when the
// meeting does not have it. Highlights and minutes are made from the final
// text and are given with it alone.
function textVersion(meeting, version, options = {}) {
  if (!TEXTS.includes(version) || !textsOf(meeting).includes(version)) return null;
  if (version === 'final') return asCaptionShape(meeting, options);
  const hidden = version === 'captions' ? silentCaptions(meeting, options.myName) : new Set();
  const copy = version === 'captions' ? { ...meeting, entries: (meeting.entries || []).filter((e) => !hidden.has(e.seq)) } : { ...asCaptionShape(meeting, { ...options, raw: true }), selfName: '' };
  delete copy.minutes;
  delete copy.highlightLines;
  if (version === 'transcribed') copy.sourceLine += ', as Whisper wrote it, without your corrections, names and trim';
  return copy;
}

// Why a meeting does not have a text, in words for a reader.
function whyNoText(meeting, version) {
  if (version === 'captions') return 'Google Meet showed no captions for this meeting, or it was recorded without the browser extension.';
  const state = (meeting.v2 && meeting.v2.state) || '';
  if (state === 'recording') return 'The meeting is still being recorded. It is transcribed when it ends.';
  if (state === 'recorded' || state === 'transcribing') return 'The recording is not transcribed yet.';
  if (state === 'error') return `The transcription failed: ${meeting.v2.error || 'no reason was given'}`;
  return `The meeting was not recorded, so there is nothing to transcribe.${meeting.v2 && meeting.v2.error ? ` ${meeting.v2.error}` : ''}`;
}

// For the page: which texts there are, and why the others are missing.
function textsView(meeting) {
  const has = textsOf(meeting);
  return { has, why: Object.fromEntries(TEXTS.filter((version) => !has.includes(version)).map((version) => [version, whyNoText(meeting, version)])) };
}

// D7: the name Meet's captions showed while a speaker group was talking is a
// suggestion for that group. Captions carry wall-clock times; segments carry
// seconds from the start of the recording.
function captionHints(meeting) {
  const out = {};
  if (!hasTranscript(meeting) || !(meeting.entries || []).length) return out;
  const captions = captionSpans(meeting).filter((c) => c.name && !SELF_WORDS.has(c.name.toLowerCase()));
  const totals = new Map();
  for (const seg of meeting.segments) {
    if (seg.track !== 'system' || seg.cluster == null || seg.silent) continue;
    for (const c of captions) {
      // Captions appear a little after the words are spoken.
      const overlap = Math.min(seg.end + 2, Math.max(c.to, c.from + 1)) - Math.max(seg.start, c.from - 2);
      if (overlap <= 0) continue;
      const key = `${seg.cluster}\n${c.name}`;
      totals.set(key, (totals.get(key) || 0) + overlap);
    }
  }
  const best = new Map();
  for (const [key, seconds] of totals) {
    const [cluster, name] = key.split('\n');
    const current = best.get(cluster);
    if (!current || seconds > current.seconds) best.set(cluster, { name, seconds, second: current ? current.seconds : 0 });
    else if (seconds > current.second) current.second = seconds;
  }
  for (const [cluster, hit] of best) {
    // Only offer a name that clearly leads for this group.
    if (hit.seconds >= 2 && hit.seconds >= hit.second * 1.5) out[cluster] = hit.name;
  }
  return out;
}

module.exports = { silentCaptions, spokenOriginal, withoutSilent, spokenCaptions, TEXTS, TEXT_LABELS, textsOf, textVersion, whyNoText, textsView, loadPeople, hasTranscript, lines, asCaptionShape, captionHints, alignCaptions, captionSpans, clusterNumbers, selfName, isMine, cleanCuts, cutsOf, cutSeconds, isCut, HIGHLIGHT_KINDS, HIGHLIGHT_LABELS, highlightsOf, highlightLine, highlightList, highlightKey, allHighlights, canBeDone };
