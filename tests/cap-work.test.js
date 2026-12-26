// wave 3 cap work (player cap 35): corpus dedupe, streamed
// data.json, precomputed search haystack, raw/added dedupe.
// node --test tests/cap-work.test.js
'use strict';
process.env.SSR_NO_LIVE = '1';
const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const ssr = require(path.join(ROOT, 'api/player/_ssr'));
const corpus = require(path.join(ROOT, 'api/player/_corpus'));
const { transformAdded, entryFromTrack, addedMapFromEntries } =
  ssr._internals;

test('data.json chunks are byte-identical to whole stringify', async () => {
  const lib = await ssr.getLibrary();
  const joined = [...ssr.dataJsonChunks(lib.tracks)].join('');
  assert.strictEqual(joined,
    JSON.stringify(lib.tracks, null, 1) + '\n');
  assert.strictEqual([...ssr.dataJsonChunks([])].join(''), '[]\n');
  const one = [{ id: 'x:1', title: 'a\nb', nested: { k: [1, 2] } }];
  assert.strictEqual([...ssr.dataJsonChunks(one)].join(''),
    JSON.stringify(one, null, 1) + '\n');
});

test('writeDataJson streams per-track chunks, ends once', async () => {
  const lib = await ssr.getLibrary();
  const chunks = [];
  let ended = 0;
  const res = { write: (c) => { chunks.push(c); return true; },
    end: () => { ended += 1; } };
  await ssr.writeDataJson(res, lib);
  assert.strictEqual(ended, 1);
  assert.ok(chunks.length > lib.tracks.length,
    'chunked, not one whole-body write');
  assert.ok(Math.max(...chunks.map((c) => c.length)) < 200000,
    'no chunk is the whole body');
  assert.strictEqual(chunks.join(''),
    JSON.stringify(lib.tracks, null, 1) + '\n');
});

test('search haystack matches per-query lowercasing exactly', async () => {
  const lib = await ssr.getLibrary();
  assert.strictEqual(lib.haystacks.length, lib.tracks.length);
  for (const q of ['love', 'MVSK', 'ożmøs', 'no-such-thing-zzz', '']) {
    const want = lib.tracks.filter((t) =>
      `${t.title || ''} ${t.artist || ''} ${t.album || ''}`
        .toLowerCase().includes(q.toLowerCase().trim()));
    const got = ssr.searchLibrary(lib, q, 100000);
    assert.strictEqual(got.total, want.length, q);
    assert.deepStrictEqual(got.tracks.map((t) => t.id),
      want.map((t) => t.id), q);
  }
  const capped = ssr.searchLibrary(lib, '', 5);
  assert.strictEqual(capped.tracks.length, 5);
  assert.strictEqual(capped.total, lib.tracks.length);
  // haystack is not a track field: data.json shape unchanged
  assert.ok(!('haystack' in lib.tracks[0]));
});

test('corpus held once: meta entries are the track rows', () => {
  const tracks = corpus.tracks();
  const meta = corpus.meta();
  assert.strictEqual(Object.keys(meta).length, tracks.length);
  for (const t of tracks) assert.strictEqual(meta[t.id], t);
  const proxy = require(path.join(ROOT, 'api/player/_meta'));
  assert.strictEqual(proxy[tracks[0].id], tracks[0]);
  assert.strictEqual(Object.entries(proxy).length, tracks.length);
});

test('added entry round-trip: no raw copy needed for disk cache', () => {
  const entry = {
    id: 'sc:424242', title: 'round trip', artist: 'someone',
    album: 'alb', duration: 61.5, audio_url: 'https://e.com/a.mp3',
    cover_url: 'https://e.com/c.jpg',
    added_at: '2026-12-12T20:00:00Z',
    origin_url: 'https://soundcloud.com/someone/round-trip',
    source: 'soundcloud', lyrics: 'words', synced_lyrics: '',
    source_playlist: { id: 'p1', title: 'pl' },
  };
  const t = transformAdded(entry);
  const back = transformAdded(entryFromTrack(t));
  assert.deepStrictEqual(back, t);
  const map = addedMapFromEntries([entryFromTrack(t)]);
  assert.deepStrictEqual(map.get(t.id), t);
});

test('store sweeps expired on init and before save', async () => {
  // wave 3b flip audit: canonical store 9.5mb, 9.3mb expired;
  // parsing it under the tenant heap cap OOM-aborted the host.
  const fs = require('node:fs');
  const os = require('node:os');
  const store = require(path.join(ROOT, 'api/player/_store'));
  const file = path.join(fs.mkdtempSync(
    path.join(os.tmpdir(), 'player-store-')), 'store.json');
  const now = Date.now();
  fs.writeFileSync(file, JSON.stringify({
    live: { v: '1', exp: now + 60000 },
    dead: { v: 'x'.repeat(1000), exp: now - 1000 },
    forever: { v: '2', exp: null },
  }));
  store.init(file);
  assert.deepStrictEqual(Object.keys(store._data()).sort(),
    ['forever', 'live']);
  store.flush();
  const onDisk = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepStrictEqual(Object.keys(onDisk).sort(),
    ['forever', 'live']);
});
