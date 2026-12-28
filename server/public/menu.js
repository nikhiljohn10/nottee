// The menus of the right mouse button. The browser's own menu never shows in
// a nottee window: every place has a menu of its own, and a place without one
// gets the general menu.
//
// A place registers a function for a CSS selector with menuFor(). On a right
// click (or the Menu key, or Shift+F10) the innermost element that matches a
// selector and whose function returns items wins.
//
// An item is { text, run } and may have: key (the shortcut, shown at the
// right), off (a sentence: the item is grey and says why), checked (true or
// false: one of a set of choices), on (true or false: a switch), items (a
// sub-menu, one level) and danger (it removes something). The string '-' is a line.
// Rules: every item can also be reached with a button or a key; items that
// remove something come last, after a line.

import { relayout } from './frame.js';

const places = [];
let open = null;       // { root, back } while a menu shows

export function menuFor(selector, build) {
  places.push({ selector, build });
}

export function closeMenu() {
  if (!open) return;
  const { root, back } = open;
  open = null;
  root.remove();
  relayout();
  if (back && back.isConnected && document.activeElement === document.body) back.focus({ preventScroll: true });
}

const itemsOf = (menu) => [...menu.querySelectorAll(':scope > [role^="menuitem"]')];

function build(items, top) {
  const menu = document.createElement('div');
  menu.className = 'menu';
  menu.setAttribute('role', 'menu');
  menu.tabIndex = -1;
  let line = false;
  for (const item of items) {
    if (!item) continue;
    if (item === '-') { line = menu.childElementCount > 0; continue; }
    if (line) {
      const rule = document.createElement('div');
      rule.setAttribute('role', 'separator');
      menu.append(rule);
      line = false;
    }
    const row = document.createElement('button');
    row.type = 'button';
    row.tabIndex = -1;
    row.setAttribute('role', item.on !== undefined ? 'menuitemcheckbox' : item.checked === undefined ? 'menuitem' : 'menuitemradio');
    const state = item.on === undefined ? item.checked : item.on;
    if (state !== undefined) row.setAttribute('aria-checked', String(Boolean(state)));
    if (item.danger) row.classList.add('danger');
    const label = document.createElement('span');
    label.className = 'menu-text';
    label.textContent = item.text;
    row.append(label);
    if (item.off) {
      row.setAttribute('aria-disabled', 'true');
      const why = document.createElement('small');
      why.textContent = item.off;
      label.append(why);
    }
    if (item.key) {
      const key = document.createElement('kbd');
      key.textContent = item.key;
      row.append(key);
    }
    if (item.items && !item.off) {
      row.setAttribute('aria-haspopup', 'menu');
      row.setAttribute('aria-expanded', 'false');
      const inner = build(item.items, false);
      inner.hidden = true;
      row.addEventListener('pointerenter', () => unfold(row, false));
      row.addEventListener('click', () => unfold(row, true));
      // The sub-menu lies after its row, so that it is read after it.
      menu.append(row, inner);
      continue;
    }
    row.addEventListener('pointerenter', () => { if (top) fold(menu); });
    row.addEventListener('click', () => {
      if (item.off) return;
      closeMenu();
      item.run();
    });
    menu.append(row);
  }
  menu.addEventListener('keydown', onKey);
  return menu;
}

function fold(menu) {
  for (const row of menu.querySelectorAll(':scope > [aria-expanded="true"]')) {
    row.setAttribute('aria-expanded', 'false');
    row.nextElementSibling.hidden = true;
  }
}

function unfold(row, focus) {
  const inner = row.nextElementSibling;
  fold(row.parentElement);
  row.setAttribute('aria-expanded', 'true');
  inner.hidden = false;
  // To the right of its row, or to the left when there is no room.
  const at = row.getBoundingClientRect();
  const size = inner.getBoundingClientRect();
  const left = at.right + size.width > window.innerWidth - 4 ? Math.max(4, at.left - size.width) : at.right - 2;
  inner.style.left = `${left}px`;
  inner.style.top = `${Math.max(4, Math.min(at.top - 5, window.innerHeight - size.height - 4))}px`;
  if (focus) itemsOf(inner)[0].focus();
}

function onKey(event) {
  const menu = event.currentTarget;
  // The page's own keys (Space plays, Delete cuts) rest while a menu is open.
  event.stopPropagation();
  if (event.target.closest('[role="menu"]') !== menu && event.target !== menu) return;
  const rows = itemsOf(menu);
  const at = rows.indexOf(document.activeElement);
  const inner = menu.parentElement.closest('[role="menu"]');
  const go = (index) => { rows[(index + rows.length) % rows.length].focus(); };
  const key = event.key;
  if (key === 'ArrowDown') go(at + 1);
  else if (key === 'ArrowUp') go(at < 0 ? rows.length - 1 : at - 1);
  else if (key === 'Home') go(0);
  else if (key === 'End') go(rows.length - 1);
  else if (key === 'ArrowRight' && at >= 0 && rows[at].hasAttribute('aria-haspopup')) unfold(rows[at], true);
  else if ((key === 'ArrowLeft' || key === 'Escape') && inner) {
    const row = menu.previousElementSibling;
    fold(inner);
    row.focus();
  } else if (key === 'Escape' || key === 'Tab') closeMenu();
  else if (key === ' ' && at >= 0) rows[at].click();
  else if (key.length === 1 && /\S/.test(key) && !event.ctrlKey && !event.altKey && !event.metaKey) {
    // The first letter leads to the next item that starts with it.
    const order = [...rows.slice(at + 1), ...rows.slice(0, at + 1)];
    const hit = order.find((row) => row.textContent.trim().toLowerCase().startsWith(key.toLowerCase()));
    if (hit) hit.focus();
  } else return;
  event.preventDefault();
}

// Show a menu at a place of the window (x, y), or at an element.
export function openMenu(items, { x, y, at = null, keyboard = false, home = document.body } = {}) {
  closeMenu();
  const root = build(items, true);
  if (!root.querySelector('[role^="menuitem"]')) return;
  const back = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  // A dialog lies over the page: a menu for something in it must lie in it.
  home.append(root);
  open = { root, back };
  if (at) {
    const box = at.getBoundingClientRect();
    x = box.left + Math.min(box.width / 2, 24);
    y = box.bottom;
  }
  const size = root.getBoundingClientRect();
  root.style.left = `${Math.max(4, Math.min(x, window.innerWidth - size.width - 4))}px`;
  root.style.top = `${Math.max(4, y + size.height > window.innerHeight - 4 ? y - size.height : y)}px`;
  relayout();
  if (keyboard) itemsOf(root)[0].focus();
  else root.focus({ preventScroll: true });
}

// The menu of the place `target`: of the innermost element around it that has
// one. `event` is what the place's function is given (its target, and where
// the pointer was).
function menuAt(target, event, keyboard) {
  if (open && open.root.contains(target)) return;
  let items = null;
  for (let node = target; node && !items; node = node.parentElement) {
    for (const place of places) {
      if (!node.matches(place.selector)) continue;
      const made = place.build(node, event);
      if (made && made.length) { items = made; break; }
    }
  }
  if (!items) { closeMenu(); return; }
  openMenu(items, { x: event.clientX, y: event.clientY, at: keyboard && target !== document.body ? target : null, keyboard, home: target.closest('dialog[open]') || document.body });
}

function onContextMenu(event) {
  // Never the browser's own menu, whatever happens below.
  event.preventDefault();
  const target = event.target instanceof Element ? event.target : document.body;
  // A browser may send this for the Menu key too, without a place of the pointer.
  const keyboard = event.button !== 2 || (event.clientX === 0 && event.clientY === 0);
  const held = document.activeElement instanceof HTMLElement && document.activeElement !== document.body ? document.activeElement : target;
  menuAt(keyboard ? held : target, keyboard ? { target: held, clientX: 0, clientY: 0 } : event, keyboard);
}

// The Menu key and Shift+F10: the menu of the element that has the keyboard.
function onMenuKey(event) {
  if (event.key !== 'ContextMenu' && !(event.key === 'F10' && event.shiftKey)) return;
  if (open && open.root.contains(event.target)) return;
  event.preventDefault();
  const held = document.activeElement instanceof HTMLElement && document.activeElement !== document.body ? document.activeElement : document.body;
  menuAt(held, { target: held, clientX: 0, clientY: 0 }, true);
}

export function init() {
  document.addEventListener('contextmenu', onContextMenu);
  document.addEventListener('keydown', onMenuKey);
  document.addEventListener('pointerdown', (event) => { if (open && !open.root.contains(event.target)) closeMenu(); }, true);
  window.addEventListener('blur', closeMenu);
  window.addEventListener('resize', closeMenu);
  window.addEventListener('hashchange', closeMenu);
  document.addEventListener('wheel', (event) => { if (open && !open.root.contains(event.target)) closeMenu(); }, { passive: true, capture: true });
}

/* ---------- the menu of a text field ---------- */

const TEXT_TYPES = ['text', 'search', 'url', 'tel', 'email', 'password', 'number', ''];

export function isTextField(node) {
  if (!(node instanceof HTMLElement)) return false;
  if (node.isContentEditable || node.tagName === 'TEXTAREA') return true;
  return node.tagName === 'INPUT' && TEXT_TYPES.includes((node.getAttribute('type') || '').toLowerCase());
}

// Cut, copy, paste and select all for the field that was clicked. `toast`
// says so when Windows does not hand out the clipboard.
export function textFieldMenu(field, toast) {
  const editable = field.isContentEditable;
  const secret = field.type === 'password';
  let from = 0;
  let to = 0;
  let range = null;
  if (editable) {
    const marked = window.getSelection();
    if (marked.rangeCount && field.contains(marked.anchorNode)) range = marked.getRangeAt(0).cloneRange();
  } else {
    // A number field has no selection to read.
    try { from = field.selectionStart ?? 0; to = field.selectionEnd ?? 0; } catch { /* number field */ }
  }
  const some = editable ? Boolean(range && !range.collapsed) : to > from;
  const fixed = !editable && (field.readOnly || field.disabled);
  // The menu took the keyboard: give it back, with what was marked.
  const back = () => {
    field.focus({ preventScroll: true });
    if (editable) {
      if (range) { const marked = window.getSelection(); marked.removeAllRanges(); marked.addRange(range); }
    } else {
      try { field.setSelectionRange(from, to); } catch { /* number field */ }
    }
  };
  const nothing = secret ? 'Not from a password field.' : 'Nothing is marked.';
  return [
    { text: 'Cut', key: 'Ctrl+X', off: fixed ? 'This field cannot be changed.' : !some || secret ? nothing : '', run: () => { back(); document.execCommand('cut'); } },
    { text: 'Copy', key: 'Ctrl+C', off: !some || secret ? nothing : '', run: () => { back(); document.execCommand('copy'); } },
    { text: 'Paste', key: 'Ctrl+V', off: fixed ? 'This field cannot be changed.' : '', run: async () => {
      back();
      try {
        const text = await navigator.clipboard.readText();
        back();
        // As if it was typed: the page hears of it, and Ctrl+Z takes it back.
        if (!document.execCommand('insertText', false, editable ? text.replace(/\s*\n\s*/g, ' ') : text)) throw new Error('refused');
      } catch { toast('The clipboard could not be read here. Press Ctrl+V.'); }
    } },
    '-',
    { text: 'Select all', key: 'Ctrl+A', run: () => {
      field.focus({ preventScroll: true });
      if (editable) window.getSelection().selectAllChildren(field);
      else field.select();
    } },
  ];
}

// Text that is marked on the page, when the click was on it; otherwise ''.
export function markedText(target) {
  const marked = window.getSelection();
  if (!marked || marked.isCollapsed || !marked.rangeCount) return '';
  if (!marked.containsNode(target, true) && !target.contains(marked.getRangeAt(0).commonAncestorContainer)) return '';
  return marked.toString().trim();
}
