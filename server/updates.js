'use strict';
// "A newer version is out": asked of GitHub once a day, and only when the
// owner has ticked it in Settings. Nothing about this PC or its meetings is
// sent; GitHub sees the request itself, like for any web page. Nothing is
// downloaded or installed: the window shows a link.

const RELEASES_URL = 'https://api.github.com/repos/nikhiljohn10/nottee/releases/latest';
const PAGE = 'https://github.com/nikhiljohn10/nottee/releases/tag/';
const DAY = 24 * 3600 * 1000;

function parse(version) {
  const m = /^v?(\d{1,5})\.(\d{1,5})\.(\d{1,5})$/.exec(String(version || '').trim());
  return m ? m.slice(1).map(Number) : null;
}

function newer(candidate, current) {
  const a = parse(candidate);
  const b = parse(current);
  if (!a || !b) return false;
  for (let i = 0; i < 3; i += 1) if (a[i] !== b[i]) return a[i] > b[i];
  return false;
}

function createUpdates({ getConfig, current, onChange = () => {} }) {
  const state = { latest: '', checkedAt: '', error: '' };
  let timer = null;
  let running = null;
  const enabled = () => Boolean((getConfig().updates || {}).check);

  async function ask() {
    try {
      const res = await fetch(process.env.NOTTEE_RELEASES_URL || RELEASES_URL, {
        headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'nottee' },
        signal: AbortSignal.timeout(15000),
      });
      if (!res.ok) throw new Error(`GitHub answered ${res.status}`);
      const version = parse((await res.json()).tag_name);
      if (!version) throw new Error('GitHub named no version');
      state.latest = version.join('.');
      state.error = '';
    } catch (err) {
      state.error = err.message;
    }
    state.checkedAt = new Date().toISOString();
    onChange();
  }

  function check() {
    if (!enabled()) return Promise.resolve();
    if (!running) running = ask().finally(() => { running = null; });
    return running;
  }

  // Follow the setting: at the start of the hub and after it was changed.
  function apply() {
    clearInterval(timer);
    timer = null;
    if (!enabled()) { Object.assign(state, { latest: '', checkedAt: '', error: '' }); return; }
    timer = setInterval(check, DAY);
    timer.unref();
    check();
  }

  // The address is made here from the version number, never taken from the answer.
  const view = () => ({
    enabled: enabled(),
    current,
    checkedAt: state.checkedAt,
    error: state.error,
    available: enabled() && newer(state.latest, current) ? { version: state.latest, url: `${PAGE}v${state.latest}` } : null,
  });

  return { apply, check, view, stop: () => clearInterval(timer) };
}

module.exports = { createUpdates, newer };
