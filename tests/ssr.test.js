// ssr checks (dec 12, 2026): library pages render on demand from
// track data — same urls, titles, og meta, and rows the baked page
// trees served — and live /add downloads merge without a redeploy.
// run after build.py (needs generated _tracks.js/_ssr-templates.js):
// node --test tests/ssr.test.js
'use strict';
process.env.SSR_NO_LIVE = '1'; // baked snapshot: deterministic
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const ssr = require(path.join(ROOT, 'api/player/_ssr'));
const tracks = require(path.join(ROOT, 'api/player/_tracks'));
const { esc, dur, slugify, shortIdFor, uuidAliasFor, transformAdded,
  assemble, trackLi, renameArtist } = ssr._internals;

const sample = tracks.find((t) => t.lyrics) || tracks[0];

test('index renders groups with every suno/yin row and sc artist rows', async () => {
  const r = await ssr.renderPage('/');
  assert.strictEqual(r.status, 200);
  assert.match(r.body, /<title>la\.playa<\/title>/);
  assert.match(r.body, /property="og:url" content="https:\/\/tunes\.casuconsulto\.click\/"/);
  for (const g of ['soundcloud', 'suno-v45-originals', 'suno-published',
    'yung-innanet'])
    assert.ok(r.body.includes(`data-group="${g}"`), g);
  assert.ok(r.body.includes('id="spa-content"'));
  const rows = (r.body.match(/class="t has-artist"/g) || []).length;
  // index rows: suno groups + suno-added + yung innanet + stems
  // (soundcloud/youtube are artist rows, expanded client-side)
  const expected = tracks.filter(
    (t) => t.source === 'suno' || t.source === 'yung-innanet'
      || t.source === 'stems').length;
  assert.strictEqual(rows, expected);
});

test('files lists every track once', async () => {
  const r = await ssr.renderPage('/files/');
  assert.strictEqual(r.status, 200);
  assert.match(r.body, /<title>files — la\.playa<\/title>/);
  const rows = (r.body.match(/data-id="/g) || []).length;
  assert.strictEqual(rows, tracks.length);
});

test('artists and albums indexes link every page', async () => {
  const artists = [...new Set(tracks.map((t) => renameArtist(t.artist)))];
  const r = await ssr.renderPage('/artists/');
  for (const a of artists)
    assert.ok(r.body.includes(`href="/artist/${slugify(a)}/"`), a);
  const albums = await ssr.renderPage('/albums/');
  assert.strictEqual(albums.status, 200);
  assert.ok((albums.body.match(/href="\/album\//g) || []).length >= artists.length);
});

test('artist and album pages carry their rows', async () => {
  const a = renameArtist(sample.artist);
  const r = await ssr.renderPage('/artist/' + slugify(a) + '/');
  assert.strictEqual(r.status, 200);
  assert.ok(r.body.includes(`<title>${esc(a)} | la.playa</title>`));
  const mine = tracks.filter((t) => renameArtist(t.artist) === a).length;
  assert.strictEqual((r.body.match(/data-id="/g) || []).length, mine);
  const alb = (sample.album || 'Unknown Album');
  const albumSlug = slugify(a + ' - ' + alb);
  const ra = await ssr.renderPage('/album/' + albumSlug + '/');
  assert.strictEqual(ra.status, 200, albumSlug);
  assert.ok(ra.body.includes(`<h1>${esc(alb)}</h1>`));
});

test('track page: title, og, lyrics, prev/next, no spa shell', async () => {
  const r = await ssr.renderPage('/track/' + sample.slug + '/');
  assert.strictEqual(r.status, 200);
  assert.ok(r.body.includes(
    `<title>${esc(sample.title)} — ${esc(renameArtist(sample.artist))} | la.playa</title>`));
  assert.ok(r.body.includes(
    `og:url" content="https://tunes.casuconsulto.click/track/${sample.slug}/"`));
  assert.ok(r.body.includes(`data-track-id="${esc(sample.id)}"`));
  if (sample.lyrics) assert.ok(r.body.includes('<section class="lyrics">'));
  assert.ok(!r.body.includes('id="spa-content"')); // shell hole kept, parity
});

test('listen pages: semantic, short, and legacy uuid forms', async () => {
  const sem = await ssr.renderPage('/listen/' + sample.id + '/');
  assert.strictEqual(sem.status, 200);
  assert.ok(sem.body.includes(
    `og:url" content="https://tunes.casuconsulto.click/listen/${sample.id}/"`));
  assert.ok(sem.body.includes(
    'window.__listenId = ' + JSON.stringify(sample.id)));
  assert.ok(sem.body.includes('id="spa-content"'));
  const short = await ssr.renderPage('/listen/' + sample.short_id + '/');
  assert.strictEqual(short.status, 200);
  assert.ok(short.body.includes('/listen/' + sample.short_id + '/'));
  const uuid = await ssr.renderPage(
    '/listen/' + uuidAliasFor(sample.id) + '/');
  assert.strictEqual(uuid.status, 200);
  assert.ok(uuid.body.includes('http-equiv="refresh"'));
  assert.ok(uuid.body.includes('/listen/' + sample.short_id + '/'));
});

test('unknown slug/id 404s like the static trees did', async () => {
  for (const p of ['/track/nope/', '/listen/nope/', '/artist/nope/',
    '/album/nope/', '/nope/'])
    assert.strictEqual((await ssr.renderPage(p)).status, 404, p);
});

test('data.json serves the merged library', async () => {
  const r = await ssr.renderPage('/data.json');
  assert.strictEqual(r.status, 200);
  const data = JSON.parse(r.body);
  assert.strictEqual(data.length, tracks.length);
  assert.strictEqual(data[0].id, tracks[0].id);
});

test('helpers match build.py semantics', () => {
  assert.strictEqual(dur(194046), '3:14');
  assert.strictEqual(dur(1500), '0:02'); // python round(1.5) -> 2
  assert.strictEqual(dur(2500), '0:02'); // python round(2.5) -> 2 (banker's)
  assert.strictEqual(esc('<a href="x">\''), '&lt;a href=&quot;x&quot;&gt;&#x27;');
  assert.strictEqual(shortIdFor(sample.id), sample.short_id);
  assert.match(uuidAliasFor(sample.id),
    /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
});

test('live added transform + merge: new download appears, seed dedupes', () => {
  const entry = {
    id: 'yt:TESTVIDEO01', title: 'brand new', artist: 'someone',
    album: '', duration: 61.5, audio_url: 'https://example.com/a.mp3',
    cover_url: null, added_at: '2026-12-12T20:00:00Z',
    origin_url: 'https://youtube.com/watch?v=TESTVIDEO01',
    source: 'youtube', lyrics: '', synced_lyrics: '',
  };
  const t = transformAdded(entry);
  assert.strictEqual(t.slug, 'yt-TESTVIDEO01');
  assert.strictEqual(t.duration_ms, 61500);
  assert.strictEqual(t.album, null);
  assert.strictEqual(t.short_id, shortIdFor('yt:TESTVIDEO01'));
  const seed = tracks.filter((x) => !x.added).map((x) => ({ ...x }));
  const merged = assemble(seed, [t, { ...seed[0], added: true }]);
  assert.ok(merged.some((x) => x.id === 'yt:TESTVIDEO01'));
  assert.strictEqual(
    merged.filter((x) => x.id === seed[0].id).length, 1);
  const yt = merged.filter((x) => x.source === 'youtube');
  assert.strictEqual(yt[0].id, 'yt:TESTVIDEO01'); // newest first
});

test('vercel.json rewrites ssr urls to the router', () => {
  const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'vercel.json'), 'utf8'));
  const bySource = Object.fromEntries(
    cfg.rewrites.map((r) => [r.source, r.destination]));
  assert.strictEqual(bySource['/'],
    '/api/player/router?route=ssr&page=index');
  assert.strictEqual(bySource['/data.json'],
    '/api/player/router?route=ssr&page=data');
  for (const kind of ['artist', 'album', 'track', 'listen'])
    assert.strictEqual(bySource[`/${kind}/:slug/`],
      `/api/player/router?route=ssr&page=${kind}&slug=:slug`, kind);
});

test('build.py no longer writes page trees', () => {
  const build = fs.readFileSync(path.join(ROOT, 'build.py'), 'utf8');
  for (const tree of ['"track"', '"listen"', '"artist"', '"album"'])
    assert.ok(!build.includes(`os.path.join(SRC, ${tree},`),
      'build.py still writes ' + tree);
  assert.ok(build.includes('_ssr-templates.js'));
  assert.ok(build.includes('_tracks.js'));
});

test('spa shell pages carry the header icon cluster (dec 13)', async () => {
  // the shell header survives spa navigation; a plain-header entry
  // page (settings/artists/...) stranded later pages iconless.
  for (const p of ['/', '/files/', '/artists/', '/albums/']) {
    const r = await ssr.renderPage(p);
    assert.ok(r.body.includes('id="filter-btn"'), p);
    assert.ok(r.body.includes('id="more-menu"'), p);
  }
  for (const p of ['settings', 'recaps', 'now']) {
    const html = fs.readFileSync(path.join(ROOT, p, 'index.html'), 'utf8');
    assert.ok(html.includes('id="filter-btn"'), p);
  }
  const css = fs.readFileSync(path.join(ROOT, 'assets/style.css'), 'utf8');
  assert.ok(css.includes('scrollbar-width:thin'), 'themed scrollbars');
  assert.ok(css.includes('::-webkit-scrollbar{width:8px'), 'webkit scrollbar');
});

test('[v5.5] remasters with v4.5 originals are excluded, unique kept', () => {
  // baked library: no [v5.5] title may shadow a v45-originals title
  const v45 = new Set(tracks
    .filter((t) => t.suno_group === 'v45-originals')
    .map((t) => t.title.normalize('NFKC').trim().toLowerCase()));
  assert.ok(v45.size > 0);
  for (const t of tracks) {
    const m = /^(.*?)\s*\[v5\.5\]\s*$/i.exec(t.title);
    if (m) assert.ok(!v45.has(m[1].normalize('NFKC').trim().toLowerCase()),
      'remaster still in library: ' + t.title);
  }
  // oz-named exclusion (dec 16 2026): Terra Firma (1213 v5.5) is
  // out of the baked library despite having no v4.5 twin
  assert.ok(!tracks.some((t) =>
    t.title.normalize('NFKC').trim().toLowerCase()
      === 'terra firma (1213 v5.5)'),
    'Terra Firma (1213 v5.5) still in library');
  // assemble (live pond merge path): matched remaster dropped from
  // both seed and added, unique [v5.5] kept, oz-named title dropped
  const mk = (id, title, group, added) => ({
    id, slug: id.replace(':', '-'), title, artist: 'ozmos',
    source: 'suno', suno_group: group || null, added: !!added,
    created_at: '2026-01-01T00:00:00Z', duration_ms: 1000,
    audio_url: 'https://example.invalid/x.mp3',
  });
  const out = assemble(
    [mk('suno:orig', 'Experience', 'v45-originals'),
     mk('suno:rem', 'Experience [v5.5]', 'published'),
     mk('suno:uniq', 'brand new [v5.5]', 'published'),
     mk('suno:terra', 'Terra Firma (1213 v5.5)', 'published')],
    [mk('suno:rem2', 'experience [V5.5]', null, true),
     mk('suno:uniq2', 'another new [v5.5]', null, true)]);
  assert.deepStrictEqual(out.map((t) => t.id).sort(),
    ['suno:orig', 'suno:uniq', 'suno:uniq2']);
});

test('artist rename 888hgc -> hgc: assemble, search alias (oz dec 17)', async () => {
  assert.strictEqual(renameArtist('888hgc'), 'hgc');
  assert.strictEqual(renameArtist('morbid'), 'morbid');
  const mk = (id, artist, added) => ({
    id, slug: id.replace(':', '-'), title: id, artist,
    source: 'soundcloud', suno_group: null, added: !!added,
    created_at: '2026-01-01T00:00:00Z', duration_ms: 1000,
    audio_url: 'https://soundcloud.com/888hgc/' + id,
    permalink_url: 'https://soundcloud.com/888hgc/' + id,
  });
  const out = assemble([mk('sc:seed1', '888hgc')],
    [mk('sc:add1', '888hgc', true), mk('sc:add2', 'morbid', true)]);
  assert.deepStrictEqual(out.map((t) => t.artist).sort(),
    ['hgc', 'hgc', 'morbid']);
  // urls untouched
  assert.ok(out[0].permalink_url.includes('/888hgc/'));
  // search: hgc in data-title, 888hgc kept as alias term
  const li = trackLi(out.find((t) => t.artist === 'hgc'), 'hgc', true);
  assert.match(li, /data-title="[^"]*hgc 888hgc"/);
  assert.match(li, /data-artist="hgc"/);
  assert.ok(!li.includes('>888hgc<'));
  // baked library renders hgc artist page, no 888hgc artist row
  const idx = await ssr.renderPage('/');
  if (tracks.some((t) => renameArtist(t.artist) === 'hgc')) {
    assert.ok(idx.body.includes('data-artist="hgc"'));
    assert.ok(!idx.body.includes('data-artist="888hgc"'));
    assert.ok(idx.body.includes('href="/artist/hgc/"'));
    const page = await ssr.renderPage('/artist/hgc/');
    assert.strictEqual(page.status, 200);
    assert.ok(page.body.includes('<title>hgc | la.playa</title>'));
  }
  // build.py carries the same rename map
  const build = fs.readFileSync(path.join(ROOT, 'build.py'), 'utf8');
  assert.match(build, /ARTIST_RENAMES = \{"888hgc": "hgc"\}/);
  assert.match(build, /rename_artist\(e\["artist"\]\)/);
  assert.match(build, /rename_artist\(t\["account"\]\)/);
});
