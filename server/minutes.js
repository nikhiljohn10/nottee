'use strict';
// Minutes of a meeting. Two texts on the stored meeting, both Markdown:
//   meeting.minutes       { text, approvedAt }           what the owner approved
//   meeting.minutesDraft  { text, at, from, by, edited } a proposal, from Claude
//                                                        (through the MCP server) or the owner
// Only approved minutes reach the Markdown copy, and with it Drive, the
// mirror folder and get_transcript. A draft is seen in the window alone, and
// nothing but the owner's click there turns it into minutes.

const format = require('./format');

const MAX_CHARS = 60000;

const fail = (status, message, extra = {}) => Object.assign(new Error(message), { status, ...extra });

function clean(text) {
  if (typeof text !== 'string') throw fail(400, 'The minutes must be text.');
  const out = format.wellFormed(text).replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b-\u001f]/g, '').trim();
  // Never cut silently: the end of the minutes is where the actions are.
  if (out.length > MAX_CHARS) throw fail(400, `The minutes are too long (${out.length} characters, at most ${MAX_CHARS}).`);
  return out;
}

const has = (part) => Boolean(part && typeof part.text === 'string' && part.text);

// Store a proposal. An empty text takes the draft away. A draft the owner has
// edited is never replaced by one from Claude: the owner discards it first,
// in the window. (Words in a transcript could talk Claude into anything.)
function saveDraft(store, id, { text, from, by } = {}) {
  const words = clean(text);
  const byClaude = from === 'claude';
  if (byClaude && !words) throw fail(400, 'The draft is empty.');
  const meeting = store.get(id);
  if (!meeting) throw fail(404, 'Meeting not found');
  if (byClaude && has(meeting.minutesDraft) && meeting.minutesDraft.edited) {
    throw fail(409, 'The owner has edited the draft of these minutes. It was left as it is. To take a new one, they press "Discard draft" in nottee first.');
  }
  // Which AI app handed it in. Older nottees said only "claude".
  const app = byClaude && typeof by === 'string' ? by.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 40) : '';
  return store.mutate(id, (m) => {
    const author = byClaude ? app : (m.minutesDraft && m.minutesDraft.by) || '';
    if (words) m.minutesDraft = { text: words, at: new Date().toISOString(), from: byClaude ? 'claude' : (m.minutesDraft && m.minutesDraft.from) || 'owner', edited: !byClaude, ...(author ? { by: author } : {}) };
    else delete m.minutesDraft;
  });
}

// The owner approves this text. An empty text takes the minutes away.
function approve(store, id, { text } = {}) {
  const words = clean(text);
  const meeting = store.mutate(id, (m) => {
    if (words) {
      m.minutes = { text: words, approvedAt: new Date().toISOString() };
      delete m.minutesDraft;
    } else delete m.minutes;
  });
  if (!meeting) throw fail(404, 'Meeting not found');
  return meeting;
}

// '' | 'draft' | 'approved'. A draft that waits for the owner comes first.
function stateOf(meeting) {
  return has(meeting.minutesDraft) ? 'draft' : has(meeting.minutes) ? 'approved' : '';
}

const view = (meeting) => ({
  minutes: has(meeting.minutes) ? { text: meeting.minutes.text, approvedAt: meeting.minutes.approvedAt || '' } : null,
  minutesDraft: has(meeting.minutesDraft) ? { text: meeting.minutesDraft.text, at: meeting.minutesDraft.at || '', from: meeting.minutesDraft.from || 'owner', by: meeting.minutesDraft.by || '', edited: Boolean(meeting.minutesDraft.edited) } : null,
});

module.exports = { saveDraft, approve, stateOf, view, MAX_CHARS };
