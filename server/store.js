'use strict';
// File-based transcript store. One JSON file per meeting is the source of truth;
// a Markdown copy is kept next to it for humans, Drive sync and Claude.
//
//   <dataDir>/meetings/<id>.json     canonical record
//   <dataDir>/transcripts/<name>.md  readable copy, rewritten on every change
//   <dataDir>/trash/                 deleted meetings land here, nothing is erased

const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const format = require('./format');
const v2view = require('./v2view');
const { stateOf: minutesState } = require('./minutes');

const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{5,99}$/;

// An ended meeting is not re-opened by a push that comes this long after it
// ended and brings nothing new (see ingest()).
const LATE_PUSH_MS = 60 * 60 * 1000;

// A file name read from a stored meeting (a restored backup can hold
// anything): only a bare name is ever joined to a folder.
const plainName = (name) => typeof name === 'string' && name !== '' && !/[\\/:]/.test(name) && path.basename(name) === name && name !== '.' && name !== '..';
// The meeting's address becomes a link in the window: web addresses only.
const webAddress = (value) => {
  try { return value && new URL(value).protocol === 'https:' ? value : undefined; } catch { return undefined; }
};

// The most caption lines one meeting keeps. Ten hours of talk without a
// pause are about 20,000.
const MAX_ENTRIES = 50000;

class Store extends EventEmitter {
  constructor(dataDir, getConfig = () => ({})) {
    super();
    this.getConfig = getConfig;
    this.index = new Map();
    this.open(dataDir);
  }

  open(dataDir) {
    this.dataDir = path.resolve(dataDir);
    this.meetingsDir = path.join(this.dataDir, 'meetings');
    this.transcriptsDir = path.join(this.dataDir, 'transcripts');
    this.trashDir = path.join(this.dataDir, 'trash');
    for (const dir of [this.meetingsDir, this.transcriptsDir, this.trashDir]) fs.mkdirSync(dir, { recursive: true });
    this.index.clear();
    for (const file of fs.readdirSync(this.meetingsDir)) {
      if (!file.endsWith('.json')) continue;
      try {
        const meeting = JSON.parse(fs.readFileSync(path.join(this.meetingsDir, file), 'utf8'));
        if (meeting && ID_PATTERN.test(meeting.id || '')) this.index.set(meeting.id, this.summarize(meeting));
      } catch (err) {
        console.error(`[nottee] Skipping unreadable ${file}: ${err.message}`);
      }
    }
  }

  static validId(id) {
    return typeof id === 'string' && ID_PATTERN.test(id);
  }

  filePath(id) {
    if (!Store.validId(id)) throw Object.assign(new Error('Invalid meeting id'), { status: 400 });
    return path.join(this.meetingsDir, `${id}.json`);
  }

  get(id) {
    if (!Store.validId(id) || !this.index.has(id)) return null;
    try {
      return JSON.parse(fs.readFileSync(this.filePath(id), 'utf8'));
    } catch {
      return null;
    }
  }

  // The stored record for a push from the extension, or null when there is
  // none yet. Unlike get(), this never mistakes "could not be read" for "does
  // not exist": writing a fresh record then would wipe the transcript, the
  // labels and the checks of that meeting.
  //   - A file another program holds for a moment (antivirus, a sync tool) is
  //     tried again, and if it stays unreadable the push is refused. The
  //     extension keeps the meeting and pushes it again later.
  //   - A file whose content is damaged for good (cut short by a power cut)
  //     is moved to the trash folder under a name that says so, and the
  //     meeting starts again from the push. Nothing is erased.
  forIngest(id) {
    const file = this.filePath(id);
    let problem = null;
    for (let attempt = 0; attempt < 4; attempt += 1) {
      if (attempt) pause(60);
      let text;
      try {
        text = fs.readFileSync(file, 'utf8');
      } catch (err) {
        if (err.code === 'ENOENT') return null;
        problem = { damaged: false, err };
        continue;
      }
      try {
        const meeting = JSON.parse(text);
        if (meeting && meeting.id === id) return meeting;
        problem = { damaged: true, err: new Error('it does not hold this meeting') };
      } catch (err) {
        problem = { damaged: true, err };
      }
    }
    if (problem.damaged) {
      const aside = path.join(this.trashDir, `${id}.${Date.now()}.damaged.json`);
      try {
        fs.renameSync(file, aside);
        console.error(`[nottee] The stored meeting ${id} was damaged (${problem.err.message}). It was moved to ${aside} and the meeting starts again from what the browser sent.`);
        this.index.delete(id);
        return null;
      } catch (err) {
        problem = { damaged: false, err };
      }
    }
    throw Object.assign(new Error(`The stored meeting could not be read (${problem.err.message}). Nothing was changed; it will be tried again.`), { status: 503 });
  }

  list() {
    return [...this.index.values()].sort((a, b) => String(b.startedAt).localeCompare(String(a.startedAt)));
  }

  // The meeting as people read it: the Whisper lines stand in for Meet's
  // captions. A meeting without a Whisper transcript (not recorded, or not
  // transcribed yet) is read from its captions. Always a copy: the stored
  // record keeps both.
  effective(meeting) {
    const config = this.getConfig();
    if (!v2view.hasTranscript(meeting)) return v2view.spokenCaptions(meeting, config.myName || '');
    return v2view.asCaptionShape(meeting, { myName: config.myName || '', dataDir: this.dataDir });
  }

  // One of the meeting's three texts by name ('final', 'transcribed' or
  // 'captions'), or null when it does not have it.
  text(meeting, version) {
    return v2view.textVersion(meeting, version, { myName: this.getConfig().myName || '', dataDir: this.dataDir });
  }

  summarize(meeting) {
    return summarize(this.effective(meeting), this.getConfig().myName || '', meeting);
  }

  // Change a stored meeting in place (v2 uses this for audio, segments and
  // labels). `change` receives the record and may return false to skip saving.
  mutate(id, change) {
    const meeting = this.get(id);
    if (!meeting) return null;
    if (change(meeting) === false) return meeting;
    this.write(meeting);
    this.emit('change', { type: 'updated', id, status: meeting.status });
    return meeting;
  }

  // Mark a live meeting as still active without rewriting its files.
  touch(id) {
    const summary = this.index.get(id);
    if (summary) summary.updatedAt = new Date().toISOString();
  }

  // Take back a meeting that was only just made and that nobody has seen
  // (server/split.js). Everything else goes through remove().
  discard(id) {
    const meeting = this.get(id);
    removeQuietly(this.filePath(id));
    if (meeting && plainName(meeting.mdFile)) removeQuietly(path.join(this.transcriptsDir, meeting.mdFile));
    this.index.delete(id);
  }

  // Merge a snapshot pushed by the extension into what we already have.
  // Entries are keyed by `seq`, so pushing the same snapshot twice is harmless
  // and a partial push never loses lines that arrived earlier.
  ingest(incoming) {
    if (!incoming || !Store.validId(incoming.id)) throw Object.assign(new Error('Invalid meeting id'), { status: 400 });
    const now = new Date().toISOString();
    const existing = this.forIngest(incoming.id);
    const meeting = existing || {
      id: incoming.id,
      platform: 'google-meet',
      createdAt: now,
      entries: [],
      speakerAliases: {},
    };

    const text = (v, max) => (typeof v === 'string' ? format.wellFormed(v.slice(0, max)) : undefined);
    const endedBefore = meeting.endedAt;
    const fields = {
      code: text(incoming.code, 60),
      url: webAddress(text(incoming.url, 500)),
      browser: text(incoming.browser, 40),
      selfName: text(incoming.selfName, 120),
      startedAt: validDate(incoming.startedAt),
      endedAt: validDate(incoming.endedAt),
    };
    for (const [key, value] of Object.entries(fields)) if (value) meeting[key] = value;
    if (!meeting.startedAt) meeting.startedAt = now;
    // A title typed in the GUI always wins over the one read from the Meet tab.
    const incomingTitle = text(incoming.title, 200);
    if (incomingTitle && !meeting.titleEdited) meeting.title = incomingTitle;

    const bySeq = new Map((Array.isArray(meeting.entries) ? meeting.entries : []).map((e) => [e.seq, e]));
    let added = 0;
    for (const raw of Array.isArray(incoming.entries) ? incoming.entries : []) {
      const seq = Number(raw && raw.seq);
      if (!Number.isInteger(seq) || seq < 0) continue;
      // A meeting does not grow without end, whoever pushes it.
      if (!bySeq.has(seq) && bySeq.size >= MAX_ENTRIES) continue;
      if (!bySeq.has(seq)) added += 1;
      const entry = {
        seq,
        speaker: text(raw.speaker, 120) || 'Unknown',
        text: text(raw.text, 20000) || '',
        at: validDate(raw.at) || now,
        end: validDate(raw.end) || validDate(raw.at) || now,
      };
      bySeq.set(seq, entry);
    }
    meeting.entries = [...bySeq.values()].sort((a, b) => a.seq - b.seq);

    const wasEnded = meeting.status === 'ended';
    // A push that still says "live" re-opens an ended meeting: that is how a
    // meeting that was left and joined again continues. The extension does
    // that within ten minutes. A push that arrives much later and brings no
    // new line is an old snapshot (the browser was closed during the meeting
    // and opened again the next day): the meeting stays ended, so nothing
    // starts recording for it.
    const endedAgo = wasEnded ? Date.now() - Date.parse(endedBefore || meeting.updatedAt || now) : 0;
    const lateEcho = wasEnded && incoming.status !== 'ended' && added === 0 && endedAgo > LATE_PUSH_MS;
    if (lateEcho && endedBefore) meeting.endedAt = endedBefore;
    meeting.status = incoming.status === 'ended' || lateEcho ? 'ended' : 'live';
    if (meeting.status === 'ended' && !meeting.endedAt) meeting.endedAt = now;
    if (meeting.status === 'live') delete meeting.endedAt;
    meeting.updatedAt = now;

    this.write(meeting);
    this.emit('change', { type: existing ? 'updated' : 'created', id: meeting.id, status: meeting.status });
    if (meeting.status === 'ended' && !wasEnded) this.emit('ended', meeting);
    return meeting;
  }

  update(id, patch) {
    const meeting = this.get(id);
    if (!meeting) return null;
    if (typeof patch.title === 'string') {
      meeting.title = patch.title.trim().slice(0, 200);
      meeting.titleEdited = true;
    }
    if (patch.speakerAliases && typeof patch.speakerAliases === 'object') {
      const aliases = {};
      for (const [from, to] of Object.entries(patch.speakerAliases)) {
        if (typeof to === 'string' && to.trim() && to.trim() !== from) aliases[String(from).slice(0, 120)] = to.trim().slice(0, 120);
      }
      meeting.speakerAliases = aliases;
    }
    if (patch.drive && typeof patch.drive === 'object') meeting.drive = { ...(meeting.drive || {}), ...patch.drive };
    if (patch.status === 'ended' && meeting.status !== 'ended') {
      meeting.status = 'ended';
      meeting.endedAt = patch.endedAt || meeting.updatedAt || new Date().toISOString();
    }
    this.write(meeting);
    this.emit('change', { type: 'updated', id, status: meeting.status });
    return meeting;
  }

  remove(id, stamp = Date.now()) {
    const meeting = this.get(id);
    if (!meeting) return false;
    moveQuietly(this.filePath(id), path.join(this.trashDir, `${id}.${stamp}.json`));
    if (plainName(meeting.mdFile)) moveQuietly(path.join(this.transcriptsDir, meeting.mdFile), path.join(this.trashDir, `${stamp} ${meeting.mdFile}`));
    this.index.delete(id);
    this.emit('change', { type: 'deleted', id });
    return true;
  }

  search(query, limit = 50) {
    const needle = String(query || '').trim().toLowerCase();
    if (!needle) return [];
    const myName = this.getConfig().myName || '';
    const results = [];
    for (const summary of this.list()) {
      const stored = this.get(summary.id);
      if (!stored) continue;
      const meeting = this.effective(stored);
      const hits = [];
      for (const entry of meeting.entries) {
        const speaker = format.speakerName(meeting, entry.speaker, myName);
        const hay = `${speaker} ${entry.text}`.toLowerCase();
        const at = hay.indexOf(needle);
        if (at === -1) continue;
        const pos = Math.max(0, entry.text.toLowerCase().indexOf(needle));
        const from = Math.max(0, pos - 70);
        const snippet = (from > 0 ? '…' : '') + entry.text.slice(from, pos + needle.length + 90).trim() + (pos + needle.length + 90 < entry.text.length ? '…' : '');
        hits.push({ seq: entry.seq, speaker, at: entry.at, snippet });
        if (hits.length >= 5) break;
      }
      const titleHit = format.displayTitle(meeting).toLowerCase().includes(needle);
      if (hits.length || titleHit) results.push({ ...summary, hits, titleHit });
      if (results.length >= limit) break;
    }
    return results;
  }

  markdown(meeting) {
    return format.toMarkdown(this.effective(meeting), { myName: this.getConfig().myName || '' });
  }

  // Close meetings whose browser tab vanished without saying goodbye.
  closeStale(maxIdleMs) {
    const closed = [];
    for (const summary of this.index.values()) {
      if (summary.status !== 'live') continue;
      const idle = Date.now() - Date.parse(summary.updatedAt || summary.startedAt);
      if (idle < maxIdleMs) continue;
      const meeting = this.update(summary.id, { status: 'ended', endedAt: summary.updatedAt });
      if (meeting) {
        closed.push(meeting);
        this.emit('ended', meeting);
      }
    }
    return closed;
  }

  write(meeting) {
    const myName = this.getConfig().myName || '';
    let mdName = `${format.fileBaseName(meeting)}.md`;
    // Two meetings with the same minute, title and code would share one file.
    for (const other of this.index.values()) {
      if (other.id !== meeting.id && other.mdFile === mdName) { mdName = `${format.fileBaseName(meeting, ` [${String(meeting.id).slice(-6)}]`)}.md`; break; }
    }
    if (plainName(meeting.mdFile) && meeting.mdFile !== mdName) removeQuietly(path.join(this.transcriptsDir, meeting.mdFile));
    meeting.mdFile = mdName;
    // The record first: it is the source of truth. The Markdown copy is made
    // from it and can be made again, so a copy that cannot be written (open
    // in another program, folder gone) must never block saving the record.
    writeAtomic(this.filePath(meeting.id), JSON.stringify(meeting, null, 1), { flush: true });
    this.index.set(meeting.id, this.summarize(meeting));
    let markdown;
    try {
      markdown = format.toMarkdown(this.effective(meeting), { myName });
      fs.mkdirSync(this.transcriptsDir, { recursive: true });
      writeAtomic(path.join(this.transcriptsDir, mdName), markdown);
      this.lastMarkdownError = '';
    } catch (err) {
      this.lastMarkdownError = `Could not write the transcript file ${mdName}: ${err.message}. The meeting itself is saved.`;
      console.error(`[nottee] ${this.lastMarkdownError}`);
      return;
    }
    this.mirror(meeting, markdown);
  }

  // Copy finished transcripts into the optional mirror folder (for example a
  // Google Drive for desktop folder). Failures are reported, never thrown:
  // an unplugged drive must not break capture.
  mirror(meeting, markdown) {
    const dir = (this.getConfig().mirrorDir || '').trim();
    if (!dir || meeting.status !== 'ended') return;
    try {
      fs.mkdirSync(dir, { recursive: true });
      if (plainName(meeting.mirrorFile) && meeting.mirrorFile !== meeting.mdFile) removeQuietly(path.join(dir, meeting.mirrorFile));
      writeAtomic(path.join(dir, meeting.mdFile), markdown);
      if (meeting.mirrorFile !== meeting.mdFile) {
        meeting.mirrorFile = meeting.mdFile;
        writeAtomic(this.filePath(meeting.id), JSON.stringify(meeting, null, 1));
      }
      this.lastMirrorError = '';
    } catch (err) {
      this.lastMirrorError = `Could not copy to ${dir}: ${err.message}`;
      console.error(`[nottee] ${this.lastMirrorError}`);
    }
  }

  // Writes every meeting again, e.g. after "my name" changed. Returns how many Markdown copies could not
  // be written (the records themselves are saved either way).
  rebuildAll() {
    let failed = 0;
    for (const id of [...this.index.keys()]) {
      const meeting = this.get(id);
      if (!meeting) continue;
      this.lastMarkdownError = '';
      this.write(meeting);
      if (this.lastMarkdownError) failed += 1;
    }
    return failed;
  }
}

// `meeting` is the record as it should be read; `stored` is the record on
// disk, which also says whether there is audio and how far v2 got with it.
function summarize(meeting, myName = '', stored = meeting) {
  const entries = meeting.entries || [];
  let words = 0;
  for (const e of entries) words += String(e.text || '').split(/\s+/).filter(Boolean).length;
  return {
    id: meeting.id,
    title: format.displayTitle(meeting),
    code: meeting.code || '',
    url: meeting.url || '',
    browser: meeting.browser || '',
    status: meeting.status || 'ended',
    startedAt: meeting.startedAt,
    endedAt: meeting.endedAt || null,
    updatedAt: meeting.updatedAt || meeting.startedAt,
    minutes: format.durationMinutes(meeting),
    entryCount: entries.length,
    wordCount: words,
    speakers: format.speakers(meeting, myName),
    mdFile: meeting.mdFile || '',
    platform: stored.platform || 'google-meet',
    source: meeting === stored ? 'captions' : 'recording',
    texts: v2view.textsOf(stored),
    v2: stored.v2 ? { state: stored.v2.state || '', error: stored.v2.error || '', sorting: stored.v2.sorting } : null,
    minutesState: minutesState(stored),
    splitFrom: splitFrom(stored),
    hasAudio: Boolean(stored.audio && (stored.audio.mic || stored.audio.system)),
    drive: meeting.drive ? { link: meeting.drive.link || '', syncedAt: meeting.drive.syncedAt || '', error: meeting.drive.error || '' } : null,
  };
}

// Which split recording this meeting comes from, as split.js looks for it.
function splitFrom({ splitFrom: from }) {
  if (!from || !Array.isArray(from.chain)) return null;
  return { id: String(from.id || ''), chain: from.chain, seq: Number.isFinite(from.seq) ? from.seq : -1, ended: from.ended || '', after: Boolean(from.after), start: Number(from.start) || 0 };
}

function validDate(value) {
  if (typeof value !== 'string') return undefined;
  const time = Date.parse(value);
  return Number.isNaN(time) ? undefined : new Date(time).toISOString();
}

// Sleep without giving up the thread: the store is synchronous on purpose.
function pause(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

// `flush` asks Windows to put the bytes on the disk before the file takes
// its final name, so a power cut leaves the old file or the new one, not half.
function writeAtomic(file, content, { flush = false } = {}) {
  const tmp = `${file}.${process.pid}.tmp`;
  if (flush) {
    const fd = fs.openSync(tmp, 'w');
    try {
      fs.writeSync(fd, content);
      try { fs.fsyncSync(fd); } catch { /* not every folder supports it */ }
    } finally {
      fs.closeSync(fd);
    }
  } else {
    fs.writeFileSync(tmp, content);
  }
  try {
    fs.renameSync(tmp, file);
  } catch {
    // Some synced or network folders refuse rename-over-existing; write in place.
    fs.writeFileSync(file, content);
    removeQuietly(tmp);
  }
}

function removeQuietly(file) {
  try {
    fs.unlinkSync(file);
  } catch {
    /* already gone */
  }
}

function moveQuietly(from, to) {
  try {
    fs.renameSync(from, to);
  } catch (err) {
    if (err.code !== 'ENOENT') console.error(`[nottee] Could not move ${from}: ${err.message}`);
  }
}

module.exports = { Store, summarize };
