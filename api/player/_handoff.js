// POST /api/player/handoff — one-time auto-login handoff (dec 13, 2026).
//
// why: the desktop remote (laplaya-remote) launches an embedded
// la.playa window in the background. that window must log in as oz
// without oz typing the passcode into it, and without the oz token
// ever riding a url (command line, history, logs). so:
//
//   1. remote, holding a valid oz token: POST { token }
//      -> { ok, code, expires_in }  (code: 128-bit random, 60s,
//         single-use; only its sha256 is stored, in KV under
//         player:handoff:<hash> { token, expires_at }, EX 60)
//   2. remote launches the window at /#oz-handoff=<code>
//      (fragment: never sent to the server, stripped by the page
//      via history.replaceState before anything else reads it)
//   3. page: POST { code } -> { ok, token }
//      exchange is GETDEL: atomic, so a code works exactly once
//      even under racing requests. expired/unknown/used -> 401.
//
// the code in the process command line is worthless after 60s or
// first use, whichever comes first. the token itself never appears
// in a url anywhere in this flow.
'use strict';

const crypto = require('crypto');
const lib = require('./_lib');

const HANDOFF_TTL_SECONDS = 60;

function codeKey(code) {
  return lib.HANDOFF_PREFIX +
    crypto.createHash('sha256').update(code, 'utf8').digest('hex');
}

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
  if (!lib.kvConfigured()) return lib.sendError(res, 503, 'kv not configured');

  // mint: a valid oz token buys one short-lived code
  if (typeof body.token === 'string' && body.token) {
    if (!(await lib.validateOzToken(body.token)))
      return lib.sendError(res, 401, 'invalid token');
    const code = crypto.randomBytes(16).toString('hex');
    const expiresAt = new Date(Date.now() + HANDOFF_TTL_SECONDS * 1000);
    try {
      await lib.kv('SET', codeKey(code), JSON.stringify({
        token: body.token,
        expires_at: expiresAt.toISOString(),
      }), 'EX', String(HANDOFF_TTL_SECONDS));
    } catch (e) {
      return lib.sendError(res, e.status || 502, 'kv unavailable');
    }
    return lib.sendJson(res, 200, {
      ok: true, code, expires_in: HANDOFF_TTL_SECONDS,
    });
  }

  // exchange: code -> token, exactly once (GETDEL is atomic)
  if (typeof body.code === 'string' && body.code) {
    if (!/^[0-9a-f]{32}$/.test(body.code))
      return lib.sendError(res, 401, 'invalid code');
    let raw;
    try {
      raw = await lib.kv('GETDEL', codeKey(body.code));
    } catch (e) {
      return lib.sendError(res, e.status || 502, 'kv unavailable');
    }
    if (!raw) return lib.sendError(res, 401, 'invalid or expired code');
    let rec;
    try { rec = JSON.parse(raw); } catch (e) { rec = null; }
    if (!rec || typeof rec.token !== 'string' ||
        Date.parse(rec.expires_at) <= Date.now())
      return lib.sendError(res, 401, 'invalid or expired code');
    // the underlying session may have been revoked/expired meanwhile
    if (!(await lib.validateOzToken(rec.token)))
      return lib.sendError(res, 401, 'session no longer valid');
    return lib.sendJson(res, 200, { ok: true, token: rec.token });
  }

  return lib.sendError(res, 400, 'token or code required');
};
