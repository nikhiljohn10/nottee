// Settings, Connections: the AI apps that can read the transcripts. The hub
// says which are on this computer (server/ai-apps.js) and connects one when its
// button is pressed.

let ctx;
let found = null;      // what the hub said last
let asking = false;
let busy = '';
const waiting = new Set();   // opened, and the app itself asks now

export function init(context) {
  ctx = context;
  // The owner comes back from the other app: look again.
  window.addEventListener('focus', () => { if (waiting.size && document.getElementById('ai-box')) refresh(); });
}

async function refresh() {
  if (asking) return;
  asking = true;
  try { found = await ctx.api('/api/ai-apps'); } catch { found = found || { apps: [] }; }
  asking = false;
  ctx.redrawSettings();
}

// Looks anew each time the Settings page is made.
export function look() { waiting.clear(); refresh(); }

async function connect(app) {
  const text = [
    `Connect nottee to ${app.name}?`,
    app.id === 'lmstudio'
      ? `${app.name} can then list, search and read your meeting transcripts.`
      : `${app.name} can then list, search and read your meeting transcripts. What it reads is sent to the company whose AI it uses.`,
    app.asks ? `${app.name} opens and asks you once more.` : `nottee is added to the settings of ${app.name} for all your projects.`,
  ];
  if (!window.confirm(text.join('\n\n'))) return;
  busy = app.id;
  ctx.redrawSettings();
  try {
    found = await ctx.api(`/api/ai-apps/${app.id}`, { method: 'POST', body: { agreed: true } });
    if (app.asks) waiting.add(app.id);
    ctx.toast(app.asks ? `Confirm it in ${app.name}` : `Connected. Start ${app.name} again to use it.`);
  } catch (err) { ctx.toast(err.message); }
  busy = '';
  ctx.redrawSettings();
}

export function body() {
  const { h } = ctx;
  if (!found) return [h('p', { class: 'hint', text: 'Looking for AI apps…' })];
  const here = found.apps.filter((app) => app.here);
  const others = found.apps.filter((app) => !app.here).map((app) => app.name);
  return [
    here.length > 0 && h('ul', { class: 'browsers ai-apps' }, here.map((app) => h('li', { class: 'browser' },
      h('p', {}, h('strong', { text: app.name }), ': ', h('span', {
        class: app.connected ? 'seen ok' : 'seen',
        text: app.connected ? 'connected' : waiting.has(app.id) ? `confirm it in ${app.name}` : 'not connected',
      })),
      h('div', { class: 'formrow' }, h('button', {
        class: 'btn', type: 'button', id: `ai-${app.id}`, disabled: Boolean(busy),
        text: busy === app.id ? 'Connecting…' : app.connected ? `Connect ${app.name} again` : `Connect ${app.name}`,
        onclick: () => connect(app),
      }))))),
    others.length > 0 && h('p', { class: 'hint', text: `${here.length ? 'Not found on this computer' : 'None of the apps nottee can connect by itself was found'}: ${others.join(', ')}.` }),
  ].filter(Boolean);
}
