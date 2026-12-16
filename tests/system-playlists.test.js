// system playlists (oz dec 13, 2026): pregenerated groupings.
const { test } = require('node:test');
const assert = require('node:assert');
const { systemPlaylists, findSystemPlaylist } =
  require('../api/player/_system-playlists');

test('system playlists cover web groupings', () => {
  const byId = Object.fromEntries(
    systemPlaylists().map((p) => [p.id, p.tracks.length]));
  assert.ok(byId['sys:all'] > 2000, 'all tracks');
  assert.ok(byId['sys:suno'] > 500, 'suno');
  assert.ok(byId['sys:suno-legacy'] > 0, 'suno legacy v45');
  assert.ok(byId['sys:suno-published'] > 0, 'suno published');
  assert.equal(byId['sys:suno'],
    byId['sys:suno-legacy'] + byId['sys:suno-published']);
  assert.ok(byId['sys:yung-innanet'] > 100, 'yung innanet');
  assert.ok(byId['sys:stems'] >= 1, 'stems');
  assert.ok(byId['sys:sc:morbid'] > 100, 'soundcloud slug morbid');
  assert.ok(byId['sys:sc:0xdade'] > 0, 'soundcloud slug 0xdade');
  assert.ok(byId['sys:artist:vap0r'] > 0, 'downloaded artist');
});

test('findSystemPlaylist resolves sys ids only', () => {
  assert.equal(findSystemPlaylist('sys:suno-legacy').name, 'suno legacy');
  assert.equal(findSystemPlaylist('sys:nope'), null);
  assert.equal(findSystemPlaylist('pl_abc'), null);
});

test('live tracks override baked snapshot (post-build ingests count)', () => {
  // regression dec 13, 2026: sys:stems said 1 while live library had
  // 6 stems, because lists were generated from baked _meta only.
  const live = [
    ...Array.from({ length: 6 }, (_, i) => ({
      id: `stems:s${i}`, source: 'stems',
      artist: 'yung innanet instrumental stems',
    })),
    { id: 'sc:new', source: 'soundcloud', artist: 'newslug' },
    { id: 'sc:new', source: 'soundcloud', artist: 'newslug' },
    { id: 'suno:old', source: 'suno', artist: 'ozmos',
      suno_group: 'v45-originals' },
  ];
  const byId = Object.fromEntries(
    systemPlaylists(live).map((p) => [p.id, p.tracks]));
  assert.equal(byId['sys:stems'].length, 6);
  assert.deepEqual(byId['sys:sc:newslug'], ['sc:new']);
  assert.deepEqual(byId['sys:suno-legacy'], ['suno:old']);
  assert.equal(byId['sys:all'].length, 8, 'duplicates counted once');
  assert.equal(findSystemPlaylist('sys:stems', live).tracks.length, 6);
});
