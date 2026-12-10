// /api/player/command — the remote-control channel for /remote/.
// postMessage can't reach across devices, so the server is the
// middleman: the remote page POSTs a command, the playing session
// polls for it (GET) and obeys. oz-only both ways — a valid oz token
// (localstorage player:ozToken, minted by /api/player/auth) is
// required to send AND to receive; visitor sessions never see it.
//
// POST — body { token, cmd, ...args }. validates the token against
//   KV player:sessions:<token> (same lookup /api/player/now uses),
//   401 without one. stores ONE pending command under player:cmd:oz
//   { id, cmd, args, created_at }; a new command replaces the
//   pending one. unknown commands and bad args are 400 (fail fast
//   for the remote page — the shell also ignores unknown commands
//   defensively, never throws).
//   commands: play, pause, toggle, stop, next, prev,
//     seek ({seconds} relative or {position} absolute),
//     volume ({level} 0-1), mute ({muted} or toggle),
//     shuffle ({on} or toggle), repeat ({mode} or cycle).
// GET — ?oztoken=<token>. 401 without a valid token. returns the
//   pending command ONCE, then clears it ({ ok, cmd } — cmd null
//   when nothing is pending). a command older than ~60s is stale
//   and is never delivered (cleared on read). the take is a
//   GET+DEL pipeline in one round trip, so two polls can't both
//   deliver the same command.

const crypto = require('crypto');
const lib = require('./_lib');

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
};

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
  }
  return out;
}

async function handlePost(req, res) {
  let body;
  try {
    body = await lib.readJson(req);
  } catch (e) {
    return lib.sendError(res, e.status || 400, 'invalid json');
  }
  if (!lib.kvConfigured()) return lib.sendError(res, 503, 'kv not configured');
  if (!await lib.validateOzToken(body.token)) return lib.sendError(res, 401, 'oz login required');
  const cmd = String(body.cmd || '');
  if (!Object.prototype.hasOwnProperty.call(COMMANDS, cmd)) {
    return lib.sendError(res, 400, 'unknown command');
  }
  const args = validArgs(cmd, body);
  if (args === null) return lib.sendError(res, 400, 'bad args');
  const entry = {
    id: crypto.randomBytes(8).toString('hex'),
    cmd,
    args,
    created_at: new Date().toISOString(),
  };
  try {
    await lib.kv('SET', lib.CMD_OZ_KEY, JSON.stringify(entry));
    return lib.sendJson(res, 200, { ok: true, id: entry.id });
  } catch (e) {
    return lib.sendError(res, e.status || 502, 'kv unavailable');
  }
}

async function handleGet(req, res) {
  if (!lib.kvConfigured()) return lib.sendError(res, 503, 'kv not configured');
  if (!await lib.validateOzToken(req.query.oztoken)) return lib.sendError(res, 401, 'oz login required');
  let raw;
  try {
    // take-once: read + delete in one pipeline so a second poll
    // can't deliver the same command.
    const results = await lib.kvPipeline([['GET', lib.CMD_OZ_KEY], ['DEL', lib.CMD_OZ_KEY]]);
    raw = results[0];
  } catch (e) {
    return lib.sendError(res, e.status || 502, 'kv unavailable');
  }
  if (!raw) return lib.sendJson(res, 200, { ok: true, cmd: null });
  let entry;
  try {
    entry = JSON.parse(raw);
  } catch (e) {
    return lib.sendJson(res, 200, { ok: true, cmd: null });
  }
  // stale: older than ~60s means the playing session is gone or
  // never polled — never deliver a dead command (a pause from ten
  // minutes ago must not land on the next track).
  if (!entry || typeof entry.cmd !== 'string' || !entry.created_at
      || (Date.now() - Date.parse(entry.created_at)) > lib.CMD_MAX_AGE_MS) {
    return lib.sendJson(res, 200, { ok: true, cmd: null });
  }
  return lib.sendJson(res, 200, {
    ok: true,
    cmd: { id: entry.id, cmd: entry.cmd, args: entry.args || {}, created_at: entry.created_at },
  });
}

module.exports = async (req, res) => {
  if (req.method === 'POST') return handlePost(req, res);
  if (req.method === 'GET') return handleGet(req, res);
  res.setHeader('Allow', 'GET, POST');
  return lib.sendError(res, 405, 'method not allowed');
};
