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
//
// mcp dialogues + approval cards (dec 14, 2026; contract:
// laplaya-remote/docs/mcp-dialogues.md): every entry is tagged
// origin by credential — command key = 'mcp', oz token = 'remote'
// — and GET returns the tag, so the desktop daemon can gate
// mcp-origin commands behind an approval card (yes/no/other)
// while oz's own /remote/ commands never gate. cmd '__dialogue'
// (command key only) carries an arbitrary dialogue schema
// { title, body, fields, timeout_secs } validated here against
// the contract caps; its queue entry lives clamp(timeout,30,900)s
// instead of 60s so a card oz answers slowly still delivers.
// answers come back on the result channel:
//   POST /command/result { token, id, result } — oz token only
//     (the daemon holds it); kv player:cmd-result:<id> EX 600.
//   GET /command/result?id= — command key or oz token;
//     { ok, result|null } (null = not answered yet).
// dispatch: vercel rewrite adds ?sub=result; the api-box node
// service passes the raw path, so the handler sniffs both.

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

// dialogue schema caps (mcp-dialogues.md). validation here is the
// first of three (daemon, wpf core repeat it) — a malformed
// dialogue is refused, never rendered half-broken.
const DIALOGUE_CMD = '__dialogue';
const DIALOGUE_TITLE_MAX = 200;
const DIALOGUE_BODY_MAX = 4000;
const DIALOGUE_FIELDS_MAX = 12;
const DIALOGUE_OPTIONS_MAX = 24;
const DIALOGUE_LABEL_MAX = 200;
const DIALOGUE_OPTION_MAX = 200;
const DIALOGUE_FIELD_ID_RE = /^[a-z0-9_-]{1,64}$/;
const DIALOGUE_FIELD_TYPES = ['text', 'choice', 'yes-no-other'];
const DIALOGUE_TIMEOUT_MIN = 30;
const DIALOGUE_TIMEOUT_MAX = 900;
const DIALOGUE_TIMEOUT_DEFAULT = 300;
const RESULT_TTL_SECONDS = 600;
const RESULT_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const RESULT_MAX_BYTES = 16 * 1024;

function clampDialogueTimeout(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return DIALOGUE_TIMEOUT_DEFAULT;
  }
  return Math.min(DIALOGUE_TIMEOUT_MAX,
    Math.max(DIALOGUE_TIMEOUT_MIN, Math.round(value)));
}

// validate + normalize a __dialogue body into args, or null.
// only contract keys survive; anything else is dropped, not stored.
function validDialogue(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  if (typeof body.title !== 'string'
      || body.title.length < 1
      || body.title.length > DIALOGUE_TITLE_MAX) return null;
  const out = { title: body.title, body: '', fields: [] };
  if (body.body !== undefined) {
    if (typeof body.body !== 'string'
        || body.body.length > DIALOGUE_BODY_MAX) return null;
    out.body = body.body;
  }
  if (body.fields !== undefined) {
    if (!Array.isArray(body.fields)
        || body.fields.length > DIALOGUE_FIELDS_MAX) return null;
    const seen = new Set();
    for (const field of body.fields) {
      if (!field || typeof field !== 'object' || Array.isArray(field)) return null;
      if (typeof field.id !== 'string'
          || !DIALOGUE_FIELD_ID_RE.test(field.id)
          || seen.has(field.id)) return null;
      seen.add(field.id);
      if (typeof field.label !== 'string'
          || field.label.length < 1
          || field.label.length > DIALOGUE_LABEL_MAX) return null;
      if (!DIALOGUE_FIELD_TYPES.includes(field.type)) return null;
      const clean = { id: field.id, label: field.label, type: field.type };
      if (field.required !== undefined) {
        if (typeof field.required !== 'boolean') return null;
        clean.required = field.required;
      }
      if (field.type === 'text') {
        if (field.placeholder !== undefined) {
          if (typeof field.placeholder !== 'string'
              || field.placeholder.length > DIALOGUE_LABEL_MAX) return null;
          clean.placeholder = field.placeholder;
        }
        if (field.multiline !== undefined) {
          if (typeof field.multiline !== 'boolean') return null;
          clean.multiline = field.multiline;
        }
      } else if (field.type === 'choice') {
        if (!Array.isArray(field.options)
            || field.options.length < 1
            || field.options.length > DIALOGUE_OPTIONS_MAX) return null;
        for (const option of field.options) {
          if (typeof option !== 'string'
              || option.length < 1
              || option.length > DIALOGUE_OPTION_MAX) return null;
        }
        clean.options = field.options.slice();
      }
      out.fields.push(clean);
    }
  }
  if (body.timeout_secs !== undefined
      && (typeof body.timeout_secs !== 'number'
        || !Number.isFinite(body.timeout_secs))) return null;
  out.timeout_secs = clampDialogueTimeout(body.timeout_secs);
  return out;
}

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
  return entries.filter((entry) => {
    if (!entry || typeof entry.cmd !== 'string' || !entry.created_at) {
      return false;
    }
    // per-entry staleness: dialogues carry max_age_ms from their
    // timeout (up to 900s); everything else (and legacy entries
    // without the field) keeps the 60s bound.
    const maxAge = (typeof entry.max_age_ms === 'number'
      && Number.isFinite(entry.max_age_ms) && entry.max_age_ms > 0)
      ? entry.max_age_ms : lib.CMD_MAX_AGE_MS;
    return (now - Date.parse(entry.created_at)) <= maxAge;
  });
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
  // the credential that authenticated IS the origin tag: command
  // key = mcp (gated by the desktop daemon), oz token = remote
  // (oz's own page, never gated). key wins if both are presented.
  const viaKey = validCommandKey(req, body);
  if (!viaKey && !await lib.validateOzToken(body.token)) {
    return lib.sendError(res, 401, 'oz login or command key required');
  }
  const origin = viaKey ? 'mcp' : 'remote';
  const cmd = String(body.cmd || '');
  let args;
  if (cmd === DIALOGUE_CMD) {
    // dialogues are an agent surface; oz's remote page has no
    // business asking oz questions through his own session.
    if (!viaKey) return lib.sendError(res, 403, 'dialogue requires command key');
    args = validDialogue(body);
    if (args === null) return lib.sendError(res, 400, 'bad dialogue');
  } else {
    if (!Object.prototype.hasOwnProperty.call(COMMANDS, cmd)) {
      return lib.sendError(res, 400, 'unknown command');
    }
    args = validArgs(cmd, body);
    if (args === null) return lib.sendError(res, 400, 'bad args');
  }
  // session targeting (dec 13): resolve target against the device
  // registry now; absent = most recently active oz session.
  const resolved = sessions.resolveTarget(await sessions.readRegistry(), body.target);
  const entry = {
    id: crypto.randomBytes(8).toString('hex'),
    cmd,
    args,
    origin,
    // dialogue entries live for their (clamped) timeout so a card
    // answered minutes later still counts as delivered; normal
    // commands keep the 60s staleness bound.
    max_age_ms: cmd === DIALOGUE_CMD
      ? args.timeout_secs * 1000 : lib.CMD_MAX_AGE_MS,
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
    id: entry.id, cmd: entry.cmd, args: entry.args || {},
    // legacy entries predate the tag; they expire in 60s either
    // way, and non-mcp is the ungated default.
    origin: entry.origin === 'mcp' ? 'mcp' : 'remote',
    max_age_ms: entry.max_age_ms || lib.CMD_MAX_AGE_MS,
    created_at: entry.created_at,
  }));
  return lib.sendJson(res, 200, {
    ok: true,
    cmds,
    // pre-queue clients read { cmd }; keep the alias during the
    // transition so a cached shell still obeys the first command.
    cmd: cmds.length ? cmds[0] : null,
  });
}

// ---- result channel -------------------------------------------------
// the daemon posts the answer (approval decision / dialogue
// answers) here with oz's token; casu-mcp polls it back with the
// command key. neither side needs the other's credential.

async function handleResultPost(req, res) {
  let body;
  try {
    body = await lib.readJson(req);
  } catch (e) {
    return lib.sendError(res, e.status || 400, 'invalid json');
  }
  if (!lib.kvConfigured()) return lib.sendError(res, 503, 'kv not configured');
  // oz token only — the command key must never forge an answer.
  if (!await lib.validateOzToken(body.token)) {
    return lib.sendError(res, 401, 'oz login required');
  }
  if (typeof body.id !== 'string' || !RESULT_ID_RE.test(body.id)) {
    return lib.sendError(res, 400, 'bad id');
  }
  if (!body.result || typeof body.result !== 'object'
      || Array.isArray(body.result)) {
    return lib.sendError(res, 400, 'bad result');
  }
  const stored = JSON.stringify(body.result);
  if (stored.length > RESULT_MAX_BYTES) {
    return lib.sendError(res, 400, 'result too large');
  }
  try {
    await lib.kv('SET', lib.CMD_RESULT_PREFIX + body.id, stored,
      'EX', RESULT_TTL_SECONDS);
  } catch (e) {
    return lib.sendError(res, e.status || 502, 'kv unavailable');
  }
  return lib.sendJson(res, 200, { ok: true, id: body.id });
}

async function handleResultGet(req, res) {
  if (!lib.kvConfigured()) return lib.sendError(res, 503, 'kv not configured');
  // command key (bearer header or ?command_key=) or oz token
  // (?oztoken= / ?token= / bearer). key first, no kv round trip.
  const query = req.query || {};
  let authed = validCommandKey(req, query);
  if (!authed) {
    const auth = req.headers
      && (req.headers.authorization || req.headers.Authorization);
    const bearer = (typeof auth === 'string' && auth.startsWith('Bearer '))
      ? auth.slice('Bearer '.length) : null;
    authed = await lib.validateOzToken(query.oztoken || query.token || bearer);
  }
  if (!authed) return lib.sendError(res, 401, 'oz login or command key required');
  if (typeof query.id !== 'string' || !RESULT_ID_RE.test(query.id)) {
    return lib.sendError(res, 400, 'bad id');
  }
  let raw;
  try {
    raw = await lib.kv('GET', lib.CMD_RESULT_PREFIX + query.id);
  } catch (e) {
    return lib.sendError(res, e.status || 502, 'kv unavailable');
  }
  let result = null;
  if (raw) {
    try { result = JSON.parse(raw); } catch (e) { result = null; }
  }
  return lib.sendJson(res, 200, { ok: true, result });
}

function isResultRequest(req) {
  if (req.query && req.query.sub === 'result') return true;
  try {
    const pathname = new URL(req.url || '/', 'http://localhost').pathname;
    return pathname.endsWith('/command/result');
  } catch (e) {
    return false;
  }
}

const handler = async (req, res) => {
  if (isResultRequest(req)) {
    if (req.method === 'POST') return handleResultPost(req, res);
    if (req.method === 'GET') return handleResultGet(req, res);
    res.setHeader('Allow', 'GET, POST');
    return lib.sendError(res, 405, 'method not allowed');
  }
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
handler.DIALOGUE_CMD = DIALOGUE_CMD;
handler.validDialogue = validDialogue;
handler.clampDialogueTimeout = clampDialogueTimeout;
handler.RESULT_TTL_SECONDS = RESULT_TTL_SECONDS;

module.exports = handler;
