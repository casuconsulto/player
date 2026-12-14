// desktop library columns (oz, dec 13 2026): expanding an artist
// must only grow its own column. grid shared rows across columns,
// so one tall expansion left huge gaps in the others; the lists
// use independent css columns instead. requires `python3 build.py`
// first (assets/style.css is a build product).
// run: node --test tests/layout.test.js
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const css = fs.readFileSync(
  path.join(__dirname, '..', 'assets/style.css'), 'utf8');

test('library lists use independent columns, not shared grid rows', () => {
  for (const sel of ['ul.tracks', 'ul.artist-rows', '.album-list']) {
    assert.match(css, new RegExp(
      sel.replace('.', '\\.') + '\\{columns:2;column-gap:32px\\}'),
      sel + ' two columns at desktop');
    assert.match(css, new RegExp(
      sel.replace('.', '\\.') + '\\{columns:3\\}'),
      sel + ' three columns at wide');
    assert.doesNotMatch(css, new RegExp(
      sel.replace('.', '\\.') +
      '\\{display:grid;grid-template-columns:repeat\\('),
      sel + ' no grid rows');
  }
});

test('rows do not split across columns; nested expansion single', () => {
  assert.match(css, /ul\.artist-rows>li\{break-inside:avoid\}/);
  assert.match(css, /ul\.tracks>li\{break-inside:avoid\}/);
  assert.match(css, /\.album-list>li\{break-inside:avoid\}/);
  assert.match(css, /ul\.artist-rows ul\.tracks\{columns:1\}/);
});

test('mobile untouched: columns only inside desktop media queries', () => {
  const desktop = css.indexOf('@media (min-width:1024px)');
  assert.ok(desktop > 0);
  assert.ok(!css.slice(0, desktop).includes('columns:2'),
    'no multi-column below 1024px');
});
