// /api/player/playlist — one playlist.
// consolidated dec 11, 2026: underscore module dispatched by router.js;
// the public url is unchanged (vercel.json rewrite).
// GET ?id= — full playlist { id, name, created_at, updated_at, tracks: [track_id] }.
// POST { id, action: 'add'|'remove', track_id } — add (no duplicates) or remove a track.
// DELETE ?id= — delete the playlist.
// public, no auth (same standing as /api/player/play, oz, Dec 7, 2026).

const lib = require('./_lib');
const META = require('./_meta');
const { findSystemPlaylistLive } = require('./_system-playlists');

const PLAYLIST_IDS_KEY = 'player:playlist_ids';
const playlistKey = (id) => `player:playlist:${id}`;
const ID_RE = /^pl_[a-z0-9]+$/;

async function load(id) {
  const raw = await lib.kv('GET', playlistKey(id));
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

module.exports = async (req, res) => {
  if (!lib.kvConfigured()) return lib.sendError(res, 503, 'kv not configured');
  if (req.method === 'GET') {
    const id = String((req.query && req.query.id) || '');
    if (id.startsWith('sys:')) {
      const sys = await findSystemPlaylistLive(id);
      if (!sys) return lib.sendError(res, 404, 'playlist not found');
      return lib.sendJson(res, 200, { ok: true, playlist: {
        id: sys.id, name: sys.name, system: true,
        track_count: sys.tracks.length, tracks: sys.tracks,
        ...(sys.total_count ? { total_count: sys.total_count } : {}),
      } });
    }
    if (!ID_RE.test(id)) return lib.sendError(res, 400, 'bad playlist id');
    try {
      const playlist = await load(id);
      if (!playlist) return lib.sendError(res, 404, 'playlist not found');
      return lib.sendJson(res, 200, { ok: true, playlist });
    } catch (e) {
      return lib.sendError(res, e.status || 502, 'kv unavailable');
    }
  }
  if (req.method === 'DELETE') {
    const id = String((req.query && req.query.id) || '');
    if (id.startsWith('sys:')) {
      const sys = await findSystemPlaylistLive(id);
      if (!sys) return lib.sendError(res, 404, 'playlist not found');
      return lib.sendJson(res, 200, { ok: true, playlist: {
        id: sys.id, name: sys.name, system: true,
        track_count: sys.tracks.length, tracks: sys.tracks,
        ...(sys.total_count ? { total_count: sys.total_count } : {}),
      } });
    }
    if (!ID_RE.test(id)) return lib.sendError(res, 400, 'bad playlist id');
    try {
      const playlist = await load(id);
      if (!playlist) return lib.sendError(res, 404, 'playlist not found');
      await lib.kvPipeline([
        ['DEL', playlistKey(id)],
        ['LREM', PLAYLIST_IDS_KEY, 0, id],
      ]);
      return lib.sendJson(res, 200, { ok: true, deleted: true });
    } catch (e) {
      return lib.sendError(res, e.status || 502, 'kv unavailable');
    }
  }
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'GET, POST, DELETE');
    return lib.sendError(res, 405, 'method not allowed');
  }
  let body;
  try {
    body = await lib.readJson(req);
  } catch (e) {
    return lib.sendError(res, e.status || 400, 'invalid json');
  }
  const id = String(body.id || '');
  if (!ID_RE.test(id)) return lib.sendError(res, 400, 'bad playlist id');
  const action = String(body.action || '');
  if (action !== 'add' && action !== 'remove') {
    return lib.sendError(res, 400, "action must be 'add' or 'remove'");
  }
  const trackId = String(body.track_id || '');
  if (!META[trackId]) {
    let known = false;
    try {
      const live = await require('./_ssr').getLibrary();
      known = Boolean(live && live.byId && live.byId.get(trackId));
    } catch (e) { /* baked snapshot stands */ }
    if (!known) return lib.sendError(res, 400, 'unknown track');
  }
  try {
    const playlist = await load(id);
    if (!playlist) return lib.sendError(res, 404, 'playlist not found');
    const tracks = Array.isArray(playlist.tracks) ? playlist.tracks : [];
    if (action === 'add') {
      if (tracks.indexOf(trackId) === -1) tracks.push(trackId);
    } else {
      const i = tracks.indexOf(trackId);
      if (i !== -1) tracks.splice(i, 1);
    }
    playlist.tracks = tracks;
    playlist.updated_at = new Date().toISOString();
    await lib.kv('SET', playlistKey(id), JSON.stringify(playlist));
    return lib.sendJson(res, 200, { ok: true, playlist });
  } catch (e) {
    return lib.sendError(res, e.status || 502, 'kv unavailable');
  }
};
