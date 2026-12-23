// shared list pager + playlist row layout (oz dec 22, 2026:
// "this playlist layout is terrible" + pager for "lists of lists
// and lists like huge lists of things … at least for the mobile
// interface"). pure logic in assets/list-pager.js; dom behavior
// booted in jsdom on ssr pages, same harness as delete-menu.
// run: node --test tests/list-pager.test.js
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const ListPager = require(path.join(ROOT, 'assets/list-pager.js'));

test('page size: mobile 40, desktop 100 at the columns breakpoint', () => {
  assert.strictEqual(ListPager.pageSizeForWidth(390), 40);
  assert.strictEqual(ListPager.pageSizeForWidth(1023), 40);
  assert.strictEqual(ListPager.pageSizeForWidth(1024), 100);
  assert.strictEqual(ListPager.pageSizeForWidth(0), 40);
});

test('threshold: a list pages only past one full page', () => {
  assert.strictEqual(ListPager.shouldPage(0, 40), false);
  assert.strictEqual(ListPager.shouldPage(40, 40), false);
  assert.strictEqual(ListPager.shouldPage(41, 40), true);
  assert.strictEqual(ListPager.shouldPage(893, 40), true);
  assert.strictEqual(ListPager.pageCount(893, 40), 23);
  assert.strictEqual(ListPager.pageCount(0, 40), 0);
});

test('windowFor clamps and slices', () => {
  assert.deepStrictEqual(ListPager.windowFor(0, 893, 40),
    { page: 0, pages: 23, start: 0, end: 40 });
  assert.deepStrictEqual(ListPager.windowFor(22, 893, 40),
    { page: 22, pages: 23, start: 880, end: 893 });
  assert.deepStrictEqual(ListPager.windowFor(99, 893, 40),
    { page: 22, pages: 23, start: 880, end: 893 });
  assert.deepStrictEqual(ListPager.windowFor(-3, 893, 40),
    { page: 0, pages: 23, start: 0, end: 40 });
  assert.deepStrictEqual(ListPager.windowFor(2, 0, 40),
    { page: 0, pages: 0, start: 0, end: 0 });
});

test('pageForIndex: search lands on the page containing the match', () => {
  assert.strictEqual(ListPager.pageForIndex(0, 40), 0);
  assert.strictEqual(ListPager.pageForIndex(39, 40), 0);
  assert.strictEqual(ListPager.pageForIndex(40, 40), 1);
  assert.strictEqual(ListPager.pageForIndex(892, 40), 22);
});

test('wiring: one primitive, every unbounded surface, no lazy reveal', () => {
  const src = fs.readFileSync(
    path.join(ROOT, 'assets/index-player.js'), 'utf8');
  // the shared selector covers track lists, artist rows, artist /
  // album lists and the playlist list; playlist viewer + expanded
  // artist tracks are ul.tracks, offline/local call back in.
  assert.match(src, /PAGER_SELECTOR = 'ul\.tracks, ul\.artist-rows, ul\.artist-list, '/);
  assert.match(src, /ul\.album-list, #playlist-list'/);
  assert.match(src, /window\.__playerApplyPaging = applyPaging/);
  assert.doesNotMatch(src, /pg-sentinel|scroll for more|revealMore/);
  // queue sheet deliberately does not page
  assert.doesNotMatch(src, /applyPaging\(qsList\)/);
  const offline = fs.readFileSync(
    path.join(ROOT, 'assets/offline.js'), 'utf8');
  assert.strictEqual(
    (offline.match(/__playerApplyPaging\(list\)/g) || []).length, 3); // + cached section dec 22
  const build = fs.readFileSync(path.join(ROOT, 'build.py'), 'utf8');
  assert.ok(build.indexOf('/assets/list-pager.js') <
    build.indexOf('/assets/index-player.js'),
    'list-pager loads before index-player');
  assert.match(build, /f"\/assets\/list-pager\.js\?v=\{ASSET_V\}",/); // sw precache, version-stamped
  const ssr = fs.readFileSync(
    path.join(ROOT, 'api/player/_ssr.js'), 'utf8');
  assert.match(ssr, /data-title="\$\{esc\(a\.toLowerCase\(\)\)\}"/);
  assert.match(ssr, /rec\.album \+ ' ' \+ rec\.artist/);
});

// ---- dom behavior (jsdom) -------------------------------------------

let JSDOM, VirtualConsole;
try {
  ({ JSDOM, VirtualConsole } = require('jsdom'));
} catch (e) {
  ({ JSDOM, VirtualConsole } = require(
    path.join(os.homedir(), 'workspace/jsdom-test/node_modules/jsdom')));
}
const pagerJs = fs.readFileSync(
  path.join(ROOT, 'assets/list-pager.js'), 'utf8');
const shellJs = fs.readFileSync(
  path.join(ROOT, 'assets/index-player.js'), 'utf8');
process.env.SSR_NO_LIVE = '1';
let filesHtml;
test.before(async () => {
  const ssr = require(path.join(ROOT, 'api/player/_ssr'));
  filesHtml = (await ssr.renderPage('/files/')).body;
});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function loadPage(html, url, fetchStub) {
  const dom = new JSDOM(html, {
    url, pretendToBeVisual: true, runScripts: 'outside-only',
    virtualConsole: new VirtualConsole(),
  });
  const { window } = dom;
  Object.defineProperty(window, 'innerWidth',
    { value: 390, configurable: true });
  window.__addService = '';
  window.fetch = fetchStub || (() => Promise.resolve({
    ok: true, status: 200,
    json: () => Promise.resolve({}), text: () => Promise.resolve(''),
  }));
  window.confirm = () => true;
  const audio = window.document.getElementById('player');
  if (audio) {
    audio.play = () => Promise.resolve();
    audio.pause = () => {};
    audio.load = () => {};
  }
  window.eval(pagerJs);
  window.eval(shellJs);
  return { dom, window, doc: window.document };
}
const visibleRows = (ul) => Array.from(ul.children).filter(
  (li) => li.tagName === 'LI' && !li.classList.contains('pg-hidden') &&
    li.style.display !== 'none');

test('dom: /files/ pages at 40 on mobile, next/prev move the window', async () => {
  const s = loadPage(filesHtml, 'https://tunes.casuconsulto.click/files/');
  try {
    await sleep(20);
    const ul = s.doc.querySelector('ul.tracks');
    const total = ul.children.length;
    assert.ok(total > 80, 'precondition: huge list, got ' + total);
    const bar = ul.nextElementSibling;
    assert.ok(bar && bar.classList.contains('list-pager'),
      'pager bar directly under the list');
    assert.strictEqual(visibleRows(ul).length, 40);
    const label = bar.querySelector('.pager-label');
    assert.match(label.textContent,
      new RegExp('^page 1 of \\d+ · 1–40 of ' + total + '$'));
    const btn = (a) => bar.querySelector(
      '[data-pager-action="' + a + '"]');
    assert.strictEqual(btn('prev').disabled, true);
    assert.strictEqual(btn('first').disabled, true);
    assert.strictEqual(btn('next').disabled, false);
    const firstRow = visibleRows(ul)[0];
    btn('next').dispatchEvent(
      new s.window.MouseEvent('click', { bubbles: true }));
    assert.match(label.textContent, /^page 2 of /);
    assert.strictEqual(visibleRows(ul).length, 40);
    assert.notStrictEqual(visibleRows(ul)[0], firstRow);
    assert.strictEqual(visibleRows(ul)[0], ul.children[40]);
    // page persisted to view state for back navigation
    const vs = JSON.parse(
      s.window.sessionStorage.getItem('player:viewState'));
    assert.ok(Object.values(vs['/files/'].pages).includes(1),
      'page 2 saved: ' + JSON.stringify(vs));
    btn('last').dispatchEvent(
      new s.window.MouseEvent('click', { bubbles: true }));
    assert.strictEqual(btn('next').disabled, true);
    assert.strictEqual(visibleRows(ul).length, total % 40 || 40);
  } finally { s.dom.window.close(); }
});

test('dom: search pages the matches, marks the first, clear restores', async () => {
  const s = loadPage(filesHtml, 'https://tunes.casuconsulto.click/files/');
  try {
    await sleep(20);
    const ul = s.doc.querySelector('ul.tracks');
    const rows = Array.from(ul.children);
    rows.forEach((li, i) => li.setAttribute(
      'data-title', 'match song ' + String(i).padStart(4, '0')));
    const bar = () => ul.nextElementSibling;
    const btn = (a) => bar().querySelector(
      '[data-pager-action="' + a + '"]');
    // browse to page 2 first; clearing search must return here.
    btn('next').dispatchEvent(
      new s.window.MouseEvent('click', { bubbles: true }));
    assert.match(bar().querySelector('.pager-label').textContent,
      /^page 2 of /);
    const filter = s.doc.getElementById('filter');
    const type = (v) => {
      filter.value = v;
      filter.dispatchEvent(
        new s.window.Event('input', { bubbles: true }));
    };
    // broad query: every row matches, results page, first marked.
    type('match song');
    assert.match(bar().querySelector('.pager-label').textContent,
      new RegExp('^page 1 of \\d+ · 1–40 of ' + rows.length + ' matches$'));
    assert.ok(rows[0].classList.contains('pg-match'),
      'first match carries the non-color marker');
    assert.strictEqual(visibleRows(ul).length, 40);
    // narrow query under the threshold: no pager chrome at all.
    type('match song 0095');
    assert.strictEqual(visibleRows(ul).length, 1);
    assert.strictEqual(visibleRows(ul)[0], rows[95]);
    assert.ok(rows[95].classList.contains('pg-match'));
    assert.ok(!bar() || !bar().classList.contains('list-pager'),
      'pager gone under threshold');
    // clear: full list back at the saved browse page, marker gone.
    type('');
    assert.match(bar().querySelector('.pager-label').textContent,
      /^page 2 of /);
    assert.strictEqual(visibleRows(ul)[0], rows[40]);
    assert.ok(!s.doc.querySelector('li.pg-match'));
  } finally { s.dom.window.close(); }
});

test('dom: playlist rows — name full width, count inline, compact actions', async () => {
  const html = fs.readFileSync(
    path.join(ROOT, 'playlists/index.html'), 'utf8');
  const lists = [
    { id: 'sys:dl:abc', name: 'vap0r pp4l', track_count: 12,
      total_count: 40, system: true },
    { id: 'sys:sc:mine', name: 'soundcloud mine', track_count: 893,
      system: true },
    { id: 'pl_user1', name: 'my list', track_count: 1 },
  ];
  const s = loadPage(html,
    'https://tunes.casuconsulto.click/playlists/', (url) => {
      const u = String(url);
      const body = u.includes('/api/player/playlists')
        ? { ok: true, playlists: lists }
        : u.endsWith('/data.json') ? [] : {};
      return Promise.resolve({
        ok: true, status: 200,
        json: () => Promise.resolve(body),
        text: () => Promise.resolve(''),
      });
    });
  try {
    await sleep(50);
    const rows = s.doc.querySelectorAll('#playlist-list > li.pl-row');
    assert.strictEqual(rows.length, 3);
    const [dl, mine, user] = rows;
    // head: name alone (no count squeezed into it), count inline.
    assert.strictEqual(
      dl.querySelector('.pl-head .pl-name').textContent, 'vap0r pp4l');
    assert.strictEqual(
      dl.querySelector('.pl-head .pl-count').textContent, '12/40 tracks');
    assert.strictEqual(
      mine.querySelector('.pl-count').textContent, '893 tracks');
    assert.strictEqual(
      user.querySelector('.pl-count').textContent, '1 track');
    // actions on their own line; play primary; system = no delete.
    const labels = (li) => Array.from(
      li.querySelectorAll('.pl-actions button'))
      .map((b) => b.textContent);
    assert.deepStrictEqual(labels(dl), ['play', 'download', 'copy']);
    assert.deepStrictEqual(labels(mine), ['play', 'download', 'copy']);
    assert.deepStrictEqual(labels(user),
      ['play', 'download', 'copy', 'delete']);
    assert.ok(dl.querySelector('.pl-actions button.pl-play'));
    assert.strictEqual(
      dl.querySelectorAll('.pl-actions button')[2]
        .getAttribute('aria-label'), 'copy link');
    // tracks expander still there, under the actions.
    assert.ok(dl.querySelector('details.pl-tracks > summary'));
    // search key for the pager/filter.
    assert.strictEqual(dl.getAttribute('data-title'), 'vap0r pp4l');
  } finally { s.dom.window.close(); }
});
