'use strict';
// The website in docs/ (served by GitHub Pages) is plain files with no build
// step. These checks stand in for one: every link and picture must lead
// somewhere, and the guide pages must share one navigation.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const DOCS = path.resolve(__dirname, '..', 'docs');

function pages(dir = DOCS) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return pages(full);
    return entry.name.endsWith('.html') ? [full] : [];
  });
}

const ids = (html) => new Set([...html.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]));
const rel = (file) => path.relative(DOCS, file).split(path.sep).join('/');

test('every link and picture of the website leads somewhere', () => {
  const all = pages();
  assert.ok(all.length >= 7, 'the landing page and the guide are there');
  for (const file of all) {
    const html = fs.readFileSync(file, 'utf8');
    for (const [, , target] of html.matchAll(/\s(href|src)="([^"]+)"/g)) {
      if (/^(https?:|mailto:)/.test(target)) continue;
      const [where, anchor] = target.split('#');
      // The not-found page is served from any address, so it links from the site's root.
      const to = where === '' ? file
        : where.startsWith('/') ? path.join(DOCS, where.slice(1) || 'index.html')
          : path.resolve(path.dirname(file), where);
      assert.ok(fs.existsSync(to) && fs.statSync(to).isFile(), `${rel(file)}: "${target}" leads to no file`);
      if (anchor) assert.ok(ids(fs.readFileSync(to, 'utf8')).has(anchor), `${rel(file)}: "${target}" names a place that is not on that page`);
    }
    for (const [, target] of html.matchAll(/url\("?([^")]+)"?\)/g)) {
      assert.ok(fs.existsSync(path.resolve(path.dirname(file), target)), `${rel(file)}: url(${target})`);
    }
  }
  const css = path.join(DOCS, 'assets', 'site.css');
  for (const [, target] of fs.readFileSync(css, 'utf8').matchAll(/url\("([^"]+)"\)/g)) {
    assert.ok(fs.existsSync(path.resolve(path.dirname(css), target)), `site.css: url(${target})`);
  }
});

test('the guide pages share one navigation, and each has a title and a description', () => {
  const guide = pages(path.join(DOCS, 'guide'));
  const nav = (html) => (/<nav class="side"[\s\S]*?<\/nav>/.exec(html) || [''])[0].replace(/ aria-current="page"/g, '');
  const first = nav(fs.readFileSync(guide[0], 'utf8'));
  assert.ok(first.includes('<ol>'));
  for (const file of guide) {
    const html = fs.readFileSync(file, 'utf8');
    assert.equal(nav(html), first, `${rel(file)} has another navigation`);
    assert.equal((html.match(/aria-current="page"/g) || []).length, 1, `${rel(file)} marks its own entry`);
    assert.ok(first.includes(`href="${path.basename(file)}"`), `${rel(file)} is in the navigation`);
    assert.match(html, /<title>[^<]{10,}<\/title>/);
    assert.match(html, /<meta name="description" content="[^"]{40,}">/);
    assert.equal((html.match(/<h1[ >]/g) || []).length, 1, `${rel(file)} has one main heading`);
  }
});

test('the website loads nothing from another site', () => {
  for (const file of pages()) {
    const html = fs.readFileSync(file, 'utf8');
    // Upper-case tags and attributes without double quotes count too.
    for (const [tag] of html.matchAll(/<(script|link|img|iframe|video|audio|source)\b[^>]*>/gi)) {
      const from = (/\s(?:src|href)\s*=\s*["']?([^"'\s>]+)/i.exec(tag) || [])[1] || '';
      assert.ok(!/^(https?:)?\/\//.test(from), `${rel(file)} loads ${from}`);
    }
  }
  assert.doesNotMatch(fs.readFileSync(path.join(DOCS, 'assets', 'site.css'), 'utf8'), /url\("?https?:|@import/);
  assert.ok(fs.existsSync(path.join(DOCS, '.nojekyll')), 'GitHub Pages serves the files as they are');
});

test('the website names its own address, nottee.nikz.in, everywhere', () => {
  assert.equal(fs.readFileSync(path.join(DOCS, 'CNAME'), 'utf8').trim(), 'nottee.nikz.in');
  for (const file of pages()) {
    const html = fs.readFileSync(file, 'utf8');
    assert.doesNotMatch(html, /nikhiljohn10\.github\.io/, `${rel(file)} names the old address`);
    for (const [, image] of html.matchAll(/<meta property="og:image" content="([^"]+)"/g)) {
      assert.ok(image.startsWith('https://nottee.nikz.in/'), `${rel(file)}: ${image}`);
      assert.ok(fs.existsSync(path.join(DOCS, new URL(image).pathname)), `${rel(file)}: ${image} leads to no file`);
    }
  }
});

test('the landing page names the current version', () => {
  const version = require('../package.json').version;
  const html = fs.readFileSync(path.join(DOCS, 'index.html'), 'utf8');
  const named = (/state of version\s+(\d+\.\d+\.\d+)/.exec(html) || [])[1];
  assert.equal(named, version, 'docs/index.html says which version its "tested / not tested" list is about');
});
