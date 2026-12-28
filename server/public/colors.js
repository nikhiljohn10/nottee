// The colours of people and of marked lines. There are two sets: the usual
// one, and one for colour-blind readers (Appearance, "Colours of speakers").
// The second was calculated on 28 December 2026: any two of its colours stay
// at least 11 apart (OKLab, times 100) with red, green or blue blindness
// simulated; two of the usual ones come as close as 1.6. It has a version for
// each theme. The hub stores a person's usual colour; it is translated here.

const USUAL = ['#2b4cd9', '#c2357e', '#0e8f86', '#d9691e', '#7a4bd1', '#6e8b1c', '#d13b3b', '#3d7fb8'];
const SETS = {
  usual: { self: '#1b7a4a', people: USUAL, marks: { star: '#c98a00', decision: '#1b7a4a', action: '#d13b3b', question: '#7a4bd1' } },
  light: { self: '#0072b2', people: ['#661100', '#bb7711', '#113355', '#884400', '#0000dd', '#9966ff', '#cc2266', '#661199'], marks: { star: '#bb7711', decision: '#113355', action: '#cc2266', question: '#9966ff' } },
  dark: { self: '#56b4e9', people: ['#aa6600', '#eedd44', '#9944ff', '#88eeff', '#ee2288', '#cc9900', '#aacc99', '#4488bb'], marks: { star: '#eedd44', decision: '#88eeff', action: '#ee2288', question: '#9944ff' } },
};

// Which set is in use: it changes with the choice and with the theme.
export const inUse = () => {
  const { colors, theme } = document.documentElement.dataset;
  return colors === 'safe' ? theme : 'usual';
};
const set = () => SETS[inUse()] || SETS.usual;

export const self = () => set().self;
export const speaker = (index) => set().people[((index % USUAL.length) + USUAL.length) % USUAL.length];
export const mark = (kind) => set().marks[kind] || set().marks.star;

// A stored colour. One that is not in the list above gets a fixed place by its digits.
export function person(stored) {
  if (set() === SETS.usual) return stored;
  const at = USUAL.indexOf(stored);
  return speaker(at >= 0 ? at : parseInt(String(stored).slice(1), 16) || 0);
}
