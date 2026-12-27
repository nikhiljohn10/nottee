// nottee popup: shows whether the hub is reachable, what is being captured,
// and lets you download recent transcripts even when the hub is not running.

const ORIGINS = ['https://meet.google.com/*', 'http://127.0.0.1/*', 'http://localhost/*'];
const $ = (id) => document.getElementById(id);
const pad = (n) => String(n).padStart(2, '0');
const clock = (iso, seconds) => {
  const d = new Date(iso);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}${seconds ? `:${pad(d.getSeconds())}` : ''}`;
};
const displayTitle = (m) => (m.title || '').trim() || (m.code ? `Meeting ${m.code}` : 'Untitled meeting');

function toMarkdown(meeting) {
  const lines = [`# ${displayTitle(meeting)}`, ''];
  const started = new Date(meeting.startedAt);
  lines.push(`- **Date:** ${started.toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' })}, ${clock(meeting.startedAt)}${meeting.endedAt ? `–${clock(meeting.endedAt)}` : ''}`);
  if (meeting.url) lines.push(`- **Meeting:** ${meeting.url}`);
  lines.push('- **Source:** Google Meet live captions, captured by nottee', '', '## Transcript', '');
  for (const entry of meeting.entries || []) {
    const text = String(entry.text || '').trim();
    if (!text) continue;
    const speaker = entry.speaker === 'You' && meeting.selfName ? meeting.selfName : entry.speaker;
    lines.push(`**${speaker}** (${clock(entry.at, true)})  `, text, '');
  }
  return lines.join('\n');
}

async function download(id) {
  const { meeting } = await chrome.runtime.sendMessage({ type: 'nottee:get-meeting', id });
  if (!meeting) return;
  const d = new Date(meeting.startedAt);
  const stamp = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}${pad(d.getMinutes())}`;
  const name = `${stamp} ${displayTitle(meeting)}`.replace(/[<>:"/\\|?*\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120);
  const url = URL.createObjectURL(new Blob([toMarkdown(meeting)], { type: 'text/markdown' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = `${name}.md`;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

// What to say about connecting, and what the button offers.
const CONNECT = {
  '': ['Until this browser is connected, meetings stay here and nothing is recorded.', 'Connect'],
  starting: ['Looking for nottee ...', 'Connecting ...'],
  waiting: ['Waiting for you: press Connect in the nottee window.', 'Waiting ...'],
  refused: ['You chose "Not now" in nottee. Nothing was shared.', 'Connect'],
  unanswered: ['The question in nottee was not answered. Nothing was shared.', 'Ask again'],
  'no-connector': ['This browser found no installed nottee. Install nottee 1.8.1 or newer. If you just did, close the browser completely and open it again.', 'Try again'],
  'not-running': ['nottee is not running. Start nottee and press Connect.', 'Connect'],
  'not-yours': ['Another program answers in the place of nottee. Nothing was shared.', 'Try again'],
  failed: ['Connecting did not work. Nothing was shared.', 'Try again'],
};
let codeOffered = false;

function renderConnect(connect, forgotten) {
  const now = (connect && CONNECT[connect.state]) ? connect.state : '';
  const [text, button] = CONNECT[now];
  $('connect-text').textContent = !now && forgotten ? 'This browser was disconnected in nottee. Meetings stay here and nothing is recorded.' : text;
  $('connect').textContent = button;
  $('connect').disabled = now === 'starting' || now === 'waiting';
  // Without the connector the code is the way: open it, once.
  if (now === 'no-connector' && !codeOffered) { codeOffered = true; $('by-code').open = true; }
}

function render({ hub, index, settings, connect, hasPair }) {
  const hubEl = $('hub');
  const connected = Boolean(hub && hub.ok);
  const paired = connected && hub.paired === true;
  hubEl.classList.toggle('bad', !paired);
  hubEl.textContent = paired
    ? 'Connected to nottee. Transcripts are saved on this computer.'
    : connected
      ? (hub.forgotten ? 'nottee no longer knows this browser. Connect it again below.' : 'nottee is running, but this browser is not connected to it yet.')
      : (hub && hub.error && /not your nottee/.test(hub.error) ? hub.error : 'nottee is not running. Meetings are kept in this browser and handed over as soon as you start it.');
  $('open-hub').hidden = !paired;
  // Also while nottee is not running: the button starts it.
  $('pairing').hidden = paired || (hasPair && !connected);
  renderConnect(connect, Boolean(hub && hub.forgotten));

  const live = index.filter((m) => m.status === 'live');
  $('now').textContent = live.length
    ? `Capturing “${displayTitle(live[0])}”, ${live[0].entryCount} ${live[0].entryCount === 1 ? 'line' : 'lines'} so far.`
    : settings.capture ? 'Not in a meeting. Join a Google Meet and capture starts by itself.' : 'Capture is switched off.';

  const list = $('recent');
  list.replaceChildren();
  const recent = index.slice(0, 6);
  if (!recent.length) {
    const li = document.createElement('li');
    li.className = 'empty';
    li.textContent = 'Nothing captured in this browser yet.';
    list.append(li);
  }
  for (const m of recent) {
    const li = document.createElement('li');
    const text = document.createElement('div');
    text.className = 'm-text';
    const title = document.createElement('div');
    title.className = 'm-title';
    title.textContent = displayTitle(m);
    const meta = document.createElement('div');
    const waiting = m.dirty && !connected;
    meta.className = `m-meta${waiting ? ' waiting' : ''}`;
    const day = new Date(m.startedAt).toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
    meta.textContent = `${day}, ${clock(m.startedAt)}. ${m.status === 'live' ? 'In progress' : waiting ? 'Waiting for the hub' : m.dirty ? 'Saving' : 'Saved to the hub'}.`;
    text.append(title, meta);
    const button = document.createElement('button');
    button.className = 'btn';
    button.type = 'button';
    button.textContent = 'Download';
    button.setAttribute('aria-label', `Download ${displayTitle(m)} as Markdown`);
    button.addEventListener('click', () => { download(m.id); });
    li.append(text, button);
    list.append(li);
  }

  $('capture').checked = settings.capture;
  $('autoCaptions').checked = settings.autoCaptions;
  if (document.activeElement !== $('hubUrl')) $('hubUrl').value = settings.hubUrl;
}

async function refresh(check) {
  try {
    const status = await chrome.runtime.sendMessage({ type: 'nottee:status', check });
    if (status && status.settings) render(status);
  } catch (err) {
    $('hub').textContent = `nottee could not start: ${err.message}`;
    $('hub').classList.add('bad');
  }
}

async function saveSettings(settings) {
  const reply = await chrome.runtime.sendMessage({ type: 'nottee:set-settings', settings });
  if (reply && reply.settings) await refresh(false);
  else if (reply && reply.error) {
    // textContent: the message is nottee's own, but nothing goes in as HTML.
    $('hub').textContent = reply.error;
    $('hub').classList.add('bad');
  }
}

async function checkAccess() {
  // Firefox can install an extension without granting its site access.
  try {
    const granted = await chrome.permissions.contains({ origins: ORIGINS });
    $('grant').hidden = granted;
  } catch {
    $('grant').hidden = true;
  }
}

$('grant').addEventListener('click', async () => {
  try {
    await chrome.permissions.request({ origins: ORIGINS });
  } catch (err) {
    $('hub').textContent = `Access was not granted: ${err.message}`;
  }
  await checkAccess();
  await refresh(true);
});
$('open-hub').addEventListener('click', () => { chrome.runtime.sendMessage({ type: 'nottee:open-hub' }); });
$('connect').addEventListener('click', async () => {
  $('connect').disabled = true;
  await chrome.runtime.sendMessage({ type: 'nottee:connect' }).catch(() => {});
  await refresh(false);
});
$('pair').addEventListener('click', async () => {
  const result = $('pair-result');
  result.classList.remove('bad');
  result.textContent = 'Pairing ...';
  let reply;
  try {
    reply = await chrome.runtime.sendMessage({ type: 'nottee:pair', code: $('pair-code').value });
  } catch (err) {
    reply = { error: err.message };
  }
  if (reply && reply.ok) {
    $('pair-code').value = '';
    result.textContent = '';
    await refresh(false);
  } else {
    // textContent: the message is nottee's own, but nothing goes in as HTML.
    result.textContent = (reply && reply.error) || 'Pairing did not work.';
    result.classList.add('bad');
  }
});
$('capture').addEventListener('change', (event) => { saveSettings({ capture: event.target.checked }); });
$('autoCaptions').addEventListener('change', (event) => { saveSettings({ autoCaptions: event.target.checked }); });
$('save-hub').addEventListener('click', () => { saveSettings({ hubUrl: $('hubUrl').value }); });

checkAccess();
refresh(false);
refresh(true);
setInterval(() => { refresh(false); }, 1000);
