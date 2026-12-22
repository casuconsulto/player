// GET /api/player/playlists — list playlists (id, name, track count).
// consolidated dec 11, 2026: underscore module dispatched by router.js;
// the public url is unchanged (vercel.json rewrite).
// POST /api/player/playlists — create one. body { name }.
// public, no auth (same standing as /api/player/play, oz, Dec 7, 2026).
// kv keys:
//   player:playlist_ids — list of playlist ids, newest first.
//   player:playlist:<id> — json { id, name, created_at, updated_at, tracks: [track_id] }.

const crypto = require('crypto');
const lib = require('./_lib');
const { systemPlaylistsLive } = require('./_system-playlists');

const PLAYLIST_IDS_KEY = 'player:playlist_ids';
const playlistKey = (id) => `player:playlist:${id}`;

async function loadAll() {
  const ids = await lib.kv('LRANGE', PLAYLIST_IDS_KEY, 0, -1);
  if (!ids || !ids.length) return [];
  const rows = await lib.kv('MGET', ...ids.map(playlistKey));
  const out = [];
  (rows || []).forEach((raw) => {
    if (!raw) return;
    try {
      const p = JSON.parse(raw);
      out.push({
        id: p.id,
        name: p.name,
        track_count: (p.tracks || []).length,
        created_at: p.created_at,
        updated_at: p.updated_at,
      });
    } catch { /* skip bad entries */ }
  });
  return out;
}

module.exports = async (req, res) => {
  if (!lib.kvConfigured()) return lib.sendError(res, 503, 'kv not configured');
  if (req.method === 'GET') {
    try {
      const system = (await systemPlaylistsLive()).map((p) => ({
        id: p.id, name: p.name, track_count: p.tracks.length,
        system: true,
        ...(p.total_count ? { total_count: p.total_count } : {}),
      }));
      return lib.sendJson(res, 200,
        { ok: true, playlists: [...system, ...(await loadAll())] });
    } catch (e) {
      return lib.sendError(res, e.status || 502, 'kv unavailable');
    }
  }
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'GET, POST');
    return lib.sendError(res, 405, 'method not allowed');
  }
  let body;
  try {
    body = await lib.readJson(req);
  } catch (e) {
    return lib.sendError(res, e.status || 400, 'invalid json');
  }
  const name = String(body.name || '').trim();
  if (!name || name.length > 100) {
    return lib.sendError(res, 400, 'name must be 1..100 characters');
  }
  const now = new Date().toISOString();
  const id = 'pl_' + Date.now().toString(36) + crypto.randomBytes(4).toString('hex');
  const playlist = { id, name, created_at: now, updated_at: now, tracks: [] };
  try {
    await lib.kvPipeline([
      ['LPUSH', PLAYLIST_IDS_KEY, id],
      ['SET', playlistKey(id), JSON.stringify(playlist)],
    ]);
    return lib.sendJson(res, 201, { ok: true, playlist });
  } catch (e) {
    return lib.sendError(res, e.status || 502, 'kv unavailable');
  }
};
