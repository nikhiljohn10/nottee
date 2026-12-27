// A newer nottee: the line in the side bar with "Update and restart", and the
// choice in Settings. The hub downloads and checks the installer
// (server/updates.js); nothing is installed without the click here.

let ctx = null;
const line = document.getElementById('update-line');
const view = () => ctx.state.updates;

export function init(context) {
  ctx = context;
  // The window was opened again: the hub asks GitHub when an hour has passed.
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && view() && view().enabled) ctx.api('/api/update/check', { method: 'POST', body: { soft: true } }).catch(() => {});
  });
}

async function install(version) {
  const text = [`Update nottee to version ${version} now?`,
    'nottee closes, the new version is installed, and nottee opens again. Your meetings and settings are not touched.',
    view().everyone && 'Windows will ask for administrator permission, because nottee is installed for all users.',
    'If the new version needs newer packages or models for the recording engine, nottee then downloads those too. Nothing is recorded until that has finished.'];
  if (!window.confirm(text.filter(Boolean).join('\n\n'))) return;
  try {
    await ctx.api('/api/update/install', { method: 'POST', body: {} });
    document.body.append(ctx.h('div', { class: 'locked-note', role: 'alert' },
      ctx.h('h1', { class: 'title', text: `Updating nottee to ${version}` }),
      ctx.h('p', { text: 'nottee closes now and opens again when the update is done.' })));
  } catch (err) { ctx.toast(err.message); }
}

export function renderLine() {
  const u = view();
  const { h } = ctx;
  const a = u && u.available;
  const failed = u && u.last && !u.last.ok ? u.last : null;
  const link = a && h('a', { href: a.url, target: '_blank', rel: 'noopener', text: 'What is new' });
  const parts = [];
  if (failed) parts.push(h('span', { text: `The update to ${failed.version} did not finish. ${failed.text} ` }));
  if (a && a.stage === 'ready') {
    parts.push(`nottee ${a.version} is ready. `, link, h('div', { class: 'formrow' }, h('button', { class: 'btn primary', type: 'button', text: 'Update and restart', onclick: () => install(a.version) })));
  } else if (a && a.stage === 'downloading') parts.push(`nottee ${a.version} is out. Downloading, ${a.percent}%. `, link);
  else if (a && a.stage === 'failed') parts.push(`nottee ${a.version} is out, but it could not be downloaded: ${a.error}. `, h('a', { href: a.url, target: '_blank', rel: 'noopener', text: 'Download it by hand' }));
  else if (a) parts.push(`nottee ${a.version} is out. `, h('a', { href: a.url, target: '_blank', rel: 'noopener', text: 'See what is new and download it' }));
  line.hidden = !parts.length;
  line.replaceChildren(...parts);
}

// Once, at the first look after an update.
export function greet() {
  const u = view();
  if (!u || !u.last || !u.last.ok) return;
  ctx.toast(`nottee was updated to version ${u.last.version}.`);
  ctx.api('/api/update/seen', { method: 'POST', body: {} }).catch(() => {});
}

function stateText() {
  const u = view();
  if (!u) return '';
  const here = `This is nottee ${u.current}`;
  if (!u.enabled) return `${here}.`;
  if (u.error) return `${here}. The last check failed: ${u.error}.`;
  if (u.available) return `${here}. Version ${u.available.version} is out${u.available.stage === 'ready' ? ' and ready to install' : ''}.`;
  return u.checkedAt ? `${here}, the newest version (checked at ${new Date(u.checkedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}).` : `${here}.`;
}

export function refreshState() {
  const el = document.getElementById('update-state');
  if (el) el.textContent = stateText();
}

export function settingsField(mode) {
  const { h } = ctx;
  const option = (value, text) => h('option', { value, text, selected: mode === value });
  return h('div', { class: 'field' },
    h('label', { for: 'updateMode', text: 'New versions of nottee' }),
    h('select', { id: 'updateMode' },
      option('install', 'Download them, and let me install with one click'),
      option('tell', 'Only tell me'),
      option('off', 'Do not check')),
    h('small', { text: 'nottee asks GitHub for the newest version when it starts, when you open its window, and once a day. Nothing about you or your meetings is sent. An update is installed only when you click, never during a recording.' }),
    h('small', { id: 'update-state', text: stateText() }),
    h('div', { class: 'formrow' }, h('button', { class: 'btn', type: 'button', disabled: mode === 'off', text: 'Check now', onclick: async () => {
      try {
        ctx.state.updates = (await ctx.api('/api/update/check', { method: 'POST', body: {} })).updates;
        renderLine();
        refreshState();
      } catch (err) { ctx.toast(err.message); }
    } })));
}
