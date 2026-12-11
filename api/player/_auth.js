// POST /api/player/auth — log a device in as oz. public, no auth on
// consolidated dec 11, 2026: underscore module dispatched by router.js;
// the public url is unchanged (vercel.json rewrite).
// the endpoint itself (the passcode IS the auth): body { passcode }.
// the server SHA-256-compares it against env PLAYER_OZ_PASSCODE_HASH
// (set at deploy time — hash of the existing /add passcode; the value
// is never hardcoded, logged, or stored here). on match, the server
// mints a random session token, stores it in KV under
// player:sessions:<token> { created_at, expires_at } with a 30-day
// expiry, and returns it. the client keeps the token in localstorage
// (player:ozToken) and sends it with heartbeats + play/listen events
// while present; a log-out clears it. the token survives refresh; a
// new browser isn't oz until the passcode is entered there.
// responses: 200 { ok, token, expires_at } | 401 wrong passcode |
// 503 oz login not configured (env var missing).

const crypto = require('crypto');
const lib = require('./_lib');

module.exports = async (req, res) => {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return lib.sendError(res, 405, 'method not allowed');
  }
  const want = (process.env.PLAYER_OZ_PASSCODE_HASH || '').trim().toLowerCase();
  if (!want) return lib.sendError(res, 503, 'oz login not configured');
  let body;
  try {
    body = await lib.readJson(req);
  } catch (e) {
    return lib.sendError(res, e.status || 400, 'invalid json');
  }
  const passcode = String(body.passcode || '');
  if (!passcode) return lib.sendError(res, 401, 'wrong passcode');
  const got = crypto.createHash('sha256').update(passcode, 'utf8').digest('hex');
  let match = false;
  try {
    // constant-time compare; mismatched lengths can never match.
    if (got.length === want.length) {
      match = crypto.timingSafeEqual(Buffer.from(got, 'utf8'), Buffer.from(want, 'utf8'));
    }
  } catch (e) {
    match = false;
  }
  if (!match) return lib.sendError(res, 401, 'wrong passcode');
  if (!lib.kvConfigured()) return lib.sendError(res, 503, 'kv not configured');
  const token = crypto.randomBytes(24).toString('hex');
  const now = new Date();
  const expiresAt = new Date(now.getTime() + lib.OZ_TOKEN_TTL_SECONDS * 1000).toISOString();
  try {
    await lib.kv('SET', lib.SESSIONS_PREFIX + token, JSON.stringify({
      created_at: now.toISOString(),
      expires_at: expiresAt,
    }), 'EX', String(lib.OZ_TOKEN_TTL_SECONDS));
    return lib.sendJson(res, 200, { ok: true, token, expires_at: expiresAt });
  } catch (e) {
    return lib.sendError(res, e.status || 502, 'kv unavailable');
  }
};
