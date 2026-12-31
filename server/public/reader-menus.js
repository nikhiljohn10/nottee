// The menus of the right mouse button on the page of a recorded meeting: the
// waveform, the strip under it, the lines, the speakers, the tabs and the
// minutes. They do nothing of their own: every item calls what a button or a
// key of the page calls (readerTools in v2.js). The rules for a menu are at
// the top of menu.js; the list of menus is in docs/PLAN-2.0.md.

import { menuFor } from './menu.js';
import * as meet from './meet.js';
import * as find from './find.js';
import * as words from './words.js';
import * as mute from './mute.js';

let ctx;
let r; // readerTools

const short = (text, most = 26) => (text.length > most ? `${text.slice(0, most - 1)}…` : text);
const keyOf = (line) => line.speakerKey || (line.track === 'mic' ? 'self' : `c:${line.cluster}`);
const lineOf = (seq) => r.view().lines.find((l) => l.seq === seq);

export async function copy(text, said) {
  try { await navigator.clipboard.writeText(text); ctx.toast(said); } catch { ctx.toast('Copying is blocked in this browser.'); }
}

const audioItems = (what) => [
  { text: 'MP3', run: () => r.exportAudio({ what, kind: 'mp3' }) },
  { text: 'FLAC, lossless', run: () => r.exportAudio({ what, kind: 'flac' }) },
];

/* ---------- the waveform ---------- */

function waveMenu(canvas, event) {
  if (!r.view() || !r.totalSeconds()) return null;
  const keyboard = event.clientX === 0 && event.clientY === 0;
  const t = keyboard ? r.currentTime() : r.timeAtX(event.clientX);
  const who = keyboard ? null : r.laneAt(event.clientY);
  if (who) return laneMenu(who, r.lineInLane(t, event.clientY));
  const spans = r.picked();
  const cut = r.cutAt(t);
  // A click on a cut selects exactly that cut: it is still about the cut.
  const isCut = cut && spans.length === 1 && Math.abs(spans[0].a - cut.start) < 0.01 && Math.abs(spans[0].b - cut.end) < 0.01;
  const inside = keyboard ? spans.length > 0 : spans.some((s) => t >= s.a && t <= s.b);
  if (inside && !isCut) return selectionMenu(spans);
  return cut ? cutMenu(cut) : placeMenu(t);
}

const zoomItems = (t) => {
  const whole = r.windowSpan() >= r.totalSeconds();
  return [
    { text: 'Zoom in here', key: '+', run: () => r.zoomBy(0.5, t) },
    { text: 'Zoom out', key: '−', off: whole ? 'The whole meeting is shown.' : '', run: () => r.zoomBy(2, t) },
    { text: 'Show the whole meeting', off: whole ? 'The whole meeting is shown.' : '', run: () => r.setWindow(0, r.totalSeconds()) },
  ];
};

const listenItems = () => [
  { text: 'Speed', items: r.RATES.map((rate) => ({ text: `${rate}×${rate === 1 ? ' (normal)' : ''}`, checked: rate === r.reader.rate, run: () => r.setRate(rate) })) },
  { text: 'Skip silence', on: r.reader.skipSilence, run: () => document.getElementById('skip-silence').click() },
];

function placeMenu(t) {
  const line = r.view().lines.find((l) => t >= l.start && t <= l.end);
  return [
    r.reader.playing && { text: 'Pause', key: 'Space', run: r.togglePlay },
    { text: `Play from ${r.stamp(t)}`, key: 'Double-click', run: () => r.seek(t, true) },
    '-',
    { text: 'Select the line said here', off: line ? '' : 'Nobody speaks at this point.', run: () => r.pickLine(line.seq) },
    { text: 'Select from the start to here', key: 'Shift+Home', run: () => r.selectSpan(0, t) },
    { text: 'Select from here to the end', key: 'Shift+End', run: () => r.selectSpan(t, r.totalSeconds()) },
    { text: 'Show the line in the text', off: line ? '' : 'Nobody speaks at this point.', run: () => r.jumpToLine(line.seq, true) },
    mute.mutedAt(t) && { text: 'Bring the muted sound back', run: () => { const m = mute.mutedAt(t); if (m) mute.unmute(m.start, m.end); } },
    '-',
    { text: 'Split the meeting here…', off: r.view().noSplit, run: () => r.splitAt(t) },
    '-',
    ...zoomItems(t),
    '-',
    ...listenItems(),
  ];
}

const markItems = (kindNow, choose, remove) => [
  ...r.HIGHLIGHTS.map(([kind, label]) => ({ text: label, checked: kindNow === undefined ? undefined : kindNow === kind, key: kind === 'star' && kindNow !== undefined ? 'H' : '', run: () => choose(kind) })),
  '-',
  { text: 'Remove the mark', off: remove ? '' : 'Nothing is marked.', run: () => choose('none') },
];

function selectionMenu(spans) {
  const several = spans.length > 1 ? 'Several parts are selected.' : '';
  const lines = r.pickedLines();
  const none = lines.length ? '' : 'No line lies in the selection.';
  const has = r.reader.cuts.some((c) => spans.some((s) => c.end > s.a && c.start < s.b));
  return [
    { text: 'Play the selection', key: 'Space', off: several, run: () => r.seek(spans[0].a, true) },
    { text: 'Play it in a loop', key: 'Shift+Space', off: several, run: r.loopSelection },
    { text: 'Zoom to the selection', run: r.zoomToSelection },
    '-',
    { text: lines.length ? `Copy its text (${ctx.plural(lines.length, 'line')})` : 'Copy its text', key: 'Ctrl+C', off: none, run: r.copyPicked },
    { text: 'Edit who says these words…', off: several || (r.view().whisper ? '' : 'This meeting has no transcript yet.'), run: r.editWords },
    { text: 'Mark its lines', off: none || (r.view().whisper ? '' : 'This meeting has no transcript yet.'), items: markItems(undefined, r.markPickedLines, lines.some((l) => l.highlight)) },
    { text: 'Export it as audio', items: audioItems('selection') },
    { text: 'Make this part a meeting of its own…', off: several || r.view().noSplit, run: r.splitHere },
    '-',
    { text: 'Clear the selection', key: 'Esc', run: () => { r.clearSelection(); r.reader.edge = null; r.selectionChanged(); } },
    '-',
    has && { text: 'Bring back what is cut in it', run: r.restoreCut },
    { text: spans.length === 1 && (r.view().mutes || []).some((m) => m.end > spans[0].a + 0.01 && m.start < spans[0].b - 0.01) ? 'Bring the muted sound back' : 'Mute it…', off: several, run: mute.toggle },
    { text: 'Keep only this', run: r.keepOnlySelection },
    { text: 'Cut it away', key: 'Delete', danger: true, run: r.cutSelection },
  ];
}

function cutMenu(cut) {
  return [
    { text: 'Play through it', run: () => r.seek(cut.start, true) },
    { text: 'Select it', run: () => r.selectSpan(cut.start, cut.end) },
    '-',
    { text: 'Bring this part back', run: () => r.restoreSpan(cut.start, cut.end) },
    { text: 'Bring everything back', off: r.reader.cuts.length > 1 ? '' : 'This is the only cut.', run: () => r.changeCuts([]) },
    '-',
    ...zoomItems(cut.start),
  ];
}

function laneMenu(who, line) {
  const quiet = line ? '' : `${short(who.name)} says nothing at this point.`;
  return [
    { text: 'Play this line', off: quiet, run: () => r.seek(line.start, true) },
    { text: 'Play it in a loop', off: quiet, run: () => r.playLoop(`l${line.seq}`, line.start, line.end) },
    { text: 'Show the line in the text', off: quiet, run: () => r.jumpToLine(line.seq, true) },
    '-',
    ...speakerItems(who, line),
  ];
}

function overviewMenu(canvas, event) {
  if (!r.view() || !r.totalSeconds()) return null;
  const box = canvas.getBoundingClientRect();
  const t = Math.max(0, Math.min(1, (event.clientX - box.left) / box.width)) * r.totalSeconds();
  return [
    { text: `Play from ${r.stamp(t)}`, run: () => r.seek(t, true) },
    '-',
    { text: 'Zoom here', run: () => { const span = Math.min(r.windowSpan(), r.totalSeconds() / 8); r.setWindow(t - span / 2, span); } },
    ...zoomItems(t).slice(1),
  ];
}

/* ---------- speakers ---------- */

// `who` is a person of reader.speakers; `line` is a line of theirs that was
// clicked, which says which speaker group is meant when they have several.
function speakerItems(who, line) {
  const view = r.view();
  const theirs = line || view.lines.find((l) => keyOf(l) === who.key);
  const cluster = theirs && theirs.track === 'system' ? view.clusters.find((c) => c.id === theirs.cluster) : null;
  const alone = r.reader.speakers.length < 2 ? 'Nobody else speaks in this meeting.' : '';
  const silent = r.master() ? '' : 'This meeting has no recording.';
  const name = who.key === 'self' ? 'you' : short(who.name);
  const items = [
    { text: `Hear only ${name}`, on: r.reader.solo === who.key, off: silent || alone, run: () => r.soloSpeaker(who.key) },
    { text: `Skip ${name}`, on: r.reader.skipped.has(who.key), off: silent || alone, run: () => r.skipSpeaker(who.key) },
    { text: 'Listen to a sample', off: silent || (theirs ? '' : 'No line is left of this speaker.'), run: () => { const first = view.lines.find((l) => keyOf(l) === who.key); r.seek(first.start, true); } },
    { text: `Select everything ${name} said`, off: silent, run: () => r.selectSpeaker(who.key) },
    '-',
  ];
  if (!cluster) {
    items.push({ text: 'Change your name in Settings', run: () => { window.location.hash = '#/settings'; } });
    return items;
  }
  const path = `clusters/${cluster.id}`;
  const guess = cluster.labelSource === 'auto' ? { personId: cluster.personId, name: cluster.name, kind: 'auto' }
    : !cluster.personId && cluster.suggestion ? { personId: cluster.suggestion.personId, name: cluster.suggestion.name, kind: 'suggestion' } : null;
  if (guess) {
    items.push(
      { text: `Yes, this is ${short(guess.name)}`, run: () => r.speakerAct(`${path}/name`, { personId: guess.personId, kind: guess.kind }, `Confirmed ${guess.name}`) },
      { text: `No, not ${short(guess.name)}`, run: () => r.speakerAct(`${path}/reject`, { personId: guess.personId }, 'Noted.') });
  } else if (!cluster.personId && cluster.captionHint) {
    items.push({ text: `Name them ${short(cluster.captionHint)}, as Meet showed`, run: () => r.speakerAct(`${path}/name`, { name: cluster.captionHint, kind: 'caption' }, `Named ${cluster.captionHint}`) });
  }
  const others = view.clusters.filter((c) => c.id !== cluster.id);
  items.push(
    { text: cluster.personId ? 'Rename' : 'Name this speaker', key: 'N', run: () => r.nameSpeaker(cluster.id) },
    { text: 'Same person as', off: others.length ? '' : 'There is no other speaker to join with.', items: others.map((c) => ({ text: short(c.name, 40), run: () => {
      if (window.confirm(`Join “${cluster.name}” with “${c.name}”? All lines of both then belong to ${c.name}.`)) r.speakerAct(`${path}/merge`, { into: c.id }, 'Joined the two speakers.');
    } })) });
  items.push('-', { text: 'Silence this speaker', danger: true, run: () => r.silenceSpeaker(cluster.id) });
  if (cluster.personId) items.push({ text: 'Remove the name', danger: true, run: () => r.speakerAct(`${path}/unname`, {}, 'Name removed.') });
  return items;
}

const speakerByKey = (key) => r.reader.speakers.find((s) => s.key === key);

function chipMenu(chip) {
  const who = r.view() && speakerByKey(chip.dataset.key);
  return who ? speakerItems(who, null) : null;
}

function speakerRowMenu(row) {
  if (!r.view()) return null;
  if (row.dataset.self) return speakerItems(speakerByKey('self'), null);
  const line = r.view().lines.find((l) => l.track === 'system' && String(l.cluster) === row.dataset.cluster);
  return line ? speakerItems(speakerByKey(keyOf(line)), line) : null;
}

/* ---------- a line of text ---------- */

function lineMenu(node, event) {
  const view = r.view();
  if (!view || !node.id) return null;
  const marked = ctx.markedItems(event.target);
  const at = event.target.closest('.who > span:first-child');
  const seq = Number(node.id.slice(1));
  if (node.id[0] === 'l') {
    const line = lineOf(seq);
    if (!line) return null;
    if (at && !marked.length) return speakerItems(speakerByKey(keyOf(line)), line);
    return [...marked, ...finalLine(view, line)];
  }
  return [...marked, ...plainLine(view, node, seq)];
}

function finalLine(view, line) {
  const silent = r.master() ? '' : 'This meeting has no recording.';
  const cut = r.lineIsCut(line.start, line.end);
  const checkable = view.whisper && line.review !== undefined ? '' : 'This line cannot be checked.';
  const done = line.review && line.review.choice;
  const others = view.clusters.filter((c) => c.id !== line.cluster);
  const body = { a: line.start, b: Math.max(line.end, line.start + 0.05) };
  return [
    { text: `Play from ${r.stamp(line.start)}`, off: silent, run: () => r.seek(line.start, true) },
    { text: 'Play this line in a loop', off: silent, run: () => r.playLoop(`l${line.seq}`, line.start, line.end) },
    '-',
    { text: 'Copy the text', run: () => copy(line.text, 'Copied') },
    { text: 'Copy with time and name', run: () => copy(`${r.stamp(line.start)} ${line.speaker}: ${line.text}`, 'Copied') },
    '-',
    { text: 'Check this line', off: checkable, items: [
      { text: 'Whisper is closer', key: 'W', checked: done === 'whisper', run: () => r.reviewLine(line.seq, 'whisper') },
      { text: 'Meet is closer', key: 'M', checked: done === 'captions', off: line.caption ? '' : 'Meet showed no caption for this line.', run: () => r.reviewLine(line.seq, 'captions') },
      { text: 'Type what was said', key: 'E', checked: done === 'edited', run: () => r.editLine(line.seq) },
      '-',
      { text: 'Not checked after all', off: done ? '' : 'This line is not checked.', run: () => r.reviewLine(line.seq, 'none') },
    ] },
    { text: 'Mark as', off: view.whisper ? '' : 'This meeting has no transcript yet.', items: markItems(line.highlight ? line.highlight.kind : null, (kind) => r.markLine(line.seq, kind, line.highlight ? line.highlight.note : ''), Boolean(line.highlight)) },
    line.highlight && { text: line.highlight.note ? 'Change the note' : 'Add a note', run: () => r.noteLine(line.seq) },
    line.unsure && { text: `Yes, ${short(line.speaker)} said this`, run: () => r.moveLine(line.seq, line.cluster, true) },
    { text: 'Said by', off: line.track === 'system' ? '' : 'This line is on your own track.', items: [
      ...others.map((c) => ({ text: short(c.name, 40), run: () => r.moveLine(line.seq, c.id) })),
      '-',
      { text: 'Someone not in the list', run: () => r.moveLine(line.seq, 'new') },
    ] },
    { text: 'More than one person speaks…', off: silent || (line.track === 'system' ? '' : 'This line is on your own track.'), run: () => words.start({ a: line.start, b: Math.max(line.end, line.start + 0.05) }) },
    '-',
    { text: 'Select on the waveform', off: silent, run: () => r.pickLine(line.seq) },
    { text: 'Export its audio', off: silent, items: [['mp3', 'MP3'], ['flac', 'FLAC, lossless']].map(([kind, text]) => ({ text, run: () => r.exportAudio({ what: 'selection', kind, spans: [{ start: body.a, end: body.b }] }) })) },
    '-',
    cut
      ? { text: 'Bring back', run: () => r.restoreSpan(line.start, line.end) }
      : { text: 'Cut away', danger: true, off: silent, run: () => r.changeCuts([...r.reader.cuts, { start: body.a, end: body.b }]) },
  ];
}

// A line of the transcribed text, of the text as spoken, or a caption.
function plainLine(view, node, seq) {
  const start = Number(node.dataset.start);
  const end = Number(node.dataset.end);
  const said = node.querySelector('p').textContent;
  const name = node.querySelector('.who > span').textContent;
  const timed = Number.isFinite(start) && node.dataset.start !== undefined;
  const silent = !r.master() ? 'This meeting has no recording.' : timed ? '' : 'The recording is not finished.';
  const final = node.id[0] === 't' ? seq : node.id[0] === 'c' ? (view.captionLines.find((c) => c.seq === seq) || {}).line : null;
  return [
    { text: timed ? `Play from ${r.stamp(start)}` : 'Play from here', off: silent, run: () => r.seek(start, true) },
    { text: 'Play this line in a loop', off: silent, run: () => r.playLoop(node.id, start, end) },
    '-',
    { text: 'Copy the text', run: () => copy(said, 'Copied') },
    { text: 'Copy with time and name', run: () => copy(`${timed ? `${r.stamp(start)} ` : ''}${name}: ${said}`, 'Copied') },
    '-',
    { text: 'Show it in the final text', off: final != null && lineOf(final) ? '' : 'The final text has no line for this.', run: () => r.jumpToLine(final, true) },
  ];
}

/* ---------- the tabs, the minutes ---------- */

function tabsMenu() {
  if (!meet.shown()) return null;
  return [
    ...meet.TEXTS.map(([id, text]) => {
      const tab = document.getElementById(`text-tab-${id}`);
      return { text, checked: tab.getAttribute('aria-selected') === 'true', run: () => tab.click() };
    }),
    '-',
    { text: 'Find in this meeting', key: 'Ctrl+F', run: () => find.show() },
    { text: 'Hide the text', run: () => meet.fold(true) },
  ];
}

// The minutes' own buttons, so that a menu never does something else than they do.
function minutesMenu(section, event) {
  const buttons = [...section.querySelectorAll('.min-row button')];
  const items = buttons.filter((b) => !b.classList.contains('danger')).map((b) => ({ text: b.textContent, run: () => b.click() }));
  const removing = buttons.filter((b) => b.classList.contains('danger')).map((b) => ({ text: b.textContent, danger: true, run: () => b.click() }));
  return [...ctx.markedItems(event.target), ...items, '-', ...removing];
}

export function init(context, tools) {
  ctx = context;
  r = tools;
  menuFor('canvas.wave', waveMenu);
  menuFor('canvas.wave-over', overviewMenu);
  menuFor('.we-stage', (stage, event) => words.menuAt(event.target));
  menuFor('.sp-chips .chip', chipMenu);
  menuFor('.speakers > li', speakerRowMenu);
  menuFor('.script .line', lineMenu);
  menuFor('.meet-text-head', tabsMenu);
  menuFor('.minutes', minutesMenu);
}
