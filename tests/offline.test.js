// offline manager pure helpers (stage 3, dec 11, 2026):
// accept-by-extension (ios files app empty type), filename
// metadata, minimal id3v2, reconcile vs cache keys, cap math.
// run: node --test tests/offline.test.js
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const pure = require(path.join(__dirname, '..', 'assets/offline.js'));

test('acceptFile: extension wins when type empty (ios files app)', () => {
  assert.ok(pure.acceptFile('song.mp3', ''));
  assert.ok(pure.acceptFile('song.FLAC', ''));
  assert.ok(pure.acceptFile('voice memo.m4a', ''));
  assert.ok(pure.acceptFile('noext', 'audio/mpeg'));
  assert.ok(!pure.acceptFile('photo.jpg', 'image/jpeg'));
  assert.ok(!pure.acceptFile('notes.txt', ''));
  assert.ok(!pure.acceptFile('', ''));
});

test('parseFilename: artist - title split, else basename', () => {
  assert.deepEqual(pure.parseFilename('oz - demo take 2.mp3'),
    { artist: 'oz', title: 'demo take 2' });
  assert.deepEqual(pure.parseFilename('untitled.wav'),
    { artist: '', title: 'untitled' });
  assert.deepEqual(pure.parseFilename('a - b - c.flac'),
    { artist: 'a', title: 'b - c' });
});

function id3v23(frames) {
  // frames: {id: text} utf-8 encoded
  const parts = [];
  for (const [id, text] of Object.entries(frames)) {
    const body = Buffer.concat([Buffer.from([3]), Buffer.from(text, 'utf8')]);
    const head = Buffer.alloc(10);
    head.write(id, 0, 'ascii');
    head.writeUInt32BE(body.length, 4);
    parts.push(head, body);
  }
  const payload = Buffer.concat(parts);
  const head = Buffer.alloc(10);
  head.write('ID3', 0, 'ascii');
  head[3] = 3;
  head[6] = (payload.length >> 21) & 0x7f;
  head[7] = (payload.length >> 14) & 0x7f;
  head[8] = (payload.length >> 7) & 0x7f;
  head[9] = payload.length & 0x7f;
  return Buffer.concat([head, payload]);
}

test('parseId3: v2.3 utf-8 title/artist/album', () => {
  const buf = id3v23({ TIT2: 'démo', TPE1: 'oz', TALB: 'takes' });
  assert.deepEqual(pure.parseId3(buf),
    { title: 'démo', artist: 'oz', album: 'takes' });
});

test('parseId3: no tag / garbage -> {}', () => {
  assert.deepEqual(pure.parseId3(Buffer.from('not a tag at all')), {});
  assert.deepEqual(pure.parseId3(new ArrayBuffer(0)), {});
});

test('reconcile: present only when cache key exists', () => {
  const records = [
    { id: 'a', audio_url: 'https://audio/x.mp3' },
    { id: 'b', audio_url: 'https://audio/y.mp3' },
  ];
  const out = pure.reconcile(records, ['https://audio/x.mp3']);
  assert.equal(out[0].present, true);
  assert.equal(out[1].present, false);
  assert.equal(records[0].present, undefined, 'input not mutated');
});

test('capAllows + formatBytes', () => {
  assert.ok(pure.capAllows(100, 50, 150));
  assert.ok(!pure.capAllows(100, 51, 150));
  assert.equal(pure.formatBytes(512), '512 b');
  assert.equal(pure.formatBytes(1536), '1.5 kb');
  assert.equal(pure.formatBytes(5.4 * 1024 * 1024), '5.4 mb');
  assert.equal(pure.formatBytes(2 * 1024 * 1024 * 1024), '2 gb');
  assert.equal(pure.DEFAULT_CAP, 2 * 1024 * 1024 * 1024);
});

test('statics: local files never upload; no autocomplete=off', () => {
  const src = fs.readFileSync(
    path.join(__dirname, '..', 'assets/offline.js'), 'utf8');
  assert.ok(!src.includes('autocomplete'));
  // the only fetches are download reads (audio + cover)
  const fetches = src.match(/fetch\(/g) || [];
  assert.ok(fetches.length <= 3, 'fetch sites: ' + fetches.length);
  assert.ok(!/method:\s*'POST'/.test(src), 'no posts from offline.js');
});

// automatic cache (dec 22, 2026; spec player-audio-cache.md §1/§3)
test('shouldAutoCache: half the track and the play threshold', () => {
  assert.ok(pure.shouldAutoCache(100, 198000)); // median track, past half
  assert.ok(!pure.shouldAutoCache(90, 198000)); // under half
  assert.ok(!pure.shouldAutoCache(29, 40000)); // past half, under 30s
  assert.ok(pure.shouldAutoCache(30, 40000));
  assert.ok(pure.shouldAutoCache(20, 20000)); // short track, heard whole
  assert.ok(!pure.shouldAutoCache(9, 20000)); // under half of short
  assert.ok(!pure.shouldAutoCache(59, 0)); // unknown duration
  assert.ok(pure.shouldAutoCache(60, 0));
  assert.ok(!pure.shouldAutoCache(0, 198000));
});

test('connectionAllowsAuto: data-saver and 2g pause, ios allows', () => {
  assert.ok(pure.connectionAllowsAuto(null));
  assert.ok(pure.connectionAllowsAuto(undefined));
  assert.ok(pure.connectionAllowsAuto({ effectiveType: '4g' }));
  assert.ok(pure.connectionAllowsAuto({ effectiveType: '3g' }));
  assert.ok(!pure.connectionAllowsAuto({ saveData: true }));
  assert.ok(!pure.connectionAllowsAuto({ effectiveType: '2g' }));
  assert.ok(!pure.connectionAllowsAuto({ effectiveType: 'slow-2g' }));
});

test('planEviction: lru by last played, saved pool untouched', () => {
  const recs = [
    { id: 'old', bytes: 100, last_played_at: '2026-12-01T00:00:00Z' },
    { id: 'mid', bytes: 100, last_played_at: '2026-12-10T00:00:00Z' },
    { id: 'new', bytes: 100, last_played_at: '2026-12-20T00:00:00Z' },
  ];
  assert.deepEqual(pure.planEviction(recs, 50, 400), []);
  assert.deepEqual(pure.planEviction(recs, 150, 400), ['old']);
  assert.deepEqual(pure.planEviction(recs, 250, 400), ['old', 'mid']);
  assert.deepEqual(pure.planEviction(recs, 0, 150), ['old', 'mid']);
  // incoming alone over cap / cap off: cache nothing, evict nothing
  assert.equal(pure.planEviction(recs, 401, 400), null);
  assert.equal(pure.planEviction(recs, 10, 0), null);
  // protected id (the track being cached) is never a candidate
  assert.deepEqual(pure.planEviction(recs, 150, 250, 'old'), ['mid']);
  // cached_at breaks the tie when never replayed
  const ties = [
    { id: 'a', bytes: 100, cached_at: '2026-12-02T00:00:00Z' },
    { id: 'b', bytes: 100, cached_at: '2026-12-01T00:00:00Z' },
  ];
  assert.deepEqual(pure.planEviction(ties, 100, 200), ['b']);
  assert.equal(pure.DEFAULT_AUTO_CAP, 500 * 1024 * 1024);
  assert.equal(pure.AUTO_MAX_TRACK, 25 * 1024 * 1024);
});
