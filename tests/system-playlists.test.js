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
    // 5 each: auto playlists under 5 tracks no longer list
    // (oz dec 22, 2026), and this test asserts listing behavior.
    ...Array.from({ length: 5 }, (_, i) => ({
      id: `sc:new${i}`, source: 'soundcloud', artist: 'newslug',
    })),
    { id: 'sc:new0', source: 'soundcloud', artist: 'newslug' },
    ...Array.from({ length: 5 }, (_, i) => ({
      id: `suno:old${i}`, source: 'suno', artist: 'ozmos',
      suno_group: 'v45-originals',
    })),
  ];
  const byId = Object.fromEntries(
    systemPlaylists(live).map((p) => [p.id, p.tracks]));
  assert.equal(byId['sys:stems'].length, 6);
  // sc-others == sc:newslug here (only other-folks account):
  // the individual account lists (oz dec 17: dedupe never kills
  // hgc/morbid), aggregate id resolves as alias.
  assert.deepEqual(byId['sys:sc:newslug'],
    ['sc:new0', 'sc:new1', 'sc:new2', 'sc:new3', 'sc:new4']);
  assert.equal(byId['sys:sc-others'], undefined);
  assert.deepEqual(
    findSystemPlaylist('sys:sc-others', live).tracks,
    ['sc:new0', 'sc:new1', 'sc:new2', 'sc:new3', 'sc:new4']);
  // suno == suno-legacy == artist:ożmøs here (one track, raw
  // artist ozmos renamed): listed once as sys:suno, the rest
  // resolve as aliases — including legacy sys:artist:ozmos.
  assert.equal(byId['sys:suno'].length, 5);
  assert.equal(byId['sys:suno-legacy'], undefined);
  assert.deepEqual(
    findSystemPlaylist('sys:suno-legacy', live).tracks.length, 5);
  assert.equal(findSystemPlaylist('sys:artist:ozmos', live).id,
    'sys:artist:ożmøs');
  assert.equal(findSystemPlaylist('sys:artist:ożmøs', live).name,
    'ożmøs');
  assert.equal(byId['sys:all'].length, 16, 'duplicates counted once');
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
    ...Array.from({ length: 5 }, (_, i) => ({
      id: `sc:e${i}`, source: 'soundcloud', artist: 'eraser_pp4l',
    })),
    { id: 'yt:1', source: 'youtube', artist: 'eraser_pp4l' },
    { id: 'yt:2', source: 'youtube', artist: 'someone else' },
    ...Array.from({ length: 5 }, (_, i) => ({
      id: `sc:m${i}`, source: 'soundcloud', artist: 'morbid',
    })),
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
  // dec 18, 2026 ingest: sweep 892 + err0r500 + its-yung-toast
  // = 894 his, minus 1 broken upload (ozzmotik sounds from
  // monday night, duration 0, no formats) = 893; others 280.
  assert.equal(mine.length, 893, 'his soundcloud');
  assert.equal(others.length, 280, 'other folks');
  assert.equal(mine.length + others.length, 1173, 'all soundcloud');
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
  // display names since dec 18: Morbid / êrãsêr, ids keep slugs
  assert.ok(byName['Morbid'], 'Morbid playlist by display name');
  assert.equal(byName['Morbid'].id, 'sys:sc:morbid');
  assert.equal(byName['morbid'], undefined);
  assert.ok(byName['êrãsêr'], 'eraser display name');
  assert.equal(byName['êrãsêr'].id, 'sys:sc:eraser_pp4l');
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
    { id: 'sc:3', source: 'soundcloud', artist: '888hgc' },
    { id: 'sc:4', source: 'soundcloud', artist: 'hgc' },
    { id: 'sc:5', source: 'soundcloud', artist: '888hgc' },
    { id: 'yt:1', source: 'youtube', artist: '888hgc' },
    { id: 'sc:9', source: 'soundcloud', artist: 'morbid' },
  ];
  const rawLists = systemPlaylists(raw);
  const hgc = rawLists.find((p) => p.id === 'sys:sc:hgc');
  assert.deepEqual(hgc.tracks, ['sc:1', 'sc:2', 'sc:3', 'sc:4', 'sc:5']);
  // divergent artist set (youtube track too): the plain 'hgc'
  // name is the artist playlist, sc keeps its prefix — either
  // way a playlist named exactly 'hgc' lists.
  assert.ok(rawLists.some((p) => p.name === 'hgc'));
  assert.deepEqual(
    findSystemPlaylist('sys:artist:888hgc', raw).tracks,
    ['sc:1', 'sc:2', 'sc:3', 'sc:4', 'sc:5', 'yt:1']);
});

test('display-name tracks: ids + mine/others key on account slug', () => {
  // oz dec 18, 2026: artist is the actual account name; the slug
  // in `account` keeps playlist ids and aggregates stable.
  const live = [
    ...Array.from({ length: 5 }, (_, i) => ({
      id: `sc:m${i}`, source: 'soundcloud', artist: 'Morbid', account: 'morbid',
    })),
    ...Array.from({ length: 5 }, (_, i) => ({
      id: `sc:a${i}`, source: 'soundcloud',
      artist: 'A N . K A L \u00d7 B A D', account: 'an-kal-x-bad',
    })),
    ...Array.from({ length: 5 }, (_, i) => ({
      id: `sc:h${i}`, source: 'soundcloud', artist: 'hgc', account: '888hgc',
    })),
  ];
  const lists = systemPlaylists(live);
  const byId = Object.fromEntries(lists.map((p) => [p.id, p]));
  assert.equal(byId['sys:sc:morbid'].name, 'Morbid');
  assert.equal(byId['sys:sc:an-kal-x-bad'].name, 'A N . K A L \u00d7 B A D');
  assert.ok(byId['sys:sc:hgc'], 'hgc ids kept');
  // aggregates dedupe against identical individual sets in the
  // listing; ids resolve as aliases.
  assert.deepEqual(
    findSystemPlaylist('sys:sc-mine', live).tracks,
    ['sc:a0', 'sc:a1', 'sc:a2', 'sc:a3', 'sc:a4']);
  assert.deepEqual(
    findSystemPlaylist('sys:sc-others', live).tracks.sort(),
    ['sc:h0', 'sc:h1', 'sc:h2', 'sc:h3', 'sc:h4',
     'sc:m0', 'sc:m1', 'sc:m2', 'sc:m3', 'sc:m4']);
  assert.equal(findSystemPlaylist('sys:artist:morbid', live).name, 'Morbid');
});

test('ozmos -> ożmøs: one artist playlist, legacy id resolves (oz dec 18)', () => {
  // raw split (seed ozmos + pond-added ożmøs, "on the m00n" twice)
  // merges into the canonical sys:artist:ożmøs; sys:artist:ozmos
  // stays a resolving legacy alias for saved queues/artist clicks.
  const raw = [
    { id: 'suno:981050a6-5a60-4a3f-9f2b-e8e70fd60a7b',
      source: 'suno', artist: 'ozmos', suno_group: 'published' },
    { id: 'suno:8248d9a4-0013-46dc-a96f-3a462e35ea88',
      source: 'suno', artist: 'ożmøs' },
    { id: 'sc:9', source: 'soundcloud', artist: 'morbid' },
  ];
  const lists = systemPlaylists(raw);
  assert.ok(!lists.some((p) => p.name === 'ozmos'
    || p.id === 'sys:artist:ozmos'), 'no ozmos playlist listing');
  const merged = findSystemPlaylist('sys:artist:ożmøs', raw);
  assert.equal(merged.name, 'ożmøs');
  assert.deepEqual(merged.tracks, [
    'suno:981050a6-5a60-4a3f-9f2b-e8e70fd60a7b',
    'suno:8248d9a4-0013-46dc-a96f-3a462e35ea88',
  ]);
  assert.deepEqual(
    findSystemPlaylist('sys:artist:ozmos', raw).tracks, merged.tracks);
  // baked snapshot: same, whatever name _meta was baked with.
  const baked = systemPlaylists();
  assert.ok(!baked.some((p) => p.name === 'ozmos'
    || p.id === 'sys:artist:ozmos'), 'no baked ozmos listing');
  const legacy = findSystemPlaylist('sys:artist:ozmos');
  assert.equal(legacy.id, 'sys:artist:ożmøs');
  assert.equal(legacy.name, 'ożmøs');
  assert.ok(legacy.tracks.length > 500, 'seed suno under ożmøs');
});

test('downloaded playlists derive from source_playlist facts', () => {
  // oz dec 22, 2026: pond downloads, la.playa owns playlists.
  // tracks stamped by pond group into sys:dl:<key>, ordered by
  // source position, partial downloads show present/total.
  const sp = (position) => ({
    key: 'youtube:PLmex', name: 'mexican starter',
    url: 'https://www.youtube.com/playlist?list=PLmex',
    position, total: 48,
  });
  const live = [
    { id: 'yt:c', source: 'youtube', artist: 'C',
      source_playlist: sp(3) },
    { id: 'yt:a', source: 'youtube', artist: 'A',
      source_playlist: sp(1) },
    { id: 'yt:plain', source: 'youtube', artist: 'P' },
    { id: 'yt:b', source: 'youtube', artist: 'B',
      source_playlist: sp(2) },
  ];
  const dl = findSystemPlaylist('sys:dl:youtube:PLmex', live);
  assert.ok(dl, 'derived playlist resolves');
  assert.equal(dl.name, 'mexican starter');
  assert.deepEqual(dl.tracks, ['yt:a', 'yt:b', 'yt:c']);
  assert.equal(dl.total_count, 48);
  const listed = systemPlaylists(live)
    .find((p) => p.id === 'sys:dl:youtube:PLmex');
  assert.ok(listed, 'derived playlist lists');
  // malformed stamps never crash derivation
  const bad = [
    { id: 'yt:x', source: 'youtube', artist: 'X',
      source_playlist: 'nope' },
    { id: 'yt:y', source: 'youtube', artist: 'Y',
      source_playlist: { name: 'no key' } },
  ];
  assert.equal(
    systemPlaylists(bad).filter((p) => p.id.startsWith('sys:dl:'))
      .length, 0);
});

test('auto playlists under 5 tracks do not list (oz dec 22, 2026)', () => {
  const mk = (artist, n, sp) => Array.from({ length: n }, (_, i) => ({
    id: artist + ':' + i, source: 'youtube', artist,
    ...(sp ? { source_playlist: sp } : {}),
  }));
  const live = [
    ...mk('One Hit', 1),
    ...mk('Four Pack', 4),
    ...mk('Five Pack', 5),
    ...mk('Rucka', 9),
    // downloaded source playlist: always lists, even at 2 tracks
    ...mk('Tiny Source', 2, {
      key: 'youtube:PLtiny', name: 'tiny source', position: 1, total: 2,
    }),
  ];
  const listed = systemPlaylists(live).map((p) => p.id);
  assert.ok(!listed.includes('sys:artist:One Hit'), '1-track suppressed');
  assert.ok(!listed.includes('sys:artist:Four Pack'), '4-track suppressed');
  assert.ok(listed.includes('sys:artist:Five Pack'), '5-track lists');
  assert.ok(listed.includes('sys:artist:Rucka'), '9-track lists');
  assert.ok(listed.includes('sys:dl:youtube:PLtiny'),
    'downloaded source playlist lists under threshold');
  // suppressed ids still resolve for saved queues / artist clicks
  assert.ok(findSystemPlaylist('sys:artist:One Hit', live),
    'suppressed id resolves');
  // baked library: nothing listed under threshold except sys:dl
  for (const p of systemPlaylists()) {
    assert.ok(p.tracks.length >= 5 || p.id.startsWith('sys:dl:'),
      p.id + ' lists with ' + p.tracks.length);
  }
});
