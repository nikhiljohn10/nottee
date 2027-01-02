#!/usr/bin/env node
'use strict';
// nottee MCP server: lets Claude (or any MCP client) list, search and read your
// meeting transcripts, and propose minutes for one. Speaks JSON-RPC over stdio,
// one message per line. It reads the transcript files directly, so the hub does
// not need to be running for that. It writes nothing itself: a draft of the
// minutes is handed to the running hub, which is the only one that changes a
// meeting, and stays a draft until the owner approves it in nottee.
//
// Claude desktop config (claude_desktop_config.json):
//   { "mcpServers": { "nottee": { "command": "node", "args": ["<path>/mcp/server.js"] } } }

const fs = require('node:fs');
const readline = require('node:readline');
const configFile = require('../server/config');
const format = require('../server/format');
const { Store } = require('../server/store');
const v2view = require('../server/v2view');

const VERSION = require('../package.json').version;
const SUPPORTED = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];

// stdout carries the protocol; anything human-readable goes to stderr.
console.log = (...args) => console.error(...args);

function openStore() {
  // Re-read on every call so new meetings and changed settings show up at once.
  const config = configFile.load();
  return new Store(config.dataDir, () => ({ ...config, mirrorDir: '' }));
}

const TOOLS = [
  {
    name: 'list_meetings',
    description: 'List recorded Google Meet transcripts, newest first. Returns id, title, date, duration, speakers, word count and the texts it has (final, transcribed, captions) for each. Use the id with get_transcript.',
    inputSchema: {
      type: 'object',
      properties: {
        limit: { type: 'integer', minimum: 1, maximum: 200, description: 'How many meetings to return (default 20).' },
        from: { type: 'string', description: 'Only meetings on or after this date (YYYY-MM-DD).' },
        to: { type: 'string', description: 'Only meetings on or before this date (YYYY-MM-DD).' },
      },
    },
  },
  {
    name: 'get_transcript',
    description: 'Get the full transcript of one meeting as Markdown, with speaker names and timestamps. Pass an id from list_meetings or search_transcripts, or "latest" for the most recent meeting. A meeting has up to three texts and any of them may be missing: "final" (the transcript with the user\'s corrections, names and trim), "transcribed" (what Whisper wrote, unchanged) and "captions" (what Google Meet showed). Leave version out to get the best one there is, in that order; name one only to compare them or when the user asks for it.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Meeting id, or "latest".' },
        version: { type: 'string', enum: ['final', 'transcribed', 'captions'], description: 'Only this text. Default: final, or the first of transcribed and captions that exists.' },
      },
      required: ['id'],
    },
  },
  {
    name: 'search_transcripts',
    description: 'Find meetings where a word or phrase was said (or that have it in the title). Returns matching meetings with the lines that matched.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Word or phrase to look for (case-insensitive).' },
        limit: { type: 'integer', minimum: 1, maximum: 50, description: 'How many meetings to return (default 10).' },
      },
      required: ['query'],
    },
  },
  {
    name: 'list_highlights',
    description: 'List the lines the user marked in their recorded meetings: action items, decisions, questions and plain highlights, with speaker, time, note and whether an action or question is done. Newest meeting first.',
    inputSchema: {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: ['action', 'decision', 'question', 'star'], description: 'Only this kind (default: all).' },
        open_only: { type: 'boolean', description: 'Only action items and questions that are not done yet.' },
        id: { type: 'string', description: 'Only this meeting.' },
      },
    },
  },
  {
    name: 'save_minutes_draft',
    description: 'Store a draft of the minutes of one meeting in nottee, for the user to edit and approve there. Use it only when the user asks for minutes. Read the meeting with get_transcript first. Write Markdown and follow the user\'s own template if they have one; otherwise use Summary, Decisions, Action items (with owner and date when they were said) and Open questions. Put in only what was said. The draft is not part of the transcript file until the user approves it. nottee must be running.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Meeting id from list_meetings ("latest" is not accepted here).' },
        minutes: { type: 'string', description: 'The minutes as Markdown, without the title of the meeting.' },
      },
      required: ['id', 'minutes'],
    },
  },
];

// The app that started this server, as it calls itself. Shown with a draft.
let client = '';
function clientName(info) {
  const name = String((info && (info.title || info.name)) || '').trim();
  return /claude/i.test(name) ? 'Claude' : /codex/i.test(name) ? 'Codex' : name.slice(0, 40);
}

// Ask the running hub to do something. It is asked first to prove that it
// holds the same key (as the app does), so a program that took its port gets
// neither the key nor the text.
async function askHub(method, pathname, body) {
  const down = 'nottee is not running, so the draft was not saved. Ask the user to start nottee, then try again.';
  const { port } = configFile.load();
  let key;
  try { key = fs.readFileSync(configFile.keyFilePath(port), 'utf8').trim(); } catch { throw new Error(down); }
  const base = `http://127.0.0.1:${port}`;
  let ours;
  try { ours = await configFile.hubHoldsKey(base, key); } catch { throw new Error(down); }
  if (!ours) {
    throw new Error(`Another program answers on nottee's port ${port}, so the draft was not sent.`);
  }
  const res = await fetch(`${base}${pathname}`, {
    method, headers: { 'X-Nottee-Key': key, 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(15000),
  });
  const answer = await res.json().catch(() => ({}));
  if (res.status === 404 && answer.error === 'Not found') throw new Error('The nottee that is running is older than 1.7.0 and keeps no minutes. Ask the user to update it.');
  if (!res.ok) throw new Error(answer.error || `nottee answered ${res.status}`);
  return answer;
}

function describe(m) {
  const when = new Date(m.startedAt);
  // The date and the time both in this PC's time zone, like the filters.
  const date = Number.isNaN(when.getTime()) ? 'unknown date' : `${localDay(m.startedAt)} ${format.clock(m.startedAt).slice(0, 5)}`;
  return `- ${m.title} | ${date} | ${m.minutes} min | ${m.wordCount} words | speakers: ${m.speakers.join(', ') || 'none'}${m.status === 'live' ? ' | IN PROGRESS' : ''}${m.minutesState ? ` | minutes: ${m.minutesState === 'draft' ? 'draft, not approved' : 'approved'}` : ''} | texts: ${m.texts.join(', ') || 'none'} | id: ${m.id}`;
}

function localDay(iso) {
  const d = new Date(iso);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function callTool(name, args = {}) {
  const store = openStore();
  if (name === 'list_meetings') {
    let meetings = store.list();
    if (args.from) meetings = meetings.filter((m) => localDay(m.startedAt) >= String(args.from));
    if (args.to) meetings = meetings.filter((m) => localDay(m.startedAt) <= String(args.to));
    const total = meetings.length;
    meetings = meetings.slice(0, Math.min(200, Math.max(1, Number(args.limit) || 20)));
    if (!total) return 'No meetings found. Transcripts appear here after a Google Meet call with the nottee browser extension installed.';
    return `${total} meeting(s)${total > meetings.length ? `, showing the ${meetings.length} most recent` : ''}:\n${meetings.map(describe).join('\n')}`;
  }
  if (name === 'get_transcript') {
    const wanted = String(args.id || '').trim();
    const id = wanted === 'latest' || !wanted ? (store.list()[0] || {}).id : wanted;
    const meeting = id && store.get(id);
    if (!meeting) throw new Error(`No meeting with id "${wanted}". Call list_meetings to see the available ids.`);
    if (args.version === undefined || args.version === null || args.version === '') return store.markdown(meeting);
    const version = String(args.version);
    if (!v2view.TEXTS.includes(version)) throw new Error(`There is no text called "${version}". Ask for ${v2view.TEXTS.join(', ')}.`);
    const text = store.text(meeting, version);
    // A missing text is an answer, not a fault.
    if (!text) {
      const has = v2view.textsOf(meeting);
      return `This meeting has no ${v2view.TEXT_LABELS[version]}. ${v2view.whyNoText(meeting, version)} ${has.length ? `It has: ${has.join(', ')}.` : 'It has no text at all.'}`;
    }
    return format.toMarkdown(text, { myName: configFile.load().myName || '' });
  }
  if (name === 'search_transcripts') {
    const query = String(args.query || '').trim();
    if (!query) throw new Error('Give a word or phrase to search for.');
    const results = store.search(query, Math.min(50, Math.max(1, Number(args.limit) || 10)));
    if (!results.length) return `Nothing matches "${query}".`;
    return results.map((m) => {
      const hits = m.hits.map((hit) => `    [${format.clock(hit.at)}] ${hit.speaker}: ${hit.snippet}`).join('\n');
      return `${describe(m)}\n${hits || '    (matched in the title)'}`;
    }).join('\n\n');
  }
  if (name === 'list_highlights') {
    let marks = v2view.allHighlights(store, { myName: configFile.load().myName || '' });
    if (args.id) marks = marks.filter((m) => m.meeting === String(args.id));
    if (args.kind) marks = marks.filter((m) => m.kind === String(args.kind));
    if (args.open_only === true) marks = marks.filter((m) => v2view.canBeDone(m.kind) && !m.done);
    if (!marks.length) return 'No marked lines found.';
    const flat = (text) => String(text || '').replace(/\s+/g, ' ').trim();
    const shown = marks.slice(0, 300);
    const out = [`${marks.length} marked line(s)${marks.length > shown.length ? `, showing the first ${shown.length}` : ''}:`];
    let last = '';
    for (const m of shown) {
      if (m.meeting !== last) { out.push('', `${m.title} | ${localDay(m.startedAt)} | id: ${m.meeting}`); last = m.meeting; }
      out.push(`- ${v2view.HIGHLIGHT_LABELS[m.kind]}${m.done ? ' (done)' : ''} at ${Math.floor(m.start / 60)}:${String(Math.floor(m.start % 60)).padStart(2, '0')}: ${m.speaker ? `${flat(m.speaker)}: ` : ''}${flat(m.text)}${m.note ? ` Note: ${flat(m.note)}` : ''}`);
    }
    return out.join('\n');
  }
  if (name === 'save_minutes_draft') {
    const id = String(args.id || '').trim();
    if (!Store.validId(id) || !store.get(id)) throw new Error(`No meeting with id "${id}". Call list_meetings to see the available ids.`);
    if (typeof args.minutes !== 'string' || !args.minutes.trim()) throw new Error('Give the text of the minutes.');
    return askHub('PUT', `/api/meetings/${id}/minutes/draft`, { text: args.minutes, from: 'claude', by: client })
      .then(() => 'The draft is saved. It is waiting in nottee, on the page of that meeting, for the user to edit and approve.');
  }
  throw Object.assign(new Error(`Unknown tool: ${name}`), { code: -32602 });
}

// The answer to one message, null for none, or a promise of the answer.
function handle(message) {
  const { id, method, params = {} } = message;
  const reply = (result) => ({ jsonrpc: '2.0', id, result });
  const fail = (code, text) => ({ jsonrpc: '2.0', id, error: { code, message: text } });
  const toolError = (err) => reply({ content: [{ type: 'text', text: err.message }], isError: true });
  const isRequest = id !== undefined && id !== null;

  switch (method) {
    case 'initialize': {
      const asked = params.protocolVersion;
      client = clientName(params.clientInfo);
      return reply({
        protocolVersion: SUPPORTED.includes(asked) ? asked : SUPPORTED[0],
        capabilities: { tools: {} },
        serverInfo: { name: 'nottee', title: 'nottee meeting transcripts', version: VERSION },
        instructions: 'Transcripts of the user\'s Google Meet calls, captured locally by nottee. Use list_meetings or search_transcripts to find a meeting, then get_transcript to read it; it gives the final text unless you ask for the transcribed one or the captions. list_highlights gives the lines the user marked, such as action items. When the user asks for minutes, hand them over with save_minutes_draft.',
      });
    }
    case 'ping':
      return reply({});
    case 'tools/list':
      return reply({ tools: TOOLS });
    case 'tools/call': {
      if (!TOOLS.some((tool) => tool.name === params.name)) return fail(-32602, `Unknown tool: ${params.name}`);
      try {
        const done = (text) => reply({ content: [{ type: 'text', text }], isError: false });
        const answer = callTool(params.name, params.arguments || {});
        return typeof answer === 'string' ? done(answer) : answer.then(done, toolError);
      } catch (err) {
        return toolError(err);
      }
    }
    case 'resources/list':
      return reply({ resources: [] });
    case 'prompts/list':
      return reply({ prompts: [] });
    default:
      // Notifications need no answer; unknown requests get "method not found",
      // which also tells newer clients to fall back to the initialize handshake.
      return isRequest ? fail(-32601, `Method not found: ${method}`) : null;
  }
}

function main() {
  const waiting = new Set(); // answers that still depend on the hub
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on('line', (line) => {
    if (!line.trim()) return;
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } })}\n`);
      return;
    }
    for (const one of Array.isArray(message) ? message : [message]) {
      let response;
      try {
        // Valid JSON that is not a request (a number, null, a string) must
        // get an error back, not end the server.
        if (!one || typeof one !== 'object' || Array.isArray(one)) throw new Error('not a JSON-RPC message');
        response = handle(one);
      } catch (err) {
        console.error(`[nottee-mcp] ${err && err.message}`);
        const id = one && typeof one === 'object' && (typeof one.id === 'string' || typeof one.id === 'number') ? one.id : null;
        response = { jsonrpc: '2.0', id, error: { code: -32600, message: 'Invalid request' } };
      }
      if (response instanceof Promise) {
        const sent = response.then((late) => process.stdout.write(`${JSON.stringify(late)}\n`)).finally(() => waiting.delete(sent));
        waiting.add(sent);
      } else if (response) process.stdout.write(`${JSON.stringify(response)}\n`);
    }
  });
  rl.on('close', () => { Promise.allSettled([...waiting]).then(() => process.exit(0)); });
}

if (require.main === module) main();

module.exports = { handle, callTool, TOOLS };
