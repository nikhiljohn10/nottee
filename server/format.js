'use strict';
// Turns a stored meeting into the formats people actually read:
// Markdown, plain text, SRT subtitles.

const pad = (n, width = 2) => String(n).padStart(width, '0');

function speakerName(meeting, raw, myName) {
  // Own keys only: a participant called "constructor" must not pick up
  // something every object has.
  const aliases = meeting.speakerAliases || {};
  if (Object.prototype.hasOwnProperty.call(aliases, raw) && typeof aliases[raw] === 'string' && aliases[raw]) return aliases[raw];
  // "You" becomes the name from Settings, or failing that the name Meet showed
  // on the join screen.
  const me = myName || meeting.selfName || '';
  if (me && SELF_LABELS.has(String(raw).trim().toLowerCase())) return me;
  return raw || 'Unknown';
}

// The label Meet shows for your own captions, in the UI languages we know of.
const SELF_LABELS = new Set(['you', 'vous', 'usted', 'você', 'вы', 'あなた', '你', '您']);

function clock(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function durationMinutes(meeting) {
  const start = Date.parse(meeting.startedAt);
  const end = Date.parse(meeting.endedAt || meeting.updatedAt || meeting.startedAt);
  if (Number.isNaN(start) || Number.isNaN(end)) return 0;
  return Math.max(0, Math.round((end - start) / 60000));
}

function longDate(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
}

function speakers(meeting, myName) {
  const seen = new Set();
  for (const entry of meeting.entries || []) seen.add(speakerName(meeting, entry.speaker, myName));
  return [...seen];
}

function displayTitle(meeting) {
  return (meeting.title || '').trim() || (meeting.code ? `Meeting ${meeting.code}` : 'Untitled meeting');
}

function toMarkdown(meeting, { myName = '' } = {}) {
  const lines = [];
  const who = speakers(meeting, myName);
  lines.push(`# ${displayTitle(meeting)}`, '');
  const start = clock(meeting.startedAt).slice(0, 5);
  const end = meeting.endedAt ? clock(meeting.endedAt).slice(0, 5) : '';
  lines.push(`- **Date:** ${longDate(meeting.startedAt)}, ${start}${end ? `–${end}` : ''} (${durationMinutes(meeting)} min)`);
  if (meeting.url) lines.push(`- **Meeting:** ${meeting.url}`);
  if (who.length) lines.push(`- **Speakers:** ${who.join(', ')}`);
  if (meeting.status === 'live') lines.push('- **Status:** still in progress');
  lines.push(`- **Source:** ${meeting.sourceLine || 'Google Meet live captions, captured by nottee'}`, '');
  // Minutes the owner approved (a draft is never written here). Their
  // headings are moved below this file's own.
  if (meeting.minutes && typeof meeting.minutes.text === 'string' && meeting.minutes.text.trim()) {
    lines.push('## Minutes', '', lowerHeadings(meeting.minutes.text.trim()), '');
  }
  // Lines the owner highlighted in the reader (recorded meetings only).
  const marked = Array.isArray(meeting.highlightLines) ? meeting.highlightLines : [];
  if (marked.length) {
    const flat = (text) => String(text || '').replace(/\s+/g, ' ').trim();
    lines.push('## Highlights', '');
    for (const mark of marked) {
      lines.push(`- **${mark.label || 'Highlight'}${mark.done ? ', done' : ''}** (${clock(mark.at)}) ${flat(mark.speaker)}: ${flat(mark.text)}${flat(mark.note) ? ` Note: ${flat(mark.note)}` : ''}`);
    }
    lines.push('');
  }
  lines.push('## Transcript', '');
  for (const entry of meeting.entries || []) {
    const text = String(entry.text || '').trim();
    if (!text) continue;
    lines.push(`**${speakerName(meeting, entry.speaker, myName)}** (${clock(entry.at)})  `, text, '');
  }
  if (!(meeting.entries || []).length) lines.push(`_${meeting.emptyLine || 'No captions were captured for this meeting.'}_`, '');
  return lines.join('\n');
}

// Moves the headings of a text down, all by the same number of levels, so
// that its highest one is a "###". Lines inside a code block are left alone.
function lowerHeadings(text) {
  let code = false;
  const rows = text.split('\n').map((line) => {
    const fence = /^\s*(```|~~~)/.test(line);
    if (fence) code = !code;
    const marks = !code && !fence && /^(#{1,6})\s/.exec(line);
    return { line, level: marks ? marks[1].length : 0 };
  });
  const by = 3 - Math.min(3, ...rows.filter((r) => r.level).map((r) => r.level));
  return rows.map(({ line, level }) => (level ? '#'.repeat(Math.min(6, level + by)) + line.slice(level) : line)).join('\n');
}

function toText(meeting, { myName = '' } = {}) {
  const lines = [displayTitle(meeting), `${longDate(meeting.startedAt)} ${clock(meeting.startedAt)}`, ''];
  for (const entry of meeting.entries || []) {
    const text = String(entry.text || '').trim();
    if (text) lines.push(`[${clock(entry.at)}] ${speakerName(meeting, entry.speaker, myName)}: ${text}`);
  }
  return lines.join('\n') + '\n';
}

function srtTime(ms) {
  const safe = Math.max(0, Math.round(ms));
  const h = Math.floor(safe / 3600000);
  const m = Math.floor((safe % 3600000) / 60000);
  const s = Math.floor((safe % 60000) / 1000);
  return `${pad(h)}:${pad(m)}:${pad(s)},${pad(safe % 1000, 3)}`;
}

function toSrt(meeting, { myName = '' } = {}) {
  const base = Date.parse(meeting.startedAt);
  const entries = (meeting.entries || []).filter((e) => String(e.text || '').trim());
  const blocks = entries.map((entry, i) => {
    const from = Date.parse(entry.at) - base;
    const next = entries[i + 1] ? Date.parse(entries[i + 1].at) - base : Infinity;
    const own = Date.parse(entry.end || entry.at) - base;
    const to = Math.max(from + 1000, Math.min(next, Math.max(own, from + 1000)));
    return `${i + 1}\n${srtTime(from)} --> ${srtTime(to)}\n${speakerName(meeting, entry.speaker, myName)}: ${String(entry.text).trim()}\n`;
  });
  return blocks.join('\n');
}

// Half of an emoji (a text cut in the middle of one) cannot be written to a
// file name, a header or a URL: leave such halves out.
function wellFormed(text) {
  return String(text).replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '');
}

// A file name that is legal on Windows, macOS and Linux.
function safeFileName(name, max = 120) {
  const cleaned = wellFormed(name)
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/[. ]+$/g, '')
    .trim();
  // Cut by whole characters, never through the middle of one.
  return wellFormed((cleaned || 'meeting').slice(0, max)).replace(/[. ]+$/g, '').trim() || 'meeting';
}

function fileBaseName(meeting, suffix = '') {
  const d = new Date(meeting.startedAt);
  const stamp = Number.isNaN(d.getTime())
    ? 'undated'
    : `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}${pad(d.getMinutes())}`;
  const title = displayTitle(meeting);
  const code = meeting.code && !title.includes(meeting.code) ? ` (${meeting.code})` : '';
  return `${safeFileName(`${stamp} ${title}${code}`, 120 - suffix.length)}${suffix}`;
}

module.exports = {
  toMarkdown, toText, toSrt, safeFileName, wellFormed, SELF_LABELS, fileBaseName, displayTitle, speakerName, speakers, durationMinutes, clock,
};
