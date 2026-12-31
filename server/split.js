// One recording, several meetings: the owner says where one meeting ends and
// the next begins, and each part becomes a meeting of its own.
//
// Why it is needed: a Meet link that is joined again within ten minutes
// continues the same meeting, and staying in the call between two meetings
// does too. nottee never splits by itself; it only offers places.
//
// The original is the safety net. The parts are made next to it, and only when
// all of them are complete does it move to the trash, whole. joinAgain() takes
// it back from there. A journal in data/splitting says how far a split came, so
// that one that was cut off by a crash is undone or finished at the next start.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const giving = require('./give.js');
const v2view = require('./v2view.js');

const SHORTEST_S = 1;
const MOST_PARTS = 50;
const GRID_S = 0.02;                // a compressed track can only be cut between its packets
const SPARE_BYTES = 1024 ** 3;      // stays free on the disk
const TIMEOUT_MS = 15 * 60000;
const REJOIN_MS = 60 * 60 * 1000;   // the same limit as LATE_PUSH_MS in store.js

const fail = (status, message) => Object.assign(new Error(message), { status });
const pause = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
const round3 = (n) => Math.round(n * 1000) / 1000;
const plain = (name) => typeof name === 'string' && /^[^\\/:]+$/.test(name) && name !== '.' && name !== '..';

// The part that holds most of a stretch of time. What lies outside the
// recording belongs to the nearest part.
function ownerOf(parts, start, end) {
  let best = -1;
  let most = 0;
  parts.forEach((p, i) => {
    const inside = Math.min(end, p.end) - Math.max(start, p.start);
    if (inside > most) { most = inside; best = i; }
  });
  if (best >= 0) return best;
  const at = parts.findIndex((p) => start < p.end);
  return at < 0 ? parts.length - 1 : at;
}

// What one part takes from the meeting. `parts` are all of them, also those
// the owner does not keep: a line that belongs there is not in this one.
function takePart(meeting, parts, index, { id, withMinutes, samples = {}, tracks = {} }) {
  const part = parts[index];
  const length = round3(part.end - part.start);
  const base = Date.parse((meeting.audio && meeting.audio.startedAt) || meeting.startedAt);
  const time = (seconds) => new Date(base + seconds * 1000).toISOString();
  const shift = (t) => round3(Math.max(0, Math.min(length, t - part.start)));
  const moved = (one) => ({ ...one, start: shift(one.start), end: shift(one.end) });
  const mine = (list) => (list || []).filter((one) => ownerOf(parts, one.start, one.end) === index);
  // Stretches of time (turns, cuts) are cut at the border instead.
  const clipped = (list) => (list || []).filter((one) => Math.min(one.end, part.end) - Math.max(one.start, part.start) > 0.001).map(moved);

  const out = JSON.parse(JSON.stringify(meeting));
  for (const key of ['drive', 'mdFile', 'mirrorFile', 'splitFrom', 'minutes', 'minutesDraft', 'speakerCount', 'versions']) delete out[key];
  Object.assign(out, { id, title: part.title, titleEdited: true, startedAt: time(part.start), endedAt: time(part.end), status: 'ended', updatedAt: new Date().toISOString() });

  const spans = new Map(v2view.captionSpans(meeting).map((s) => [s.entry, s]));
  out.entries = (meeting.entries || []).filter((e) => {
    const span = spans.get(e);
    const from = span ? span.from : (Date.parse(e.at) - base) / 1000;
    return ownerOf(parts, from, span ? span.to : from) === index;
  });
  const word = (w) => (Array.isArray(w) ? [shift(w[0]), shift(w[1]), ...w.slice(2)] : { ...w, start: shift(w.start), end: shift(w.end) });
  if (meeting.segments) out.segments = mine(meeting.segments).map((s) => ({ ...moved(s), words: (s.words || []).map(word) }));
  for (const key of ['original', 'highlights', 'reviewArchive']) if (meeting[key]) out[key] = mine(meeting[key]).map(moved);
  if (meeting.missed) out.missed = mine(meeting.missed).map((m) => ({ ...moved(m), options: (m.options || []).map((o) => ({ ...o, words: (o.words || []).map(word) })) }));
  for (const key of ['turns', 'overlaps', 'cuts', 'mutes', 'silences']) if (meeting[key]) out[key] = clipped(meeting[key]);
  if (meeting.moments) out.moments = meeting.moments.filter((m) => ownerOf(parts, m.t, m.t) === index).map((m) => ({ ...m, t: shift(m.t) }));

  if (meeting.clusters) {
    out.clusters = {};
    const seconds = {};
    for (const t of (out.turns && out.turns.length ? out.turns : (out.segments || []).filter((s) => s.track === 'system'))) seconds[t.cluster] = (seconds[t.cluster] || 0) + t.end - t.start;
    const used = new Set([...(out.segments || []).map((s) => String(s.cluster)), ...Object.keys(seconds)]);
    for (const [key, c] of Object.entries(meeting.clusters)) if (used.has(key)) out.clusters[key] = { ...c, seconds: Math.round((seconds[key] || 0) * 10) / 10, samples: samples[key] || 0 };
  }

  const kinds = Object.values(tracks);
  out.audio = {
    ...meeting.audio,
    clean: undefined, // the copy without the echo stays with the whole recording
    startedAt: time(part.start), durationMs: Math.round(length * 1000),
    mic: tracks.mic || null, system: tracks.system || null,
    format: kinds.length && kinds.every((name) => name.endsWith('.opus')) ? 'opus' : 'flac',
    warnings: ((meeting.audio && meeting.audio.warnings) || []).filter((w) => w !== 'late-start' || index === 0),
  };
  if (withMinutes) for (const key of ['minutes', 'minutesDraft']) if (meeting[key]) out[key] = meeting[key];
  return out;
}

function createSplit({ store, call, ready, audioDir, refuse, undo, made, silenced }) {
  const staging = (id = '') => path.join(store.dataDir, 'splitting', id);
  const journalFile = (id) => path.join(staging(id), 'journal.json');
  const note = (id, journal) => { fs.writeFileSync(`${journalFile(id)}.tmp`, JSON.stringify(journal), { flush: true }); fs.renameSync(`${journalFile(id)}.tmp`, journalFile(id)); };
  const chainOf = (meeting) => (meeting.splitFrom && meeting.splitFrom.chain) || [];
  const newId = (at, meeting) => {
    const pad = (n) => String(n).padStart(2, '0');
    const kind = String(meeting.code || (meeting.platform === 'import' ? 'import' : 'part')).replace(/[^A-Za-z0-9-]/g, '').slice(0, 40) || 'part';
    return `${at.getFullYear()}${pad(at.getMonth() + 1)}${pad(at.getDate())}-${pad(at.getHours())}${pad(at.getMinutes())}-${kind}-${crypto.randomBytes(3).toString('hex')}`;
  };
  let running = '';

  // A folder that something still reads (the window plays the recording, a
  // virus scanner) cannot be moved on Windows for a moment.
  async function move(from, to) {
    for (let attempt = 0; ; attempt += 1) {
      try { return fs.renameSync(from, to); } catch (err) {
        if (attempt >= 20 || err.code === 'ENOENT') throw err;
        await pause(250);
      }
    }
  }

  function wanted(meeting, input) {
    const total = ((meeting.audio && meeting.audio.durationMs) || 0) / 1000;
    const borders = Array.isArray(input.borders) ? input.borders.map((b) => (typeof b === 'number' ? round3(Math.round(b / GRID_S) * GRID_S) : NaN)) : [];
    if (!borders.length || borders.length >= MOST_PARTS || !borders.every(Number.isFinite)) throw fail(400, `Choose where to split: between 1 and ${MOST_PARTS - 1} places.`);
    const edges = [0, ...borders, total];
    for (let i = 1; i < edges.length; i += 1) if (edges[i] - edges[i - 1] < SHORTEST_S) throw fail(400, 'Each part must be at least one second long, and the places must be in order of time.');
    const given = Array.isArray(input.parts) ? input.parts : [];
    if (given.length !== borders.length + 1) throw fail(400, 'Say for each part what to do with it.');
    const parts = given.map((p, i) => ({ start: edges[i], end: edges[i + 1], keep: Boolean(p && p.keep), title: String((p && p.title) || '').replace(/\s+/g, ' ').trim().slice(0, 200) || meeting.title || 'Meeting' }));
    if (!parts.some((p) => p.keep)) throw fail(400, 'Keep at least one part as a meeting.');
    const hasMinutes = Boolean(meeting.minutes || meeting.minutesDraft);
    const minutesTo = Number.isInteger(input.minutesTo) ? input.minutesTo : -1;
    if (hasMinutes && !(parts[minutesTo] && parts[minutesTo].keep)) throw fail(400, 'Choose which part gets the minutes.');
    return { parts, minutesTo };
  }

  async function split(id, input) {
    const meeting = store.get(id);
    if (!meeting) throw fail(404, 'Meeting not found');
    if (running) throw fail(409, 'Another recording is being split. Try again when it has finished.');
    const why = refuse(meeting);
    if (why) throw fail(409, why);
    const { parts, minutesTo } = wanted(meeting, input || {});
    running = id;
    const stamp = Date.now();
    const keep = parts.map((p, index) => ({ ...p, index })).filter((p) => p.keep);
    const base = Date.parse(meeting.audio.startedAt || meeting.startedAt);
    for (const p of keep) p.id = newId(new Date(base + p.start * 1000), meeting);
    const trash = { json: `${id}.${stamp}.json`, audio: `${id}.${stamp}.audio` };
    const journal = { id, trash, parts: keep.map((p) => ({ meeting: p.id, start: p.start, end: p.end })) };
    let audioMoved = false;
    try {
      await ready();
      if (fs.existsSync(journalFile(id))) await settle();
      if (fs.existsSync(staging(id))) throw fail(409, 'An earlier split of this meeting is not finished yet. Try again in a moment.');
      const size = fs.readdirSync(audioDir(id)).reduce((sum, name) => sum + fs.statSync(path.join(audioDir(id), name)).size, 0);
      const { bavail, bsize } = fs.statfsSync(store.dataDir);
      if (bavail * bsize < size * 1.2 + SPARE_BYTES) throw fail(507, 'There is not enough room on the disk: while a recording is split, it is there twice.');
      fs.mkdirSync(staging(id), { recursive: true });
      note(id, journal);
      const sound = await call('POST', '/split', { dir: audioDir(id), parts: keep.map((p) => ({ dir: path.join(staging(id), p.id), start: p.start, end: p.end, startedAt: new Date(base + p.start * 1000).toISOString() })) }, TIMEOUT_MS);
      if (!store.get(id)) throw fail(409, 'The meeting was deleted meanwhile.');
      await move(audioDir(id), path.join(store.trashDir, trash.audio)).catch(() => { throw fail(409, 'The recording is in use by another program. Nothing was changed. Try again in a moment.'); });
      audioMoved = true;
      // From here to the end of the block nothing waits, so nothing else in
      // the hub can come in between. The meeting is read again: what the owner
      // changed while the sound was cut goes along.
      const now = store.get(id);
      if (!now) throw fail(409, 'The meeting was deleted meanwhile.');
      const seq = Math.max(-1, ...(now.entries || []).map((e) => e.seq), now.splitFrom ? now.splitFrom.seq : -1);
      const origin = { id, title: now.title || '', at: new Date(stamp).toISOString(), chain: [...chainOf(now), id], seq, ended: new Date(base + parts.at(-1).end * 1000).toISOString(), trash, parts: journal.parts };
      const files = keep.map((p, i) => {
        const part = takePart(now, parts, p.index, { id: p.id, withMinutes: p.index === minutesTo, ...sound.parts[i] });
        part.splitFrom = { ...origin, start: p.start, end: p.end };
        return part;
      });
      // A copy of the record first: remove() below only tries to move it.
      fs.copyFileSync(store.filePath(id), path.join(store.trashDir, trash.json));
      for (const part of files) {
        fs.renameSync(path.join(staging(id), part.id), audioDir(part.id));
        store.write(part);
      }
      store.remove(id, stamp);
      audioMoved = false;
      undo.forget(id);
    } catch (err) {
      if (store.index.has(id)) {
        if (audioMoved) await move(path.join(store.trashDir, trash.audio), audioDir(id)).catch(() => {});
        rollBack(journal);
      }
      throw err;
    } finally {
      running = '';
    }
    // The names' voice samples follow; if the engine is gone, at its next start.
    await settle().catch((err) => console.error(`[nottee] The voice samples of a split meeting could not be moved yet: ${err.message}`));
    for (const p of keep) {
      store.emit('change', { type: 'created', id: p.id, status: 'ended' });
      made(p.id);
    }
    return { ids: keep.map((p) => p.id) };
  }

  // The meeting is still there: the parts that were begun go again. They are
  // copies that nobody has seen yet.
  function rollBack(journal) {
    for (const p of journal.parts) {
      if (store.index.has(p.meeting)) store.discard(p.meeting);
      fs.rmSync(audioDir(p.meeting), { recursive: true, force: true });
    }
    fs.rmSync(staging(journal.id), { recursive: true, force: true });
  }

  // What a split, or the way back, left behind. A journal is only believed when
  // it says what this program writes: it names folders that are moved or removed.
  const believed = (journal, name) => Boolean(journal && typeof journal === 'object' && journal.id === name && journal.trash
    && [journal.trash.json, journal.trash.audio].every((file) => plain(file) && file.startsWith(`${name}.`))
    && Array.isArray(journal.parts) && journal.parts.every((p) => p && store.constructor.validId(p.meeting) && p.meeting !== name));
  function journals() {
    let names;
    try { names = fs.readdirSync(staging()); } catch { return []; }
    const found = [];
    for (const name of names) {
      if (!store.constructor.validId(name)) continue;
      // No journal: the cutting had not begun, so nothing was moved.
      if (!fs.existsSync(journalFile(name))) { found.push({ id: name, empty: true }); continue; }
      let journal = null;
      try { journal = JSON.parse(fs.readFileSync(journalFile(name), 'utf8')); } catch { /* said below */ }
      if (believed(journal, name)) found.push(journal);
      else console.error(`[nottee] The notes about the split of ${name} cannot be read. Its folder in data/splitting was left alone.`);
    }
    return found;
  }

  // At the start of the hub, before anything else looks at the meetings.
  function recover() {
    for (const journal of journals()) {
      const { id } = journal;
      try {
        if (journal.empty) { fs.rmSync(staging(id), { recursive: true, force: true }); continue; }
        const aside = path.join(store.trashDir, journal.trash.audio);
        if (journal.back) {
          // The way back was cut off. With the record in place it only has to
          // be finished; without it the parts are still what counts.
          if (store.index.has(id)) finishBack(journal);
          else if (fs.existsSync(audioDir(id)) && !fs.existsSync(aside)) fs.renameSync(audioDir(id), aside);
          continue;                           // the voice samples: settle()
        }
        if (!store.index.has(id)) continue;   // done but for the voice samples: settle()
        if (!fs.existsSync(audioDir(id)) && fs.existsSync(aside)) fs.renameSync(aside, audioDir(id));
        rollBack(journal);
        console.error(`[nottee] The split of ${id} was cut off. The meeting is whole; the parts that were begun were removed.`);
      } catch (err) {
        console.error(`[nottee] The split of ${id} could not be cleaned up: ${err.message}`);
      }
    }
  }

  // The whole recording is a meeting again: its parts go to the trash.
  function finishBack(journal) {
    for (const p of journal.parts) if (store.index.has(p.meeting)) store.remove(p.meeting);
    try { fs.unlinkSync(path.join(store.trashDir, journal.trash.json)); } catch { /* a second copy in the trash harms nobody */ }
    fs.rmSync(staging(journal.id), { recursive: true, force: true });
  }

  // The last step of every split: the voice samples name their part. Doing it
  // twice changes nothing.
  async function settle() {
    for (const journal of journals()) {
      if (journal.empty || journal.id === running || store.index.has(journal.id)) continue;
      await call('POST', '/voices/split', { meeting: journal.id, parts: journal.parts });
      undo.forgetPeople();
      fs.rmSync(staging(journal.id), { recursive: true, force: true });
    }
  }

  const partsOf = (id) => store.list().filter((s) => s.splitFrom && s.splitFrom.id === id && !s.splitFrom.after);

  function origin(meeting) {
    const from = meeting.splitFrom;
    if (!from || from.after || !from.trash) return null;
    const { json, audio } = from.trash;
    const there = [json, audio].every((name) => plain(name) && name.startsWith(`${from.id}.`) && fs.existsSync(path.join(store.trashDir, name)));
    return { title: from.title, at: from.at, parts: partsOf(from.id).length, there };
  }

  // The way back: the original leaves the trash and the parts go there.
  async function joinAgain(partId) {
    const part = store.get(partId);
    const from = part && part.splitFrom;
    if (!from || from.after) throw fail(400, 'This meeting is not a part of a split recording.');
    if (running) throw fail(409, 'Another recording is being split. Try again when it has finished.');
    if (!store.constructor.validId(from.id) || store.index.has(from.id) || !origin(part).there) throw fail(409, 'The whole recording is no longer in the trash folder.');
    if ((from.parts || []).some((p) => partsOf(p.meeting).length)) throw fail(409, 'One of the parts was split again. Put that one back together first.');
    const parts = partsOf(from.id);
    for (const p of parts) { const why = refuse(store.get(p.id)); if (why) throw fail(409, `"${p.title}": ${why}`); }
    running = from.id;
    try {
      await ready();
      const jsonFile = path.join(store.trashDir, from.trash.json);
      const meeting = JSON.parse(fs.readFileSync(jsonFile, 'utf8'));
      if (meeting.id !== from.id) throw fail(409, 'The whole recording in the trash folder could not be read.');
      // Somebody who was deleted since then does not come back by this.
      const { people } = v2view.loadPeople(store.dataDir);
      const names = {};
      for (const [key, c] of Object.entries(meeting.clusters || {})) {
        if (c.personId && !people.has(c.personId)) Object.assign(c, { personId: null, labelSource: null, confidence: 0 });
        if (c.suggestion && !people.has(c.suggestion.personId)) c.suggestion = null;
        if (c.personId && c.labelSource && c.labelSource !== 'auto') names[key] = c.personId;
      }
      for (const s of meeting.segments || []) if (s.personId && !people.has(s.personId)) Object.assign(s, { personId: null, labelSource: null, confidence: 0 });
      // Lines that arrived after the split are only in the parts.
      const has = new Set(meeting.entries.map((e) => e.seq));
      for (const p of parts) for (const e of store.get(p.id).entries) if (e.seq > from.seq && !has.has(e.seq)) { has.add(e.seq); meeting.entries.push(e); }
      meeting.entries.sort((a, b) => a.seq - b.seq);

      // What was made silent in a part stays silent.
      const began = new Map((from.parts || []).map((p) => [p.meeting, Number(p.start) || 0]));
      giving.keepSilent(meeting, parts.map((p) => ({ meeting: store.get(p.id), start: began.get(p.id) || 0 })));

      const journal = { id: from.id, back: true, trash: from.trash, parts: from.parts };
      fs.mkdirSync(staging(from.id), { recursive: true });
      note(from.id, journal);
      let moved = false;
      try {
        await move(path.join(store.trashDir, from.trash.audio), audioDir(from.id)).catch(() => { throw fail(409, 'The whole recording is in use by another program. Nothing was changed. Try again in a moment.'); });
        moved = true;
        await call('POST', '/voices/join', { meeting: from.id, parts: from.parts, names });
        store.write(meeting);
      } catch (err) {
        // The journal stays: settle() gives the voice samples back to the parts.
        if (moved) await move(audioDir(from.id), path.join(store.trashDir, from.trash.audio)).catch(() => {});
        throw err;
      }
      undo.forgetPeople();
      finishBack(journal);
      // Nor is it a sample of anybody's voice.
      if (silenced && (meeting.silences || []).length) await silenced(from.id).catch(() => {});
      store.emit('change', { type: 'created', id: from.id, status: meeting.status });
      return { id: from.id };
    } finally {
      running = '';
      if (fs.existsSync(journalFile(from.id))) await settle().catch(() => {});
    }
  }

  // Late lines go to the part they were said in, each part written once. What
  // was said before the recording began belongs to the first part.
  function deliver(id, parts, lines) {
    const whole = store.index.has(id) ? id : '';   // put back together since
    const homes = new Map();
    let lost = 0;
    for (const e of lines) {
      const at = Date.parse(e.at);
      const home = whole || (parts.find((p) => at <= Date.parse(p.endedAt) && (at >= Date.parse(p.startedAt) || p.splitFrom.start === 0)) || {}).id;
      if (!home) lost += 1;
      else if (homes.has(home)) homes.get(home).push(e);
      else homes.set(home, [e]);
    }
    for (const [home, mine] of homes) {
      const meeting = store.get(home);
      const has = new Set(((meeting && meeting.entries) || []).map((e) => e.seq));
      const entries = mine.filter((e) => !has.has(Number(e.seq)));
      // Through ingest(), which cleans what comes from outside.
      if (meeting && entries.length) store.ingest({ id: home, status: 'ended', startedAt: meeting.startedAt, endedAt: meeting.endedAt, entries });
    }
    if (lost) console.error(`[nottee] ${lost} caption line(s) of ${id} came after it was split, for a part that was not kept.`);
  }

  // A push from the extension for a meeting that was split since. The
  // extension knows only the old id, and pushes everything it has.
  //   - What nottee has already is left alone: the old meeting is not made anew.
  //   - A line that came late goes to the part it was said in.
  //   - Lines from after the recording mean that the call went on: they become
  //     a meeting of their own, which is recorded like any other.
  // Answers what to give to store.ingest(), or { known } when nothing is new.
  function route(incoming) {
    if (incoming.id === running) throw fail(503, 'This meeting is being split. Try again in a moment.');
    const family = store.list().filter((s) => s.splitFrom && s.splitFrom.chain.includes(incoming.id));
    if (!family.length) return { push: incoming };
    const seen = Math.max(...family.map((s) => s.splitFrom.seq));
    const next = family.find((s) => s.splitFrom.after);
    const parts = family.filter((s) => !s.splitFrom.after);
    const ended = Math.max(...family.map((s) => Date.parse(s.splitFrom.ended) || 0));
    const fresh = (Array.isArray(incoming.entries) ? incoming.entries : []).filter((e) => e && Number.isInteger(Number(e.seq)) && Number(e.seq) > seen);
    const late = [];
    const after = [];
    for (const e of fresh) (Date.parse(e.at) <= ended ? late : after).push(e);
    if (late.length) deliver(incoming.id, parts, late);
    const joined = incoming.status !== 'ended' && Date.now() - ended < REJOIN_MS;
    if (!next && !after.length && !joined) return { known: (parts[0] || family[0]).id };
    const startedAt = next ? next.startedAt : (after[0] && after[0].at) || new Date().toISOString();
    const id = next ? next.id : newId(new Date(startedAt), incoming);
    return { push: { ...incoming, id, startedAt, entries: after }, mark: next ? null : { id: incoming.id, chain: [incoming.id], seq: seen, after: true, ended: new Date(ended).toISOString() } };
  }

  return { split, joinAgain, route, recover, settle, origin, running: () => running };
}

module.exports = { createSplit, takePart, ownerOf };
