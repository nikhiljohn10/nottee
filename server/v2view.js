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

// "Speaker 1", "Speaker 2" in the order they first speak.
function clusterNumbers(meeting) {
  const order = new Map();
  for (const seg of meeting.segments || []) {
    if (seg.track !== 'system' || seg.cluster == null) continue;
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

// Who a segment belongs to. A label set on the single segment wins over the
// label of its speaker group.
function speakerOf(meeting, seg, people, myName, numbers) {
  if (seg.track === 'mic') return { key: 'self', name: selfName(meeting, myName), personId: null, labelSource: 'self', confidence: 1 };
  if (seg.personId && people.has(seg.personId)) {
    return { key: `p:${seg.personId}`, name: people.get(seg.personId).name, personId: seg.personId, labelSource: 'manual', confidence: 1 };
  }
  if (seg.cluster == null) return { key: 'unknown', name: 'Unknown speaker', personId: null, labelSource: null, confidence: 0 };
  const info = clusterInfo(meeting, seg.cluster);
  if (info.personId && people.has(info.personId)) {
    return { key: `p:${info.personId}`, name: people.get(info.personId).name, personId: info.personId, labelSource: info.labelSource || 'manual', confidence: info.confidence == null ? 1 : info.confidence };
  }
  return { key: `c:${seg.cluster}`, name: `Speaker ${numbers.get(seg.cluster) || '?'}`, personId: null, labelSource: null, confidence: 0 };
}

function lines(meeting, { myName = '', dataDir = '' } = {}) {
  if (!hasTranscript(meeting)) return [];
  const { people } = dataDir ? loadPeople(dataDir) : { people: new Map() };
  const numbers = clusterNumbers(meeting);
  const base = Date.parse((meeting.audio && meeting.audio.startedAt) || meeting.startedAt);
  const at = (seconds) => (Number.isNaN(base) ? meeting.startedAt : new Date(base + Math.round(seconds * 1000)).toISOString());
  return meeting.segments.map((seg) => {
    const who = speakerOf(meeting, seg, people, myName, numbers);
    return {
      seq: seg.id, track: seg.track, start: seg.start, end: seg.end, at: at(seg.start), endAt: at(seg.end),
      text: seg.text, cluster: seg.cluster == null ? null : seg.cluster,
      speaker: who.name, speakerKey: who.key, personId: who.personId, labelSource: who.labelSource, confidence: who.confidence,
    };
  });
}

// The meeting as v1 code expects it: `entries` holds the Whisper lines.
// The stored meeting is not touched; this is a copy for reading.
function asCaptionShape(meeting, options) {
  const entries = lines(meeting, options).map((line) => ({ seq: line.seq, speaker: line.speaker, text: line.text, at: line.at, end: line.endAt }));
  const whisper = meeting.whisper || {};
  const english = whisper.task === 'translate' ? ', written in English' : '';
  return {
    ...meeting,
    entries,
    speakerAliases: {},
    selfName: '',
    sourceLine: `Recorded and transcribed on this computer by nottee (Whisper ${whisper.model || 'medium'}${english})`,
    emptyLine: 'Nothing was said in this recording.',
  };
}

// D7: the name Meet's captions showed while a speaker group was talking is a
// suggestion for that group. Captions carry wall-clock times; segments carry
// seconds from the start of the recording.
function captionHints(meeting) {
  const out = {};
  if (!hasTranscript(meeting) || !(meeting.entries || []).length) return out;
  const base = Date.parse((meeting.audio && meeting.audio.startedAt) || meeting.startedAt);
  if (Number.isNaN(base)) return out;
  const self = new Set(['you', 'vous', 'usted', 'você', 'вы', 'あなた', '你', '您']);
  const captions = meeting.entries
    .map((e) => ({ name: String(e.speaker || '').trim(), from: (Date.parse(e.at) - base) / 1000, to: (Date.parse(e.end || e.at) - base) / 1000 }))
    .filter((c) => c.name && !self.has(c.name.toLowerCase()) && Number.isFinite(c.from));
  const totals = new Map();
  for (const seg of meeting.segments) {
    if (seg.track !== 'system' || seg.cluster == null) continue;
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

module.exports = { loadPeople, hasTranscript, lines, asCaptionShape, captionHints, clusterNumbers, selfName };
