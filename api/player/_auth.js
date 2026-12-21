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
// passkey login (_passkey.js) mints the same token; the passcode
// stays as the fallback + the enrollment bootstrap.
// responses: 200 { ok, token, expires_at } | 401 wrong passcode |
// 503 oz login not configured (env var missing).
//
// POST /api/player/auth/validate { oztoken } -> 200 { ok } | 401.
// sibling services (the pond /add login) trade a passkey-minted oz
// token for their own session cookie through this; the token is
// only ever checked, never echoed or logged.

const lib = require('./_lib');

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
  const sub = (req.query && req.query.sub)
    || (String(req.url || '').split('?')[0].endsWith('/validate')
      ? 'validate' : '');
  if (sub === 'validate') {
    const ok = await lib.validateOzToken(body.oztoken || body.token);
    return ok
      ? lib.sendJson(res, 200, { ok: true })
      : lib.sendError(res, 401, 'oz login required');
  }
  const verdict = lib.checkPasscode(body.passcode);
  if (verdict === 'unconfigured') return lib.sendError(res, 503, 'oz login not configured');
  if (verdict !== 'ok') return lib.sendError(res, 401, 'wrong passcode');
  if (!lib.kvConfigured()) return lib.sendError(res, 503, 'kv not configured');
  try {
    const { token, expires_at } = await lib.mintOzToken();
    return lib.sendJson(res, 200, { ok: true, token, expires_at });
  } catch (e) {
    return lib.sendError(res, e.status || 502, 'kv unavailable');
  }
};
