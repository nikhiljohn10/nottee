// nottee background script (service worker in Chrome/Brave, event page in Firefox).
// Receives caption lines from the Meet tab, keeps every meeting in extension
// storage, and pushes full snapshots to the local nottee hub. If the hub is not
// running, meetings simply wait here and are pushed when it comes back.
//
// Nothing is kept in global variables between events except a short-lived
// queue that serialises storage writes; all state lives in chrome.storage.local.

const DEFAULT_SETTINGS = { hubUrl: 'http://127.0.0.1:4317', capture: true, autoCaptions: true };
const RESUME_WINDOW_MS = 10 * 60 * 1000; // rejoin/reload within this time continues the same transcript
const STALE_MS = 3 * 60 * 1000; // no heartbeat for this long -> check whether the tab is gone
const CLOSING_GRACE_MS = 20 * 1000; // tab said goodbye; wait this long for a reload before closing
const PUSH_GAP_MS = 5 * 1000; // at most one push per live meeting in this period
const KEEP_LOCAL = 40; // finished, synced meetings kept in the browser for the popup

const VERSION = chrome.runtime.getManifest().version;

let queue = Promise.resolve();
function serial(task) {
  const run = queue.then(task, task);
  queue = run.then(() => undefined, () => undefined);
  return run;
}

// The hub runs on this computer and nowhere else: captions must never be
// sent to another machine. Returns the address in its plain form
// (http://127.0.0.1:4317), or '' for anything that is not this computer.
function localHubUrl(value) {
  try {
    const url = new URL(String(value || '').trim());
    if (url.protocol !== 'http:' || (url.hostname !== '127.0.0.1' && url.hostname !== 'localhost')) return '';
    if (url.username || url.password) return '';
    return url.origin;
  } catch {
    return '';
  }
}

async function getSettings() {
  const { settings } = await chrome.storage.local.get('settings');
  const merged = { ...DEFAULT_SETTINGS, ...(settings || {}) };
  // An address stored by an older version is checked too.
  merged.hubUrl = localHubUrl(merged.hubUrl) || DEFAULT_SETTINGS.hubUrl;
  return merged;
}

async function getIndex() {
  const { index } = await chrome.storage.local.get('index');
  return Array.isArray(index) ? index : [];
}

async function getMeeting(id) {
  const key = `m:${id}`;
  const data = await chrome.storage.local.get(key);
  return data[key] || null;
}

async function saveMeeting(meeting, index, changes = {}) {
  let item = index.find((entry) => entry.id === meeting.id);
  if (!item) {
    item = { id: meeting.id };
    index.unshift(item);
  }
  Object.assign(item, {
    code: meeting.code,
    title: meeting.title,
    startedAt: meeting.startedAt,
    endedAt: meeting.endedAt || null,
    status: meeting.status,
    entryCount: meeting.entries.length,
  }, changes);
  await chrome.storage.local.set({ [`m:${meeting.id}`]: meeting, index });
  return item;
}

function newId(code, startedAt) {
  const d = new Date(startedAt);
  const pad = (n) => String(n).padStart(2, '0');
  const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}`;
  const tail = Math.random().toString(36).slice(2, 6).padEnd(4, '0');
  const safeCode = String(code || 'meet').replace(/[^A-Za-z0-9-]/g, '').slice(0, 40) || 'meet';
  return `${stamp}-${safeCode}-${tail}`;
}

async function tabExists(tabId) {
  if (typeof tabId !== 'number') return false;
  try {
    await chrome.tabs.get(tabId);
    return true;
  } catch {
    return false;
  }
}

/* ---------- pairing ----------
   The hub takes meetings only from an extension it was paired with, and this
   extension hands meetings only to the hub it was paired with. Pairing is
   done once, with one click in nottee's window ("connecting" below). Where
   nottee's connector is not registered (nottee started from its source
   folder), nottee's Setup page shows a code instead and the owner pastes it
   into the popup. The code is never sent. Both sides derive this extension's key
   from it, and each proves to the other that it has the key. After that
   every push is signed with the key, and the hub must sign a number made up
   for each check: a program that only took the hub's address cannot. */

const hex = (buffer) => [...new Uint8Array(buffer)].map((b) => b.toString(16).padStart(2, '0')).join('');
const randomHex = (bytes) => hex(crypto.getRandomValues(new Uint8Array(bytes)));

async function hmac(secret, text) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return hex(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(text)));
}

async function sha256(text) {
  return hex(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)));
}

// A name the hub knows this extension by. It is no secret.
async function extensionId() {
  let { extId } = await chrome.storage.local.get('extId');
  if (!/^[0-9a-f]{16}$/.test(extId || '')) {
    extId = randomHex(8);
    await chrome.storage.local.set({ extId });
  }
  return extId;
}

async function getPair() {
  const { pair } = await chrome.storage.local.get('pair');
  return pair && /^[0-9a-f]{64}$/.test(pair.key || '') ? pair : null;
}

// The name nottee lists this browser under. Before the first meeting the
// Meet tab has not said which browser this is, so it is read off here.
async function browserName() {
  const agent = navigator.userAgent;
  const guess = /Firefox\//.test(agent) ? 'firefox' : /Edg\//.test(agent) ? 'edge' : /OPR\//.test(agent) ? 'opera' : /Vivaldi/.test(agent) ? 'vivaldi' : navigator.brave ? 'brave' : 'chrome';
  return (await chrome.storage.local.get('browser')).browser || guess;
}

async function pairWithHub(code) {
  const wanted = String(code || '').trim().toLowerCase();
  if (!/^[0-9a-f]{32}$/.test(wanted)) return { error: 'That is not a pairing code. Copy it from the Setup page of nottee.' };
  const id = await extensionId();
  const nonce = randomHex(16);
  const browser = await browserName();
  let answer;
  try {
    answer = await hubFetch('/api/pair', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id, nonce, name: browser, mac: await hmac(wanted, `pair|${id}|${nonce}`) }),
    });
  } catch (err) {
    return { error: err.status === 403 ? 'nottee did not accept that code. Codes work once and for ten minutes: get a new one on its Setup page.' : `nottee could not be reached: ${err.message}` };
  }
  const key = await hmac(wanted, `key|${id}`);
  // Only the hub that gave out the code can answer this.
  if (!answer || answer.proof !== await hmac(key, nonce)) return { error: 'The program that answered is not the nottee that gave out this code. Nothing was paired.' };
  await chrome.storage.local.set({ pair: { key, pairedAt: Date.now() } });
  const hub = await checkHub();
  pushDirty({ force: true });
  return { ok: true, hub };
}

/* ---------- connecting with one click ----------
   The browser starts nottee's connector, the one program Windows knows under
   this name, and lets only this extension talk to it. The connector asks the
   owner in nottee's window and brings back this extension's key after the
   yes. Nothing about a meeting goes this way, and nothing leaves the browser
   before the yes.

   What happened last is kept in storage as `connect`: { state, at }.
   states: starting, waiting, refused, unanswered, no-connector, not-running,
   not-yours, failed. */

const CONNECTOR = 'in.nikz.nottee';
// The attempt that is under way. It lives and dies with its open port, which
// also keeps this script awake, so it needs no place in storage.
let connecting = null;

const setConnect = (state) => chrome.storage.local.set({ connect: { state, at: Date.now() } });

function connectToNottee({ open = false } = {}) {
  if (connecting) return connecting;
  connecting = runConnector(open).catch((err) => {
    console.error('[nottee]', err);
    return setConnect('failed');
  }).finally(() => { connecting = null; });
  return connecting;
}

async function runConnector(open) {
  const id = await extensionId();
  const name = await browserName();
  await setConnect('starting');
  const answer = await new Promise((resolve) => {
    let port;
    try { port = chrome.runtime.connectNative(CONNECTOR); } catch { resolve({ type: 'error', code: 'no-connector' }); return; }
    let started = false;
    port.onMessage.addListener((message) => {
      started = true;
      if (!message) return;
      if (message.type === 'starting' || message.type === 'waiting') setConnect(message.type);
      else { resolve(message); port.disconnect(); }
    });
    port.onDisconnect.addListener(() => {
      // Read, so that the browser does not report it as an error nobody saw.
      const why = chrome.runtime.lastError || port.error;
      if (why) console.info('[nottee] connector:', why.message);
      resolve({ type: 'error', code: started ? 'failed' : 'no-connector' });
    });
    port.postMessage({ type: 'connect', id, name, open });
  });
  if (answer.type !== 'connected') {
    const known = ['no-connector', 'not-running', 'not-yours'];
    await setConnect(answer.type === 'error' ? (known.includes(answer.code) ? answer.code : 'failed') : answer.type === 'refused' ? 'refused' : 'unanswered');
    return;
  }
  const hubUrl = localHubUrl(answer.url);
  if (!/^[0-9a-f]{64}$/.test(answer.key || '') || !hubUrl) { await setConnect('failed'); return; }
  const settings = { ...(await getSettings()), hubUrl };
  await chrome.storage.local.set({ pair: { key: answer.key, pairedAt: Date.now() }, settings });
  await chrome.storage.local.remove('connect');
  await checkHub();
  await pushDirty({ force: true });
}

// Asks by itself once, when nottee is there and was never asked: right after
// the extension was added, or when nottee is started later. After "Not now",
// a question nobody answered, or a browser disconnected in nottee, only the
// owner's click asks again.
async function connectByItself(hub) {
  if (!hub.ok || hub.paired || hub.forgotten || connecting || await getPair()) return;
  const { connect } = await chrome.storage.local.get('connect');
  const again = !connect || connect.state === 'not-running'
    || (connect.state === 'no-connector' && Date.now() - connect.at > 600000);
  if (again) connectToNottee();
}

async function connectState() {
  const { connect } = await chrome.storage.local.get('connect');
  // The browser ended this script in the middle of an attempt.
  if (connect && !connecting && (connect.state === 'starting' || connect.state === 'waiting')) return { ...connect, state: 'unanswered' };
  return connect || null;
}

/* ---------- hub ---------- */

async function hubFetch(path, options = {}) {
  const { signed, ...init } = options;
  const { hubUrl } = await getSettings();
  const browser = (await chrome.storage.local.get('browser')).browser || 'chrome';
  const headers = { 'X-Nottee-Client': `${browser}/${VERSION}`, ...(init.headers || {}) };
  if (signed) {
    const pair = await getPair();
    if (!pair) throw Object.assign(new Error('Not paired with nottee'), { status: 401 });
    const time = String(Date.now());
    headers['X-Nottee-Ext'] = await extensionId();
    headers['X-Nottee-Time'] = time;
    headers['X-Nottee-Sign'] = await hmac(pair.key, `${init.method || 'GET'}|${path.split('?')[0]}|${time}|${await sha256(init.body || '')}`);
  }
  const res = await fetch(`${hubUrl.replace(/\/+$/, '')}${path}`, { ...init, headers, signal: AbortSignal.timeout(8000) });
  if (!res.ok) throw Object.assign(new Error(`Hub answered ${res.status}`), { status: res.status });
  return res.json();
}

// Is the hub there, is this extension paired with it, and is it the real one?
// `paired` is true only when the hub proved it holds this extension's key.
async function checkHub() {
  let hub;
  try {
    const id = await extensionId();
    const pair = await getPair();
    const nonce = randomHex(16);
    const info = await hubFetch(`/api/health?ext=${id}&nonce=${nonce}`);
    const now = Date.now();
    if (!info || info.name !== 'nottee') hub = { ok: false, error: 'Something else is answering on that address.', checkedAt: now };
    else if (!pair) hub = { ok: true, paired: false, version: info.version, checkedAt: now };
    else if (info.extProof === await hmac(pair.key, nonce)) hub = { ok: true, paired: true, provenAt: now, version: info.version, checkedAt: now };
    else if (info.paired === false) hub = { ok: true, paired: false, forgotten: true, version: info.version, checkedAt: now };
    else hub = { ok: false, error: 'A program that is not your nottee answers on the hub\'s address. Nothing is handed to it.', checkedAt: now };
  } catch (err) {
    hub = { ok: false, error: String(err && err.message || err), checkedAt: Date.now() };
  }
  await chrome.storage.local.set({ hub });
  return hub;
}

// Push one meeting as a full snapshot. The hub merges by line number, so
// repeating a push is always safe.
async function pushMeeting(id) {
  const meeting = await getMeeting(id);
  if (!meeting) return false;
  const rev = meeting.rev || 0;
  // Nothing leaves the browser before the hub proved, within the last
  // minute, that it is the one this extension is paired with.
  let { hub } = await chrome.storage.local.get('hub');
  if (!hub || !hub.ok || !hub.paired || Date.now() - (hub.provenAt || 0) > 60000) hub = await checkHub();
  if (!hub.ok || !hub.paired) return false;
  try {
    await hubFetch(`/api/ingest/${encodeURIComponent(id)}`, {
      method: 'PUT',
      signed: true,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(meeting),
    });
  } catch (err) {
    // 401: the hub no longer knows this pairing.
    await chrome.storage.local.set({ hub: err.status === 401
      ? { ok: true, paired: false, forgotten: true, checkedAt: Date.now() }
      : { ok: false, error: String(err && err.message || err), checkedAt: Date.now() } });
    return false;
  }
  await serial(async () => {
    const index = await getIndex();
    const item = index.find((entry) => entry.id === id);
    const latest = await getMeeting(id);
    if (!item || !latest) return;
    item.pushedAt = Date.now();
    if ((latest.rev || 0) === rev) {
      item.dirty = false;
      item.syncedAt = Date.now();
    }
    await chrome.storage.local.set({ index, hub: { ...hub, ok: true, paired: true, checkedAt: Date.now() } });
  });
  return true;
}

async function pushDirty({ force = false } = {}) {
  const index = await getIndex();
  if (!force) {
    // The hub was unreachable a moment ago: do not hammer it on every caption.
    const { hub } = await chrome.storage.local.get('hub');
    if (hub && (!hub.ok || !hub.paired) && Date.now() - (hub.checkedAt || 0) < 30000) return;
  }
  for (const item of index) {
    if (!item.dirty) continue;
    if (!force && item.status === 'live' && Date.now() - (item.pushedAt || 0) < PUSH_GAP_MS) continue;
    const ok = await pushMeeting(item.id);
    if (!ok) break; // hub is down; the alarm tries again
  }
  await refreshBadge();
}

/* ---------- meeting lifecycle ---------- */

async function startMeeting(message, tabId) {
  const settings = await getSettings();
  if (message.browser) await chrome.storage.local.set({ browser: String(message.browser).slice(0, 20) });
  if (!settings.capture) return { id: null, settings };
  const reply = await serial(async () => {
    const index = await getIndex();
    const now = Date.now();
    let resume = null;
    for (const item of index) {
      if (!message.code || item.code !== message.code) continue;
      const recentlyLive = item.status === 'live' && now - (item.lastUpdate || 0) < RESUME_WINDOW_MS;
      const recentlyEnded = item.status === 'ended' && item.endedAt && now - Date.parse(item.endedAt) < RESUME_WINDOW_MS;
      if (!recentlyLive && !recentlyEnded) continue;
      // Another open tab is actively feeding this meeting: keep them apart.
      const otherTabActive = item.status === 'live' && item.tabId !== tabId && !item.closingAt
        && now - (item.lastUpdate || 0) < 60000 && await tabExists(item.tabId);
      if (!otherTabActive) resume = item;
      break;
    }
    let meeting = resume ? await getMeeting(resume.id) : null;
    if (!meeting) {
      meeting = {
        id: newId(message.code, message.startedAt || new Date().toISOString()),
        platform: 'google-meet',
        code: message.code || '',
        url: message.url || '',
        title: message.title || '',
        startedAt: message.startedAt || new Date().toISOString(),
        entries: [],
        rev: 0,
      };
    }
    meeting.status = 'live';
    delete meeting.endedAt;
    meeting.browser = message.browser || meeting.browser || '';
    if (message.selfName) meeting.selfName = message.selfName;
    if (message.title) meeting.title = message.title;
    meeting.rev = (meeting.rev || 0) + 1;
    await saveMeeting(meeting, index, { tabId, lastUpdate: now, closingAt: 0, dirty: true });
    const nextSeq = meeting.entries.reduce((max, entry) => Math.max(max, entry.seq + 1), 0);
    return { id: meeting.id, nextSeq, settings };
  });
  pushDirty({ force: true });
  // The Meet tab says so when nothing can be recorded for want of a pairing.
  if (reply && reply.id && !(await getPair())) reply.notPaired = true;
  return reply;
}

async function updateMeeting(message, tabId) {
  const known = await serial(async () => {
    const index = await getIndex();
    const meeting = await getMeeting(message.id);
    if (!meeting) return false;
    const bySeq = new Map(meeting.entries.map((entry) => [entry.seq, entry]));
    for (const entry of Array.isArray(message.entries) ? message.entries : []) {
      if (!entry || !Number.isInteger(entry.seq)) continue;
      bySeq.set(entry.seq, { seq: entry.seq, speaker: String(entry.speaker || ''), text: String(entry.text || ''), at: entry.at, end: entry.end });
    }
    const changed = (message.entries || []).length > 0 || (message.title && message.title !== meeting.title) || meeting.status !== 'live';
    meeting.entries = [...bySeq.values()].sort((a, b) => a.seq - b.seq);
    if (message.title) meeting.title = message.title;
    if (message.selfName) meeting.selfName = message.selfName;
    meeting.status = 'live';
    delete meeting.endedAt;
    if (changed) meeting.rev = (meeting.rev || 0) + 1;
    const changes = { tabId, lastUpdate: Date.now(), closingAt: message.closing ? Date.now() : 0 };
    if (changed) changes.dirty = true;
    await saveMeeting(meeting, index, changes);
    return true;
  });
  if (message.closing) chrome.alarms.create('nottee-closing', { when: Date.now() + CLOSING_GRACE_MS + 10000 });
  await pushDirty();
  return { ok: known };
}

async function endMeeting(id, endedAt) {
  await serial(async () => {
    const index = await getIndex();
    const meeting = await getMeeting(id);
    if (!meeting || meeting.status === 'ended') return;
    meeting.status = 'ended';
    meeting.endedAt = endedAt || new Date().toISOString();
    meeting.rev = (meeting.rev || 0) + 1;
    await saveMeeting(meeting, index, { dirty: true, closingAt: 0 });
  });
  await pushDirty({ force: true });
}

// Close meetings whose tab went away without a clean goodbye, retry pushes,
// and drop old synced meetings from browser storage.
async function housekeeping() {
  const now = Date.now();
  const toEnd = [];
  for (const item of await getIndex()) {
    if (item.status !== 'live') continue;
    const idle = now - (item.lastUpdate || 0);
    if (item.closingAt && now - item.closingAt >= CLOSING_GRACE_MS) toEnd.push(item);
    else if (idle > RESUME_WINDOW_MS) toEnd.push(item);
    else if (idle > STALE_MS && !(await tabExists(item.tabId))) toEnd.push(item);
  }
  for (const item of toEnd) await endMeeting(item.id, new Date(item.lastUpdate || now).toISOString());

  const hub = await checkHub();
  await pushDirty({ force: true });
  await connectByItself(hub);

  await serial(async () => {
    const index = await getIndex();
    const finished = index.filter((item) => item.status === 'ended' && !item.dirty);
    const drop = finished.slice(KEEP_LOCAL);
    if (!drop.length) return;
    const ids = new Set(drop.map((item) => item.id));
    await chrome.storage.local.remove(drop.map((item) => `m:${item.id}`));
    await chrome.storage.local.set({ index: index.filter((item) => !ids.has(item.id)) });
  });
  await refreshBadge();
}

async function refreshBadge() {
  const index = await getIndex();
  const { hub } = await chrome.storage.local.get('hub');
  const live = index.some((item) => item.status === 'live');
  const waiting = index.some((item) => item.dirty && item.status === 'ended');
  let text = '';
  let color = '#1b2233';
  // "REC" only when the meeting really reaches nottee.
  if (live && hub && hub.ok && hub.paired === false) { text = '!'; color = '#b7791f'; }
  else if (live) { text = 'REC'; color = '#d13b3b'; }
  else if (waiting && hub && !hub.ok) { text = '!'; color = '#b7791f'; }
  await chrome.action.setBadgeText({ text });
  await chrome.action.setBadgeBackgroundColor({ color });
}

async function broadcastSettings(settings) {
  let tabs = [];
  try {
    tabs = await chrome.tabs.query({ url: 'https://meet.google.com/*' });
  } catch { /* no access yet */ }
  for (const tab of tabs) {
    try {
      await chrome.tabs.sendMessage(tab.id, { type: 'nottee:settings', settings });
    } catch { /* tab has no content script */ }
  }
}

/* ---------- events ---------- */

async function handle(message, sender) {
  const tabId = sender.tab ? sender.tab.id : undefined;
  // These are for the extension's own pages (the popup). The Meet
  // page, were it taken over, may not read stored transcripts or change the
  // settings: a content script's messages carry the address of its page.
  const ownPage = String(sender.url || '').startsWith(chrome.runtime.getURL(''));
  if (!ownPage && ['nottee:status', 'nottee:set-settings', 'nottee:get-meeting', 'nottee:pair', 'nottee:connect', 'nottee:open-hub'].includes(message && message.type)) {
    return { error: 'Not available to a page' };
  }
  switch (message && message.type) {
    case 'nottee:start':
      return startMeeting(message, tabId);
    case 'nottee:update':
      return updateMeeting(message, tabId);
    case 'nottee:end':
      await endMeeting(message.id, message.endedAt);
      return { ok: true };
    case 'nottee:status': {
      const hub = message.check ? await checkHub() : (await chrome.storage.local.get('hub')).hub || null;
      if (message.check) await pushDirty({ force: true });
      return { hub, index: await getIndex(), settings: await getSettings(), connect: await connectState(), hasPair: Boolean(await getPair()), version: VERSION };
    }
    case 'nottee:set-settings': {
      const next = { ...(await getSettings()), ...(message.settings || {}) };
      const wanted = String(next.hubUrl || '').trim();
      next.hubUrl = wanted ? localHubUrl(wanted) : DEFAULT_SETTINGS.hubUrl;
      if (!next.hubUrl) return { error: 'The hub address must be on this computer, for example http://127.0.0.1:4317. Nothing was changed.' };
      await chrome.storage.local.set({ settings: next });
      await broadcastSettings(next);
      return { settings: next, hub: await checkHub() };
    }
    case 'nottee:get-meeting':
      return { meeting: await getMeeting(message.id) };
    case 'nottee:connect':
      connectToNottee({ open: true });   // the popup follows it through nottee:status
      return { ok: true };
    case 'nottee:pair':
      return pairWithHub(message.code);
    case 'nottee:open-hub': {
      // nottee shows its pages only to a browser it let in: ask it for an
      // address that works once.
      const { hubUrl } = await getSettings();
      const base = hubUrl.replace(/\/+$/, '');
      let url = base;
      try {
        const answer = await hubFetch('/api/enter-code', { method: 'POST', signed: true, headers: { 'Content-Type': 'application/json' }, body: '{}' });
        if (typeof answer.url === 'string' && /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?\/enter\?code=[0-9a-f]+$/.test(answer.url)) url = answer.url;
      } catch { /* not paired, or the hub is away: its plain address */ }
      await chrome.tabs.create({ url });
      return { ok: true };
    }
    default:
      return { error: 'Unknown message' };
  }
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || typeof message.type !== 'string' || !message.type.startsWith('nottee:')) return false;
  (async () => {
    try {
      sendResponse(await handle(message, sender));
    } catch (err) {
      console.error('[nottee]', err);
      sendResponse({ error: String(err && err.message || err) });
    }
  })();
  return true; // keep the channel open for the async answer
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === 'nottee-tick' || alarm.name === 'nottee-closing') housekeeping().catch((err) => console.error('[nottee]', err));
});

chrome.tabs.onRemoved.addListener((tabId) => {
  (async () => {
    const index = await getIndex();
    for (const item of index) {
      if (item.status === 'live' && item.tabId === tabId) await endMeeting(item.id, new Date().toISOString());
    }
  })().catch((err) => console.error('[nottee]', err));
});

async function boot() {
  const existing = await chrome.alarms.get('nottee-tick');
  if (!existing) await chrome.alarms.create('nottee-tick', { periodInMinutes: 1 });
  await housekeeping();
}

// Runs every time the background script wakes up: make sure the timer exists.
(async () => {
  try {
    if (!(await chrome.alarms.get('nottee-tick'))) await chrome.alarms.create('nottee-tick', { periodInMinutes: 1 });
  } catch (err) {
    console.error('[nottee]', err);
  }
})();

chrome.runtime.onInstalled.addListener(() => { boot().catch((err) => console.error('[nottee]', err)); });
chrome.runtime.onStartup.addListener(() => { boot().catch((err) => console.error('[nottee]', err)); });
