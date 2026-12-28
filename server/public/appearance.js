// How the window looks: the theme, the size of the text and how much moves.
// The hub keeps the choices (config.appearance); theme.js puts them on the
// page. Each choice is saved the moment it is made: it is seen at once, and
// nothing is lost by it.

const KEY = 'nottee-appearance';
const THEMES = [['system', 'As Windows'], ['light', 'Light'], ['dark', 'Dark']];
const SIZES = [['small', 'Small'], ['normal', 'Normal'], ['large', 'Large'], ['larger', 'Larger']];
const MOTION = [['system', 'As Windows'], ['less', 'Less: nothing pulses or glides']];
const COLORS = [['usual', 'Usual'], ['safe', 'For colour-blind readers']];
const RECORDING = [['mini', 'Becomes a small strip'], ['whole', 'Stays as it is']];
const host = window.chrome && window.chrome.webview;

let ctx;
let look = { theme: 'system', textSize: 'normal', motion: 'system', colors: 'usual', recording: 'mini', markKey: '', layout: {} };

export const themes = () => THEMES;
export const current = () => ({ ...look });
export const lessMotion = () => document.documentElement.dataset.motion === 'less';

function show() {
  window.notteeLook(look);
  try { window.localStorage.setItem(KEY, JSON.stringify(look)); } catch { /* a browser that keeps nothing */ }
  // The app paints its frame, its three buttons and its splash screen to match.
  if (host) host.postMessage({ theme: look.theme });
  const button = document.getElementById('theme-button');
  if (button) {
    const name = THEMES.find(([id]) => id === look.theme)[1];
    const next = THEMES[(THEMES.findIndex(([id]) => id === look.theme) + 1) % THEMES.length][1];
    button.dataset.choice = look.theme;
    button.title = `Theme: ${name}. Press for ${next.toLowerCase()}.`;
    button.setAttribute('aria-label', button.title);
  }
  for (const [id, key] of [['look-theme', 'theme'], ['look-size', 'textSize'], ['look-motion', 'motion'], ['look-colors', 'colors'], ['look-recording', 'recording'], ['look-key', 'markKey']]) {
    const field = document.getElementById(id);
    if (field && field.value !== look[key]) field.value = look[key];
  }
  // Whatever is drawn with the page's colours (the waveform) draws again.
  window.dispatchEvent(new Event('nottee-look'));
}

// The choices as the hub has them.
export function use(stored) {
  look = { ...look, ...(stored || {}) };
  show();
}

// One choice changed by the owner: shown at once, then saved.
export async function choose(patch) {
  const before = look;
  // The sizes of the meeting page are kept one by one.
  look = { ...look, ...patch, layout: { ...look.layout, ...(patch.layout || {}) } };
  show();
  try {
    const answer = await ctx.api('/api/settings', { method: 'PUT', body: { appearance: patch } });
    if (ctx.state.settings) ctx.state.settings.appearance = answer.settings.appearance;
  } catch (err) {
    look = before;
    show();
    ctx.toast(`The choice was not saved: ${err.message}`);
  }
}

export function nextTheme() {
  const at = THEMES.findIndex(([id]) => id === look.theme);
  return choose({ theme: THEMES[(at + 1) % THEMES.length][0] });
}

export function init(context) {
  ctx = context;
  const button = document.getElementById('theme-button');
  if (button) button.addEventListener('click', nextTheme);
  // "As Windows" follows Windows while the page is open.
  for (const query of ['(prefers-color-scheme: dark)', '(prefers-reduced-motion: reduce)']) {
    window.matchMedia(query).addEventListener('change', show);
  }
  try { look = { ...look, ...(JSON.parse(window.localStorage.getItem(KEY)) || {}) }; } catch { /* nothing kept */ }
  show();
}

// The field for the key that marks a moment: it takes the keys pressed in it.
function keyField() {
  const { h } = ctx;
  const field = h('input', { id: 'look-key', type: 'text', readonly: true, value: look.markKey, placeholder: 'None', onkeydown: (event) => {
    if (event.key === 'Tab' || event.key === 'Escape') return;
    event.preventDefault();
    if (event.key === 'Backspace' || event.key === 'Delete') { choose({ markKey: '' }); return; }
    const name = /^(?:Key|Digit)(.)$/.exec(event.code);
    const key = name ? name[1] : /^F\d+$/.test(event.key) ? event.key : '';
    if (!key) return;   // Ctrl, Alt or Shift alone: the rest follows
    if (!event.ctrlKey && !event.altKey && key.length === 1) { ctx.toast('Hold Ctrl or Alt as well: the key counts in every program.'); return; }
    choose({ markKey: `${event.ctrlKey ? 'Ctrl+' : ''}${event.altKey ? 'Alt+' : ''}${event.shiftKey ? 'Shift+' : ''}${key}` });
  } });
  return h('div', { class: 'key-field' }, field, h('button', { class: 'btn', type: 'button', text: 'No key', onclick: () => choose({ markKey: '' }) }));
}

// The Appearance tab of Settings.
export function section() {
  const { h } = ctx;
  const list = (id, key, choices) => h('select', { id, onchange: (event) => choose({ [key]: event.target.value }) },
    choices.map(([value, text]) => h('option', { value, text, selected: look[key] === value })));
  const field = (id, label, hint, input) => h('div', { class: 'field' }, h('label', { for: id, text: label }), input, hint && h('small', { text: hint }));
  return [
    h('h2', { text: 'Appearance' }),
    h('p', { class: 'seen', text: 'Each choice counts at once and is kept. There is nothing to save.' }),
    h('div', { class: 'fields' },
      field('look-theme', 'Theme', 'The button next to the search field changes the same choice.', list('look-theme', 'theme', THEMES)),
      field('look-size', 'Text size', 'Makes everything in the window smaller or larger.', list('look-size', 'textSize', SIZES)),
      field('look-colors', 'Colours of speakers', 'The second set can be told apart with red, green or blue blindness too. It colours the waveform, the names and the marked lines.', list('look-colors', 'colors', COLORS)),
      field('look-motion', 'Motion', 'Windows has its own switch for this: Settings, Ease of Access, Display, “Show animations in Windows”.', list('look-motion', 'motion', MOTION))),
    h('h3', { text: 'While a recording runs' }),
    h('div', { class: 'fields' },
      field('look-recording', 'The window', 'The strip stays in front of other windows and shows the sound, the time and every warning. Only in the nottee app, and only when its window is open.', list('look-recording', 'recording', RECORDING)),
      field('look-key', 'Key for “Mark this moment”', 'Works in every program while nottee records, for example Ctrl+Alt+M. Click the field and press the keys. Only in the nottee app.', keyField())),
  ];
}
