// Newer versions of nottee: the line in the side bar, and "nottee version" at
// the bottom of Settings, Engine and updates, with its one button. The hub downloads and checks
// the installer (server/updates.js); nothing is installed without the click
// here.

import { makeBar, moveBars } from './bar.js';

let ctx = null;
let checking = false;
const line = document.getElementById('update-line');
const view = () => ctx.state.updates;
const outside = (url, text, className) => ctx.h('a', { class: className, href: url, target: '_blank', rel: 'noopener', text });
const barState = (a) => ({ text: `Downloading nottee ${a.version}`, fraction: a.percent / 100 });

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
      makeBar('installing', { text: 'nottee closes now and opens again when the update is done', moving: true })));
  } catch (err) { ctx.toast(err.message); }
}

// Asks the hub for something and shows what it then says.
async function ask(what) {
  try {
    ctx.state.updates = (await ctx.api(`/api/update/${what}`, { method: 'POST', body: {} })).updates;
  } catch (err) { ctx.toast(err.message); }
}

export function renderLine() {
  const u = view();
  const { h } = ctx;
  const a = u && u.available;
  const failed = u && u.last && !u.last.ok ? u.last : null;
  const parts = [];
  if (failed) parts.push(h('p', { class: 'warn', text: `The update to ${failed.version} did not finish. ${failed.text}` }));
  if (a && a.stage === 'ready') {
    parts.push(`nottee ${a.version} is ready. `, outside(a.url, 'What is new'), h('div', { class: 'formrow' }, h('button', { class: 'btn primary', type: 'button', text: 'Update now', onclick: () => install(a.version) })));
  } else if (a && a.stage === 'downloading') parts.push(makeBar('update', barState(a)));
  else if (a) parts.push(`nottee ${a.version} is out. `, h('a', { href: '#/settings/engine', text: 'See Settings' }));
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

// "nottee version": the status and one button that fits it.
function body() {
  const u = view();
  const { h } = ctx;
  if (!u) return [];
  const a = u.available;
  const button = (text, onclick, primary) => h('button', { class: primary ? 'btn primary' : 'btn', type: 'button', text, onclick });
  const status = (text, ok) => h('p', { class: ok ? 'seen ok' : 'seen', text });
  const check = () => button('Check update', async () => { checking = true; redraw(); await ask('check'); checking = false; renderLine(); redraw(); });
  const out = [h('p', { class: 'version' }, `nottee ${u.current} `, h('span', { class: 'build', text: (ctx.state.status || {}).buildText || '' }))];
  if (u.store) return [...out, status('This nottee comes from the Microsoft Store, which also updates it.')];
  if (u.last && !u.last.ok) out.push(h('p', { class: 'banner warn', text: `The update to ${u.last.version} did not finish. ${u.last.text}` }));
  if (checking) out.push(makeBar('checking', { text: 'Asking GitHub for the newest version', moving: true }));
  else if (!u.enabled) out.push(status('nottee does not look for new versions.'));
  else if (a && a.stage === 'downloading') out.push(makeBar('update', barState(a)));
  else if (a) {
    const news = outside(a.url, 'What is new');
    if (a.replacesTest) out.push(status(`You have a test build. The published version ${a.version} can take its place.`));
    if (a.stage === 'ready') out.push(h('p', { class: 'seen ok' }, `Version ${a.version} is ready to install. `, news), h('div', { class: 'formrow' }, button('Update now', () => install(a.version), true)));
    else if (!u.canInstall) out.push(h('p', { class: 'seen' }, `Version ${a.version} is out. `, news), h('div', { class: 'formrow' }, outside(a.url, 'Download it', 'btn primary')));
    else if (a.stage === 'failed') out.push(h('p', { class: 'banner warn', text: `Version ${a.version} could not be downloaded: ${a.error}.` }), h('div', { class: 'formrow' }, button('Try again', async () => { await ask('download'); redraw(); }, true)));
    else out.push(h('p', { class: 'seen' }, `Version ${a.version} is out. `, news), h('div', { class: 'formrow' }, button('Download update', async () => { await ask('download'); redraw(); }, true)));
  } else {
    if (u.error) out.push(h('p', { class: 'banner warn', text: `The last check did not work: ${u.error}.` }));
    else if (u.checkedAt) out.push(status(`This is the newest version. Checked at ${new Date(u.checkedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}.`, true));
    out.push(h('div', { class: 'formrow' }, check()));
  }
  const option = (value, text) => h('option', { value, text, selected: u.mode === value });
  const choice = h('select', { id: 'updateMode', onchange: async (event) => {
    try {
      await ctx.api('/api/settings', { method: 'PUT', body: { updateMode: event.target.value } });
      await ctx.reload();
      ctx.toast('Saved');
      redraw();
    } catch (err) { ctx.toast(err.message); }
  } }, option('install', 'Download them, and let me install with one click'), option('tell', 'Only tell me'), option('off', 'Do not check'));
  out.push(h('div', { class: 'field' }, h('label', { for: 'updateMode', text: 'New versions' }), choice,
    h('small', { text: 'nottee asks GitHub at its start, when you open its window, and once a day. It sends nothing about you or your meetings, and installs only when you click.' })));
  return out;
}

// True when a version waits for the owner's click (the mark on the tab).
export function needsYou() {
  const u = view();
  return Boolean(u && ((u.available && u.available.stage !== 'downloading') || (u.last && !u.last.ok)));
}

export function versionSection() {
  return ctx.h('section', { 'aria-labelledby': 'version-h' }, ctx.h('h2', { id: 'version-h', text: 'nottee version' }), ctx.h('div', { id: 'version-box' }, body()));
}

export function redraw() {
  const box = document.getElementById('version-box');
  // An open list is left alone; the next event draws it.
  if (box && !(document.activeElement && document.activeElement.id === 'updateMode')) box.replaceChildren(...body());
}

// The hub says that something about updates changed.
let shownStage = '';
export function changed() {
  const a = view() && view().available;
  const stage = a ? `${a.version} ${a.stage}` : '';
  if (a && a.stage === 'downloading' && stage === shownStage && moveBars('update', barState(a))) return;
  shownStage = stage;
  renderLine();
  redraw();
  ctx.markTabs();
}
