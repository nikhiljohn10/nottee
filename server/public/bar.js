// The one progress bar of nottee: a plain sentence and a bar below it. Where
// nobody knows how far something is, the bar shows moving stripes and no
// number. A bar with a `name` can be on the page more than once (in Settings
// and in the side bar); moveBars() moves all of them, without drawing the
// page again.

export function makeBar(name, state) {
  const node = document.createElement('div');
  node.className = 'work';
  node.dataset.bar = name;
  const text = document.createElement('p');
  const track = document.createElement('span');
  track.className = 'progress';
  track.setAttribute('role', 'progressbar');
  track.setAttribute('aria-valuemin', '0');
  track.setAttribute('aria-valuemax', '100');
  track.append(document.createElement('span'));
  node.append(text, track);
  setBar(node, state);
  return node;
}

// state: { text, fraction (0 to 1), moving }
export function setBar(node, { text = '', fraction = 0, moving = false }) {
  const [label, track] = node.children;
  const percent = Math.max(0, Math.min(100, Math.round(fraction * 100)));
  // Megabytes say it better than a percentage, which may cover more steps.
  const shown = moving ? `${text} …` : / of /.test(text) ? text : `${text} (${percent}%)`;
  if (label.textContent !== shown) label.textContent = shown;
  track.setAttribute('aria-label', text);
  track.classList.toggle('moving', moving);
  if (moving) track.removeAttribute('aria-valuenow');
  else track.setAttribute('aria-valuenow', String(percent));
  track.firstElementChild.style.width = moving ? '100%' : `${percent}%`;
}

export function moveBars(name, state) {
  const nodes = document.querySelectorAll(`[data-bar="${name}"]`);
  for (const node of nodes) setBar(node, state);
  return nodes.length > 0;
}

// Work that is under way, in the side bar, so that it is seen on every page.
export function showWork(name, state) {
  if (moveBars(name, state) && document.querySelector(`#work-line [data-bar="${name}"]`)) return;
  const box = document.getElementById('work-line');
  box.append(makeBar(name, state));
  box.hidden = false;
}

export function endWork(name) {
  const box = document.getElementById('work-line');
  for (const node of box.querySelectorAll(`[data-bar="${name}"]`)) node.remove();
  box.hidden = !box.firstElementChild;
}
