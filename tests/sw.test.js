// service worker checks (stage 2, dec 11, 2026): routing, strategies,
// install/activate lifecycle, caps — the generated /sw.js run in a vm
// with mocked caches/fetch. requires `python3 build.py` first (sw.js +
// index.html are build products). run: node --test tests/sw.test.js
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');
const ORIGIN = 'https://tunes.casuconsulto.click';
const SW_PATH = path.join(ROOT, 'sw.js');

function loadSW() {
  assert.ok(fs.existsSync(SW_PATH), 'sw.js missing — run python3 build.py');
  const code = fs.readFileSync(SW_PATH, 'utf8');
  const listeners = {};
  const state = {
    online: true,
    fetchLog: [],
    skipWaiting: false,
    claimed: false,
    caches: new Map(), // name -> Map(key -> {status, body, type, redirected})
    redirects: new Set(), // urls whose fetch answers redirected (safari poison)
    fetchDelayMs: 0, // slow-network simulation (data.json stale escape)
  };

  function keyOf(request) {
    const raw = typeof request === 'string' ? request : request.url;
    return new URL(raw, ORIGIN).href;
  }
  function mockResponse(entry) {
    const r = new Response(entry.body, { status: entry.status || 200 });
    if (entry.type) Object.defineProperty(r, 'type', { value: entry.type });
    if (entry.redirected) Object.defineProperty(r, 'redirected', { value: true });
    return r;
  }
  function openCache(name) {
    if (!state.caches.has(name)) state.caches.set(name, new Map());
    const store = state.caches.get(name);
    return Promise.resolve({
      match(request) {
        const entry = store.get(keyOf(request));
        return Promise.resolve(entry ? mockResponse(entry) : undefined);
      },
      put(request, response) {
        return response.clone().text().then((body) => {
          store.set(keyOf(request),
            { status: response.status, body, type: response.type, redirected: response.redirected });
        });
      },
      addAll(requests) {
        return Promise.all(requests.map((request) =>
          mockFetch(request).then((response) => {
            if (!response.ok) throw new Error('addAll failed: ' + keyOf(request));
            return this.put(request, response);
          })));
      },
      keys() {
        return Promise.resolve([...store.keys()].map((url) => ({ url })));
      },
      delete(request) {
        return Promise.resolve(store.delete(keyOf(request)));
      },
    });
  }
  const caches = {
    open: openCache,
    keys: () => Promise.resolve([...state.caches.keys()]),
    delete: (name) => Promise.resolve(state.caches.delete(name)),
  };
  function mockFetch(request) {
    const url = keyOf(request);
    state.fetchLog.push(url);
    if (!state.online) return Promise.reject(new Error('offline'));
    const r = new Response('net:' + url, { status: 200 });
    if (state.redirects.has(url)) {
      Object.defineProperty(r, 'redirected', { value: true });
      Object.defineProperty(r, 'url', { value: url + '?landed=1' });
    }
    if (state.fetchDelayMs) {
      return new Promise((resolve) =>
        setTimeout(() => resolve(r), state.fetchDelayMs));
    }
    return Promise.resolve(r);
  }
  class FakeRequest {
    constructor(url, opts) {
      this.url = new URL(url, ORIGIN).href;
      this.method = (opts && opts.method) || 'GET';
      this.mode = 'cors';
      this.destination = '';
    }
  }
  const self = {
    location: { origin: ORIGIN },
    addEventListener: (name, fn) => { listeners[name] = fn; },
    skipWaiting: () => { state.skipWaiting = true; return Promise.resolve(); },
    clients: { claim: () => { state.claimed = true; return Promise.resolve(); } },
  };
  const context = {
    self, caches, fetch: mockFetch, Request: FakeRequest, Response,
    Headers, URL, console, setTimeout, clearTimeout,
  };
  vm.runInNewContext(code, context);

  async function dispatch(type, request) {
    const event = {
      request,
      waits: [],
      response: null,
      waitUntil(p) { this.waits.push(Promise.resolve(p)); },
      respondWith(p) { this.response = Promise.resolve(p); },
    };
    listeners[type](event);
    const response = event.response ? await event.response : null;
    await Promise.all(event.waits);
    // let fire-and-forget waitUntil chains (trim) settle
    await new Promise((r) => setImmediate(r));
    await Promise.all(event.waits);
    return { event, response, intercepted: event.response !== null };
  }
  function req(url, opts) {
    return Object.assign(
      { url: new URL(url, ORIGIN).href, method: 'GET', mode: 'cors', destination: '' },
      opts || {});
  }
  return { state, dispatch, req, code, context };
}

test('build products carry the stage-2 wiring', async () => {
  const { code } = loadSW();
  assert.ok(!code.includes('__BUILD_ID__'), 'BUILD_ID substituted');
  assert.ok(!code.includes('__PRECACHE__'), 'precache substituted');
  // dec 12, 2026: / is ssr-rendered, no baked index.html to read.
  process.env.SSR_NO_LIVE = '1';
  const ssr = require(path.join(ROOT, 'api/player/_ssr'));
  const index = (await ssr.renderPage('/')).body;
  assert.ok(index.includes("navigator.serviceWorker.register('/sw.js', {updateViaCache:'none'})") || index.includes("updateViaCache:'none'"),
    'shell registers /sw.js');
  const remote = fs.readFileSync(path.join(ROOT, 'remote/index.html'), 'utf8');
  assert.ok(!remote.includes('serviceWorker'), '/remote/ does not register');
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'manifest.json'), 'utf8'));
  assert.strictEqual(manifest.id, '/');
  assert.strictEqual(manifest.scope, '/');
  assert.strictEqual(manifest.start_url, '/');
  const vercel = JSON.parse(fs.readFileSync(path.join(ROOT, 'vercel.json'), 'utf8'));
  const swHeaders = (vercel.headers || []).find((h) => h.source === '/sw.js');
  assert.ok(swHeaders, 'vercel.json has /sw.js headers');
  assert.ok(swHeaders.headers.some((h) =>
    h.key === 'Cache-Control' && h.value.includes('no-store')));
  const cron = fs.readFileSync(path.join(ROOT, 'tunes-add-rebuild.sh'), 'utf8');
  // dec 12 driver migration: the cron no longer hand-stages a copy
  // set; it deploys through the deployment driver, whose registry
  // manifest deploy_set carries sw.js + offline.html.
  assert.ok(cron.includes('driver/deploy.py') && cron.includes('player'),
    'cron deploys through the deployment driver');
});

test('precache urls all exist on disk', () => {
  const { code } = loadSW();
  const m = code.match(/var PRECACHE = (\[.*?\]);/);
  assert.ok(m, 'precache list found');
  for (const url of JSON.parse(m[1])) {
    assert.ok(fs.existsSync(path.join(ROOT, url.split('?')[0])), url + ' exists');
  }
});

test('install precaches shell, seeds / + data.json, skipWaiting', async () => {
  const { state, dispatch } = loadSW();
  await dispatch('install');
  assert.ok(state.skipWaiting);
  const shell = [...state.caches.keys()].find((n) => n.startsWith('laplaya-shell-v'));
  assert.ok(shell, 'versioned shell cache created');
  assert.ok(state.caches.get(shell).size >= 20, 'shell precached');
  assert.ok(state.caches.get('laplaya-pages-v3').has(ORIGIN + '/'), '/ seeded');
  assert.ok(state.caches.get('laplaya-pages-v3').has(ORIGIN + '/offline/'),
    '/offline/ seeded');
  assert.ok(state.caches.get('laplaya-pages-v3').has(ORIGIN + '/local/'),
    '/local/ seeded');
  assert.ok(state.caches.get('laplaya-data-v1').has(ORIGIN + '/data.json'),
    'data.json seeded');
  assert.ok(state.caches.get('laplaya-fonts-v1').size === 2, 'gohufont seeded');
});

test('activate deletes old shell, keeps stable + audio caches, claims', async () => {
  const { state, dispatch } = loadSW();
  await dispatch('install');
  state.caches.set('laplaya-shell-vOLD', new Map());
  state.caches.set('laplaya-audio-v1', new Map([[ORIGIN + '/x.mp3', { body: 'a' }]]));
  state.caches.set('someone-elses-cache', new Map());
  await dispatch('activate');
  assert.ok(state.claimed);
  assert.ok(!state.caches.has('laplaya-shell-vOLD'), 'old shell deleted');
  assert.ok(state.caches.has('laplaya-audio-v1'), 'stage-3 audio cache preserved');
  assert.ok(state.caches.has('laplaya-pages-v3'), 'pages preserved');
  assert.ok(state.caches.has('someone-elses-cache'), 'foreign cache untouched');
});

test('api, non-get, viz iframe are never intercepted', async () => {
  const { dispatch, req } = loadSW();
  await dispatch('install');
  const cases = [
    req('/api/player/events', { method: 'POST' }),
    req('/api/player/command?oztoken=x'),
    req('/api/player/now'),
    req('/settings/', { method: 'POST', mode: 'navigate' }),
    req('https://343.casuconsulto.click/embed/?embed=1', { destination: 'iframe' }),
    req('https://add.casuconsulto.click/api/library.json'),
    req('/sw.js'),
  ];
  for (const r of cases) {
    const { intercepted } = await dispatch('fetch', r);
    assert.ok(!intercepted, 'passthrough: ' + r.method + ' ' + r.url);
  }
});

test('navigation network-first, offline serves last visited copy', async () => {
  const { state, dispatch, req } = loadSW();
  await dispatch('install');
  let r = await dispatch('fetch', req('/files/', { mode: 'navigate' }));
  assert.strictEqual(await r.response.text(), 'net:' + ORIGIN + '/files/');
  state.online = false;
  r = await dispatch('fetch', req('/files/', { mode: 'navigate' }));
  assert.strictEqual(await r.response.text(), 'net:' + ORIGIN + '/files/',
    'cached copy offline');
});

test('unvisited route offline: navigate gets offline.html, spa fetch 504', async () => {
  const { state, dispatch, req } = loadSW();
  await dispatch('install');
  state.online = false;
  let r = await dispatch('fetch', req('/artist/never-visited/', { mode: 'navigate' }));
  assert.strictEqual(await r.response.text(), 'net:' + ORIGIN + '/offline.html');
  r = await dispatch('fetch', req('/artist/never-visited/'));
  assert.strictEqual(r.response.status, 504);
});

test('shell assets cache-first; data.json network-first (oz dec 18)', async () => {
  const { state, dispatch, req, context } = loadSW();
  await dispatch('install');
  state.fetchLog.length = 0;
  // shell urls are version-stamped (?v=<hash>, dec 22 2026): fresh
  // html must miss an old worker's shell cache. precache holds the
  // stamped url, so the stamped request is cache-first...
  const stamped = context.PRECACHE.find((u) => u.startsWith('/assets/index-player.js'));
  assert.ok(stamped && stamped.includes('?v='), 'precache url is version-stamped');
  let r = await dispatch('fetch', req(stamped, { destination: 'script' }));
  assert.ok(r.intercepted);
  assert.strictEqual(state.fetchLog.length, 0, 'shell asset from cache, no network');
  // data.json: network copy wins over the stale cache on the FIRST
  // load after an ingest (SWR left the registry one load behind),
  // and the cache is refreshed under the canonical key.
  state.caches.get('laplaya-data-v1').set(ORIGIN + '/data.json',
    { status: 200, body: 'stale-data' });
  r = await dispatch('fetch', req('/data.json'));
  assert.strictEqual(await r.response.text(), 'net:' + ORIGIN + '/data.json',
    'fresh copy from network, not the stale cache');
  assert.strictEqual(
    state.caches.get('laplaya-data-v1').get(ORIGIN + '/data.json').body,
    'net:' + ORIGIN + '/data.json', 'cache refreshed');
  // slow network: stale escape after DATA_TIMEOUT_MS, cache still
  // refreshes in the background for the next load.
  context.DATA_TIMEOUT_MS = 20;
  state.fetchDelayMs = 120;
  state.caches.get('laplaya-data-v1').set(ORIGIN + '/data.json',
    { status: 200, body: 'stale-data' });
  r = await dispatch('fetch', req('/data.json'));
  assert.strictEqual(await r.response.text(), 'stale-data',
    'slow network serves the cached copy');
  assert.strictEqual(
    state.caches.get('laplaya-data-v1').get(ORIGIN + '/data.json').body,
    'net:' + ORIGIN + '/data.json', 'background refresh still lands');
  // offline: cached copy answers instead of failing.
  state.fetchDelayMs = 0;
  state.online = false;
  r = await dispatch('fetch', req('/data.json'));
  assert.strictEqual(await r.response.text(), 'net:' + ORIGIN + '/data.json',
    'offline falls back to cache');
});

test('data.json?fresh=1 bypasses stale cache, re-seeds canonical key', async () => {
  const { state, dispatch, req } = loadSW();
  await dispatch('install');
  // html/data skew (dec 11, 2026): cached registry predates the page
  state.caches.get('laplaya-data-v1').set(ORIGIN + '/data.json',
    { status: 200, body: 'stale-data' });
  let r = await dispatch('fetch', req('/data.json?fresh=1'));
  assert.ok(r.intercepted);
  assert.strictEqual(await r.response.text(), 'net:' + ORIGIN + '/data.json',
    'fresh copy from network, not the stale cache');
  await new Promise((res) => setImmediate(res));
  assert.strictEqual(
    state.caches.get('laplaya-data-v1').get(ORIGIN + '/data.json').body,
    'net:' + ORIGIN + '/data.json', 'canonical key re-seeded');
  // offline: cached copy answers instead of failing
  state.online = false;
  r = await dispatch('fetch', req('/data.json?fresh=1'));
  assert.strictEqual(await r.response.text(), 'net:' + ORIGIN + '/data.json',
    'offline fresh falls back to cache');
});

test('cover art cache-first with cap; fonts cache-first', async () => {
  const { state, dispatch, req } = loadSW();
  await dispatch('install');
  const cover = 'https://audio.casuconsulto.click/covers/x.jpg';
  await dispatch('fetch', req(cover, { destination: 'image' }));
  state.fetchLog.length = 0;
  const r = await dispatch('fetch', req(cover, { destination: 'image' }));
  assert.ok(r.intercepted);
  assert.strictEqual(state.fetchLog.length, 0, 'second cover load from cache');
  // cap: seed past 300, one more put trims oldest
  const art = state.caches.get('laplaya-art-v1');
  for (let i = 0; i < 305; i++) {
    art.set('https://audio.casuconsulto.click/covers/' + i + '.jpg',
      { status: 200, body: 'x' });
  }
  await dispatch('fetch',
    req('https://audio.casuconsulto.click/covers/new.jpg', { destination: 'image' }));
  assert.ok(art.size <= 300, 'art cache trimmed to cap, got ' + art.size);
  // font runtime cache
  const font = '/assets/fonts/hack-regular.woff2';
  await dispatch('fetch', req(font, { destination: 'font' }));
  assert.ok(state.caches.get('laplaya-fonts-v1').has(ORIGIN + font));
});

test('theme selector stale-while-revalidate', async () => {
  const { state, dispatch, req } = loadSW();
  await dispatch('install');
  const sel = 'https://themes.casuconsulto.click/selector.js';
  let r = await dispatch('fetch', req(sel, { destination: 'script' }));
  assert.ok(r.intercepted);
  assert.strictEqual(await r.response.text(), 'net:' + sel);
  state.online = false;
  r = await dispatch('fetch', req(sel, { destination: 'script' }));
  assert.strictEqual(await r.response.text(), 'net:' + sel, 'cached selector offline');
});

// stage 3: downloaded audio serving. a saved track answers from
// laplaya-audio-v1 with 206 range slicing; an unsaved track is a
// network passthrough and is never stored by playing it.
function rangeReq(url, range) {
  return {
    url, method: 'GET', mode: 'cors', destination: 'audio',
    headers: { get: (n) => (n.toLowerCase() === 'range' ? range : null) },
  };
}

test('downloaded audio: full + range + suffix + 416 from cache, offline', async () => {
  const { state, dispatch } = loadSW();
  await dispatch('install');
  const url = 'https://audio.casuconsulto.click/saved.mp3';
  state.caches.set('laplaya-audio-v1',
    new Map([[url, { status: 200, body: '0123456789' }]]));
  state.online = false;
  state.fetchLog.length = 0;

  let r = await dispatch('fetch', rangeReq(url, null));
  assert.equal(r.response.status, 200);
  assert.equal(await r.response.text(), '0123456789');

  r = await dispatch('fetch', rangeReq(url, 'bytes=2-5'));
  assert.equal(r.response.status, 206);
  assert.equal(r.response.headers.get('content-range'), 'bytes 2-5/10');
  assert.equal(r.response.headers.get('content-length'), '4');
  assert.equal(r.response.headers.get('accept-ranges'), 'bytes');
  assert.equal(await r.response.text(), '2345');

  r = await dispatch('fetch', rangeReq(url, 'bytes=8-'));
  assert.equal(r.response.status, 206);
  assert.equal(await r.response.text(), '89');

  r = await dispatch('fetch', rangeReq(url, 'bytes=-3'));
  assert.equal(r.response.status, 206);
  assert.equal(r.response.headers.get('content-range'), 'bytes 7-9/10');
  assert.equal(await r.response.text(), '789');

  r = await dispatch('fetch', rangeReq(url, 'bytes=99-100'));
  assert.equal(r.response.status, 416);
  assert.equal(r.response.headers.get('content-range'), 'bytes */10');

  assert.equal(state.fetchLog.length, 0, 'no network for saved audio');
});

test('unsaved audio: network passthrough, never stored', async () => {
  const { state, dispatch } = loadSW();
  await dispatch('install');
  const url = 'https://audio.casuconsulto.click/not-saved.mp3';
  const r = await dispatch('fetch', rangeReq(url, 'bytes=0-'));
  assert.equal(await r.response.text(), 'net:' + url);
  const audioCache = state.caches.get('laplaya-audio-v1');
  assert.ok(!audioCache || !audioCache.has(url),
    'playing does not save');
});

test('downloaded cover wins over capped art cache', async () => {
  const { state, dispatch, req } = loadSW();
  await dispatch('install');
  const cover = 'https://audio.casuconsulto.click/covers/saved.jpg';
  state.caches.set('laplaya-audio-v1',
    new Map([[cover, { status: 200, body: 'saved-cover' }]]));
  state.online = false;
  const r = await dispatch('fetch', req(cover, { destination: 'image' }));
  assert.equal(await r.response.text(), 'saved-cover');
});

test('env override bypasses sw; navigation fetch is no-store (dec 13 dev pill)', async () => {
  const { state, dispatch, req } = loadSW();
  await dispatch('install');
  for (const u of ['/?env=preview', '/settings/?env=dev', '/?env=prod']) {
    const { intercepted } = await dispatch('fetch', req(u, { mode: 'navigate' }));
    assert.ok(!intercepted, 'env passthrough: ' + u);
  }
  // navigation online never serves pages-cache copy, even seeded stale
  state.caches.get('laplaya-pages-v3').set(ORIGIN + '/',
    { status: 200, body: 'stale-prod-shell' });
  const r = await dispatch('fetch', req('/', { mode: 'navigate' }));
  assert.strictEqual(await r.response.text(), 'net:' + ORIGIN + '/');
});
test('activate purges v1 pages cache', async () => {
  const { state, dispatch } = loadSW();
  await dispatch('install');
  state.caches.set('laplaya-pages-v1', new Map());
  state.caches.set('laplaya-pages-v2', new Map());
  await dispatch('activate');
  assert.ok(!state.caches.has('laplaya-pages-v1'));
  assert.ok(!state.caches.has('laplaya-pages-v2'), 'v2 may hold redirected poison');
  assert.ok(state.caches.has('laplaya-pages-v3'));
});

test('redirected navigation response is cleaned, never cached redirected', async () => {
  // safari: "Response served by service worker has redirections" —
  // a navigation fetch that followed any redirect (switch detour,
  // trailing slash, auth) must not be returned or cached as-is.
  const { state, dispatch, req } = loadSW();
  await dispatch('install');
  state.redirects.add(ORIGIN + '/files/');
  const r = await dispatch('fetch', req('/files/', { mode: 'navigate' }));
  assert.strictEqual(r.response.status, 200);
  assert.strictEqual(r.response.redirected, false, 'clean response to navigation');
  assert.strictEqual(await r.response.text(), 'net:' + ORIGIN + '/files/');
  const entry = state.caches.get('laplaya-pages-v3').get(ORIGIN + '/files/');
  assert.ok(entry, 'page cached for offline');
  assert.ok(!entry.redirected, 'cached copy not redirected');
  // offline replay of a poisoned entry is cleaned too
  state.caches.get('laplaya-pages-v3').set(ORIGIN + '/albums/',
    { status: 200, body: 'poisoned', redirected: true });
  state.online = false;
  const r2 = await dispatch('fetch', req('/albums/', { mode: 'navigate' }));
  assert.strictEqual(r2.response.redirected, false, 'cached replay cleaned');
  assert.strictEqual(await r2.response.text(), 'poisoned');
});

// automatic cache (dec 22, 2026): auto-cached audio serves with
// ranges offline, saved wins over cached, activate preserves both.
test('auto-cached audio: range from auto cache, saved wins', async () => {
  const { state, dispatch } = loadSW();
  await dispatch('install');
  const url = 'https://audio.casuconsulto.click/cached.mp3';
  state.caches.set('laplaya-audio-auto-v1',
    new Map([[url, { status: 200, body: '0123456789' }]]));
  state.online = false;
  state.fetchLog.length = 0;
  let r = await dispatch('fetch', rangeReq(url, 'bytes=2-5'));
  assert.equal(r.response.status, 206);
  assert.equal(await r.response.text(), '2345');
  assert.equal(state.fetchLog.length, 0, 'no network for cached audio');
  // promoted to saved: the saved copy answers
  state.caches.set('laplaya-audio-v1',
    new Map([[url, { status: 200, body: 'savedbytes' }]]));
  r = await dispatch('fetch', rangeReq(url, null));
  assert.equal(await r.response.text(), 'savedbytes');
});

test('activate preserves the auto cache', async () => {
  const { state, dispatch } = loadSW();
  await dispatch('install');
  state.caches.set('laplaya-audio-auto-v1', new Map());
  state.caches.set('laplaya-shell-vstale', new Map());
  await dispatch('activate');
  assert.ok(state.caches.has('laplaya-audio-auto-v1'),
    'auto cache preserved across shell updates');
  assert.ok(!state.caches.has('laplaya-shell-vstale'));
});

test('stale shell: version-stamped asset misses old unversioned cache (oz dec 22)', async () => {
  const { state, dispatch, req, context } = loadSW();
  await dispatch('install');
  // simulate the previous build's shell cache entry under the
  // unversioned url, then ask for the new stamped url: it must go
  // to network, never serve the stale copy.
  const shell = [...state.caches.keys()].find((n) => n.startsWith('laplaya-shell-'));
  state.caches.get(shell).set(ORIGIN + '/assets/index-player.js',
    { status: 200, body: 'stale-js' });
  const stamped = context.PRECACHE.find((u) => u.startsWith('/assets/index-player.js'));
  state.caches.get(shell).delete(ORIGIN + stamped);
  state.fetchLog.length = 0;
  const r = await dispatch('fetch', req(stamped, { destination: 'script' }));
  assert.strictEqual(await r.response.text(), 'net:' + ORIGIN + stamped,
    'stamped url fetched fresh, stale unversioned copy not served');
});
