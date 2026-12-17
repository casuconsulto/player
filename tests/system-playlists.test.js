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
  // sc-others == sc:newslug here (only other-folks account):
  // the individual account lists (oz dec 17: dedupe never kills
  // hgc/morbid), aggregate id resolves as alias.
  assert.deepEqual(byId['sys:sc:newslug'], ['sc:new']);
  assert.equal(byId['sys:sc-others'], undefined);
  assert.deepEqual(
    findSystemPlaylist('sys:sc-others', live).tracks, ['sc:new']);
  // suno == suno-legacy == artist:ozmos here (one track): listed
  // once as sys:suno, the rest resolve as aliases.
  assert.deepEqual(byId['sys:suno'], ['suno:old']);
  assert.equal(byId['sys:suno-legacy'], undefined);
  assert.deepEqual(
    findSystemPlaylist('sys:suno-legacy', live).tracks, ['suno:old']);
  assert.equal(byId['sys:all'].length, 8, 'duplicates counted once');
  assert.equal(findSystemPlaylist('sys:stems', live).tracks.length, 6);
});

test('identical track sets list once, suppressed id still resolves', () => {
  // regression dec 16, 2026: "eraser_pp4l" and "soundcloud ·
  // eraser_pp4l" both listed -- byArtist takes every source and a
  // soundcloud artist is its account slug, so the sets matched.
  const lists = systemPlaylists();
  const seen = new Set();
  for (const p of lists) {
    const key = [...p.tracks].sort().join('\0');
    assert.ok(!seen.has(key), `duplicate track set listed: ${p.id}`);
    seen.add(key);
  }
  const ids = lists.map((p) => p.id);
  assert.ok(ids.includes('sys:sc:eraser_pp4l'));
  assert.ok(!ids.includes('sys:artist:eraser_pp4l'));
  const alias = findSystemPlaylist('sys:artist:eraser_pp4l');
  const kept = findSystemPlaylist('sys:sc:eraser_pp4l');
  assert.deepEqual([...alias.tracks].sort(), [...kept.tracks].sort());
  assert.ok(alias.tracks.length > 0, 'no tracks lost in the merge');

  // sets diverge -> both list again (artist gains a youtube track).
  const mixed = [
    { id: 'sc:1', source: 'soundcloud', artist: 'eraser_pp4l' },
    { id: 'yt:1', source: 'youtube', artist: 'eraser_pp4l' },
    { id: 'yt:2', source: 'youtube', artist: 'someone else' },
    { id: 'sc:2', source: 'soundcloud', artist: 'morbid' },
  ];
  const mixedIds = systemPlaylists(mixed).map((p) => p.id);
  assert.ok(mixedIds.includes('sys:sc:eraser_pp4l'));
  assert.ok(mixedIds.includes('sys:artist:eraser_pp4l'));
});

test('soundcloud aggregates: mine vs other folks, accounts kept', () => {
  // oz dec 16, 2026: individual account playlists stay; add two
  // aggregates. mine = his 29 accounts (nov 27 sweep 27 +
  // err0r500 + its-yung-toast), others = pond-added folks.
  const lists = systemPlaylists();
  const byId = Object.fromEntries(lists.map((p) => [p.id, p]));
  const mine = byId['sys:sc-mine'].tracks;
  const others = byId['sys:sc-others'].tracks;
  assert.equal(mine.length + others.length, 907, 'all soundcloud');
  assert.equal(mine.filter((id) => others.includes(id)).length, 0);
  assert.ok(mine.length > 600 && others.length > 200);
  // eraser_pp4l is other folks; oztex is his.
  for (const id of byId['sys:sc:eraser_pp4l'].tracks) {
    assert.ok(others.includes(id));
  }
  for (const id of byId['sys:sc:oztex'].tracks) {
    assert.ok(mine.includes(id));
  }
  // individual accounts still listed.
  assert.ok(byId['sys:sc:morbid'] && byId['sys:sc:oztex']);
});

test('individual soundcloud playlists plain-named, not buried', () => {
  // oz dec 17, 2026: "your thing killed off a lot of playlists.
  // like i don't have a hgc playlist anymore. or a morbid one."
  // they listed as "soundcloud · 888hgc" sorted under s. plain
  // account name, one listing per exact duplicate pair.
  // rename (oz dec 17): display artist is hgc, playlist named
  // exactly 'hgc', id sys:sc:hgc — even when raw tracks (baked
  // _meta / live pond) still say 888hgc. legacy ids alias.
  const lists = systemPlaylists();
  const byName = Object.fromEntries(lists.map((p) => [p.name, p]));
  assert.ok(byName['hgc'], 'hgc playlist by plain name');
  assert.equal(byName['hgc'].id, 'sys:sc:hgc');
  assert.equal(byName['888hgc'], undefined);
  assert.ok(byName['morbid'], 'morbid playlist by plain name');
  assert.ok(byName['eraser_pp4l']);
  assert.equal(byName['soundcloud · 888hgc'], undefined);
  assert.equal(byName['soundcloud · hgc'], undefined);
  assert.ok(byName['soundcloud · mine']);
  assert.ok(byName['soundcloud · other folks']);
  assert.ok(!lists.some((p) => p.name.includes('888hgc')
    || p.id.includes('888hgc')), 'no 888hgc playlist listing');
  const legacy = findSystemPlaylist('sys:sc:888hgc');
  assert.equal(legacy.id, 'sys:sc:hgc');
  assert.deepEqual(legacy.tracks, byName['hgc'].tracks);
  assert.equal(findSystemPlaylist('sys:artist:888hgc').id,
    'sys:artist:hgc');
  // raw live tracks: 888hgc + hgc merge into the one hgc playlist
  const raw = [
    { id: 'sc:1', source: 'soundcloud', artist: '888hgc' },
    { id: 'sc:2', source: 'soundcloud', artist: 'hgc' },
    { id: 'yt:1', source: 'youtube', artist: '888hgc' },
    { id: 'sc:9', source: 'soundcloud', artist: 'morbid' },
  ];
  const rawLists = systemPlaylists(raw);
  const hgc = rawLists.find((p) => p.id === 'sys:sc:hgc');
  assert.deepEqual(hgc.tracks, ['sc:1', 'sc:2']);
  // divergent artist set (youtube track too): the plain 'hgc'
  // name is the artist playlist, sc keeps its prefix — either
  // way a playlist named exactly 'hgc' lists.
  assert.ok(rawLists.some((p) => p.name === 'hgc'));
  assert.deepEqual(
    findSystemPlaylist('sys:artist:888hgc', raw).tracks,
    ['sc:1', 'sc:2', 'yt:1']);
});
