// library pubsub client checks (oz dec 20 2026: no polling
// library.json). _ssr syncs a snapshot once, caches, applies
// versioned sse deltas; epoch/gap deltas refuse and force resync.
// node --test tests/library-pubsub.test.js
'use strict';
process.env.SSR_NO_LIVE = '1'; // no real subscription in tests
const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const ssr = require(path.join(ROOT, 'api/player/_ssr'));
const { applyDelta, addedMapFromEntries, _syncState, _setSyncState } =
  ssr._internals;

function entry(id, title) {
  return { id, title: title || id, artist: 'A', album: '',
    duration: 60, audio_url: 'https://audio.example/x.mp3',
    cover_url: null, added_at: '2026-12-20T00:00:00Z',
    origin_url: 'https://example.com/', source: 'youtube' };
}

function seedState() {
  _setSyncState({
    epoch: 'epoch1', version: 0, expiresAt: Date.now() + 86400000,
    addedById: addedMapFromEntries([entry('yt:one')]),
  });
}

test('snapshot entries map filters unknown sources, dedupes', () => {
  const map = addedMapFromEntries([
    entry('yt:one'), entry('yt:one', 'dupe'),
    { ...entry('zz:two'), source: 'bogus' },
  ]);
  assert.deepStrictEqual([...map.keys()], ['yt:one']);
  assert.strictEqual(map.get('yt:one').added, true);
});

test('delta upsert/delete applies and rebuilds library', async () => {
  seedState();
  const ok = applyDelta({ epoch: 'epoch1', version: 1, changes: [
    { op: 'upsert', id: 'yt:two', entry: entry('yt:two', 'Two') },
    { op: 'delete', id: 'yt:one' },
  ] });
  assert.strictEqual(ok, true);
  assert.strictEqual(_syncState().version, 1);
  const lib = await ssr.getLibrary();
  assert.ok(lib.byId.has('yt:two'));
  assert.ok(!lib.byId.has('yt:one'));
});

test('epoch mismatch and version gap refuse (resync)', () => {
  seedState();
  assert.strictEqual(applyDelta(
    { epoch: 'other', version: 1, changes: [] }), false);
  assert.strictEqual(applyDelta(
    { epoch: 'epoch1', version: 3, changes: [] }), false);
  assert.strictEqual(applyDelta(
    { epoch: 'epoch1', version: 0, changes: [] }), false);
  assert.strictEqual(_syncState().version, 0);
});

test('upsert with unknown source drops the entry', () => {
  seedState();
  const ok = applyDelta({ epoch: 'epoch1', version: 1, changes: [
    { op: 'upsert', id: 'yt:one',
      entry: { ...entry('yt:one'), source: 'bogus' } },
  ] });
  assert.strictEqual(ok, true);
  assert.ok(!_syncState().addedById.has('yt:one'));
});
