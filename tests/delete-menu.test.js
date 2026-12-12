// delete-entry visibility checks (dec 11, 2026): the long-press /
// right-click "delete from library" entry (assets/index-player.js)
// and the track-page delete button (assets/player.js) used to vanish
// silently when the /add passcode session died, even for oz's own
// browser. now: downloaded (data-added) tracks show the entry when
// the /add session is live OR the browser is known-oz
// (player:knownOz / player:ozToken); known-oz with a dead session
// routes to /add/ to log in instead of deleting. visitors see
// nothing, seed tracks never offer it. run:
//   node --test tests/delete-menu.test.js
// jsdom is not a repo dependency; the shared harness install lives
// in ~/workspace/jsdom-test (see AGENTS.md), so fall back to it.
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

let JSDOM, VirtualConsole;
try {
  ({ JSDOM, VirtualConsole } = require('jsdom'));
} catch (e) {
  ({ JSDOM, VirtualConsole } = require(
    path.join(os.homedir(), 'workspace/jsdom-test/node_modules/jsdom')));
}

const ROOT = path.join(__dirname, '..');
const shellJs = fs.readFileSync(path.join(ROOT, 'assets/index-player.js'), 'utf8');
const trackJs = fs.readFileSync(path.join(ROOT, 'assets/player.js'), 'utf8');
// an ssr-rendered artist page whose rows are all downloaded tracks
// (data-added="1"); a seed row is cloned in per scenario below.
// (dec 12, 2026: artist pages are ssr, no baked tree to read.)
process.env.SSR_NO_LIVE = '1';
let artistHtml;
test.before(async () => {
  const ssr = require(path.join(ROOT, 'api/player/_ssr'));
  artistHtml = (await ssr.renderPage('/artist/glorb/')).body;
});
const dataJson = JSON.parse(
  fs.readFileSync(path.join(ROOT, 'data.json'), 'utf8'));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// fetch stub shared by both surfaces: /api/queue is the auth probe
// (ok = live /add session), /api/delete records the call, /add/ is
// the spa navigation target, everything else gets a benign empty.
function stubFetch(calls, queueOk) {
  return (url, opts) => {
    const u = String(url);
    calls.push({ url: u, opts: opts || {} });
    if (u.endsWith('/api/queue')) {
      return Promise.resolve({
        ok: queueOk, status: queueOk ? 200 : 401,
        json: () => Promise.resolve(queueOk ? { queued: [] } : { error: 'unauthorized' }),
      });
    }
    if (u.endsWith('/api/delete')) {
      return Promise.resolve({
        ok: true, status: 200, json: () => Promise.resolve({ ok: true }),
      });
    }
    if (u.endsWith('/data.json')) {
      return Promise.resolve({
        ok: true, status: 200, json: () => Promise.resolve(dataJson),
      });
    }
    if (u === '/add/' || u.endsWith('/add/')) {
      return Promise.resolve({
        ok: true, status: 200,
        text: () => Promise.resolve(
          '<html><head><title>add</title></head><body>' +
          '<div id="spa-content"><p>log in</p></div></body></html>'),
        json: () => Promise.resolve({}),
      });
    }
    return Promise.resolve({
      ok: true, status: 200,
      json: () => Promise.resolve([]), text: () => Promise.resolve(''),
    });
  };
}

// load the shell on the artist page with the given localstorage
// signals and /add session state; returns handles for menu poking.
async function loadShell({ queueOk, ls }) {
  const vc = new VirtualConsole();
  const dom = new JSDOM(artistHtml, {
    url: 'https://tunes.casuconsulto.click/artist/glorb/',
    pretendToBeVisual: true,
    runScripts: 'outside-only',
    virtualConsole: vc,
  });
  const { window } = dom;
  const doc = window.document;
  // seed row: clone a downloaded row, strip data-added, new id.
  const addedAnchor = doc.querySelector('a.t[data-added="1"]');
  assert.ok(addedAnchor, 'precondition: artist page has data-added rows');
  const addedId = addedAnchor.getAttribute('data-id');
  const seedLi = addedAnchor.closest('li').cloneNode(true);
  const seedAnchor = seedLi.querySelector('a.t');
  seedAnchor.removeAttribute('data-added');
  seedAnchor.setAttribute('data-id', 'seed:test-track');
  seedAnchor.setAttribute('href', '/track/seed-test/');
  addedAnchor.closest('ul').appendChild(seedLi);

  for (const [k, v] of Object.entries(ls || {}))
    window.localStorage.setItem(k, v);
  window.__addService = 'https://add.casuconsulto.click';
  const calls = [];
  window.fetch = stubFetch(calls, queueOk);
  window.confirm = () => true;
  const audio = doc.getElementById('player');
  if (audio) {
    let paused = true;
    Object.defineProperty(audio, 'paused', { get: () => paused, configurable: true });
    audio.play = function () { paused = false; return Promise.resolve(); };
    audio.pause = function () { paused = true; };
    audio.load = function () {};
  }
  window.eval(shellJs);
  await sleep(50); // let the /api/queue probe land
  function openMenu(id) {
    const a = doc.querySelector('a.t[data-id="' + id + '"]');
    assert.ok(a, 'row present for ' + id);
    a.dispatchEvent(new window.MouseEvent('contextmenu', {
      bubbles: true, cancelable: true, clientX: 100, clientY: 100,
    }));
    const ctx = doc.getElementById('ctx');
    return Array.from(ctx.querySelectorAll('button'));
  }
  return { dom, window, doc, calls, addedId, openMenu };
}

const menuLabels = (btns) => btns.map((b) => b.textContent);
const deleteBtn = (btns) =>
  btns.find((b) => b.textContent === 'delete from library');

test('menu: known-oz + dead /add session shows delete, routes to /add/', async () => {
  const s = await loadShell({ queueOk: false, ls: { 'player:knownOz': '1' } });
  try {
    const btn = deleteBtn(s.openMenu(s.addedId));
    assert.ok(btn, 'delete offered: ' + menuLabels(s.openMenu(s.addedId)).join(', '));
    btn.dispatchEvent(new s.window.MouseEvent('click', { bubbles: true }));
    const toast = s.doc.getElementById('toast');
    assert.strictEqual(toast.textContent,
      'log in at /add to delete downloaded tracks');
    assert.strictEqual(toast.hidden, false);
    await sleep(50);
    assert.ok(s.calls.some((c) => c.url === '/add/'),
      'spa-navigated to /add/: ' + s.calls.map((c) => c.url).join(', '));
    assert.strictEqual(s.window.location.pathname, '/add/');
    assert.ok(!s.calls.some((c) => c.url.endsWith('/api/delete')),
      'no delete call without a session');
  } finally { s.dom.window.close(); }
});

test('menu: oz token + dead /add session shows delete', async () => {
  const s = await loadShell({ queueOk: false, ls: { 'player:ozToken': 'tok' } });
  try {
    assert.ok(deleteBtn(s.openMenu(s.addedId)), 'delete offered on token alone');
  } finally { s.dom.window.close(); }
});

test('menu: live /add session shows delete and deletes in place', async () => {
  const s = await loadShell({ queueOk: true, ls: {} });
  try {
    assert.ok(!deleteBtn(s.openMenu('seed:test-track')),
      'no delete on a seed track even when authed');
    const btn = deleteBtn(s.openMenu(s.addedId));
    assert.ok(btn, 'delete offered when authed');
    btn.dispatchEvent(new s.window.MouseEvent('click', { bubbles: true }));
    await sleep(50);
    const del = s.calls.find((c) => c.url.endsWith('/api/delete'));
    assert.ok(del, 'delete posted');
    assert.strictEqual(JSON.parse(del.opts.body).id, s.addedId);
    assert.ok(!s.doc.querySelector('a.t[data-id="' + s.addedId + '"]'),
      'row removed after delete');
    assert.ok(s.doc.getElementById('toast').textContent.startsWith('deleted '),
      'deleted toast');
  } finally { s.dom.window.close(); }
});

test('menu: visitor (no signals, dead session) sees no delete', async () => {
  const s = await loadShell({ queueOk: false, ls: {} });
  try {
    assert.ok(!deleteBtn(s.openMenu(s.addedId)),
      'no delete for a visitor: ' + menuLabels(s.openMenu(s.addedId)).join(', '));
  } finally { s.dom.window.close(); }
});

test('menu: seed track never offers delete, even known-oz', async () => {
  const s = await loadShell({ queueOk: false, ls: { 'player:knownOz': '1' } });
  try {
    assert.ok(!deleteBtn(s.openMenu('seed:test-track')),
      'no delete on a seed track for known-oz');
  } finally { s.dom.window.close(); }
});

// ---- track page (assets/player.js) --------------------------------
// the button is baked in only for downloaded tracks (build.py), so
// these load a minimal track page that has one.
async function loadTrackPage({ queueOk, ls }) {
  const vc = new VirtualConsole();
  const navErrors = [];
  vc.on('jsdomError', (e) => navErrors.push(e.message));
  const dom = new JSDOM(
    '<!doctype html><html><head><title>t</title></head>' +
    '<body data-track-id="yt:test-track" data-duration-ms="60000">' +
    '<h1>test track</h1><audio id="player"></audio>' +
    '<button id="jp-play" type="button">play</button>' +
    '<input id="jp-seek" type="range" />' +
    '<span id="jp-elapsed"></span><span id="jp-total"></span>' +
    '<button id="jp-copy" type="button">copy link</button>' +
    '<button id="jp-delete" type="button">delete</button>' +
    '<button id="pp" type="button">play</button>' +
    '</body></html>',
    {
      url: 'https://tunes.casuconsulto.click/track/yt-test-track/',
      pretendToBeVisual: true,
      runScripts: 'outside-only',
      virtualConsole: vc,
    });
  const { window } = dom;
  for (const [k, v] of Object.entries(ls || {}))
    window.localStorage.setItem(k, v);
  window.__addService = 'https://add.casuconsulto.click';
  const calls = [];
  window.fetch = stubFetch(calls, queueOk);
  window.confirm = () => true;
  window.eval(trackJs);
  await sleep(50); // let the /api/queue probe land
  return { dom, window, doc: window.document, calls, navErrors };
}

test('track page: known-oz + dead session keeps button, tap routes away', async () => {
  const s = await loadTrackPage({ queueOk: false, ls: { 'player:knownOz': '1' } });
  try {
    const btn = s.doc.getElementById('jp-delete');
    assert.ok(btn, 'button kept for known-oz');
    assert.strictEqual(btn.hidden, false);
    btn.dispatchEvent(new s.window.MouseEvent('click', { bubbles: true }));
    await sleep(20);
    // jsdom cannot navigate; the attempt surfaces as a jsdomError.
    // the target (/add/) is the location.href assignment in player.js.
    assert.ok(s.navErrors.some((m) => /not implemented: navigation/i.test(m)),
      'navigation attempted: ' + s.navErrors.join('; '));
    assert.ok(!s.calls.some((c) => c.url.endsWith('/api/delete')),
      'no delete call without a session');
  } finally { s.dom.window.close(); }
});

test('track page: oz token + dead session keeps button', async () => {
  const s = await loadTrackPage({ queueOk: false, ls: { 'player:ozToken': 'tok' } });
  try {
    const btn = s.doc.getElementById('jp-delete');
    assert.ok(btn && btn.hidden === false, 'button kept on token alone');
  } finally { s.dom.window.close(); }
});

test('track page: live session deletes in place', async () => {
  const s = await loadTrackPage({ queueOk: true, ls: {} });
  try {
    const btn = s.doc.getElementById('jp-delete');
    assert.ok(btn && btn.hidden === false, 'button shown when authed');
    btn.dispatchEvent(new s.window.MouseEvent('click', { bubbles: true }));
    await sleep(50);
    const del = s.calls.find((c) => c.url.endsWith('/api/delete'));
    assert.ok(del, 'delete posted');
    assert.strictEqual(JSON.parse(del.opts.body).id, 'yt:test-track');
    assert.strictEqual(btn.textContent, 'deleted');
  } finally { s.dom.window.close(); }
});

test('track page: visitor (no signals, dead session) gets no button', async () => {
  const s = await loadTrackPage({ queueOk: false, ls: {} });
  try {
    assert.strictEqual(s.doc.getElementById('jp-delete'), null,
      'button removed for a visitor');
  } finally { s.dom.window.close(); }
});
