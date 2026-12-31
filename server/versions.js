// One transcript for each model that wrote one.
//
// The meeting's record holds the text that is shown; everything that reads a
// meeting (search, Markdown, exports, Drive, MCP) reads that one. The others
// lie next to the sound, in data/audio/<id>, and `meeting.versions` lists them:
//
//   version.<key>.json                 lines, speakers, names and checks of that text
//   clusters.<key>.npz and .json       the voice samples of its speakers
//
// They are files of their own because a text with the times of its words is
// large, and the record is written anew at every change.
// The key is the model and the task: "medium-translate", "large-v3-transcribe".

const fs = require('fs');
const path = require('path');

const FIELDS = ['segments', 'clusters', 'turns', 'original', 'whisper', 'echo', 'speakerCount', 'missed'];
const VOICES = ['npz', 'json'];
// Part of a file name, and it can come from a backup somebody else wrote.
const KEY = /^[A-Za-z0-9]+([._-][A-Za-z0-9]+)*-(translate|transcribe)$/;

const validKey = (key) => typeof key === 'string' && key.length <= 80 && KEY.test(key);
const keyOf = (whisper) => {
  const key = whisper ? `${whisper.model || 'medium'}-${whisper.task === 'transcribe' ? 'transcribe' : 'translate'}` : '';
  return validKey(key) ? key : '';
};
const listOf = (meeting) => (Array.isArray(meeting && meeting.versions) ? meeting.versions : []).filter((v) => v && validKey(v.key));
const about = (whisper, lines) => ({ key: keyOf(whisper), model: whisper.model || 'medium', task: whisper.task === 'transcribe' ? 'transcribe' : 'translate', finishedAt: whisper.finishedAt || '', lines });

function createVersions({ audioDir }) {
  const file = (id, key) => path.join(audioDir(id), `version.${key}.json`);
  const voice = (id, ext, key) => path.join(audioDir(id), key ? `clusters.${key}.${ext}` : `clusters.${ext}`);
  const there = (id, key) => VOICES.some((ext) => fs.existsSync(voice(id, ext, key)));

  // The voice samples of the text that is shown, set aside before a run of
  // the engine writes new ones. Samples that are already aside are the right
  // ones: a run before this was cut off.
  function park(id, meeting) {
    const key = keyOf(meeting.whisper);
    if (!key || there(id, key)) return;
    for (const ext of VOICES) if (fs.existsSync(voice(id, ext))) fs.copyFileSync(voice(id, ext), voice(id, ext, key));
  }

  // That run brought nothing: the samples fit the text that is still shown.
  function unpark(id, meeting) {
    const key = keyOf(meeting && meeting.whisper);
    if (key && there(id, key)) take(id, key);
  }

  // Samples that were set aside become those of the text that is shown.
  function take(id, key) {
    for (const ext of VOICES) {
      fs.rmSync(voice(id, ext), { force: true });
      if (fs.existsSync(voice(id, ext, key))) fs.renameSync(voice(id, ext, key), voice(id, ext));
    }
  }

  function save(id, key, version) {
    const target = file(id, key);
    fs.writeFileSync(`${target}.tmp`, JSON.stringify(version), { flush: true });
    fs.renameSync(`${target}.tmp`, target);
  }

  // The text that is shown, written to its file. The record is not changed.
  function keep(meeting) {
    const version = { format: 1, notes: (meeting.v2 && meeting.v2.notes) || [], labelled: Boolean(meeting.v2 && meeting.v2.labelledAt), namesFrom: (meeting.v2 && meeting.v2.namesFrom) || [] };
    for (const field of FIELDS) if (meeting[field] !== undefined) version[field] = meeting[field];
    save(meeting.id, keyOf(meeting.whisper), version);
  }

  function load(meeting, key) {
    if (!listOf(meeting).some((v) => v.key === key)) return null;
    try {
      const version = JSON.parse(fs.readFileSync(file(meeting.id, key), 'utf8'));
      return version && Array.isArray(version.segments) && keyOf(version.whisper) === key ? version : null;
    } catch { return null; }
  }

  function drop(id, key) {
    for (const one of [file(id, key), ...VOICES.map((ext) => voice(id, ext, key))]) fs.rmSync(one, { force: true });
  }

  // The list after `shown` left the page and `next` took its place.
  function relist(meeting, shown, next) {
    const list = listOf(meeting).filter((v) => v.key !== next && (!shown || v.key !== shown.key));
    if (shown && shown.key !== next) list.push(shown);
    return list;
  }

  // Another text of the meeting is shown from now on. `put` stores the record
  // with it. When that fails, everything is as it was.
  function swap(meeting, key, put) {
    const { id } = meeting;
    const now = keyOf(meeting.whisper);
    const version = load(meeting, key);
    if (!version) return null;
    keep(meeting);
    for (const ext of VOICES) fs.rmSync(voice(id, ext, now), { force: true });
    for (const ext of VOICES) if (fs.existsSync(voice(id, ext))) fs.renameSync(voice(id, ext), voice(id, ext, now));
    const swapped = there(id, key);
    if (swapped) take(id, key);
    try {
      put(version, relist(meeting, about(meeting.whisper, (meeting.segments || []).length), key));
    } catch (err) {
      if (swapped) for (const ext of VOICES) if (fs.existsSync(voice(id, ext))) fs.renameSync(voice(id, ext), voice(id, ext, key));
      take(id, now);
      fs.rmSync(file(id, now), { force: true });
      throw err;
    }
    drop(id, key);
    return version;
  }

  function apply(m, version) {
    for (const field of FIELDS) {
      if (version[field] === undefined) delete m[field];
      else m[field] = version[field];
    }
  }

  // Every text of a meeting that is not shown, for a change that reaches all
  // of them (a person is deleted or joined). `change` says whether it did.
  function each(meeting, change) {
    for (const { key } of listOf(meeting)) {
      const version = load(meeting, key);
      if (version && change(version, key)) save(meeting.id, key, version);
    }
  }

  // What the page offers, the shown text first.
  function view(meeting) {
    if (!keyOf(meeting.whisper) || !listOf(meeting).length) return [];
    return [{ ...about(meeting.whisper, (meeting.segments || []).length), shown: true }, ...listOf(meeting)];
  }

  // Samples set aside for a run that is still going.
  const parked = (id, meeting) => { const key = keyOf(meeting.whisper); return key && there(id, key) ? key : ''; };

  return { park, unpark, parked, keep, load, drop, relist, swap, apply, each, view };
}

module.exports = { createVersions, keyOf, listOf, about };
