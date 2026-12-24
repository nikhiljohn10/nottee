#!/usr/bin/env node
'use strict';
// nottee MCP server: lets Claude (or any MCP client) list, search and read your
// meeting transcripts. Speaks JSON-RPC over stdio, one message per line.
// It reads the transcript files directly, so the hub does not need to be running.
//
// Claude desktop config (claude_desktop_config.json):
//   { "mcpServers": { "nottee": { "command": "node", "args": ["<path>/mcp/server.js"] } } }

const readline = require('node:readline');
const configFile = require('../server/config');
const format = require('../server/format');
const { Store } = require('../server/store');

const VERSION = require('../package.json').version;
const SUPPORTED = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];

// stdout carries the protocol; anything human-readable goes to stderr.
console.log = (...args) => console.error(...args);

function openStore() {
  // Re-read on every call so new meetings and changed settings show up at once.
  const config = configFile.load();
  return { config, store: new Store(config.dataDir, () => ({ ...config, mirrorDir: '' })) };
}

const TOOLS = [
  {
    name: 'list_meetings',
    description: 'List recorded Google Meet transcripts, newest first. Returns id, title, date, duration, speakers and word count for each. Use the id with get_transcript.',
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
    description: 'Get the full transcript of one meeting as Markdown, with speaker names and timestamps. Pass an id from list_meetings or search_transcripts, or "latest" for the most recent meeting.',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string', description: 'Meeting id, or "latest".' } },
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
];

function describe(m) {
  const when = new Date(m.startedAt);
  // The date and the time both in this PC's time zone, like the filters.
  const date = Number.isNaN(when.getTime()) ? 'unknown date' : `${localDay(m.startedAt)} ${format.clock(m.startedAt).slice(0, 5)}`;
  return `- ${m.title} | ${date} | ${m.minutes} min | ${m.wordCount} words | speakers: ${m.speakers.join(', ') || 'none'}${m.status === 'live' ? ' | IN PROGRESS' : ''} | id: ${m.id}`;
}

function localDay(iso) {
  const d = new Date(iso);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function callTool(name, args = {}) {
  const { store } = openStore();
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
    return store.markdown(meeting);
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
  throw Object.assign(new Error(`Unknown tool: ${name}`), { code: -32602 });
}

function handle(message) {
  const { id, method, params = {} } = message;
  const reply = (result) => ({ jsonrpc: '2.0', id, result });
  const fail = (code, text) => ({ jsonrpc: '2.0', id, error: { code, message: text } });
  const isRequest = id !== undefined && id !== null;

  switch (method) {
    case 'initialize': {
      const asked = params.protocolVersion;
      return reply({
        protocolVersion: SUPPORTED.includes(asked) ? asked : SUPPORTED[0],
        capabilities: { tools: {} },
        serverInfo: { name: 'nottee', title: 'nottee meeting transcripts', version: VERSION },
        instructions: 'Transcripts of the user\'s Google Meet calls, captured locally by nottee. Use list_meetings or search_transcripts to find a meeting, then get_transcript to read it.',
      });
    }
    case 'ping':
      return reply({});
    case 'tools/list':
      return reply({ tools: TOOLS });
    case 'tools/call': {
      if (!TOOLS.some((tool) => tool.name === params.name)) return fail(-32602, `Unknown tool: ${params.name}`);
      try {
        return reply({ content: [{ type: 'text', text: callTool(params.name, params.arguments || {}) }], isError: false });
      } catch (err) {
        return reply({ content: [{ type: 'text', text: err.message }], isError: true });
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
      if (response) process.stdout.write(`${JSON.stringify(response)}\n`);
    }
  });
  rl.on('close', () => process.exit(0));
}

if (require.main === module) main();

module.exports = { handle, callTool, TOOLS };
