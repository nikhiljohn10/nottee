'use strict';
// ESLint settings for nottee. Run with:  npx eslint@10 .
// The file needs no packages of its own, so the project still has nothing to
// `npm install`. The rule list is ESLint's recommended set (eslint 10),
// written out, plus a few stricter rules at the end.

const recommended = [
  'constructor-super',
  'for-direction',
  'getter-return',
  'no-async-promise-executor',
  'no-case-declarations',
  'no-class-assign',
  'no-compare-neg-zero',
  'no-cond-assign',
  'no-const-assign',
  'no-constant-binary-expression',
  'no-constant-condition',
  'no-control-regex',
  'no-debugger',
  'no-delete-var',
  'no-dupe-args',
  'no-dupe-class-members',
  'no-dupe-else-if',
  'no-dupe-keys',
  'no-duplicate-case',
  'no-empty',
  'no-empty-character-class',
  'no-empty-pattern',
  'no-empty-static-block',
  'no-ex-assign',
  'no-extra-boolean-cast',
  'no-fallthrough',
  'no-func-assign',
  'no-global-assign',
  'no-import-assign',
  'no-invalid-regexp',
  'no-irregular-whitespace',
  'no-loss-of-precision',
  'no-misleading-character-class',
  'no-new-native-nonconstructor',
  'no-nonoctal-decimal-escape',
  'no-obj-calls',
  'no-octal',
  'no-prototype-builtins',
  'no-redeclare',
  'no-regex-spaces',
  'no-self-assign',
  'no-setter-return',
  'no-shadow-restricted-names',
  'no-sparse-arrays',
  'no-this-before-super',
  'no-unassigned-vars',
  'no-undef',
  'no-unexpected-multiline',
  'no-unreachable',
  'no-unsafe-finally',
  'no-unsafe-negation',
  'no-unsafe-optional-chaining',
  'no-unused-labels',
  'no-unused-private-class-members',
  'no-unused-vars',
  'no-useless-assignment',
  'no-useless-backreference',
  'no-useless-catch',
  'no-useless-escape',
  'no-with',
  'preserve-caught-error',
  'require-yield',
  'use-isnan',
  'valid-typeof',
];

const rules = Object.fromEntries(recommended.map((name) => [name, 'error']));
Object.assign(rules, {
  'no-unused-vars': ['error', { args: 'after-used', caughtErrors: 'none' }],
  'no-empty': ['error', { allowEmptyCatch: true }],
  eqeqeq: ['error', 'always', { null: 'ignore' }],
  'no-var': 'error',
  'prefer-const': 'error',
  'no-throw-literal': 'error',
  'no-useless-return': 'error',
  'no-unused-expressions': 'error',
  // Control characters are matched on purpose where a file name or a log line is cleaned.
  'no-control-regex': 'off',
});

const readonly = (names) => Object.fromEntries(names.map((name) => [name, 'readonly']));

const node = readonly([
  'require', 'module', 'exports', '__dirname', '__filename', 'process', 'Buffer', 'console',
  'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'setImmediate',
  'URL', 'URLSearchParams', 'fetch', 'AbortController', 'AbortSignal', 'TextEncoder', 'TextDecoder',
]);

const browser = readonly([
  'CSS', 'Highlight', 'NodeFilter', 'Range', 'XMLHttpRequest',
  'ResizeObserver', 'window', 'document', 'console', 'location', 'history', 'navigator', 'fetch',
  'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'requestAnimationFrame',
  'cancelAnimationFrame', 'URL', 'URLSearchParams', 'AbortController', 'TextEncoder',
  'TextDecoder', 'crypto', 'Blob', 'Event', 'EventSource', 'MutationObserver',
  'AbortSignal', 'KeyboardEvent', 'Audio', 'matchMedia', 'getComputedStyle',
  'Element', 'HTMLElement',
]);

module.exports = [
  {
    // Generated copies of the extension, other languages, and the owner's data.
    ignores: ['extension/chromium/**', 'extension/firefox/**', 'extension/dist/**',
      'engine/**', 'app/**', 'data/**', 'node_modules/**'],
  },
  { rules },
  {
    files: ['server/*.js', 'connector/*.js', 'mcp/**/*.js', 'scripts/**/*.js', 'test/**/*.js', 'eslint.config.js'],
    languageOptions: { sourceType: 'commonjs', globals: node },
  },
  {
    files: ['server/public/**/*.js'],
    languageOptions: { sourceType: 'module', globals: browser },
  },
  {
    // The end-to-end runner holds functions that Playwright runs inside the page.
    files: ['test/e2e/**/*.js'],
    languageOptions: { globals: readonly(['window', 'document', 'chrome', 'navigator']) },
  },
  {
    files: ['extension/src/**/*.js'],
    languageOptions: { sourceType: 'script', globals: { ...browser, ...readonly(['chrome', 'browser', 'self']) } },
  },
];
