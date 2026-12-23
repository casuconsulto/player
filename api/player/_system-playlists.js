// system playlists (oz dec 13, 2026): pregenerated from library
// groupings, same ids/names as daemon + wpf (sys:...). generated
// from source/artist/suno_group -- no kv. handlers use the live
// merged library (seed + pond additions), so a track ingested after
// the last build shows up here without a redeploy; the baked _meta
// snapshot is only the fallback when the live library is unreachable.
// suno legacy = v45-originals group.
//
// dedupe (oz dec 16, 2026): groupings overlap by construction --
// byArtist takes every source and a soundcloud track's artist was
// its account slug (display name since dec 18, 2026, slug kept in
// `account` -- playlist ids and mine/others key on the slug, names
// show the display name), so "eraser_pp4l" and "soundcloud ·
// eraser_pp4l" were the same 18 tracks listed twice (34 such
// pairs, plus sys:suno == sys:artist:ozmos and sys:stems == its
// artist). the listing keeps the first playlist per identical
// track set (priority = order below: source groupings before
// artist groupings); suppressed ids still resolve in
// findSystemPlaylist, so saved queues / artist clicks naming
// sys:artist:<slug> keep working. if the sets ever diverge
// (e.g. an artist gains a non-soundcloud track) both list again.

const META = require('./_meta');

// oz's own soundcloud accounts (oz dec 16, 2026): the nov 27
// sweep's 27 plus err0r500 + its-yung-toast, the two seed
// accounts the sweep missed -- seed soundcloud is all his,
// pond-added soundcloud (morbid, eraser_pp4l, 0xdade, hgc (raw 888hgc),
// freqyxin) is other folks. explicit list because the `added`
// flag does not survive into every track shape (daemon/wpf).
const SC_MINE = new Set((
  'an-kal-x-bad beware-the-microcosm di-sin-terr0r dj-ongakuma ' +
  'doxcat dustemane err0r500 fleye-skeye frumdust its-yung-toast ' +
  'killa-vanilla kybalious legion-pb lofi-blowfly m-avrelivs m0ct ' +
  'magick-johnson noko-sageru oof-x-uwu our-lady-of-beats ozmos-dg ' +
  'ozshaman oztex ozzmotik re-percent-sign syzygy-antithesis ' +
  'trxsmxgistus user-419089251 wachteck').split(' '));

// display artist renames: 888hgc shows as hgc (oz dec 17, 2026),
// ozmos as ożmøs (oz dec 18, 2026 — canonical ożmøs, ozmos the
// search alias). raw tracks may still carry the old name (baked
// _meta / live pond); playlists take the canonical name/id
// (sys:sc:hgc / sys:artist:hgc, sys:artist:ożmøs). legacy ids
// resolve as aliases in findSystemPlaylist.
const ARTIST_RENAMES = { '888hgc': 'hgc', 'ozmos': 'ożmøs' };
function renameArtist(name) {
  return ARTIST_RENAMES[name] || name;
}
const LEGACY_PLAYLIST_IDS = {
  'sys:sc:888hgc': 'sys:sc:hgc',
  'sys:artist:888hgc': 'sys:artist:hgc',
  'sys:artist:ozmos': 'sys:artist:ożmøs',
};

function entriesOf(tracks) {
  if (Array.isArray(tracks)) {
    return tracks.filter((t) => t && t.id).map((t) => [t.id, t]);
  }
  return Object.entries(META);
}

function allSystemPlaylists(tracks) {
  const byArtist = new Map();
  const bySc = new Map();
  // downloaded playlists (oz dec 22, 2026): pond records
  // source-playlist facts on each downloaded track
  // ({key, name, url, position, total}); la.playa derives the
  // playlist. key -> {name, total, rows: [{id, position, seq}]}
  const byDownloaded = new Map();
  const all = [], suno = [], legacy = [], published = [], yin = [], stems = [];
  const scMine = [], scOthers = [];
  const seen = new Set();
  const push = (map, key, id) => {
    if (!map.has(key)) map.set(key, []);
    map.get(key).push(id);
  };
  let seq = 0;
  for (const [id, t] of entriesOf(tracks)) {
    if (seen.has(id)) continue;
    seen.add(id);
    seq += 1;
    all.push(id);
    const sp = t.source_playlist;
    if (sp && typeof sp === 'object' && sp.key && sp.name) {
      if (!byDownloaded.has(sp.key)) {
        byDownloaded.set(sp.key, {
          name: String(sp.name),
          total: Number(sp.total) || 0,
          rows: [],
        });
      }
      const dl = byDownloaded.get(sp.key);
      if (Number(sp.total) > dl.total) dl.total = Number(sp.total);
      dl.rows.push({
        id,
        position: Number(sp.position) || Number.MAX_SAFE_INTEGER,
        seq,
      });
    }
    const artist = renameArtist(t.artist);
    // soundcloud identity for ids/grouping is the account slug;
    // pre-backfill shapes without `account` fall back to artist.
    const rawAccount = t.source === 'soundcloud' ? (t.account || artist) : null;
    // 888hgc keeps its dec 17 playlist ids (sys:sc:hgc).
    const account = rawAccount && renameArtist(rawAccount);
    if (artist) push(byArtist, account || artist, id);
    if (t.source === 'suno') {
      suno.push(id);
      if (t.suno_group === 'v45-originals') legacy.push(id);
      else if (t.suno_group === 'published') published.push(id);
    } else if (t.source === 'soundcloud') {
      if (account) push(bySc, account, id);
      (SC_MINE.has(rawAccount) ? scMine : scOthers).push(id);
    } else if (t.source === 'yung-innanet') yin.push(id);
    else if (t.source === 'stems') stems.push(id);
  }
  const displayName = new Map();
  for (const [, t] of entriesOf(tracks)) {
    const artist = renameArtist(t.artist);
    const key = t.source === 'soundcloud'
      ? renameArtist(t.account || artist) : artist;
    if (key && artist && !displayName.has(key)) displayName.set(key, artist);
  }
  const out = [];
  const add = (id, name, list, extra) => {
    if (list.length) {
      out.push({ id, name, tracks: list, system: true, ...extra });
    }
  };
  add('sys:all', 'all tracks', all);
  add('sys:suno', 'suno', suno);
  add('sys:suno-legacy', 'suno legacy', legacy);
  add('sys:suno-published', 'suno published', published);
  add('sys:yung-innanet', 'yung innanet', yin);
  add('sys:stems', 'yung innanet instrumental stems', stems);
  // downloaded playlists before artist/account groupings: a named
  // playlist oz submitted outranks a derived set with identical
  // membership in the dedupe listing. order = source position;
  // total_count is the source size (partial downloads fill in).
  for (const key of [...byDownloaded.keys()].sort()) {
    const dl = byDownloaded.get(key);
    const ordered = dl.rows
      .sort((a, b) => (a.position - b.position) || (a.seq - b.seq))
      .map((r) => r.id);
    add('sys:dl:' + key, dl.name, ordered,
      dl.total > ordered.length ? { total_count: dl.total } : {});
  }
  // individual accounts before aggregates (oz dec 17, 2026:
  // dedupe must never kill hgc/morbid -- one listing per exact
  // duplicate pair, plain account name so it sorts where oz
  // looks for it; prefix only when a divergent artist playlist
  // of the same name also lists).
  for (const name of [...bySc.keys()].sort()) {
    const artistSet = byArtist.get(name);
    const divergent = artistSet &&
      [...artistSet].sort().join('\0') !==
        [...bySc.get(name)].sort().join('\0');
    add('sys:sc:' + name,
      divergent ? 'soundcloud · ' + (displayName.get(name) || name)
        : (displayName.get(name) || name), bySc.get(name));
  }
  for (const name of [...byArtist.keys()].sort()) {
    add('sys:artist:' + name, displayName.get(name) || name,
      byArtist.get(name));
  }
  add('sys:sc-mine', 'soundcloud · mine', scMine);
  add('sys:sc-others', 'soundcloud · other folks', scOthers);
  return out;
}

// listing view: one playlist per identical track set, and
// (oz dec 22, 2026) auto-generated playlists need at least 5
// tracks to list -- a mexican-music download must not mint a
// one-track playlist per artist. exceptions: downloaded source
// playlists (sys:dl:*) always list, however small -- oz asked
// for that playlist by name. manual playlists are not system
// playlists and never pass through here. suppressed ids still
// resolve in findSystemPlaylist, same as deduped ones.
const MIN_LISTED_TRACKS = 5;
function systemPlaylists(tracks) {
  const seenSets = new Set();
  return allSystemPlaylists(tracks).filter((p) => {
    if (p.tracks.length < MIN_LISTED_TRACKS &&
        !p.id.startsWith('sys:dl:')) return false;
    const key = [...p.tracks].sort().join('\0');
    if (seenSets.has(key)) return false;
    seenSets.add(key);
    return true;
  });
}

async function liveTracks() {
  try {
    // lazy require: _ssr pulls the baked track/template bundles.
    const ssr = require('./_ssr');
    const lib = await ssr.getLibrary();
    if (lib && Array.isArray(lib.tracks) && lib.tracks.length) {
      return lib.tracks;
    }
  } catch (e) { /* baked snapshot stands */ }
  return undefined;
}

async function systemPlaylistsLive() {
  return systemPlaylists(await liveTracks());
}

function findSystemPlaylist(id, tracks) {
  // aliases included: a deduped-away id still resolves, and
  // legacy pre-rename ids (sys:sc:888hgc) resolve to hgc.
  const wanted = LEGACY_PLAYLIST_IDS[id] || id;
  return allSystemPlaylists(tracks).find((p) => p.id === wanted) || null;
}

async function findSystemPlaylistLive(id) {
  return findSystemPlaylist(id, await liveTracks());
}

module.exports = {
  systemPlaylists, systemPlaylistsLive,
  findSystemPlaylist, findSystemPlaylistLive,
};
