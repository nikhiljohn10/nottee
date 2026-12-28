// The small strip the app shows instead of its window while a recording runs
// (app/MiniWindow.cs): the sound of both tracks, the time, the title, every
// warning of the recorder, and Mark, Stop and "Show the whole window". Its
// menu is drawn by the app, because a menu of the page would not fit into the
// strip. In a browser there is no strip: this page then leads to the normal one.

import * as colors from './colors.js';

const host = window.chrome && window.chrome.webview;
const node = (id) => document.getElementById(id);
const PER_SECOND = 25;      // levels per second (PEAKS_PER_SECOND in recorder.py)
const PER_BAR = 3;          // levels in one bar
const KEEP = 60 * PER_SECOND;

let rec = null;             // what is recorded: { meetingId, title, status, marks }
let lost = '';              // why nothing is known at the moment
let time = 0;               // the recorded seconds, and when they were told
let timeAt = 0;
let shownTo = 0;            // the level at the right edge; it glides after the newest one
let drawnAt = 0;
let marks = [];             // marked moments, as numbers of levels
const tracks = { mic: { values: [], count: 0 }, system: { values: [], count: 0 } };

const stamp = (seconds) => {
  const s = Math.max(0, Math.floor(seconds));
  const pad = (n) => String(n).padStart(2, '0');
  const hours = Math.floor(s / 3600);
  return `${hours ? `${hours}:${pad(Math.floor((s % 3600) / 60))}` : Math.floor(s / 60)}:${pad(s % 60)}`;
};
const less = () => document.documentElement.dataset.motion === 'less';
const tell = (message) => { if (host) host.postMessage(message); };

async function api(path, method = 'GET') {
  const res = await fetch(path, method === 'GET' ? {} : { method, headers: { 'Content-Type': 'application/json' }, body: '{}' });
  const answer = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(answer.error || `nottee answered ${res.status}`);
  return answer;
}

/* ---------- what is shown ---------- */

let saidTimer = 0;
function say(text) {
  node('said').textContent = text;
  node('strip').classList.toggle('saying', Boolean(text));
  clearTimeout(saidTimer);
  if (text) saidTimer = setTimeout(() => say(''), 3000);
}

function show() {
  const status = (rec && rec.status) || {};
  node('title').textContent = rec ? rec.title || 'Recording' : 'Not recording';
  node('title').title = node('title').textContent;
  const texts = lost ? [lost] : (status.warnings || []).map((one) => one.text);
  const box = node('warnings');
  const now = texts.join('\n');
  // Only what changed is written, so that it is read out once.
  if (box.dataset.shows !== now) {
    box.dataset.shows = now;
    box.replaceChildren(...texts.map((text) => { const p = document.createElement('p'); p.textContent = text; return p; }));
    box.hidden = !texts.length;
  }
  node('mark').disabled = node('stop').disabled = !rec || Boolean(lost);
  node('strip').classList.toggle('lost', Boolean(lost) || !rec);
  fit();
}

// The app makes the strip as high as its content: a warning makes it grow.
let fitted = '';
function fit() {
  const scale = window.devicePixelRatio;
  const rem = parseFloat(window.getComputedStyle(document.documentElement).fontSize);
  const size = [Math.ceil(35 * rem * scale), Math.ceil(node('strip').getBoundingClientRect().height * scale)];
  if (String(size) === fitted) return;
  fitted = String(size);
  tell({ size });
}

function take(status) {
  if (!status || status.mode !== 'recording') return;
  time = status.elapsedS;
  timeAt = window.performance.now();
  for (const [name, track] of Object.entries(tracks)) {
    const from = status.tracks && status.tracks[name];
    if (!from || !Array.isArray(from.recent)) continue;
    // A new recording, or another part of this one, counts from the start.
    if (from.peaks < track.count) { track.values = []; track.count = 0; marks = []; }
    const fresh = Math.min(from.peaks - track.count, KEEP);
    const missed = Math.max(0, fresh - from.recent.length);
    track.values.push(...new Array(missed).fill(0), ...(fresh > missed ? from.recent.slice(missed - fresh) : []));
    track.values.splice(0, track.values.length - KEEP);
    track.count = from.peaks;
  }
  if (less()) draw(window.performance.now());
}

const newest = () => Math.max(tracks.mic.count, tracks.system.count);

// Loudness as the ear hears it: 48 dB from the middle line to the edge.
const height = (value) => (value > 0 ? Math.max(0, Math.min(1, (20 * Math.log10(value / 255) + 48) / 48)) : 0);

function draw(now) {
  node('time').textContent = rec && !lost ? stamp(time + Math.min(5, (now - timeAt) / 1000)) : '';
  const canvas = node('wave');
  const scale = window.devicePixelRatio;
  const width = canvas.clientWidth;
  const high = canvas.clientHeight;
  if (!width) return;
  if (canvas.width !== Math.round(width * scale) || canvas.height !== Math.round(high * scale)) {
    canvas.width = Math.round(width * scale);
    canvas.height = Math.round(high * scale);
  }
  // Levels come once a second. The picture runs about a second behind them,
  // so that it glides; with less motion it steps along instead.
  const target = newest();
  if (less()) shownTo = target;
  else {
    shownTo += ((now - drawnAt) / 1000) * PER_SECOND;
    if (shownTo > target || shownTo < target - 3 * PER_SECOND) shownTo = Math.max(0, Math.min(target, shownTo < target - 3 * PER_SECOND ? target - PER_SECOND : target));
  }
  drawnAt = now;
  const g = canvas.getContext('2d');
  g.setTransform(scale, 0, 0, scale, 0, 0);
  g.clearRect(0, 0, width, high);
  const middle = Math.round(high / 2);
  const css = window.getComputedStyle(document.documentElement);
  g.fillStyle = css.getPropertyValue('--line');
  g.fillRect(0, middle, width, 1);
  const step = 3;
  const last = Math.floor(shownTo / PER_BAR);
  const shift = (shownTo / PER_BAR - last) * step;
  for (const [name, up] of [['mic', true], ['system', false]]) {
    const { values, count } = tracks[name];
    g.fillStyle = up ? colors.self() : colors.speaker(0);
    for (let bar = last - 1, x = width - step - shift; x > -step && bar >= 0; bar -= 1, x -= step) {
      const first = bar * PER_BAR - (count - values.length);
      if (first + PER_BAR <= 0) break;
      let loud = 0;
      for (let i = Math.max(0, first); i < first + PER_BAR && i < values.length; i += 1) loud = Math.max(loud, values[i]);
      const h = height(loud) * (middle - 2);
      if (h >= 0.5) g.fillRect(x, up ? middle - h : middle + 1, 2, h);
    }
  }
  g.fillStyle = css.getPropertyValue('--ink');
  for (const at of marks) {
    const x = width - (shownTo - at) * (step / PER_BAR);
    if (x < 0 || x > width) continue;
    g.fillRect(x, 0, 1.5, high);
    g.beginPath(); g.moveTo(x, 0); g.lineTo(x + 8, 3.5); g.lineTo(x, 7); g.fill();
  }
}

/* ---------- where it comes from ---------- */

async function load() {
  try {
    const status = await api('/api/v2/status');
    lost = '';
    rec = status.recording;
    if (rec) take(rec.status);
  } catch {
    lost = 'nottee does not answer. The sound may not be recorded any more.';
  }
  show();
}

function listen() {
  const source = new EventSource('/api/events');
  source.onopen = load;
  source.onmessage = (message) => {
    let event;
    try { event = JSON.parse(message.data); } catch { return; }
    if (event.type === 'v2:levels') {
      if (!rec || rec.meetingId !== event.meetingId) { load(); return; }
      rec.status = event.status;
      take(event.status);
      show();
    } else if (event.type === 'v2:status') load();
    else if (event.type === 'v2:marked') {
      marks.push(tracks.mic.count + (event.t - time) * PER_SECOND);
      if (marks.length > 50) marks.shift();
      say(`Marked ${stamp(event.t)}`);
    }
  };
  // Never record silently: a hub that is gone is said at once.
  source.onerror = () => {
    load();
    if (source.readyState === EventSource.CLOSED) setTimeout(listen, 3000);
  };
}

const act = (path) => async () => { try { await api(path, 'POST'); } catch (err) { say(err.message); } };

function start() {
  node('mark').addEventListener('click', act('/api/v2/record/mark'));
  node('stop').addEventListener('click', act('/api/v2/record/stop'));
  node('whole').addEventListener('click', () => tell({ whole: true }));
  // Everything but the buttons moves the strip.
  document.addEventListener('pointerdown', (event) => {
    if (event.button === 0 && !event.target.closest('button')) tell({ drag: true });
  });
  document.addEventListener('dblclick', (event) => { if (!event.target.closest('button')) tell({ whole: true }); });
  document.addEventListener('contextmenu', (event) => {
    event.preventDefault();
    const box = event.target.getBoundingClientRect();
    const keyboard = event.clientX === 0 && event.clientY === 0;
    tell({ menu: keyboard ? [box.left, box.bottom] : [event.clientX, event.clientY] });
  });
  // The app says whether Windows gives the strip a glass surface.
  host.addEventListener('message', (event) => {
    if (event.data && typeof event.data.glass === 'boolean') document.documentElement.classList.toggle('glass', event.data.glass);
  });
  // The other window changed the look.
  window.addEventListener('storage', (event) => {
    if (event.key !== 'nottee-appearance') return;
    try { window.notteeLook(JSON.parse(event.newValue) || {}); } catch { /* stays as it is */ }
    fit();
  });
  for (const query of ['(prefers-color-scheme: dark)', '(prefers-reduced-motion: reduce)']) {
    window.matchMedia(query).addEventListener('change', () => { try { window.notteeLook(JSON.parse(window.localStorage.getItem('nottee-appearance')) || {}); } catch { window.notteeLook(); } });
  }
  window.addEventListener('resize', fit);
  let clockAt = 0;
  const frame = (now) => {
    // With less motion only the clock moves, once a second.
    if (!less() || now - clockAt > 1000) { clockAt = now; draw(now); }
    window.requestAnimationFrame(frame);
  };
  window.requestAnimationFrame(frame);
  listen();
  load().then(() => window.requestAnimationFrame(() => window.requestAnimationFrame(() => tell({ drawn: true }))));
}

if (host) start();
else window.location.replace('/');
