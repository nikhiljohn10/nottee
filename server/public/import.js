// The page "Import a sound file" (#/import): choose a file, say what and when
// the meeting was, and nottee makes a meeting of it. The file itself is only
// read. A file dropped anywhere on the window leads here too.

import { showWork, endWork } from './bar.js';

const SOUNDS = 'audio/*,video/*,.mp3,.m4a,.aac,.wav,.flac,.ogg,.opus,.wma,.amr,.mp4,.m4v,.mov,.mkv,.webm,.avi,.3gp';
let ctx;
let file = null;
let sending = false;
const typed = { title: '', at: '' };

const pad = (n) => String(n).padStart(2, '0');
const local = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
const size = (bytes) => (bytes < 1048576 ? `${Math.max(1, Math.round(bytes / 1024))} KB` : `${Math.round(bytes / 1048576).toLocaleString()} MB`);

function choose(one) {
  file = one || null;
  if (!file) return;
  typed.title = file.name.replace(/\.[^.]*$/, '').replace(/[_\s]+/g, ' ').trim();
  typed.at = local(new Date(file.lastModified || Date.now()));
}

export function init(context) {
  ctx = context;
  const holdsFile = (event) => event.dataTransfer && [...event.dataTransfer.types].includes('Files');
  // Without this a dropped file would open in place of the page.
  window.addEventListener('dragover', (event) => { if (holdsFile(event)) { event.preventDefault(); event.dataTransfer.dropEffect = sending ? 'none' : 'copy'; } });
  window.addEventListener('drop', (event) => {
    if (!holdsFile(event)) return;
    event.preventDefault();
    if (sending) { ctx.toast('Another file is being imported.'); return; }
    choose(event.dataTransfer.files[0]);
    if (window.location.hash === '#/import') renderImport();
    else window.location.hash = '#/import';
  });
}

function send() {
  sending = true;
  const name = file.name;
  const request = new XMLHttpRequest();   // fetch does not say how much was sent
  request.open('POST', '/api/v2/import');
  request.setRequestHeader('Content-Type', 'application/octet-stream');
  request.setRequestHeader('X-Nottee-File', encodeURIComponent(name));
  request.setRequestHeader('X-Nottee-Title', encodeURIComponent(typed.title.trim()));
  request.setRequestHeader('X-Nottee-At', encodeURIComponent(new Date(typed.at).toISOString()));
  request.upload.onprogress = (event) => showWork('import', event.loaded < event.total ? { text: `Copying ${name}`, fraction: event.loaded / event.total } : { text: 'Reading the sound', moving: true });
  const over = (message, id) => {
    sending = false;
    endWork('import');
    ctx.toast(message);
    const here = window.location.hash === '#/import';
    if (id) { file = null; if (here) window.location.hash = `#/m/${id}`; } else if (here) renderImport(message);
  };
  request.onload = () => {
    let answer = {};
    try { answer = JSON.parse(request.responseText); } catch { /* no answer to read */ }
    if (request.status === 200) over('Imported. It is being transcribed.', answer.id);
    else over(answer.error || 'The file could not be imported.');
  };
  request.onerror = () => over('The file could not be imported: nottee did not answer.');
  showWork('import', { text: `Copying ${name}`, fraction: 0 });
  request.send(file);
}

export function renderImport(problem = '') {
  const { h, main } = ctx;
  ctx.state.turn += 1;
  const picker = h('input', { type: 'file', id: 'import-file', class: 'visually-hidden', tabindex: '-1', 'aria-label': 'The file', accept: SOUNDS, disabled: sending });
  picker.addEventListener('change', () => { choose(picker.files[0]); renderImport(); });
  const title = h('input', { type: 'text', id: 'import-title', value: typed.title, maxlength: '200', autocomplete: 'off' });
  title.addEventListener('input', () => { typed.title = title.value; });
  const at = h('input', { type: 'datetime-local', id: 'import-at', value: typed.at, required: true });
  at.addEventListener('input', () => { typed.at = at.value; });
  main.replaceChildren(h('div', { class: 'page doc', 'data-page': 'import' },
    h('h1', { text: 'Import a sound file' }),
    h('p', { class: 'lede', text: 'Make a meeting of a recording that nottee did not make: from a phone, a recorder, or another program. It is transcribed on this PC like any other meeting.' }),
    problem && h('p', { class: 'banner warn', role: 'alert', text: problem }),
    sending && h('p', { class: 'banner', text: 'A file is being imported. You can use nottee meanwhile, but keep it open.' }),
    h('form', { class: 'import-form', onsubmit: (event) => { event.preventDefault(); if (file && !sending && typed.at) { send(); renderImport(); } } },
      h('div', { class: 'field' }, h('strong', { text: 'The file' }), picker,
        h('button', { class: 'btn', type: 'button', disabled: sending, text: file ? 'Choose another file' : 'Choose a file', onclick: () => picker.click() }),
        h('p', { class: 'hint', text: file ? `${file.name}, ${size(file.size)}` : 'Sound or video: MP3, M4A, WAV, FLAC, OGG, MP4, MKV, WebM and others. You can also drop the file on this window.' })),
      file && h('div', { class: 'field' }, h('label', { for: 'import-title', text: 'Name of the meeting' }), title),
      file && h('div', { class: 'field' }, h('label', { for: 'import-at', text: 'When it began' }), at,
        h('p', { class: 'hint', text: 'Filled in from the date of the file, which is often the end of the recording or the day it was copied.' })),
      file && h('button', { class: 'btn primary', type: 'submit', disabled: sending, text: 'Import' })),
    h('p', { class: 'hint', text: 'Your file is not changed or moved. nottee keeps its sound as one track at 16 kHz, without the picture, and tells the voices apart by itself. Your own voice is one of the speakers there: name it like the others.' })));
}
