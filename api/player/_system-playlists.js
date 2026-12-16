// system playlists (oz dec 13, 2026): pregenerated from library
// groupings, same ids/names as daemon + wpf (sys:...). generated
// from source/artist/suno_group -- no kv. handlers use the live
// merged library (seed + pond additions), so a track ingested after
// the last build shows up here without a redeploy; the baked _meta
// snapshot is only the fallback when the live library is unreachable.
// suno legacy = v45-originals group.

const META = require('./_meta');

function entriesOf(tracks) {
  if (Array.isArray(tracks)) {
    return tracks.filter((t) => t && t.id).map((t) => [t.id, t]);
  }
  return Object.entries(META);
}

function systemPlaylists(tracks) {
  const byArtist = new Map();
  const bySc = new Map();
  const all = [], suno = [], legacy = [], published = [], yin = [], stems = [];
  const seen = new Set();
  const push = (map, key, id) => {
    if (!map.has(key)) map.set(key, []);
    map.get(key).push(id);
  };
  for (const [id, t] of entriesOf(tracks)) {
    if (seen.has(id)) continue;
    seen.add(id);
    all.push(id);
    if (t.artist) push(byArtist, t.artist, id);
    if (t.source === 'suno') {
      suno.push(id);
      if (t.suno_group === 'v45-originals') legacy.push(id);
      else if (t.suno_group === 'published') published.push(id);
    } else if (t.source === 'soundcloud') {
      if (t.artist) push(bySc, t.artist, id);
    } else if (t.source === 'yung-innanet') yin.push(id);
    else if (t.source === 'stems') stems.push(id);
  }
  const out = [];
  const add = (id, name, list) => {
    if (list.length) out.push({ id, name, tracks: list, system: true });
  };
  add('sys:all', 'all tracks', all);
  add('sys:suno', 'suno', suno);
  add('sys:suno-legacy', 'suno legacy', legacy);
  add('sys:suno-published', 'suno published', published);
  add('sys:yung-innanet', 'yung innanet', yin);
  add('sys:stems', 'yung innanet instrumental stems', stems);
  for (const name of [...bySc.keys()].sort()) {
    add('sys:sc:' + name, 'soundcloud · ' + name, bySc.get(name));
  }
  for (const name of [...byArtist.keys()].sort()) {
    add('sys:artist:' + name, name, byArtist.get(name));
  }
  return out;
}

async function systemPlaylistsLive() {
  try {
    // lazy require: _ssr pulls the baked track/template bundles.
    const ssr = require('./_ssr');
    const lib = await ssr.getLibrary();
    if (lib && Array.isArray(lib.tracks) && lib.tracks.length) {
      return systemPlaylists(lib.tracks);
    }
  } catch (e) { /* baked snapshot stands */ }
  return systemPlaylists();
}

function findSystemPlaylist(id, tracks) {
  return systemPlaylists(tracks).find((p) => p.id === id) || null;
}

async function findSystemPlaylistLive(id) {
  const lists = await systemPlaylistsLive();
  return lists.find((p) => p.id === id) || null;
}

module.exports = {
  systemPlaylists, systemPlaylistsLive,
  findSystemPlaylist, findSystemPlaylistLive,
};
