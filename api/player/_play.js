// POST /api/player/play — log one play. public, no auth (oz, Dec 7, 2026:
// consolidated dec 11, 2026: underscore module dispatched by router.js;
// the public url is unchanged (vercel.json rewrite).
// same standing as the music explorer's notes api; a passcode gate can
// come later). the 30-second threshold is enforced client-side in
// assets/player.js; the server validates the track id and the shape.
// body { track_id, listened_seconds, via? }.
// stores one json event on the player:plays list:
// { track_id, title, artist, source, ts, listened_seconds, via? }.
// via is only ever 'share': the client sends it when the session
// started on a direct link (/listen/, /playlist/, /track/, ?playing=),
// i.e. a visitor listen, not oz's own. the server accepts only that
// exact value and drops anything else, so a forged value can't relabel
// an event; events with no via are personal, which keeps the whole
// pre-share log personal with no migration.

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
  };
  // visitor listen, not oz's: only the exact value 'share' is accepted.
  if (body.via === 'share') event.via = 'share';
  // identity: a fingerprint sid with no valid oz token is a visitor
  // event; a valid oz token marks the event oz-personal (the token
  // itself is never stored). no identity fields at all is a legacy
  // pre-identity event — all oz, stays personal, no migration.
  if (lib.isSid(body.sid)) event.sid = body.sid;
  if (await lib.validateOzToken(body.oztoken)) event.oz = true;
  try {
    await lib.kv('LPUSH', lib.PLAYS_KEY, JSON.stringify(event));
    return lib.sendJson(res, 200, { ok: true });
  } catch (e) {
    return lib.sendError(res, e.status || 502, 'kv unavailable');
  }
};
