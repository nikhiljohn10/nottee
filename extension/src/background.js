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

/* ---------- hub ---------- */

async function hubFetch(path, options = {}) {
  const { hubUrl } = await getSettings();
  const browser = (await chrome.storage.local.get('browser')).browser || 'chrome';
  const res = await fetch(`${hubUrl.replace(/\/+$/, '')}${path}`, {
    ...options,
    headers: { 'X-Nottee-Client': `${browser}/${VERSION}`, ...(options.headers || {}) },
    signal: AbortSignal.timeout(8000),
  });
  if (!res.ok) throw new Error(`Hub answered ${res.status}`);
  return res.json();
}

async function checkHub() {
  let hub;
  try {
    const info = await hubFetch('/api/health');
    hub = info && info.name === 'nottee'
      ? { ok: true, version: info.version, checkedAt: Date.now() }
      : { ok: false, error: 'Something else is answering on that address.', checkedAt: Date.now() };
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
  try {
    await hubFetch(`/api/ingest/${encodeURIComponent(id)}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(meeting),
    });
  } catch (err) {
    await chrome.storage.local.set({ hub: { ok: false, error: String(err && err.message || err), checkedAt: Date.now() } });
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
    await chrome.storage.local.set({ index, hub: { ok: true, checkedAt: Date.now() } });
  });
  return true;
}

async function pushDirty({ force = false } = {}) {
  const index = await getIndex();
  if (!force) {
    // The hub was unreachable a moment ago: do not hammer it on every caption.
    const { hub } = await chrome.storage.local.get('hub');
    if (hub && !hub.ok && Date.now() - (hub.checkedAt || 0) < 30000) return;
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

  await checkHub();
  await pushDirty({ force: true });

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
  if (live) { text = 'REC'; color = '#d13b3b'; }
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
  // These three are for the extension's own pages (the popup). The Meet
  // page, were it taken over, may not read stored transcripts or change the
  // settings: a content script's messages carry the address of its page.
  const ownPage = String(sender.url || '').startsWith(chrome.runtime.getURL(''));
  if (!ownPage && ['nottee:status', 'nottee:set-settings', 'nottee:get-meeting'].includes(message && message.type)) {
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
      return { hub, index: await getIndex(), settings: await getSettings(), version: VERSION };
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
