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

// playlist rows + pager (oz dec 22, 2026): name full width with the
// count inline, actions compact on their own line; pager bar under
// its list with 44px targets. the old one-line flex row squeezed
// the name beside the buttons.
test('playlist row: name wins, actions on their own line', () => {
  assert.match(css, /#playlists li\.pl-row\{padding:10px 0/);
  assert.match(css, /#playlists \.pl-head\{display:flex;gap:10px;align-items:baseline\}/);
  assert.match(css, /#playlists \.pl-name\{flex:1;min-width:0;overflow-wrap:anywhere;text-transform:lowercase\}/);
  assert.match(css, /#playlists \.pl-count\{flex:none/);
  assert.match(css, /#playlists \.pl-actions\{display:flex;gap:8px;margin-top:8px\}/);
  assert.match(css, /#playlists button\{flex:1 1 0;min-width:0[^}]*min-height:44px/);
  assert.match(css, /#playlists button\.pl-play\{background:var\(--green\)/);
  assert.doesNotMatch(css,
    /#playlists li\{[^}]*display:flex/,
    'no one-line flex row squeezing the name');
});

test('pager chrome: 44px targets, hidden rows, non-color match marker', () => {
  assert.match(css, /li\.pg-hidden\{display:none!important\}/);
  assert.match(css, /\.list-pager\{display:flex;gap:6px;align-items:center/);
  assert.match(css, /\.list-pager \.pager-btn\{[^}]*min-width:44px;min-height:44px/);
  assert.match(css, /\.list-pager \.pager-label\{flex:1;min-width:0;text-align:center/);
  assert.match(css, /li\.pg-match\{[^}]*outline:1px solid var\(--green\)[^}]*box-shadow:inset 4px 0 0/);
  assert.match(css, /li\.pg-match::before\{content:"▸"/);
  assert.doesNotMatch(css, /\.pg-sentinel/);
});
