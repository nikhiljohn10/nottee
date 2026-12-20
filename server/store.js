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

const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{5,99}$/;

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

  list() {
    return [...this.index.values()].sort((a, b) => String(b.startedAt).localeCompare(String(a.startedAt)));
  }

  // The meeting as it should be read under the v1 / v2 switch. In captions
  // mode, and for meetings without a Whisper transcript, that is the meeting
  // itself. In recording mode the Whisper lines stand in for the captions.
  // Always a copy: the stored record keeps both.
  effective(meeting) {
    const config = this.getConfig();
    if (config.mode !== 'recording' || !v2view.hasTranscript(meeting)) return meeting;
    return v2view.asCaptionShape(meeting, { myName: config.myName || '', dataDir: this.dataDir });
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

  // Merge a snapshot pushed by the extension into what we already have.
  // Entries are keyed by `seq`, so pushing the same snapshot twice is harmless
  // and a partial push never loses lines that arrived earlier.
  ingest(incoming) {
    if (!incoming || !Store.validId(incoming.id)) throw Object.assign(new Error('Invalid meeting id'), { status: 400 });
    const now = new Date().toISOString();
    const existing = this.get(incoming.id);
    const meeting = existing || {
      id: incoming.id,
      platform: 'google-meet',
      createdAt: now,
      entries: [],
      speakerAliases: {},
    };

    const text = (v, max) => (typeof v === 'string' ? v.slice(0, max) : undefined);
    const fields = {
      code: text(incoming.code, 60),
      url: text(incoming.url, 500),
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

    const bySeq = new Map(meeting.entries.map((e) => [e.seq, e]));
    for (const raw of Array.isArray(incoming.entries) ? incoming.entries : []) {
      const seq = Number(raw && raw.seq);
      if (!Number.isInteger(seq) || seq < 0) continue;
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
    meeting.status = incoming.status === 'ended' ? 'ended' : 'live';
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

  remove(id) {
    const meeting = this.get(id);
    if (!meeting) return false;
    const stamp = Date.now();
    moveQuietly(this.filePath(id), path.join(this.trashDir, `${id}.${stamp}.json`));
    if (meeting.mdFile) moveQuietly(path.join(this.transcriptsDir, meeting.mdFile), path.join(this.trashDir, `${stamp} ${meeting.mdFile}`));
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
    const mdName = `${format.fileBaseName(meeting)}.md`;
    if (meeting.mdFile && meeting.mdFile !== mdName) removeQuietly(path.join(this.transcriptsDir, meeting.mdFile));
    meeting.mdFile = mdName;
    const markdown = format.toMarkdown(this.effective(meeting), { myName });
    writeAtomic(path.join(this.transcriptsDir, mdName), markdown);
    writeAtomic(this.filePath(meeting.id), JSON.stringify(meeting, null, 1));
    this.index.set(meeting.id, this.summarize(meeting));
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
      if (meeting.mirrorFile && meeting.mirrorFile !== meeting.mdFile) removeQuietly(path.join(dir, meeting.mirrorFile));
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

  // Rewrite every Markdown file, e.g. after "my name" changed.
  rebuildAll() {
    for (const id of [...this.index.keys()]) {
      const meeting = this.get(id);
      if (meeting) this.write(meeting);
    }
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
    v2: stored.v2 ? { state: stored.v2.state || '', error: stored.v2.error || '' } : null,
    hasAudio: Boolean(stored.audio && (stored.audio.mic || stored.audio.system)),
    drive: meeting.drive ? { link: meeting.drive.link || '', syncedAt: meeting.drive.syncedAt || '', error: meeting.drive.error || '' } : null,
  };
}

function validDate(value) {
  if (typeof value !== 'string') return undefined;
  const time = Date.parse(value);
  return Number.isNaN(time) ? undefined : new Date(time).toISOString();
}

function writeAtomic(file, content) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, content);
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
