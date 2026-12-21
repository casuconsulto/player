// dec 19 2026 batch: malcom first-play (visitor share-link overlay
// broken until back-then-play), settings back-to-main link, top
// search/select buttons present on no-list views, and undoing the
// play-url segregation (login identity decides, not entry url —
// verified real first: via:'share' won over oz:true in _stats,
// shared segment 77 plays live).
// run: node --test tests/first-play-identity.test.js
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
process.env.SSR_NO_LIVE = '1';
const ssr = require(path.join(ROOT, 'api/player/_ssr'));
const dataJson = JSON.parse(fs.readFileSync(path.join(ROOT, 'data.json'), 'utf8'));
const stationJs = fs.readFileSync(path.join(ROOT, 'assets/station.js'), 'utf8');
const shellJs = fs.readFileSync(path.join(ROOT, 'assets/index-player.js'), 'utf8');
const settingsHtml = fs.readFileSync(path.join(ROOT, 'settings/index.html'), 'utf8');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const stationTrack = dataJson.find((t) => t.id && t.audio_url);
const listenTrack = dataJson.find(
  (t) => t.id && t.audio_url && t.id !== stationTrack.id);
const radioJson = {
  phase: 'paused',
  current: { track_id: stationTrack.id, title: stationTrack.title,
    artist: stationTrack.artist, duration: 200, position: 42,
    is_playing: false },
  next: null, queue: [], switch_id: 0,
};

async function boot(html, pagePath, ls) {
  const vc = new VirtualConsole();
  const errors = [];
  vc.on('jsdomError', (e) => errors.push(e.message));
  const dom = new JSDOM(html, {
    url: 'https://tunes.casuconsulto.click' + pagePath,
    pretendToBeVisual: true, runScripts: 'outside-only',
    virtualConsole: vc,
  });
  const { window } = dom;
  const doc = window.document;
  for (const [k, v] of Object.entries(ls || {}))
    window.localStorage.setItem(k, v);
  const calls = [];
  window.fetch = (url) => {
    const u = String(url);
    calls.push(u);
    if (u.endsWith('/radio.json'))
      return Promise.resolve({ ok: true, status: 200,
        json: () => Promise.resolve(radioJson) });
    if (u.endsWith('/data.json'))
      return Promise.resolve({ ok: true, status: 200,
        json: () => Promise.resolve(dataJson) });
    if (u.endsWith('/api/queue'))
      return Promise.resolve({ ok: false, status: 401,
        json: () => Promise.resolve({}) });
    const p = new URL(u, 'https://tunes.casuconsulto.click').pathname;
    if (p === '/settings/')
      return Promise.resolve({ ok: true, status: 200,
        text: () => Promise.resolve(settingsHtml),
        json: () => Promise.resolve({}) });
    return ssr.renderPage(p).then((r) => ({
      ok: true, status: 200,
      text: () => Promise.resolve(r.body),
      json: () => Promise.resolve({}),
    })).catch(() => Promise.resolve({ ok: true, status: 200,
      json: () => Promise.resolve([]), text: () => Promise.resolve('') }));
  };
  const plays = [];
  const recorded = [];
  window.PlayerEvents = { record: (ev) => recorded.push(ev) };
  function stubAudio(el, label) {
    let paused = true;
    Object.defineProperty(el, 'paused',
      { get: () => paused, configurable: true });
    el.play = function () {
      plays.push({ label, src: el.src || '' });
      paused = false;
      el.dispatchEvent(new window.Event('play'));
      return Promise.resolve();
    };
    el.pause = function () {
      const was = paused; paused = true;
      if (!was) el.dispatchEvent(new window.Event('pause'));
    };
    el.load = function () {};
    return el;
  }
  const audio = doc.getElementById('player');
  if (audio) stubAudio(audio, 'deck');
  window.Audio = function () {
    return stubAudio(doc.createElement('audio'), 'radio');
  };
  const m = html.match(/window\.__listenId = ("[^"]*");/);
  if (m) window.__listenId = JSON.parse(m[1]);
  window.eval(stationJs);
  window.eval(shellJs);
  await sleep(90);
  return { dom, window, doc, calls, plays, recorded, errors, audio };
}
const click = (s, el) => el.dispatchEvent(
  new s.window.MouseEvent('click', { bubbles: true, cancelable: true }));

test('stats: login identity wins over entry url (segregation undone)', () => {
  const { isVisitor } = require(path.join(ROOT, 'api/player/_stats.js'))._internals;
  // historical shape: share-entry event from a logged-in device
  assert.equal(isVisitor({ via: 'share', oz: true, sid: 'x' }), false);
  assert.equal(isVisitor({ oz: true, sid: 'x' }), false);
  // visitor through a share link stays shared
  assert.equal(isVisitor({ via: 'share', sid: 'x' }), true);
  assert.equal(isVisitor({ sid: 'x' }), true);
  // legacy no-identity stays personal
  assert.equal(isVisitor({}), false);
});

test('client: via stamped only when share-entry and not logged in', () => {
  assert.match(shellJs, /function eventVia\(\) \{\s*\n\s*return viaShare && !ozToken\(\) \? 'share' : undefined;/);
  assert.doesNotMatch(shellJs, /via: viaShare \? 'share'/);
  const playerJs = fs.readFileSync(path.join(ROOT, 'assets/player.js'), 'utf8');
  assert.match(playerJs, /return viaShare && !tok \? 'share' : undefined;/);
  assert.doesNotMatch(playerJs, /via: viaShare \? 'share'/);
});

test('visitor listen overlay: station mirror does not hijack queue, first play plays the shared track', async () => {
  const page = await ssr.renderPage('/listen/' + listenTrack.id + '/');
  const s = await boot(page.body, '/listen/' + listenTrack.id + '/', {});
  try {
    assert.equal(s.doc.getElementById('fs').hidden, false, 'overlay open');
    assert.equal(s.doc.getElementById('fs-title').textContent,
      listenTrack.title);
    // queue sheet still points at the shared track, not the station's
    assert.match(s.doc.getElementById('qs-now').textContent,
      new RegExp(listenTrack.title.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    click(s, s.doc.getElementById('fs-play'));
    await sleep(40);
    assert.equal(s.plays.length, 1);
    assert.equal(s.plays[0].label, 'deck');
    assert.ok(s.plays[0].src.includes(
      encodeURIComponent(listenTrack.audio_url.split('/').pop()).slice(0, 12)) ||
      s.plays[0].src === listenTrack.audio_url,
      'deck src is the shared track: ' + s.plays[0].src);
    assert.equal(s.audio.paused, false);
    // direct deck play flips mode out of stream
    assert.equal(s.doc.getElementById('radio-bar').dataset.mode, 'direct');
  } finally { s.dom.window.close(); }
});

test('settings: back-to-main link, search/select buttons present and route to library', async () => {
  const s = await boot(settingsHtml, '/settings/', {});
  try {
    const back = [...s.doc.querySelectorAll('#spa-content a')]
      .find((a) => a.textContent.includes('back to main'));
    assert.ok(back, 'back to main link present');
    assert.equal(back.getAttribute('href'), '/');
    const filterBtn = s.doc.getElementById('filter-btn');
    const selToggle = s.doc.getElementById('sel-toggle');
    assert.ok(filterBtn && !filterBtn.hidden, 'search button visible on settings');
    assert.ok(selToggle && !selToggle.hidden, 'select button visible on settings');
    click(s, filterBtn);
    await sleep(150);
    assert.equal(s.window.location.pathname, '/',
      'search routes to the library');
    assert.equal(s.doc.getElementById('filter-wrap').hidden, false,
      'filter opens on arrival');
  } finally { s.dom.window.close(); }
});

test('settings select button routes to library select mode', async () => {
  const s = await boot(settingsHtml, '/settings/', {});
  try {
    click(s, s.doc.getElementById('sel-toggle'));
    await sleep(150);
    assert.equal(s.window.location.pathname, '/');
    assert.equal(s.doc.body.classList.contains('selecting'), true);
    assert.equal(s.doc.getElementById('selbar').hidden, false);
  } finally { s.dom.window.close(); }
});

test('play rejection is surfaced, not swallowed', () => {
  assert.match(shellJs, /function playDeck\(\) \{/);
  assert.match(shellJs, /play was blocked — tap play again/);
  assert.doesNotMatch(shellJs,
    /function toggle\(\) \{[^}]*audio\.play\(\)\.catch\(function \(\) \{\}\)/);
});
