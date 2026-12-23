// sort options (oz dec 17, 2026): title/artist/album/duration/
// date asc/desc for library + playlist views and the queue;
// queue sort preserves current track identity via index remap.
// pure logic in assets/track-sort.js; wiring asserted against
// index-player.js/build.py source. run:
//   node --test tests/track-sort.test.js
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const TrackSort = require(
  path.join(__dirname, '..', 'assets/track-sort.js'));

const tracks = {
  a: { title: 'banana', artist: 'zoe', album: 'mid',
    durationMs: 300000, createdAt: '2026-01-02T00:00:00Z', playCount: 5 },
  b: { title: 'Apple', artist: 'amy', album: '',
    durationMs: 60000, createdAt: '2026-03-01T00:00:00Z', playCount: 12 },
  c: { title: 'cherry', artist: 'amy', album: 'aaa',
    durationMs: 0, createdAt: '' },
  d: { title: 'date', artist: 'zoe', album: 'zzz',
    durationMs: 120000, year: '2024', playCount: 0 },
};
const ids = ['a', 'b', 'c', 'd'];

test('sortIds: every field, asc + desc, missing last', () => {
  assert.deepStrictEqual(TrackSort.sortIds(ids, tracks, 'title', 'asc'),
    ['b', 'a', 'c', 'd']);
  assert.deepStrictEqual(TrackSort.sortIds(ids, tracks, 'title', 'desc'),
    ['d', 'c', 'a', 'b']);
  assert.deepStrictEqual(TrackSort.sortIds(ids, tracks, 'artist', 'asc'),
    ['b', 'c', 'a', 'd']); // tiebreak title asc
  assert.deepStrictEqual(TrackSort.sortIds(ids, tracks, 'album', 'asc'),
    ['c', 'a', 'd', 'b']); // empty album last
  assert.deepStrictEqual(TrackSort.sortIds(ids, tracks, 'album', 'desc'),
    ['d', 'a', 'c', 'b']); // still last desc
  assert.deepStrictEqual(
    TrackSort.sortIds(ids, tracks, 'duration', 'asc'),
    ['b', 'd', 'a', 'c']); // unknown duration last
  assert.deepStrictEqual(
    TrackSort.sortIds(ids, tracks, 'duration', 'desc'),
    ['a', 'd', 'b', 'c']);
  assert.deepStrictEqual(TrackSort.sortIds(ids, tracks, 'added', 'asc'),
    ['d', 'a', 'b', 'c']); // year fallback, missing last
  assert.deepStrictEqual(TrackSort.sortIds(ids, tracks, 'added', 'desc'),
    ['b', 'a', 'd', 'c']);
  // playcount: known zero sorts as zero, missing last both ways
  assert.deepStrictEqual(
    TrackSort.sortIds(ids, tracks, 'playcount', 'asc'),
    ['d', 'a', 'b', 'c']);
  assert.deepStrictEqual(
    TrackSort.sortIds(ids, tracks, 'playcount', 'desc'),
    ['b', 'a', 'd', 'c']);
  assert.deepStrictEqual(TrackSort.sortIds(ids, tracks, 'none', 'desc'),
    ids);
  assert.deepStrictEqual(TrackSort.normalize({ field: 'nope' }),
    { field: 'none', dir: 'asc' });
  // aliases from the first web cut
  assert.deepStrictEqual(TrackSort.normalize({ field: 'date' }),
    { field: 'added', dir: 'asc' });
  assert.deepStrictEqual(TrackSort.normalize({ field: 'default' }),
    { field: 'none', dir: 'asc' });
  assert.deepStrictEqual(TrackSort.FIELDS,
    ['none', 'title', 'artist', 'album', 'duration', 'added',
     'playcount']);
  // partial / invalid dates: missing, never crash, never epoch-first
  assert.strictEqual(TrackSort.valueOf({ createdAt: '2024-13' }, 'added'),
    null);
  assert.strictEqual(TrackSort.valueOf({ createdAt: 'garbage' }, 'added'),
    null);
  assert.strictEqual(TrackSort.valueOf({ createdAt: '' }, 'added'), null);
  assert.ok(TrackSort.valueOf({ createdAt: '2024-06' }, 'added') >
    TrackSort.valueOf({ createdAt: '2024' }, 'added'));
  assert.strictEqual(TrackSort.valueOf({}, 'playcount'), null);
  assert.strictEqual(TrackSort.valueOf({ playCount: 0 }, 'playcount'), 0);
});

test('sortQueue: current identity + index remap, duplicates', () => {
  const out = TrackSort.sortQueue(ids, 2, tracks, 'title', 'asc');
  assert.deepStrictEqual(out.queue, ['b', 'a', 'c', 'd']);
  assert.strictEqual(out.queuePos, 2);
  assert.strictEqual(out.queue[out.queuePos], 'c');
  const dup = TrackSort.sortQueue(['a', 'b', 'a'], 2, tracks,
    'title', 'asc');
  assert.deepStrictEqual(dup.queue, ['b', 'a', 'a']);
  assert.strictEqual(dup.queuePos, 2,
    'second a occurrence stays current');
  const none = TrackSort.sortQueue(ids, -1, tracks, 'title', 'asc');
  assert.strictEqual(none.queuePos, -1);
});

test('sort wiring: bars, persistence, queue sync, date plumbing', () => {
  const src = fs.readFileSync(
    path.join(__dirname, '..', 'assets/index-player.js'), 'utf8');
  assert.match(src, /loadSortPref\('player:sort'\)/);
  assert.match(src, /loadSortPref\('player:queueSort'\)/);
  assert.match(src, /makeSortBar\('library', sortPref/);
  assert.match(src, /makeSortBar\('queue', queueSortPref/);
  assert.match(src, /TrackSort\.sortQueue\(queue, queuePos, tracks/);
  // queue sort in stream mode syncs queue_tracks+queue_index
  assert.match(src, /function sortQueueNow\(\)[\s\S]*?radioSendIntent\('queue-sync'/);
  assert.match(src, /data-created/);
  const build = fs.readFileSync(
    path.join(__dirname, '..', 'build.py'), 'utf8');
  assert.ok(build.indexOf('/assets/track-sort.js') <
    build.indexOf('/assets/index-player.js'));
  assert.match(build, /f"\/assets\/track-sort\.js\?v=\{ASSET_V\}",/); // sw precache, version-stamped
  assert.match(build, /data-created=/);
  const ssr = fs.readFileSync(
    path.join(__dirname, '..', 'api/player/_ssr.js'), 'utf8');
  assert.match(ssr, /data-created=/);
});

test('queue multi-select + Delete wiring (oz dec 17)', () => {
  const src = fs.readFileSync(
    path.join(__dirname, '..', 'assets/index-player.js'), 'utf8');
  assert.match(src, /ev\.ctrlKey \|\| ev\.metaKey \|\| ev\.shiftKey/);
  assert.match(src, /queueSelectAnchor/);
  assert.match(src, /ev\.key === 'Delete' \|\| ev\.key === 'Backspace'/);
  assert.match(src, /function deleteSelectedQueueTracks\(\)/);
  // deck parity (bbfba17): current PLAYING track protected,
  // paused current removable landing on the slid-in track
  assert.match(src, /keptCurrentPlaying/);
  assert.match(src, /kept current playing track -- /);
  assert.match(src, /pause it to remove it/);
  assert.match(src, /index lands on the slid-in/);
  // context menu: remove N selected, right-click selection rules
  assert.match(src, /'remove ' \+ n \+ ' selected'/);
  assert.match(src, /qsList\.addEventListener\('contextmenu'/);
  assert.match(src, /right-click inside a multi-selection keeps it/);
  // stream mode syncs explicit queue after delete
  assert.match(src,
    /function deleteSelectedQueueTracks\(\)[\s\S]*?radioSendIntent\('queue-sync',\s*\{ silent: true, explicitQueue: true \}\)/);
  const build = fs.readFileSync(
    path.join(__dirname, '..', 'build.py'), 'utf8');
  assert.match(build, /ul\.queue li\.selected/);
});

test('playcount data: stats counts=1 rollup', () => {
  const stats = require(
    path.join(__dirname, '..', 'api/player/_stats.js'));
  const { rollup } = stats._internals;
  const r = rollup([
    { track_id: 'a', title: 'A', artist: 'oz', type: 'play',
      listened_seconds: 40, ts: '2026-01-01T00:00:00Z' },
    { track_id: 'a', title: 'A', artist: 'oz', type: 'play',
      listened_seconds: 40, ts: '2026-01-02T00:00:00Z' },
    { track_id: 'b', title: 'B', artist: 'oz', type: 'listen',
      listened_seconds: 10, ts: '2026-01-02T00:00:00Z' },
  ]);
  assert.deepStrictEqual(r.play_counts, { a: 2 });
  const src = fs.readFileSync(
    path.join(__dirname, '..', 'assets/index-player.js'), 'utf8');
  assert.match(src, /stats\?year=all&counts=1/);
  assert.match(src, /\['playcount', 'playcount'\]/);
  assert.match(src, /\['added', 'added'\]/);
  assert.match(src, /\['none', 'none'\]/);
});

test('playlist sort: name/count/created, missing created last', () => {
  const lists = [
    { id: 'sys', name: 'suno', track_count: 578 },
    { id: 'b', name: 'beta', track_count: 5,
      created_at: '2026-12-02T00:00:00Z' },
    { id: 'a', name: 'Alpha', track_count: 50,
      created_at: '2026-12-01T00:00:00Z' },
  ];
  const ids = (field, dir) =>
    TrackSort.sortPlaylists(lists, field, dir).map((p) => p.id);
  assert.deepStrictEqual(ids('none', 'asc'), ['sys', 'b', 'a']);
  assert.deepStrictEqual(ids('name', 'asc'), ['a', 'b', 'sys']);
  assert.deepStrictEqual(ids('name', 'desc'), ['sys', 'b', 'a']);
  assert.deepStrictEqual(ids('count', 'asc'), ['b', 'a', 'sys']);
  assert.deepStrictEqual(ids('count', 'desc'), ['sys', 'a', 'b']);
  // system playlist has no created_at: last in both directions
  assert.deepStrictEqual(ids('created', 'asc'), ['a', 'b', 'sys']);
  assert.deepStrictEqual(ids('created', 'desc'), ['b', 'a', 'sys']);
  // track fields are not playlist fields
  assert.deepStrictEqual(
    TrackSort.normalizePlaylist({ field: 'artist', dir: 'desc' }),
    { field: 'none', dir: 'desc' });
  // wiring: playlists surface offers only playlist fields
  const src = fs.readFileSync(
    path.join(__dirname, '..', 'assets/index-player.js'), 'utf8');
  assert.match(src, /\['count', 'track count'\]/);
  assert.match(src, /\['created', 'created'\]/);
  assert.match(src, /player:playlistSort/);
  // expander label carries no duplicated count (oz 2026-12-22)
  assert.match(src, /sum\.textContent = 'tracks';/);
  assert.doesNotMatch(src, /'tracks \(' \+ p\.track_count/);
  // instant first paint (oz 2026-12-22): cached list paints before
  // the api revalidates, and renderPlaylists never waits on the
  // full registry to show names/counts.
  assert.match(src, /player:playlists-cache-v1/);
  assert.match(src, /if \(cached && cached\.length\) paintPlaylists\(cached\);/);
  assert.doesNotMatch(src,
    /ensureFullRegistry\(\)\.then\(function \(\) \{\s*api\('\/api\/player\/playlists'\)/);
});
