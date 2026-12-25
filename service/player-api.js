// service/player-api.js — la.playa api on the api box.
// zero-dependency node http adapter over the same handler modules the
// vercel function runs (api/player/_*.js), so behavior cannot drift.
// spec: docs/api-box-migration.md. env: PORT, PLAYER_STORE_FILE,
// PLAYER_OZ_PASSCODE_HASH, PLAYER_COMMAND_KEY, BIDIPOQO_SUBMIT_TOKEN,
// ADD_SERVICE_URL (pond), PLAYER_CORS_ORIGINS (comma list).
'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');

const lib = require('../api/player/_lib');
const HANDLERS = {
  auth: require('../api/player/_auth'),
  passkey: require('../api/player/_passkey'),
  command: require('../api/player/_command'),
  events: require('../api/player/_events'),
  handoff: require('../api/player/_handoff'),
  listen: require('../api/player/_listen'),
  now: require('../api/player/_now'),
  play: require('../api/player/_play'),
  playlist: require('../api/player/_playlist'),
  playlists: require('../api/player/_playlists'),
  radio: require('../api/player/_radio'),
  station: require('../api/player/_station'),
  remix: require('../api/player/_remix'),
  stats: require('../api/player/_stats'),
};

const CORS = (process.env.PLAYER_CORS_ORIGINS
  || 'https://tunes.casuconsulto.click,https://tunes.preview.casuconsulto.click,http://localhost:8012')
  .split(',').map((s) => s.trim()).filter(Boolean);

function adaptRes(res) {
  res.status = (code) => { res.statusCode = code; return res; };
  res.json = (obj) => {
    if (!res.hasHeader('Content-Type')) res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify(obj));
    return res;
  };
  res.send = (body) => { res.end(body); return res; };
  return res;
}

function cors(req, res) {
  const origin = req.headers.origin || '';
  if (CORS.includes(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type,Authorization');
  }
}

async function librarySearch(req, res, url) {
  const ssr = require('../api/player/_ssr');
  const libData = await ssr.getLibrary();
  const q = (url.searchParams.get('q') || '').toLowerCase().trim();
  const limit = Math.min(200, Math.max(1, Number(url.searchParams.get('limit')) || 50));
  // precomputed haystacks (wave 3): no per-query lowercasing
  // of every track's title/artist/album.
  const found = ssr.searchLibrary(libData, q, limit);
  return lib.sendJson(res, 200, {
    ok: true, query: q, total: found.total,
    tracks: found.tracks.map((t) => ({
      id: t.id, title: t.title, artist: t.artist, album: t.album,
      source: t.source, url: t.url || t.audio_url || null,
      duration: t.duration || null, short_id: t.short_id || null,
    })),
  });
}

async function addProxy(req, res, url) {
  // auth-scoped relay to the pond add api: oz token required, checked
  // here so the pond credential never leaves the box.
  let body = {};
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    try { body = await lib.readJson(req); } catch (e) { body = {}; }
  }
  const token = url.searchParams.get('oztoken') || body.oztoken
    || (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  if (!await lib.validateOzToken(token)) {
    return lib.sendError(res, 401, 'oz login required');
  }
  const pond = (process.env.ADD_SERVICE_URL || '').replace(/\/$/, '');
  if (!pond) return lib.sendError(res, 503, 'add service not configured');
  const rest = url.pathname.replace(/^\/player\/add/, '') || '/';
  const target = pond + rest + (url.search ? url.search.replace(/([?&])oztoken=[^&]*/g, '$1').replace(/[?&]$/, '') : '');
  const headers = { 'Content-Type': 'application/json' };
  // pond machine credential stays on the box: oz token checked
  // above, pond bearer injected here (queue/enqueue need it).
  if (process.env.POND_MACHINE_TOKEN) {
    headers.Authorization = 'Bearer ' + process.env.POND_MACHINE_TOKEN;
  }
  const init = { method: req.method, headers };
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    const { oztoken, ...restBody } = body || {};
    init.body = JSON.stringify(restBody);
  }
  try {
    // bounded (dec 14 2026): an unbounded pond fetch hung the
    // client request forever; 15s covers pond queue submits.
    const r = await fetch(target, { ...init, signal: AbortSignal.timeout(15000) });
    const text = await r.text();
    res.setHeader('Content-Type', r.headers.get('content-type') || 'application/json');
    res.setHeader('Cache-Control', 'no-store');
    return res.status(r.status).send(text);
  } catch (e) {
    return lib.sendError(res, 502, 'add service unreachable');
  }
}

async function route(req, res) {
  adaptRes(res);
  cors(req, res);
  if (req.method === 'OPTIONS') return res.status(204).send('');
  const url = new URL(req.url || '/', 'http://localhost');
  req.query = Object.fromEntries(url.searchParams);
  const seg = url.pathname.split('/').filter(Boolean); // ['player', ...]
  // preview instance mounts at /player-preview on the api host (no
  // dedicated dns); same routes underneath.
  if (seg[0] !== 'player' && seg[0] !== 'player-preview') return lib.sendError(res, 404, 'unknown player route');
  const name = seg[1] || '';
  if (name === 'health') {
    return lib.sendJson(res, 200, { ok: true, service: 'player-api', store: Boolean(process.env.PLAYER_STORE_FILE) });
  }
  if (name === '.deploy-token') {
    try {
      const tok = fs.readFileSync(path.join(__dirname, '..', '.deploy-token'), 'utf8');
      res.setHeader('Content-Type', 'text/plain');
      return res.status(200).send(tok);
    } catch (e) { return lib.sendError(res, 404, 'no deploy token'); }
  }
  if (name === 'library' && seg[2] === 'search') return librarySearch(req, res, url);
  if (name === 'library') {
    // streamed (wave 3): no 4.2mb whole-body stringify per hit.
    const ssr = require('../api/player/_ssr');
    const libData = await ssr.getLibrary();
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.statusCode = 200;
    if (req.method === 'HEAD') return res.end();
    return ssr.writeDataJson(res, libData);
  }
  if (name === 'add') return addProxy(req, res, url);
  // passkey (dec 17, 2026): /player/auth/passkey[/options|/enroll[/options]]
  // — the handler reads the sub-route off the pathname.
  if (name === 'auth' && seg[2] === 'passkey') return HANDLERS.passkey(req, res);
  if (name === 'auth' && seg[2] === 'validate') return HANDLERS.auth(req, res);
  // radio (dec 16 2026): /player/radio.pls + /player/radio.mp3 —
  // the handler sniffs the pathname; long-lived stream, see
  // api/player/_radio.js + docs/radio-stream.md.
  if (name === 'radio.pls' || name === 'radio.mp3') return HANDLERS.radio(req, res);
  // station announcer (dec 17 2026): GET radio.json/station.json
  // publishes phase/current/next/switch_complete_at; POST
  // radio/queue-next is the controller skip intent.
  if (name === 'radio.json' || name === 'station.json'
      || (name === 'radio' && (seg[2] === 'queue-next' || seg[2] === 'queue'))) {
    return HANDLERS.station(req, res);
  }
  const handler = HANDLERS[name];
  if (!handler) return lib.sendError(res, 404, 'unknown player route');
  return handler(req, res);
}

if (require.main === module) {
  const port = Number(process.env.PORT) || 8019;
  const server = http.createServer((req, res) => {
    // slow-request log (dec 14 2026 timeout hunt): heartbeat/poll
    // normally answer in single-digit ms locally; anything over
    // 1s is evidence, with route + duration, token never logged.
    const t0 = Date.now();
    res.on('finish', () => {
      const ms = Date.now() - t0;
      if (ms > 1000) {
        const p = String(req.url || '').split('?')[0];
        console.log(`slow ${req.method} ${p} ${res.statusCode} ${ms}ms`);
      }
    });
    route(req, res).catch((e) => {
      try { lib.sendError(adaptRes(res), e.status || 500, 'player api error'); } catch (_) { /* gone */ }
    });
  });
  // explicit socket timeouts: a stuck client must not pin a
  // connection; keep-alive outlives daemon poll cadence (2s)
  // so polls/heartbeats reuse connections instead of re-TLSing.
  server.headersTimeout = 10000;
  server.requestTimeout = 30000;
  server.keepAliveTimeout = 75000;
  server.listen(port, '127.0.0.1', () => {
    console.log(`player-api listening 127.0.0.1:${port}`);
  });
  for (const sig of ['SIGTERM', 'SIGINT']) {
    process.on(sig, () => {
      try { require('../api/player/_store').flush(); } catch (e) { /* best effort */ }
      process.exit(0);
    });
  }
}

module.exports = { route };
