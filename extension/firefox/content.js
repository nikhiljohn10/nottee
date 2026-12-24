// nottee content script for meet.google.com.
// Reads the live captions Google Meet renders in the page and streams them to
// the extension's background script. No audio is recorded and nothing is sent
// anywhere except your own nottee hub.
//
// Google changes Meet's markup from time to time. Everything that depends on it
// is collected in MEET below, and the capture logic leans on structure and icon
// names (which are language-independent) rather than on obfuscated class names.

(() => {
  if (window.__notteeLoaded) return;
  window.__notteeLoaded = true;

  const MEET = {
    // Icon-font ligatures used by Meet's toolbar buttons.
    iconSelector: '.google-symbols, .material-icons-extended, .material-symbols-outlined, .google-material-icons',
    leaveIcons: ['call_end'],
    captionIcons: ['closed_caption_off', 'closed_caption', 'closed_caption_disabled', 'translate_cc'],
    // Buttons that exist once you are inside the call, but not in the waiting room.
    inCallIcons: ['chat', 'chat_bubble', 'people', 'back_hand'],
    // The live-caption area.
    captionRegion: ['div[role="region"][tabindex="0"]'],
    // Best-effort extras; capture works without them.
    titleSelectors: ['.u6vdEc', '[data-meeting-title]'],
    selfNameSelectors: ['.awLEm'],
  };

  const TICK_MS = 1000;
  const FLUSH_MS = 3000;
  const TRAIL_MS = 6000; // one more ping after the last change, so the hub gets the final words promptly
  const HEARTBEAT_MS = 30000;

  const state = {
    session: null, // { id, startedAt }
    starting: false,
    dead: false,
    settings: { capture: true, autoCaptions: true },
    entries: [],
    byElement: new Map(),
    nextSeq: 0,
    dirty: new Set(),
    metaDirty: false,
    trailing: false,
    title: '',
    selfName: '',
    missingTicks: 0,
    retryAt: 0,
    lastFlush: 0,
    region: null,
    observer: null,
    scanQueued: false,
    captions: { everOn: false, attempts: 0, lastAttempt: 0, joinedAt: 0, warned: false },
  };

  const clean = (text) => String(text || '').replace(/\s+/g, ' ').trim();

  /* ---------- reading Meet's page ---------- */

  function findIcon(names) {
    for (const el of document.querySelectorAll(MEET.iconSelector)) {
      if (names.includes(clean(el.textContent))) return el;
    }
    return null;
  }

  function findRegion() {
    for (const selector of MEET.captionRegion) {
      const el = document.querySelector(selector);
      if (el) return el;
    }
    return null;
  }

  const isRendered = (el) => Boolean(el && el.isConnected && el.getClientRects().length);

  // Returns [{ el, speaker, text }] for every caption block currently shown.
  // A block is "avatar + name, followed by the spoken text".
  function findCaptionBlocks(region) {
    const blocks = [];
    const seen = new Set();
    const add = (el, speaker, text) => {
      if (!el || seen.has(el)) return;
      seen.add(el);
      blocks.push({ el, speaker: clean(speaker), text: clean(text) });
    };

    for (const img of region.querySelectorAll('img')) {
      // Usual layout: <block><head><img><name/></head><text/></block>
      let found = false;
      let head = img.parentElement;
      for (let depth = 0; depth < 4 && head && head !== region; depth += 1, head = head.parentElement) {
        const name = clean(head.textContent);
        const textEl = head.nextElementSibling;
        if (name && name.length <= 80 && textEl && !textEl.querySelector('img') && clean(textEl.textContent)) {
          add(head.parentElement, name, textEl.textContent);
          found = true;
          break;
        }
      }
      if (found) continue;
      // Flat layout: <block><img><name/><text/></block>
      const flatName = img.nextElementSibling;
      const flatText = flatName && flatName.nextElementSibling;
      if (flatName && flatText && clean(flatName.textContent) && !flatText.querySelector('img')) {
        add(img.parentElement, flatName.textContent, img.parentElement.lastElementChild.textContent);
      }
    }
    if (blocks.length) return blocks;

    // No avatars found (images blocked, or the markup changed): fall back to
    // "an element whose first part is a short name and last part is the text".
    const containers = [region, ...region.children];
    for (const container of containers) {
      for (const child of container.children) {
        if (child.children.length < 2) continue;
        const name = clean(child.firstElementChild.textContent);
        const text = clean(child.lastElementChild.textContent);
        if (name && name.length <= 80 && text && name !== text) add(child, name, text);
      }
      if (blocks.length) break;
    }
    return blocks;
  }

  function readTitle() {
    for (const selector of MEET.titleSelectors) {
      const el = document.querySelector(selector);
      const text = el && clean(el.getAttribute('data-meeting-title') || el.textContent);
      if (text) return text;
    }
    // Tab title looks like "Meet - Weekly sync" or "Meet – abc-defg-hij".
    return clean(document.title.replace(/^\(\d+\)\s*/, '').replace(/^(Google\s+)?Meet\s*[-–—:|]\s*/i, '')).replace(/^(Google\s+)?Meet$/i, '');
  }

  function meetingCode() {
    const first = location.pathname.split('/').filter(Boolean)[0] || '';
    return /^[a-z0-9-]{3,60}$/i.test(first) ? first.toLowerCase() : '';
  }

  function browserName() {
    const ua = navigator.userAgent;
    if (/Firefox\//.test(ua)) return 'firefox';
    if (navigator.brave) return 'brave';
    if (/Edg\//.test(ua)) return 'edge';
    return 'chrome';
  }

  /* ---------- talking to the background script ---------- */

  async function send(message) {
    if (state.dead) return null;
    try {
      return await chrome.runtime.sendMessage(message);
    } catch (err) {
      if (/context invalidated|Extension context/i.test(String(err && err.message))) {
        state.dead = true;
        stopObserving();
        notice('nottee was updated. Reload this tab to keep capturing.', { sticky: true, warn: true });
      }
      return null;
    }
  }

  /* ---------- capture ---------- */

  function scan() {
    state.scanQueued = false;
    if (!state.session) return;
    const region = findRegion();
    if (!region) return;
    const now = new Date().toISOString();
    for (const block of findCaptionBlocks(region)) {
      if (!block.text || !block.speaker) continue;
      let entry = state.byElement.get(block.el);
      // Meet starts a block over after a very long monologue, and occasionally
      // reuses a block for the next speaker. Either way: keep what we had and
      // begin a new line.
      if (entry && (entry.speaker !== block.speaker || block.text.length < entry.text.length - 250)) entry = null;
      if (!entry) {
        entry = { seq: state.nextSeq, speaker: block.speaker, text: block.text, at: now, end: now };
        state.nextSeq += 1;
        state.entries.push(entry);
        state.byElement.set(block.el, entry);
        state.dirty.add(entry.seq);
      } else if (entry.text !== block.text) {
        entry.text = block.text;
        entry.end = now;
        state.dirty.add(entry.seq);
      }
    }
    for (const el of state.byElement.keys()) if (!el.isConnected) state.byElement.delete(el);
    if (state.entries.length) state.captions.everOn = true;
  }

  function queueScan() {
    if (state.scanQueued) return;
    state.scanQueued = true;
    setTimeout(scan, 150);
  }

  function observe() {
    const region = findRegion();
    if (region === state.region && region && region.isConnected) return;
    stopObserving();
    if (!region) return;
    state.region = region;
    state.observer = new MutationObserver(queueScan);
    state.observer.observe(region, { childList: true, subtree: true, characterData: true });
    queueScan();
  }

  function stopObserving() {
    if (state.observer) state.observer.disconnect();
    state.observer = null;
    state.region = null;
  }

  function pressCaptionsShortcut() {
    const init = { key: 'c', code: 'KeyC', keyCode: 67, which: 67, bubbles: true, cancelable: true };
    document.dispatchEvent(new KeyboardEvent('keydown', init));
    document.dispatchEvent(new KeyboardEvent('keyup', init));
  }

  // Switch captions on once per meeting. It acts only while the captions
  // button can be found and says "off" (aria-pressed="false"). When the button
  // cannot be found the state is unknown, and pressing the shortcut then could
  // switch captions off: so nothing is pressed and a note asks the user. It
  // also leaves captions alone if you turn them off yourself later.
  function ensureCaptions() {
    const c = state.captions;
    const icon = findIcon(MEET.captionIcons);
    const button = icon && icon.closest('button, [role="button"]');
    const pressed = button ? button.getAttribute('aria-pressed') : null;
    const region = findRegion();
    const showing = isRendered(region);
    if (pressed === 'true' || (pressed === null && showing) || state.entries.length) {
      if (!c.everOn) notice('nottee is capturing this meeting’s captions.');
      c.everOn = true;
      return;
    }
    if (c.everOn) return; // they were on and someone switched them off: respect that
    const now = Date.now();
    const readablyOff = Boolean(button) && pressed === 'false';
    if (!state.settings.autoCaptions || c.attempts >= 8 || !readablyOff) {
      if (!c.warned && now - c.joinedAt > 12000) {
        c.warned = true;
        notice(readablyOff
          ? 'nottee: captions are off. Press C in Meet to switch them on.'
          : 'nottee cannot tell whether captions are on. If you see none, press C in Meet.', { sticky: true, warn: true });
      }
      return;
    }
    if (now - c.lastAttempt < 1600) return;
    c.lastAttempt = now;
    c.attempts += 1;
    if (c.attempts > 4 && clean(icon.textContent) === 'closed_caption_off') button.click();
    else pressCaptionsShortcut();
  }

  async function startSession() {
    state.starting = true;
    const startedAt = new Date().toISOString();
    state.title = readTitle();
    const reply = await send({
      type: 'nottee:start',
      code: meetingCode(),
      url: location.origin + location.pathname,
      title: state.title,
      selfName: state.selfName,
      browser: browserName(),
      startedAt,
    });
    state.starting = false;
    if (reply && reply.settings) state.settings = { ...state.settings, ...reply.settings };
    if (reply && reply.notPaired) {
      notice('nottee keeps this meeting\u2019s captions in the browser, but it is NOT recorded: this extension is not paired with nottee. Click the nottee button in the toolbar.', { sticky: true, warn: true });
    }
    if (!reply || !reply.id) {
      // Capture is switched off, or the background script is busy: ask again later.
      state.retryAt = Date.now() + 10000;
      return;
    }
    state.session = { id: reply.id, startedAt };
    state.entries = [];
    state.byElement = new Map();
    state.dirty = new Set();
    state.nextSeq = Number(reply.nextSeq) || 0;
    state.missingTicks = 0;
    state.lastFlush = Date.now();
    state.captions = { everOn: false, attempts: 0, lastAttempt: 0, joinedAt: Date.now(), warned: false };
  }

  async function flush(force) {
    if (!state.session) return;
    const due = Date.now() - state.lastFlush;
    const hasNews = state.dirty.size > 0 || state.metaDirty;
    const trailingDue = state.trailing && due >= TRAIL_MS;
    if (!force && !(hasNews && due >= FLUSH_MS) && !trailingDue && due < HEARTBEAT_MS) return;
    state.trailing = hasNews;
    const changed = state.entries.filter((entry) => state.dirty.has(entry.seq)).map((entry) => ({ ...entry }));
    state.dirty.clear();
    state.metaDirty = false;
    state.lastFlush = Date.now();
    const reply = await send({ type: 'nottee:update', id: state.session.id, title: state.title, selfName: state.selfName, entries: changed });
    // The background script did not answer or could not store the lines:
    // they are still to be handed over, so the next round sends them again.
    if ((!reply || reply.error) && !state.dead) {
      for (const entry of changed) state.dirty.add(entry.seq);
    }
  }

  async function endSession() {
    if (!state.session) return;
    scan();
    await flush(true);
    await send({ type: 'nottee:end', id: state.session.id, endedAt: new Date().toISOString() });
    state.session = null;
    stopObserving();
    hideNotice();
  }

  async function tick() {
    if (state.dead) return;
    if (!state.selfName) {
      for (const selector of MEET.selfNameSelectors) {
        const el = document.querySelector(selector);
        if (el && clean(el.textContent)) state.selfName = clean(el.textContent).slice(0, 120);
      }
    }
    // In a call = the hang-up button is there AND so is something that only
    // exists inside the call (the waiting room shows hang-up but none of these).
    const inCall = Boolean(findIcon(MEET.leaveIcons))
      && Boolean(findIcon(MEET.captionIcons) || findRegion() || findIcon(MEET.inCallIcons));

    if (!state.session) {
      if (inCall && !state.starting && Date.now() >= state.retryAt) await startSession();
      return;
    }
    if (!state.settings.capture) {
      await endSession();
      return;
    }
    if (!inCall) {
      state.missingTicks += 1;
      if (state.missingTicks >= 3) await endSession();
      return;
    }
    state.missingTicks = 0;
    const title = readTitle();
    if (title && title !== state.title) {
      state.title = title;
      state.metaDirty = true;
    }
    ensureCaptions();
    observe();
    scan();
    await flush(false);
  }

  /* ---------- small on-page notice ---------- */

  let noticeHost = null;
  let noticeTimer = 0;

  function notice(text, { sticky = false, warn = false } = {}) {
    if (!noticeHost) {
      noticeHost = document.createElement('div');
      noticeHost.style.cssText = 'position:fixed;top:12px;left:12px;z-index:2147483647;pointer-events:none;';
      const root = noticeHost.attachShadow({ mode: 'open' });
      const box = document.createElement('div');
      box.setAttribute('role', 'status');
      box.style.cssText = 'font:500 13px/1.4 "Segoe UI",system-ui,sans-serif;padding:8px 12px;border-radius:6px;max-width:320px;box-shadow:0 2px 10px rgba(0,0,0,.35);transition:opacity .2s;';
      root.append(box);
      document.documentElement.append(noticeHost);
    }
    const box = noticeHost.shadowRoot.firstElementChild;
    box.textContent = text;
    box.style.background = warn ? '#ffe14a' : '#1b2233';
    box.style.color = warn ? '#1b2233' : '#f3f5f8';
    box.style.opacity = '1';
    clearTimeout(noticeTimer);
    if (!sticky) noticeTimer = setTimeout(hideNotice, 6000);
  }

  function hideNotice() {
    if (noticeHost) noticeHost.shadowRoot.firstElementChild.style.opacity = '0';
  }

  /* ---------- lifecycle ---------- */

  let ticking = false;
  setInterval(async () => {
    if (ticking) return;
    ticking = true;
    try {
      await tick();
    } catch (err) {
      console.warn('[nottee]', err);
    } finally {
      ticking = false;
    }
  }, TICK_MS);

  // Tab closed or reloaded mid-meeting: hand over what we have. The background
  // script closes the meeting shortly after unless this tab comes straight back.
  window.addEventListener('pagehide', () => {
    if (!state.session || state.dead) return;
    scan();
    const changed = state.entries.filter((entry) => state.dirty.has(entry.seq));
    try {
      chrome.runtime.sendMessage({ type: 'nottee:update', id: state.session.id, title: state.title, selfName: state.selfName, entries: changed, closing: true });
    } catch { /* extension was reloaded */ }
  });

  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (message && message.type === 'nottee:probe') {
      const icon = findIcon(MEET.captionIcons);
      sendResponse({
        inCall: Boolean(state.session),
        lines: state.entries.length,
        captionsControl: Boolean(icon),
        captionRegion: Boolean(findRegion()),
      });
    }
    if (message && message.type === 'nottee:settings') {
      state.settings = { ...state.settings, ...message.settings };
      state.retryAt = 0;
    }
    return false;
  });
})();
