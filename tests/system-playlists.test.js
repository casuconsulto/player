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
