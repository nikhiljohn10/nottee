// The top of the window in the Windows app. The app has no title bar of its
// own: the page reaches the top edge and Windows draws its three buttons over
// the right corner (MainWindow.xaml.cs). The app says how high that strip is;
// the page answers with the places in it that take clicks. The rest of the
// strip moves the window. In a browser none of this happens.

const host = window.chrome && window.chrome.webview;
let bar = null;   // { height, right } in pixels of the screen

// The page has drawn itself: the app takes its splash screen away.
export function drawn() {
  if (host) window.requestAnimationFrame(() => window.requestAnimationFrame(() => host.postMessage({ drawn: true })));
}

// Something that takes clicks came or went at the top of the window.
export function relayout() {
  if (host) report();
}

function report() {
  if (!bar) return;
  const scale = window.devicePixelRatio;
  const root = document.documentElement;
  root.classList.add('own-bar');
  root.style.setProperty('--bar', `${bar.height / scale}px`);
  root.style.setProperty('--bar-right', `${bar.right / scale}px`);
  const clicks = [...document.querySelectorAll('.rail-head a, dialog[open], .menu')].map((node) => node.getBoundingClientRect())
    .filter((r) => r.width > 0 && r.top * scale < bar.height)
    .map((r) => [r.left, r.top, r.width, r.height].map((n) => Math.round(n * scale)));
  host.postMessage({ clicks });
}

if (host) {
  host.addEventListener('message', (event) => {
    const { height, right } = event.data || {};
    if (!(height > 0)) return;
    bar = { height, right };
    report();
  });
  window.addEventListener('resize', report);
  window.addEventListener('hashchange', report);
  new MutationObserver(report).observe(document.body, { subtree: true, attributes: true, attributeFilter: ['open'] });
  host.postMessage({ ready: true });
}
