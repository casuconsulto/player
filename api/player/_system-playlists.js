// system playlists (oz dec 13, 2026): pregenerated from library
// groupings, same ids/names as daemon + wpf (sys:...). generated
// from _meta source/artist/suno_group -- no kv, always current
// with the library build. suno legacy = v45-originals group
// (present once _meta carries suno_group; older builds omit it
// and the legacy list is simply absent until next build).

const META = require('./_meta');

function systemPlaylists() {
  const byArtist = new Map();
  const bySc = new Map();
  const all = [], suno = [], legacy = [], published = [], yin = [], stems = [];
  const push = (map, key, id) => {
    if (!map.has(key)) map.set(key, []);
    map.get(key).push(id);
  };
  for (const [id, t] of Object.entries(META)) {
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
  const add = (id, name, tracks) => {
    if (tracks.length) out.push({ id, name, tracks, system: true });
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

function findSystemPlaylist(id) {
  return systemPlaylists().find((p) => p.id === id) || null;
}

module.exports = { systemPlaylists, findSystemPlaylist };
