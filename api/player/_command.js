// /api/player/command — the remote-control channel.
// consolidated dec 11, 2026: underscore module dispatched by router.js;
// the public url is unchanged (vercel.json rewrite).
// postMessage can't reach across devices, so the server is the
// middleman: a sender POSTs a command, oz's playing session polls
// for it (GET) and obeys. senders: the /remote/ page (oz token) and
// the player MCP endpoint (scoped command key, dec 11, 2026 — oz
// asked to drive his logged-in session from MCP: "change a song to
// a specific one"). receiving is oz-token-only, always: a valid oz
// token (localstorage player:ozToken, minted by /api/player/auth)
// is required to GET; visitor sessions never see commands, and the
// command key can never receive.
//
// POST — body { cmd, ...args } plus ONE of two credentials:
//   - { token } — oz session token, validated against KV
//     player:sessions:<token> (the /remote/ page path), or
//   - the scoped machine credential: `Authorization: Bearer <key>`
//     header or { command_key } body field, matched timing-safe
//     against env PLAYER_COMMAND_KEY. least-privilege: the MCP
//     server can send commands without holding oz's session token.
//     if the env var is unset/empty, key auth is disabled entirely
//     (no empty-string match). POST only — never accepted on GET.
//   auth is checked before command validation: bad auth is 401
//   even for an unknown command. unknown commands / bad args: 400.
//   commands append to a small ordered queue under KV
//   player:cmd:oz (JSON array of { id, cmd, args, created_at },
//   cap 20, oldest dropped) so play-then-queue doesn't lose the
//   first command. response { ok, id, queued }.
//   commands: play, pause, toggle, stop, next, prev,
//     seek ({seconds} relative or {position} absolute),
//     volume ({level} 0-1), mute ({muted} or toggle),
//     shuffle ({on} or toggle), repeat ({mode} or cycle),
//     play-track ({track_id, title?} — play that track now),
//     queue ({track_id, title?, next?} — append to queue, or
//       play-next when next is true).
//   track_id: non-empty string, ≤128 chars. the server doesn't
//   know the library; the client validates existence and ignores
//   unknown ids with a toast. title is display-only (toast text).
// GET — ?oztoken=<token>. 401 without a valid oz token (command
//   key is NOT accepted here). returns every non-stale pending
//   command in order and clears the queue ({ ok, cmds: [...],
//   cmd: <first or null, for pre-queue clients> }). a command
//   older than ~60s is stale and is never delivered (dropped on
//   read and on append). the take is a GET+DEL pipeline in one
//   round trip, so two polls can't both deliver the same command.
//   the playing session polls every ~5s, so delivery latency is
//   up to ~5s (longer if the tab is backgrounded/throttled).

const crypto = require('crypto');
const lib = require('./_lib');
const sessions = require('./_sessions');

const COMMANDS = {
  play: [],
  pause: [],
  toggle: [],
  stop: [],
  next: [],
  prev: [],
  seek: ['seconds', 'position'],
  volume: ['level'],
  mute: ['muted'],
  shuffle: ['on'],
  repeat: ['mode'],
  'play-track': ['track_id', 'title'],
  queue: ['track_id', 'title', 'next'],
};

const QUEUE_CAP = 20;
const TRACK_ID_MAX = 128;
const TITLE_MAX = 200;

function validArgs(cmd, args) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return {};
  const out = {};
  if (cmd === 'seek') {
    if (typeof args.seconds === 'number' && Number.isFinite(args.seconds)) out.seconds = args.seconds;
    else if (typeof args.position === 'number' && Number.isFinite(args.position)) out.position = args.position;
    else return null;
  } else if (cmd === 'volume') {
    if (typeof args.level !== 'number' || !Number.isFinite(args.level)) return null;
    out.level = Math.min(1, Math.max(0, args.level));
  } else if (cmd === 'mute') {
    if (args.muted !== undefined) {
      if (typeof args.muted !== 'boolean') return null;
      out.muted = args.muted;
    }
  } else if (cmd === 'shuffle') {
    if (args.on !== undefined) {
      if (typeof args.on !== 'boolean') return null;
      out.on = args.on;
    }
  } else if (cmd === 'repeat') {
    if (args.mode !== undefined) {
      if (args.mode !== 'off' && args.mode !== 'all' && args.mode !== 'one') return null;
      out.mode = args.mode;
    }
  } else if (cmd === 'play-track' || cmd === 'queue') {
    if (typeof args.track_id !== 'string'
        || args.track_id.length < 1
        || args.track_id.length > TRACK_ID_MAX) return null;
    out.track_id = args.track_id;
    if (args.title !== undefined) {
      if (typeof args.title !== 'string') return null;
      out.title = args.title.slice(0, TITLE_MAX);
    }
    if (cmd === 'queue' && args.next !== undefined) {
      if (typeof args.next !== 'boolean') return null;
      out.next = args.next;
    }
  }
  return out;
}

// scoped machine credential (POST only). env unset/empty disables
// it entirely — an absent key must never match an absent env.
function validCommandKey(req, body) {
  const expected = process.env.PLAYER_COMMAND_KEY || '';
  if (!expected) return false;
  let presented = '';
  const auth = req.headers && (req.headers.authorization || req.headers.Authorization);
  if (typeof auth === 'string' && auth.startsWith('Bearer ')) {
    presented = auth.slice('Bearer '.length);
  } else if (body && typeof body.command_key === 'string') {
    presented = body.command_key;
  }
  if (!presented) return false;
  const a = Buffer.from(presented);
  const b = Buffer.from(expected);
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

// stored queue: JSON array of entries. tolerate the pre-queue
// single-object shape (one pending command) during transition.
function parseQueue(raw) {
  if (!raw) return [];
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (e) {
    return [];
  }
  if (Array.isArray(parsed)) return parsed;
  if (parsed && typeof parsed === 'object' && typeof parsed.cmd === 'string') {
    return [parsed];
  }
  return [];
}

function freshEntries(entries, now) {
  return entries.filter((entry) => entry
    && typeof entry.cmd === 'string'
    && entry.created_at
    && (now - Date.parse(entry.created_at)) <= lib.CMD_MAX_AGE_MS);
}

async function handlePost(req, res) {
  let body;
  try {
    body = await lib.readJson(req);
  } catch (e) {
    return lib.sendError(res, e.status || 400, 'invalid json');
  }
  if (!lib.kvConfigured()) return lib.sendError(res, 503, 'kv not configured');
  // auth before validation: a bad credential learns nothing about
  // the command set. key first (no KV round trip), token second.
  if (!validCommandKey(req, body)
      && !await lib.validateOzToken(body.token)) {
    return lib.sendError(res, 401, 'oz login or command key required');
  }
  const cmd = String(body.cmd || '');
  if (!Object.prototype.hasOwnProperty.call(COMMANDS, cmd)) {
    return lib.sendError(res, 400, 'unknown command');
  }
  const args = validArgs(cmd, body);
  if (args === null) return lib.sendError(res, 400, 'bad args');
  // session targeting (dec 13): resolve target against the device
  // registry now; absent = most recently active oz session.
  const resolved = sessions.resolveTarget(await sessions.readRegistry(), body.target);
  const entry = {
    id: crypto.randomBytes(8).toString('hex'),
    cmd,
    args,
    created_at: new Date().toISOString(),
    ...(resolved.broadcast ? { broadcast: true } : {}),
    ...(resolved.sid ? { target_sid: resolved.sid } : {}),
    ...(resolved.unresolved !== undefined ? { unresolved: resolved.unresolved } : {}),
  };
  try {
    // append to the ordered queue (read-modify-write; senders are
    // one remote page + one MCP endpoint, so a lost race between
    // two simultaneous POSTs is acceptable — the cap and the 60s
    // staleness bound the damage either way).
    const existing = freshEntries(
      parseQueue(await lib.kv('GET', lib.CMD_OZ_KEY)), Date.now());
    existing.push(entry);
    const queue = existing.slice(-QUEUE_CAP);
    await lib.kv('SET', lib.CMD_OZ_KEY, JSON.stringify(queue));
    return lib.sendJson(res, 200, { ok: true, id: entry.id, queued: queue.length, target: resolved });
  } catch (e) {
    return lib.sendError(res, e.status || 502, 'kv unavailable');
  }
}

async function handleGet(req, res) {
  if (!lib.kvConfigured()) return lib.sendError(res, 503, 'kv not configured');
  // receiving is oz-token-only. the command key is deliberately
  // not consulted here — it can send, never receive.
  if (!await lib.validateOzToken(req.query.oztoken)) return lib.sendError(res, 401, 'oz login required');
  // presence registration: this poller is a device session.
  const sid = lib.isSid(req.query.sid) ? req.query.sid : null;
  const deviceClass = sessions.cleanClass(req.query.class, req.headers && req.headers['user-agent']);
  if (sid) {
    await sessions.touchSession(sid,
      { label: req.query.label, device_class: deviceClass }, 'poll');
  }
  let raw;
  try {
    raw = await lib.kv('GET', lib.CMD_OZ_KEY);
  } catch (e) {
    return lib.sendError(res, e.status || 502, 'kv unavailable');
  }
  // stale: older than ~60s means the playing session is gone or
  // never polled — never deliver a dead command (a pause from ten
  // minutes ago must not land on the next track).
  // targeting: take only entries addressed to this session (or
  // broadcast / unresolved-matching / legacy untargeted when the
  // poller sends no sid); the rest stay queued for their session.
  const fresh = freshEntries(parseQueue(raw), Date.now());
  const mine = [];
  const keep = [];
  for (const entry of fresh) {
    const take = !sid && !entry.target_sid && !entry.broadcast
      ? true
      : sessions.deliverableTo(entry, sid, deviceClass);
    (take ? mine : keep).push(entry);
  }
  try {
    if (keep.length) await lib.kv('SET', lib.CMD_OZ_KEY, JSON.stringify(keep));
    else if (fresh.length) await lib.kv('DEL', lib.CMD_OZ_KEY);
  } catch (e) { /* delivery still proceeds; staleness bounds dupes */ }
  const cmds = mine.map((entry) => ({
    id: entry.id, cmd: entry.cmd, args: entry.args || {}, created_at: entry.created_at,
  }));
  return lib.sendJson(res, 200, {
    ok: true,
    cmds,
    // pre-queue clients read { cmd }; keep the alias during the
    // transition so a cached shell still obeys the first command.
    cmd: cmds.length ? cmds[0] : null,
  });
}

const handler = async (req, res) => {
  if (req.method === 'POST') return handlePost(req, res);
  if (req.method === 'GET') return handleGet(req, res);
  res.setHeader('Allow', 'GET, POST');
  return lib.sendError(res, 405, 'method not allowed');
};

// exported for tests/command.test.js (router only calls the handler)
handler.COMMANDS = COMMANDS;
handler.QUEUE_CAP = QUEUE_CAP;
handler.validArgs = validArgs;
handler.validCommandKey = validCommandKey;
handler.parseQueue = parseQueue;
handler.freshEntries = freshEntries;

module.exports = handler;
