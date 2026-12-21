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
// POST — body { cmd, ...args } plus ONE of three credentials:
//   - { token } — oz session token, validated against KV
//     player:sessions:<token> (the /remote/ page path), or
//   - the scoped machine credential: `Authorization: Bearer <key>`
//     header or { command_key } body field, matched timing-safe
//     against env PLAYER_COMMAND_KEY. least-privilege: the MCP
//     server can send commands without holding oz's session token.
//     if the env var is unset/empty, key auth is disabled entirely
//     (no empty-string match). POST only — never accepted on GET.
//   - the tcpbot relay credential (oz dec 17 2026 14:28 cst:
//     "music requests no approval relay api same daemon"):
//     bearer header or { tcpbot_key }, matched against env
//     PLAYER_TCPBOT_KEY. tcpbot's own acl-50 gate is the
//     authorization; the api tags entries origin='remote'
//     (the daemon's no-gate contract) plus via='tcpbot' and
//     requested_by=<sanitized irc nick> as the audit record.
//     music COMMANDS only — every __* agent surface is 403 for
//     this key, and it can neither receive (GET) nor read/post
//     results, same as the command key.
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
//       play-next when next is true),
//     play-playlist ({playlist_id, title?, shuffle?} — load that
//       playlist as the queue and play from the top; dec 16 2026
//       for tcpbot :music playlist start, docs/radio-stream.md).
//       playlist_id is a user playlist id (pl_...) or a system
//       playlist id (sys:...); the client resolves it against
//       /player/playlist?id= and ignores unknown ids with a toast,
//       same trust shape as play-track.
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
// origin by credential — command key = 'mcp', oz token = 'remote',
// tcpbot key = 'remote' + via/requested_by (dec 17 2026, no
// approval for :music) — and GET returns the tags, so the
// desktop daemon can gate mcp-origin commands behind an approval
// card (yes/no/other) while oz's own /remote/ commands and
// tcpbot music requests never gate. cmd '__dialogue'
// (command key only) carries an arbitrary dialogue schema
// { title, body, fields, timeout_secs } validated here against
// the contract caps; its queue entry lives clamp(timeout,30,900)s
// instead of 60s so a card oz answers slowly still delivers.
// answers come back on the result channel:
//   POST /command/result { token, id, result } — oz token only
//     (oztoken accepted as alias: shipped daemons dec 14 posted
//     that field name and every answer 401'd until this alias)
//     (the daemon holds it); kv player:cmd-result:<id> EX 600.
//   GET /command/result?id= — command key or oz token;
//     { ok, result|null } (null = not answered yet).
// dispatch: vercel rewrite adds ?sub=result; the api-box node
// service passes the raw path, so the handler sniffs both.
// agent-presented views (oz ~14:06 same day): cmd '__view'
// (command key only) carries { view_id, title, mode
// (replace|append, ~14:17), blocks, ttl_secs, present } or the
// close form { view_id, close:true }, validated against the
// contract caps; button/field submissions return as results
// kind:'view' on the same result channel.
// hub lifecycle (oz dec 15 2026 ~17:07): cmd '__hub' (command
// key only) carries { action: 'update'|'reload', reason? } --
// explicit mcp-triggered casu-deck self-update / in-place
// reload. the daemon always gates it behind an approval card
// (lifecycle never auto-approves) and posts the outcome on
// the result channel when the shell reports done. distinct
// from the manifest watcher, which only swaps presentation.
// remote diagnostics (dec 16, 2026): cmd '__diagnostics'
// (command key only) carries { log_lines, audit_limit,
// errors_only } -- a read-only query the daemon answers on
// the result channel with its log/audit payload (~80KB,
// hence the raised result cap below; _lib readJson already
// allows 256KB bodies, so no body-cap change needed). the
// queue entry lives 300s: the daemon may be slow to poll,
// and a late answer to a read-only query is still useful.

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
  'play-playlist': ['playlist_id', 'title', 'name', 'shuffle'],
  // tcpbot :music sends cmd 'playlist' {playlist_id, name} (dec 16
  // 2026); same command, name normalized to title in validArgs.
  playlist: ['playlist_id', 'title', 'name', 'shuffle'],
  // queue-next (oz dec 17 2026): a skip intent for the radio
  // station, not a realtime local skip. intercepted in handlePost:
  // the station ducks + announces + crossfades server-side and
  // advertises completion on /player/radio.json; only when the
  // station cannot announce does this queue as a plain local
  // command (the client then skips immediately, today's behavior).
  'queue-next': ['next_track_id', 'next_title', 'next_artist',
    'current_track_id', 'position_s', 'reason'],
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
// 96KB (dec 16, 2026): diagnostics answers run ~80KB of
// log/audit payload. the result post is oz-token-only, so
// raising this is not a public surface.
const RESULT_MAX_BYTES = 96 * 1024;

function clampDialogueTimeout(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return DIALOGUE_TIMEOUT_DEFAULT;
  }
  return Math.min(DIALOGUE_TIMEOUT_MAX,
    Math.max(DIALOGUE_TIMEOUT_MIN, Math.round(value)));
}

// one dialogue field (shared by __dialogue fields and __view
// field blocks), normalized or null. id uniqueness is the
// caller's job (scope differs: dialogue vs whole view).
function validField(field) {
  if (!field || typeof field !== 'object' || Array.isArray(field)) return null;
  if (typeof field.id !== 'string'
      || !DIALOGUE_FIELD_ID_RE.test(field.id)) return null;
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
  return clean;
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
      const clean = validField(field);
      if (!clean || seen.has(clean.id)) return null;
      seen.add(clean.id);
      out.fields.push(clean);
    }
  }
  if (body.timeout_secs !== undefined
      && (typeof body.timeout_secs !== 'number'
        || !Number.isFinite(body.timeout_secs))) return null;
  out.timeout_secs = clampDialogueTimeout(body.timeout_secs);
  return out;
}

// agent-presented views (oz dec 14 ~14:06, mcp-dialogues.md):
// a persistent named panel the agent creates/updates; blocks are
// safe declarative only — no code, no urls as links, no images.
// re-posting the same view_id replaces blocks in place;
// {view_id, close:true} removes it. button/field submissions
// come back as results kind:'view' on the result channel.
// mode (~14:17 immediate-mode composition): 'replace' (default)
// redraws; 'append' composites blocks onto the existing
// surface daemon-side (cap/drop/refuse rules live there).
const VIEW_CMD = '__view';
const VIEW_MODES = ['replace', 'append'];
const VIEW_BLOCKS_MAX = 24;
const VIEW_ROWS_MAX = 100;
const VIEW_COLUMNS_MAX = 8;
const VIEW_CELL_MAX = 200;
const VIEW_BUTTONS_MAX = 12;
const VIEW_TEXT_MAX = 4000;
const VIEW_TTL_DEFAULT = 3600;
const VIEW_TTL_MAX = 86400;
const VIEW_BLOCK_TYPES = ['text', 'progress', 'table', 'buttons', 'field'];

function clampViewTtl(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return VIEW_TTL_DEFAULT;
  }
  return Math.min(VIEW_TTL_MAX, Math.max(30, Math.round(value)));
}

function validViewBlock(block, seenButtons, seenFields) {
  if (!block || typeof block !== 'object' || Array.isArray(block)) return null;
  if (!VIEW_BLOCK_TYPES.includes(block.type)) return null;
  if (block.type === 'text') {
    if (typeof block.text !== 'string'
        || block.text.length > VIEW_TEXT_MAX) return null;
    return { type: 'text', text: block.text };
  }
  if (block.type === 'progress') {
    const clean = { type: 'progress' };
    if (block.label !== undefined) {
      if (typeof block.label !== 'string'
          || block.label.length > DIALOGUE_LABEL_MAX) return null;
      clean.label = block.label;
    }
    if (block.percent !== undefined) {
      if (typeof block.percent !== 'number'
          || !Number.isFinite(block.percent)) return null;
      clean.percent = Math.min(100, Math.max(0, block.percent));
    } else {
      if (typeof block.value !== 'number' || !Number.isFinite(block.value)
          || block.value < 0
          || typeof block.max !== 'number' || !Number.isFinite(block.max)
          || block.max <= 0) return null;
      clean.value = block.value;
      clean.max = block.max;
    }
    return clean;
  }
  if (block.type === 'table') {
    if (!Array.isArray(block.columns)
        || block.columns.length < 1
        || block.columns.length > VIEW_COLUMNS_MAX) return null;
    for (const col of block.columns) {
      if (typeof col !== 'string' || col.length > VIEW_CELL_MAX) return null;
    }
    const rows = block.rows === undefined ? [] : block.rows;
    if (!Array.isArray(rows) || rows.length > VIEW_ROWS_MAX) return null;
    for (const row of rows) {
      if (!Array.isArray(row) || row.length > VIEW_COLUMNS_MAX) return null;
      for (const cell of row) {
        if (typeof cell !== 'string'
            || cell.length > VIEW_CELL_MAX) return null;
      }
    }
    return {
      type: 'table',
      columns: block.columns.slice(),
      rows: rows.map((row) => row.slice()),
    };
  }
  if (block.type === 'buttons') {
    if (!Array.isArray(block.buttons)
        || block.buttons.length < 1
        || block.buttons.length > VIEW_BUTTONS_MAX) return null;
    const buttons = [];
    for (const button of block.buttons) {
      if (!button || typeof button !== 'object' || Array.isArray(button)) {
        return null;
      }
      if (typeof button.id !== 'string'
          || !DIALOGUE_FIELD_ID_RE.test(button.id)
          || seenButtons.has(button.id)) return null;
      seenButtons.add(button.id);
      if (typeof button.label !== 'string'
          || button.label.length < 1
          || button.label.length > DIALOGUE_LABEL_MAX) return null;
      const clean = { id: button.id, label: button.label };
      if (button.danger !== undefined) {
        if (typeof button.danger !== 'boolean') return null;
        clean.danger = button.danger;
      }
      buttons.push(clean);
    }
    return { type: 'buttons', buttons };
  }
  // field: one dialogue field, same validation as __dialogue.
  const field = validField(block.field);
  if (!field || seenFields.has(field.id)) return null;
  seenFields.add(field.id);
  return { type: 'field', field };
}

// validate + normalize a __view body into args, or null. the
// close form {view_id, close:true} needs nothing else. mode
// enum-validated and passed through (absent = 'replace');
// title optional only on append (existing surface keeps its
// own; the daemon refuses append-create without one).
// ttl_secs/present pass through only when sent, so an append
// that omits them preserves the existing panel's values
// daemon-side instead of resetting to defaults here.
function validView(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  if (typeof body.view_id !== 'string'
      || !DIALOGUE_FIELD_ID_RE.test(body.view_id)) return null;
  if (body.mode !== undefined && !VIEW_MODES.includes(body.mode)) return null;
  const mode = body.mode === undefined ? 'replace' : body.mode;
  if (body.close !== undefined && typeof body.close !== 'boolean') return null;
  if (body.close === true) return { view_id: body.view_id, close: true };
  if (body.title !== undefined
      && (typeof body.title !== 'string'
        || body.title.length > DIALOGUE_TITLE_MAX)) return null;
  if (mode !== 'append'
      && (typeof body.title !== 'string' || body.title.length < 1)) {
    return null;
  }
  if (!Array.isArray(body.blocks)
      || body.blocks.length > VIEW_BLOCKS_MAX) return null;
  const seenButtons = new Set();
  const seenFields = new Set();
  const blocks = [];
  for (const block of body.blocks) {
    const clean = validViewBlock(block, seenButtons, seenFields);
    if (!clean) return null;
    blocks.push(clean);
  }
  if (body.ttl_secs !== undefined
      && (typeof body.ttl_secs !== 'number'
        || !Number.isFinite(body.ttl_secs))) return null;
  if (body.present !== undefined && typeof body.present !== 'boolean') {
    return null;
  }
  const out = {
    view_id: body.view_id,
    mode,
    blocks,
  };
  if (body.title) out.title = body.title;
  if (body.ttl_secs !== undefined) out.ttl_secs = clampViewTtl(body.ttl_secs);
  if (body.present !== undefined) out.present = body.present;
  return out;
}

// hub lifecycle (dec 15 ~17:07): action enum + optional
// reason shown on the approval card. only contract keys
// survive.
const HUB_CMD = '__hub';
const HUB_ACTIONS = ['update', 'reload', 'config-set'];
const HUB_REASON_MAX = 500;

function validHub(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  if (!HUB_ACTIONS.includes(body.action)) return null;
  const out = { action: body.action };
  if (body.reason !== undefined) {
    if (typeof body.reason !== 'string'
        || body.reason.length > HUB_REASON_MAX) return null;
    if (body.reason) out.reason = body.reason;
  }
  if (body.action === 'config-set') {
    if (!Array.isArray(body.settings) || !body.settings.length
        || body.settings.length > 16) return null;
    out.settings = [];
    for (const e of body.settings) {
      if (!e || typeof e !== 'object') return null;
      const {section, key, value} = e;
      if (!/^[a-z0-9_.-]{1,64}$/.test(section||'')
          || !/^[a-z0-9_.-]{1,64}$/.test(key||'')
          || typeof value !== 'string' || value.length > 500
          || /[\r\n\0]/.test(value)) return null;
      if (/token|secret|password|passcode|credential|^auth\./
          .test(section + '.' + key)) return null;
      out.settings.push({section, key, value});
    }
  }
  return out;
}

// remote diagnostics (dec 16, 2026): read-only log/audit
// query. ints clamp to their caps (out-of-range is a
// request for "as much as allowed", not an error); wrong
// types -- strings, floats, bools in int fields -- are
// refused. defaults always stored, only contract keys
// survive.
const DIAGNOSTICS_CMD = '__diagnostics';
// deck fan-out (oz dec 16 23:22): local-agent proposal toast +
// phone answer verbs, command-key only, origin mcp.
const LOCAL_PROPOSAL_CMD = '__local_proposal';
const LOCAL_PROPOSAL_CLEAR_CMD = '__local_proposal_clear';
const PHONE_ANSWER_CMD = '__phone_answer';
const PHONE_PAUSE_CMD = '__phone_pause';
function validLocalProposal(body) {
  const out = {};
  for (const k of ['id','title','scope_summary','approve_url']) {
    if (typeof body[k] !== 'string' || !body[k]) return null;
    out[k] = body[k].slice(0, k==='scope_summary'?4000:1000);
  }
  if (!/^https:\/\//.test(out.approve_url)) return null;
  const kind = body.proposal_kind === undefined ? 'grant' : body.proposal_kind;
  if (!['grant','update','exec','ssh'].includes(kind)) return null;
  out.proposal_kind = kind;
  if (body.expires_at !== undefined && body.expires_at !== null) {
    if (typeof body.expires_at !== 'string' || isNaN(Date.parse(body.expires_at))) return null;
    out.expires_at = body.expires_at;
  }
  if (body.timeout_secs !== undefined) {
    if (typeof body.timeout_secs !== 'number' || !(body.timeout_secs>0)) return null;
    out.timeout_secs = Math.min(900, Math.round(body.timeout_secs));
  }
  return out;
}
function validLocalProposalClear(body) {
  if (typeof body.id !== 'string' || !body.id) return null;
  const out = { id: body.id.slice(0,200) };
  if (body.resolution !== undefined) {
    if (typeof body.resolution !== 'string') return null;
    out.resolution = body.resolution.slice(0,100);
  }
  return out;
}
function validPhoneVerb(cmd, body) {
  if (typeof body.card_id !== 'string' || !body.card_id) return null;
  const out = { card_id: body.card_id.slice(0,200) };
  for (const k of ['card_hash','decision','other_kind','text']) {
    if (body[k] !== undefined) {
      if (typeof body[k] !== 'string') return null;
      out[k] = body[k].slice(0,4000);
    }
  }
  if (body.answers !== undefined) {
    if (!body.answers || typeof body.answers !== 'object' || Array.isArray(body.answers)) return null;
    out.answers = body.answers;
  }
  if (body.paused !== undefined) {
    if (typeof body.paused !== 'boolean') return null;
    out.paused = body.paused;
  }
  return out;
}
const DIAGNOSTICS_LOG_LINES_MAX = 200;
const DIAGNOSTICS_LOG_LINES_DEFAULT = 60;
const DIAGNOSTICS_AUDIT_LIMIT_MAX = 100;
const DIAGNOSTICS_AUDIT_LIMIT_DEFAULT = 30;
const DIAGNOSTICS_MAX_AGE_MS = 300 * 1000;

function validDiagnostics(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const out = {
    log_lines: DIAGNOSTICS_LOG_LINES_DEFAULT,
    audit_limit: DIAGNOSTICS_AUDIT_LIMIT_DEFAULT,
    errors_only: false,
  };
  if (body.log_lines !== undefined) {
    if (!Number.isInteger(body.log_lines)) return null;
    out.log_lines = Math.min(DIAGNOSTICS_LOG_LINES_MAX,
      Math.max(0, body.log_lines));
  }
  if (body.audit_limit !== undefined) {
    if (!Number.isInteger(body.audit_limit)) return null;
    out.audit_limit = Math.min(DIAGNOSTICS_AUDIT_LIMIT_MAX,
      Math.max(0, body.audit_limit));
  }
  if (body.errors_only !== undefined) {
    if (typeof body.errors_only !== 'boolean') return null;
    out.errors_only = body.errors_only;
  }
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
  } else if (cmd === 'queue-next') {
    if (typeof args.next_track_id !== 'string'
        || args.next_track_id.length < 1
        || args.next_track_id.length > TRACK_ID_MAX) return null;
    out.next_track_id = args.next_track_id;
    for (const k of ['next_title', 'next_artist', 'current_track_id']) {
      if (args[k] !== undefined) {
        if (typeof args[k] !== 'string') return null;
        out[k] = args[k].slice(0, TITLE_MAX);
      }
    }
    if (args.position_s !== undefined) {
      if (typeof args.position_s !== 'number'
          || !Number.isFinite(args.position_s) || args.position_s < 0) return null;
      out.position_s = args.position_s;
    }
    if (args.reason !== undefined) {
      if (!['skip', 'boundary', 'queue-next'].includes(args.reason)) return null;
      out.reason = args.reason;
    }
  } else if (cmd === 'play-playlist' || cmd === 'playlist') {
    if (typeof args.playlist_id !== 'string'
        || args.playlist_id.length < 1
        || args.playlist_id.length > TRACK_ID_MAX
        || /[\u0000-\u001f\u007f]/.test(args.playlist_id)) return null;
    out.playlist_id = args.playlist_id;
    const label = args.title !== undefined ? args.title : args.name;
    if (label !== undefined) {
      if (typeof label !== 'string') return null;
      out.title = label.slice(0, TITLE_MAX);
      out.name = out.title;
    }
    if (args.shuffle !== undefined) {
      if (typeof args.shuffle !== 'boolean') return null;
      out.shuffle = args.shuffle;
    }
  }
  return out;
}

// scoped machine credentials: lib.validCommandKey (shared with
// the radio queue-next intent, dec 17 2026) and
// lib.validTcpbotKey (tcpbot :music relay, same day).
const validCommandKey = lib.validCommandKey;
const validTcpbotKey = lib.validTcpbotKey;

// tcpbot requested_by: an irc nick, audit/display only. keep the
// irc nick charset, strip everything else (control chars, spaces,
// markup), cap 64; empty after sanitize = omit the field.
const REQUESTED_BY_MAX = 64;
function sanitizeRequestedBy(value) {
  if (typeof value !== 'string') return '';
  return value.replace(/[^A-Za-z0-9_\-\[\]{}^`|\\]/g, '')
    .slice(0, REQUESTED_BY_MAX);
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
  // the command set. keys first (no KV round trip), token last.
  // the credential that authenticated IS the origin tag: command
  // key = mcp (gated by the desktop daemon), oz token = remote
  // (oz's own page, never gated), tcpbot key = remote +
  // via=tcpbot (oz dec 17 2026: music requests, no approval —
  // tcpbot acl 50 already authorized the nick). command key
  // wins if presented keys somehow match both envs (misconfig
  // fails toward the card, never away from it).
  const viaKey = validCommandKey(req, body);
  const viaTcpbot = !viaKey && validTcpbotKey(req, body);
  if (!viaKey && !viaTcpbot && !await lib.validateOzToken(body.token)) {
    return lib.sendError(res, 401,
      'oz login, command key or tcpbot key required');
  }
  const origin = viaKey ? 'mcp' : 'remote';
  const requestedBy = viaTcpbot
    ? sanitizeRequestedBy(body.requested_by) : '';
  const cmd = String(body.cmd || '');
  let args;
  if (cmd === DIALOGUE_CMD || cmd === VIEW_CMD || cmd === HUB_CMD
      || cmd === DIAGNOSTICS_CMD || cmd === LOCAL_PROPOSAL_CMD
      || cmd === LOCAL_PROPOSAL_CLEAR_CMD || cmd === PHONE_ANSWER_CMD
      || cmd === PHONE_PAUSE_CMD) {
    // dialogues/views/hub-lifecycle/diagnostics are an agent
    // surface; oz's remote page has no business asking oz
    // questions, pinning panels, updating the shell, or
    // pulling daemon logs through his own session.
    const label = cmd === DIALOGUE_CMD ? 'dialogue'
      : cmd === VIEW_CMD ? 'view'
        : cmd === HUB_CMD ? 'hub' : 'diagnostics';
    if (!viaKey) {
      // tcpbot key included: music COMMANDS only, no agent
      // surface (dialogue/view/hub/diagnostics/deck fan-out).
      return lib.sendError(res, 403, viaTcpbot
        ? label + ' not allowed for tcpbot key'
        : label + ' requires command key');
    }
    args = cmd === DIALOGUE_CMD ? validDialogue(body)
      : cmd === VIEW_CMD ? validView(body)
        : cmd === HUB_CMD ? validHub(body)
        : cmd === LOCAL_PROPOSAL_CMD ? validLocalProposal(body)
        : cmd === LOCAL_PROPOSAL_CLEAR_CMD ? validLocalProposalClear(body)
        : (cmd === PHONE_ANSWER_CMD || cmd === PHONE_PAUSE_CMD)
          ? validPhoneVerb(cmd, body)
          : validDiagnostics(body);
    if (args === null) {
      return lib.sendError(res, 400,
        cmd === HUB_CMD ? 'bad hub action' : 'bad ' + label);
    }
  } else {
    if (!Object.prototype.hasOwnProperty.call(COMMANDS, cmd)) {
      return lib.sendError(res, 400, 'unknown command');
    }
    args = validArgs(cmd, body);
    if (args === null) return lib.sendError(res, 400, 'bad args');
  }
  if (cmd === 'queue-next') {
    // station first: accepted intent is NOT queued for the client —
    // the controller polls radio.json and switches on completion.
    // station refusal (no ffmpeg/tts, unresolvable audio, vercel)
    // falls through to the normal queue as a local-skip command.
    try {
      const station = require('./_station').station;
      const r = await station.requestNext(args);
      if (r.status === 202) {
        return lib.sendJson(res, 202, {
          ok: true, accepted: true, station: r.body.station,
        });
      }
      if (r.status === 409) {
        return lib.sendJson(res, 409, {
          ok: false, error: r.body.error, station: r.body.station,
        });
      }
    } catch (e) { /* fall through to local queue */ }
  }
  // session targeting (dec 13): resolve target against the device
  // registry now; absent = most recently active oz session.
  const resolved = sessions.resolveTarget(await sessions.readRegistry(), body.target);
  const entry = {
    id: crypto.randomBytes(8).toString('hex'),
    cmd,
    args,
    origin,
    // tcpbot audit record: who relayed it and for which nick.
    // these fields ARE the audit trail for the no-card path.
    ...(viaTcpbot ? { via: 'tcpbot' } : {}),
    ...(requestedBy ? { requested_by: requestedBy } : {}),
    // dialogue entries live for their (clamped) timeout so a card
    // answered minutes later still counts as delivered; view
    // entries get the same treatment off ttl, capped at the
    // dialogue ceiling — ttl governs the panel once the daemon
    // has it, max_age only bounds delivery of a stale update.
    // diagnostics gets a flat 300s (daemon may be slow to
    // poll; read-only, so a late delivery harms nothing).
    // normal commands keep the 60s staleness bound.
    max_age_ms: cmd === DIALOGUE_CMD
      ? args.timeout_secs * 1000
      : cmd === HUB_CMD
        ? DIALOGUE_TIMEOUT_MAX * 1000
        : cmd === DIAGNOSTICS_CMD
          ? DIAGNOSTICS_MAX_AGE_MS
          : cmd === VIEW_CMD
            ? Math.min(args.ttl_secs || VIEW_TTL_DEFAULT,
              DIALOGUE_TIMEOUT_MAX) * 1000
            : cmd === LOCAL_PROPOSAL_CMD ? DIALOGUE_TIMEOUT_MAX * 1000
            : lib.CMD_MAX_AGE_MS,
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
    // tcpbot relay audit fields, when present (dec 17 2026).
    ...(typeof entry.via === 'string' && entry.via
      ? { via: entry.via.slice(0, 32) } : {}),
    ...(typeof entry.requested_by === 'string' && entry.requested_by
      ? { requested_by: sanitizeRequestedBy(entry.requested_by) }
      : {}),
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
  if (!await lib.validateOzToken(body.token || body.oztoken)) {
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
handler.validTcpbotKey = validTcpbotKey;
handler.sanitizeRequestedBy = sanitizeRequestedBy;
handler.parseQueue = parseQueue;
handler.freshEntries = freshEntries;
handler.DIALOGUE_CMD = DIALOGUE_CMD;
handler.validDialogue = validDialogue;
handler.VIEW_CMD = VIEW_CMD;
handler.validView = validView;
handler.clampDialogueTimeout = clampDialogueTimeout;
handler.HUB_CMD = HUB_CMD;
handler.validHub = validHub;
handler.DIAGNOSTICS_CMD = DIAGNOSTICS_CMD;
handler.validLocalProposal = validLocalProposal;
handler.validLocalProposalClear = validLocalProposalClear;
handler.validPhoneVerb = validPhoneVerb;
handler.validDiagnostics = validDiagnostics;
handler.RESULT_TTL_SECONDS = RESULT_TTL_SECONDS;

module.exports = handler;
