// Loaded before the style sheet, so the page never shows the wrong colours
// first. It puts the owner's choices on the root of the page:
//   data-theme   "light" or "dark"
//   data-size    "small", "normal", "large" or "larger"
//   data-motion  "less", or nothing
//   data-colors  "safe" (for colour-blind readers), or nothing
// The choices are stored by the hub (config.appearance); a copy of them lies
// in the browser's storage so that they are known before the hub is asked.
// appearance.js calls the same function when a choice changes.
window.notteeLook = (look = {}) => {
  const root = document.documentElement;
  const wants = (query) => window.matchMedia(query).matches;
  const dark = look.theme === 'dark' || (look.theme !== 'light' && wants('(prefers-color-scheme: dark)'));
  root.dataset.theme = dark ? 'dark' : 'light';
  root.dataset.size = ['small', 'large', 'larger'].includes(look.textSize) ? look.textSize : 'normal';
  if (look.motion === 'less' || wants('(prefers-reduced-motion: reduce)')) root.dataset.motion = 'less';
  else delete root.dataset.motion;
  if (look.colors === 'safe') root.dataset.colors = 'safe';
  else delete root.dataset.colors;
};
try {
  window.notteeLook(JSON.parse(window.localStorage.getItem('nottee-appearance')) || {});
} catch {
  window.notteeLook(); // the first start, or a browser that keeps nothing
}
