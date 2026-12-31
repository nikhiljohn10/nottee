// The Models window: which model does what, the choice between them, and their
// download. What it says about speed, memory and quality was measured (see
// "Whisper models compared" in docs/PLAN-v2.md): change it only with a measurement.

import { makeBar, moveBars } from './bar.js';

let ctx = null;
let el = null;
let read = () => null;   // the hub's status, from v2.js
let refresh = async () => {};
let dialog = null;

export function init(context, status, again) { ctx = context; el = context.h; read = status; refresh = again; }

const ABOUT = {
  medium: { title: 'Whisper medium', line: 'The standard. Comes with nottee.', hour: 'about 3 minutes', memory: '1.8 GB' },
  'large-v2': { title: 'Whisper large-v2', line: 'Larger. Its English text is close to that of medium; in Malayalam the two differ a lot.', hour: 'about 4 minutes', memory: '2.2 GB' },
  'large-v3': { title: 'Whisper large-v3', line: 'The newest. Left the least speech without text in our test, in English and in Malayalam.', hour: 'about 4 minutes', memory: '2.4 GB' },
};
const OTHERS = [
  { id: 'voices', heading: 'Telling voices apart and knowing people again', title: 'WeSpeaker ResNet34', text: 'There is nothing to choose here. Three others were tried and none was better in both test recordings. With another one, nottee would also no longer know the people you have named.' },
  { id: 'turns', heading: 'Finding out who speaks when', title: 'pyannote segmentation 3.0', text: 'There is nothing to choose here. It is the only one nottee was tested with.' },
];
const size = (bytes) => (bytes >= 1e9 ? `${(bytes / 1e9).toFixed(1)} GB` : `${Math.round(bytes / 1e6)} MB`);

export function open() {
  if (dialog) return;
  dialog = el('dialog', { class: 'models', 'aria-labelledby': 'models-h' });
  dialog.addEventListener('close', () => { dialog.remove(); dialog = null; });
  // A click beside the window closes it, like Esc.
  dialog.addEventListener('mousedown', (event) => { if (event.target === dialog) dialog.close(); });
  document.body.append(dialog);
  draw();
  dialog.showModal();
  dialog.querySelector('h2').focus();
}

export function redraw() {
  if (!dialog) return;
  const held = dialog.contains(document.activeElement) ? document.activeElement.id : '';
  const top = dialog.scrollTop;
  draw();
  dialog.scrollTop = top;
  (document.getElementById(held) || dialog.querySelector('h2')).focus({ preventScroll: true });
}

async function act(what, id, message) {
  try {
    await ctx.api(`/api/v2/models/${what}`, { method: 'POST', body: { id, agreed: what === 'download' } });
    if (message) ctx.toast(message);
  } catch (err) { ctx.toast(err.message); }
  await refresh();
  redraw();
  ctx.redrawSettings();
}

function card(model, view) {
  const about = ABOUT[model.id] || { title: `Whisper ${model.id}`, line: '' };
  const used = view.used === model.id;
  const loading = view.download && view.download.id === model.id;
  const button = (key, text, run, kind = 'btn') => el('button', { class: kind, type: 'button', id: `model-${key}-${model.id}`, text, onclick: run });
  const buttons = [];
  if (loading) buttons.push(button('stop', 'Pause', () => act('stop', model.id)));
  else if (!model.there) {
    buttons.push(button('get', model.begun ? 'Continue the download' : `Download (${size(model.bytes)})`, () => act('download', model.id), 'btn primary'));
    if (model.begun) buttons.push(button('drop', 'Remove what arrived', () => act('remove', model.id)));
  } else {
    if (!used) buttons.push(button('use', 'Use this one', () => act('use', model.id, `${about.title} writes your next transcripts.`), 'btn primary'));
    if (model.optional) buttons.push(button('drop', 'Remove from this computer', () => {
      if (window.confirm(`Remove ${about.title} from this computer?\n\nThis frees ${size(model.bytes)}. Your transcripts stay. You can download it again.`)) act('remove', model.id, `${about.title} was removed.`);
    }));
  }
  const fact = (name, value) => el('div', {}, el('dt', { text: name }), el('dd', { text: value }));
  return el('li', { class: used ? 'model used' : 'model', 'data-model': model.id },
    el('div', { class: 'model-head' }, el('h4', { text: about.title }), used ? el('span', { class: 'tag ok', text: 'in use' }) : model.there ? el('span', { class: 'tag', text: 'on this computer' }) : null),
    el('p', { text: about.line }),
    el('dl', {}, fact('Size', size(model.bytes)), about.hour && fact('One hour of recording', about.hour), about.memory && fact('Graphics memory', about.memory)),
    loading && makeBar('model', view.download.progress),
    view.error && view.error.id === model.id && !loading && el('p', { class: 'banner warn', role: 'alert', text: `${view.error.text} What arrived is kept.` }),
    buttons.length > 0 && el('div', { class: 'formrow' }, buttons));
}

function draw() {
  const status = read();
  const view = status && status.models;
  if (!view) { dialog.replaceChildren(el('h2', { id: 'models-h', tabindex: '-1', text: 'Models' }), el('p', { text: 'The recording part of nottee did not answer.' })); return; }
  const other = (one) => {
    const model = view.others.find((m) => m.id === one.id);
    return [el('h3', { text: one.heading }), el('ul', { class: 'model-list' }, el('li', { class: 'model used' },
      el('div', { class: 'model-head' }, el('h4', { text: one.title }), el('span', { class: 'tag ok', text: 'in use' })),
      el('p', { text: one.text }), model && el('dl', {}, el('div', {}, el('dt', { text: 'Size' }), el('dd', { text: size(model.bytes) })))))];
  };
  dialog.replaceChildren(...[
    el('div', { class: 'models-top' }, el('h2', { id: 'models-h', tabindex: '-1', text: 'Models' }), el('button', { class: 'btn', type: 'button', id: 'models-close', text: 'Close', onclick: () => dialog.close() })),
    el('p', { text: 'Models are the parts of nottee that listen. They run on this computer only.' }),
    el('h3', { text: 'Writing the text' }),
    el('p', { class: 'hint', text: 'The one in use writes your next transcripts. Older ones stay as they are; "Transcribe again" in a meeting writes a new one. No model tells speakers apart better than another.' }),
    !status.engine.gpu && !status.engine.standIn && el('p', { class: 'banner warn', text: 'No NVIDIA graphics card answers here. A larger model is then much slower, and nottee has not been tested that way.' }),
    el('ul', { class: 'model-list' }, view.list.map((model) => card(model, view))),
    el('p', { class: 'hint', text: 'Time and memory were measured on an NVIDIA RTX 3070. The text was compared on four recordings of 5 to 10 minutes.' }),
    ...OTHERS.flatMap(other),
  ].filter(Boolean));
  if (view.download) moveBars('model', view.download.progress);
}
