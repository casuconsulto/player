// POST /api/player/listen — log a chunk of listened time. public, no auth
// consolidated dec 11, 2026: underscore module dispatched by router.js;
// the public url is unchanged (vercel.json rewrite).
// (same standing as /api/player/play, oz, Dec 7, 2026). the client sends
// one of these on pause, on ended, and on pagehide, carrying only the
// seconds played since the last send. body { track_id, listened_seconds, via? }.
// stores one json event on the player:plays list, same shape as a play
// event plus type: 'listen':
// { track_id, title, artist, source, ts, listened_seconds, type: 'listen', via? }.
// via is only ever 'share' — see play.js: the client sends it when the
// session started on a direct link, and the server accepts only that
// exact value. stats counts a play only from type 'play' (or missing) events and sums
// listened_seconds across all events, so listen deltas add minutes without
// adding plays.

const lib = require('./_lib');
const META = require('./_meta');

module.exports = async (req, res) => {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return lib.sendError(res, 405, 'method not allowed');
  }
  let body;
  try {
    body = await lib.readJson(req);
  } catch (e) {
    return lib.sendError(res, e.status || 400, 'invalid json');
  }
  const trackId = String(body.track_id || '');
  const meta = META[trackId];
  if (!meta) return lib.sendError(res, 400, 'unknown track');
  const listened = Number(body.listened_seconds);
  if (!Number.isFinite(listened) || listened < 0 || listened > 86400) {
    return lib.sendError(res, 400, 'listened_seconds must be a number 0..86400');
  }
  if (!lib.kvConfigured()) return lib.sendError(res, 503, 'kv not configured');
  const event = {
    track_id: trackId,
    title: meta.title,
    artist: meta.artist,
    source: meta.source,
    ts: new Date().toISOString(),
    listened_seconds: Math.round(listened),
    type: 'listen',
  };
  // visitor listen, not oz's: only the exact value 'share' is accepted.
  if (body.via === 'share') event.via = 'share';
  // identity — same rule as play.js: a fingerprint sid with no valid
  // oz token is a visitor event; a valid token marks it oz-personal
  // (the token itself is never stored); no identity fields is legacy.
  if (lib.isSid(body.sid)) event.sid = body.sid;
  if (await lib.validateOzToken(body.oztoken)) event.oz = true;
  try {
    await lib.kv('LPUSH', lib.PLAYS_KEY, JSON.stringify(event));
    return lib.sendJson(res, 200, { ok: true });
  } catch (e) {
    return lib.sendError(res, e.status || 502, 'kv unavailable');
  }
};
