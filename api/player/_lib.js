// api/player/_lib.js — shared helpers for the player api.
// mirrors api/music/_lib.js in structure: zero dependencies, kv goes
// through the upstash rest api with global fetch. no auth on the play
// endpoint by design (oz, Dec 7, 2026) — same standing as the music
// explorer's notes api; a passcode gate can come later.
//
// env:
//   KV_REST_API_URL / UPSTASH_REDIS_REST_URL
//   KV_REST_API_TOKEN / UPSTASH_REDIS_REST_TOKEN
// kv keys (shared hardchats-kv store, player: prefix):
//   player:plays — list of json play + listen events, newest first (LPUSH).
//   play events: { track_id, title, artist, source, ts, listened_seconds }
//   (type missing or 'play'). listen events add type: 'listen' and carry a
//   delta of seconds played since the last send; they add minutes, not plays.
//   player:playlist_ids — list of playlist ids, newest first.
//   player:playlist:<id> — json { id, name, created_at, updated_at, tracks: [track_id] }.
//   player:sessions:<token> — json { created_at, expires_at } for an oz
//     login token (see api/player/auth.js), ex 30 days.
//   player:now:oz — json now-playing state for oz (oz-token heartbeats
//     only — a fingerprint heartbeat must never overwrite it).
//   player:now:<sid> — json now-playing state for one fingerprint
//     session. now-playing values are { track_id, title, artist,
//     source, is_playing, started_at, position, duration, last_seen }.
//   player:event-id:<id> — dedupe mark for one ingested event
//     (batch ingest, _events.js), SET NX EX 90 days. events
//     themselves land on player:plays with event_id + client_ts +
//     received_at added; ts = client_ts for day attribution.
//   player:remix:<track_id> — remix-button cooldown mark
//     (_remix.js), SET NX EX 300; rolled back on upstream failure.
//   player:cmd:oz — ordered queue of pending remote-control
//     commands for oz's playing session (see api/player/_command.js):
//     JSON array of { id, cmd, args, created_at }, cap 20. senders
//     append (/remote/ with oz token, MCP endpoint with scoped
//     PLAYER_COMMAND_KEY); the playing session takes the whole
//     queue once (GET deletes it, oz token only) and commands older
//     than ~60s are stale and never delivered.
// identity (Dec 9, 2026): every browser carries a fingerprint `sid`
// (random uuid, minted client-side, localstorage player:session) and
// sends it with every play/listen/heartbeat event; a device logged in
// as oz also sends its token (`oztoken`, localstorage player:ozToken).
// an event is oz-personal when it carries a valid oz token, or when it
// has no identity fields at all (legacy pre-identity events — all oz,
// from before sharing/identity existed). an event with a fingerprint
// sid and no valid oz token is a visitor event; via:'share' also marks
// a visitor session. the token itself is never stored on an event —
// only the boolean `oz: true` marker, for auditability.

const crypto = require('crypto');

const MAX_BODY_BYTES = 256 * 1024;
const PLAYS_KEY = 'player:plays';
const PLAYS_READ_CAP = 20000;
const SESSIONS_PREFIX = 'player:sessions:';
const HANDOFF_PREFIX = 'player:handoff:'; // one-time auto-login codes, sha256-keyed, EX 60 (see _handoff.js)
const NOW_OZ_KEY = 'player:now:oz';
const NOW_PREFIX = 'player:now:';
const CMD_OZ_KEY = 'player:cmd:oz';
const CMD_RESULT_PREFIX = 'player:cmd-result:'; // approval/dialogue answers, SET EX 600 (see _command.js)
const EVENT_ID_PREFIX = 'player:event-id:'; // dedupe marks, SET NX EX 90d (see _events.js)
const PASSKEY_CREDENTIALS_KEY = 'player:passkey:credentials'; // json registry (see _passkey.js)
const PASSKEY_CHALLENGE_PREFIX = 'player:passkey:challenge:'; // sha256(challenge) -> json, EX 300, GETDEL
const CMD_MAX_AGE_MS = 60 * 1000; // a pending command older than ~60s is stale, never delivered
const OZ_TOKEN_TTL_SECONDS = 30 * 24 * 3600; // 30 days
const NOW_STALE_MS = 90 * 1000; // no heartbeat for ~90s: not playing

function isSid(value) {
  return typeof value === 'string' && value.length >= 1 && value.length <= 128;
}

async function validateOzToken(token) {
  if (typeof token !== 'string' || token.length < 16 || token.length > 128) return false;
  if (!/^[0-9a-f]+$/.test(token)) return false;
  let raw;
  try {
    raw = await kv('GET', SESSIONS_PREFIX + token);
  } catch (e) {
    return false;
  }
  if (!raw) return false;
  try {
    const sess = JSON.parse(raw);
    if (!sess || typeof sess.expires_at !== 'string') return false;
    return Date.parse(sess.expires_at) > Date.now();
  } catch (e) {
    return false;
  }
}

// scoped machine credentials for the command channel (POST only
// in _command; the command key also covers the radio queue-next
// intent, dec 17 2026 — same auth, one implementation). env
// unset/empty disables a key entirely: an absent key must never
// match an absent env.
//   PLAYER_COMMAND_KEY — mcp/agent surface; entries origin=mcp,
//     approval-carded by the desktop daemon.
//   PLAYER_TCPBOT_KEY — tcpbot :music relay (oz dec 17 2026
//     14:28 cst: "music requests no approval relay api same
//     daemon"); entries origin=remote via=tcpbot, never carded,
//     music commands only (enforced in _command). separate key
//     so tcpbot never holds the mcp credential (or oz's token)
//     and either can rotate without touching the other.
function validScopedKey(req, body, envName, bodyField) {
  const expected = process.env[envName] || '';
  if (!expected) return false;
  let presented = '';
  const auth = req && req.headers
    && (req.headers.authorization || req.headers.Authorization);
  if (typeof auth === 'string' && auth.startsWith('Bearer ')) {
    presented = auth.slice('Bearer '.length);
  } else if (body && typeof body[bodyField] === 'string') {
    presented = body[bodyField];
  }
  if (!presented) return false;
  const a = Buffer.from(presented);
  const b = Buffer.from(expected);
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function validCommandKey(req, body) {
  return validScopedKey(req, body, 'PLAYER_COMMAND_KEY', 'command_key');
}

function validTcpbotKey(req, body) {
  return validScopedKey(req, body, 'PLAYER_TCPBOT_KEY', 'tcpbot_key');
}

// oz passcode check, shared by _auth (passcode login) and _passkey
// (enrollment bootstrap gate) so the two can never drift.
// -> 'ok' | 'wrong' | 'unconfigured' (env hash missing).
function checkPasscode(passcode) {
  const want = (process.env.PLAYER_OZ_PASSCODE_HASH || '').trim().toLowerCase();
  if (!want) return 'unconfigured';
  const given = String(passcode || '');
  if (!given) return 'wrong';
  const got = crypto.createHash('sha256').update(given, 'utf8').digest('hex');
  if (got.length !== want.length) return 'wrong';
  return crypto.timingSafeEqual(Buffer.from(got, 'utf8'), Buffer.from(want, 'utf8'))
    ? 'ok' : 'wrong';
}

// mint the oz session token every login path returns (passcode and
// passkey mint the SAME token shape into the SAME store key).
// caller checks kvConfigured() first. -> { token, expires_at }
async function mintOzToken() {
  const token = crypto.randomBytes(24).toString('hex');
  const now = new Date();
  const expiresAt = new Date(now.getTime() + OZ_TOKEN_TTL_SECONDS * 1000).toISOString();
  await kv('SET', SESSIONS_PREFIX + token, JSON.stringify({
    created_at: now.toISOString(),
    expires_at: expiresAt,
  }), 'EX', String(OZ_TOKEN_TTL_SECONDS));
  return { token, expires_at: expiresAt };
}

function kvConfig() {
  const url = (process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL || '').replace(/\/$/, '');
  const token = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN || '';
  return { url, token };
}

function kvConfigured() {
  if (process.env.PLAYER_STORE_FILE) return true;
  const { url, token } = kvConfig();
  return Boolean(url && token);
}

async function kvPipeline(commands) {
  // api-box service: local file store instead of upstash rest
  // (docs/api-box-migration.md). same command surface, same handlers.
  if (process.env.PLAYER_STORE_FILE) return require('./_store').pipeline(commands);
  const { url, token } = kvConfig();
  if (!url || !token) throw Object.assign(new Error('kv not configured'), { status: 503 });
  const res = await fetch(`${url}/pipeline`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(commands),
  });
  if (!res.ok) throw Object.assign(new Error(`kv pipeline failed: ${res.status}`), { status: 502 });
  const data = await res.json();
  if (data.error) throw Object.assign(new Error(`kv error: ${data.error}`), { status: 502 });
  return (Array.isArray(data) ? data : [data]).map((r) => (r && 'result' in r ? r.result : r));
}

async function kv(...command) {
  const [result] = await kvPipeline([command]);
  return result;
}

function sendJson(res, status, obj) {
  res.setHeader('Content-Type', 'application/json');
  res.setHeader('Cache-Control', 'no-store');
  res.status(status).json(obj);
}

function sendError(res, status, message) {
  sendJson(res, status, { ok: false, error: message });
}

async function readJson(req, maxBytes = MAX_BODY_BYTES) {
  if (req.body !== undefined && req.body !== null) {
    if (typeof req.body === 'string') return req.body ? JSON.parse(req.body) : {};
    if (typeof req.body === 'object') return req.body;
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > maxBytes) throw Object.assign(new Error('body too large'), { status: 413 });
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8');
  if (!raw) return {};
  return JSON.parse(raw);
}

module.exports = {
  MAX_BODY_BYTES, PLAYS_KEY, PLAYS_READ_CAP,
  SESSIONS_PREFIX, HANDOFF_PREFIX, NOW_OZ_KEY, NOW_PREFIX,
  CMD_OZ_KEY, CMD_RESULT_PREFIX, CMD_MAX_AGE_MS, EVENT_ID_PREFIX,
  PASSKEY_CREDENTIALS_KEY, PASSKEY_CHALLENGE_PREFIX,
  OZ_TOKEN_TTL_SECONDS, NOW_STALE_MS,
  isSid, validateOzToken, validCommandKey, validTcpbotKey,
  checkPasscode, mintOzToken,
  kv, kvPipeline, kvConfigured,
  sendJson, sendError, readJson,
};
