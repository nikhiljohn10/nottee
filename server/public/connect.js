// "Connect Chrome to nottee?": the owner's yes to a browser extension that
// asks to hand its meetings to nottee. The browser starts nottee's connector,
// the connector asks the hub, and this window shows the question on whatever
// page is open. See "connecting with one click" in server/index.js.

let ctx = null;
let dialog = null;
let shown = '';
let round = 0;
const NAMES = { chrome: 'Chrome', edge: 'Edge', brave: 'Brave', firefox: 'Firefox', opera: 'Opera', vivaldi: 'Vivaldi', browser: 'your browser' };
export const browserLabel = (name) => NAMES[name] || name;

export function init(context) { ctx = context; }

function close() {
  shown = '';
  if (dialog) { dialog.close(); dialog.remove(); dialog = null; }
}

async function answer(ticket, allow, label) {
  close();
  try {
    await ctx.api(`/api/pair/requests/${ticket}/answer`, { method: 'POST', body: { allow } });
    ctx.toast(allow ? `Connecting ${label} ...` : `${label} was not connected. Nothing was shared.`);
  } catch (err) { ctx.toast(err.message); }
  check();
}

function show(request) {
  const { h } = ctx;
  const label = browserLabel(request.name);
  close();
  shown = request.ticket;
  const openedAt = Date.now();
  // The window can come to the front while the owner is typing or clicking
  // somewhere else: what arrives in the first moment is not an answer.
  const deliberate = (allow) => () => { if (Date.now() - openedAt > 700) answer(request.ticket, allow, label); };
  dialog = h('dialog', { class: 'connect', 'aria-labelledby': 'connect-h', 'aria-describedby': 'connect-p' },
    h('h2', { id: 'connect-h', tabindex: '-1', text: `Connect ${label} to nottee?` }),
    h('p', { id: 'connect-p', text: `${label} will hand the captions of your Google Meet calls to nottee on this computer, and to nothing else. nottee records those calls.` }),
    h('p', { class: 'facts', text: 'Did you not just add or click the nottee extension? Then choose Not now.' }),
    h('div', { class: 'formrow' },
      h('button', { class: 'btn primary', type: 'button', text: 'Connect', onclick: deliberate(true) }),
      h('button', { class: 'btn', type: 'button', text: 'Not now', onclick: deliberate(false) })));
  dialog.addEventListener('cancel', (event) => { event.preventDefault(); deliberate(false)(); });
  document.body.append(dialog);
  dialog.showModal();
  // Not on a button, so that a key pressed for another window presses none.
  dialog.querySelector('h2').focus();
}

// Asks the hub which browsers wait, and shows the first or takes the question
// away when it was answered in another window or has run out.
export async function check() {
  round += 1;
  const mine = round;
  let list;
  try { list = (await ctx.api('/api/pair/requests')).requests; } catch { return; }
  if (mine !== round) return;
  if (!list.length) close();
  else if (!list.some((r) => r.ticket === shown)) show(list[0]);
}
