// service/player-prod.js — la.playa canonical prod origin on
// cloudzy (dec 18 2026, vercel exit). replaces the vercel
// functions+filesystem prod surface behind tunes.casuconsulto.click;
// the canonical shell (deploy-budget shell/canonical-shell.mjs)
// routes switch=prod / ?env=prod here, preview to the preview
// origin. switch stays preview until oz flips it — this origin
// existing changes nothing canonical by itself.
//
// what runs here: the ssr handler (api/player/_ssr.js, same code
// preview renders through) for library pages + /data.json, and
// the static surface (assets, add/now/remote/... shells, sw.js).
// what does NOT fork here: /api/player/* state (playlists, now,
// command, passkey, radio) — single store lives in player-api on
// the api box, so those paths proxy to
// https://api.casuconsulto.click/player/* preserving method,
// body, and stream (radio.mp3). a second PLAYER_STORE_FILE here
// would silently fork now/playlists from the api clients.
//
// env: PORT (8094), PLAYER_ROOT (static root, default repo root),
// PLAYER_API_BASE (default https://api.casuconsulto.click/player).
'use strict';

const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(process.env.PLAYER_ROOT
  || path.join(__dirname, '..'));
const API_BASE = new URL(process.env.PLAYER_API_BASE
  || 'https://api.casuconsulto.click/player');

const SSR_EXACT = new Set(['/', '/files', '/files/', '/artists',
  '/artists/', '/albums', '/albums/', '/data.json']);
const SSR_PREFIXES = ['/artist/', '/album/', '/track/', '/listen/'];

const MIME = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon', '.woff2': 'font/woff2', '.woff': 'font/woff',
  '.txt': 'text/plain; charset=utf-8', '.md': 'text/plain; charset=utf-8',
  '.mp3': 'audio/mpeg', '.pls': 'audio/x-scpls',
};

function send(res, code, body, ctype, extra) {
  res.writeHead(code, { 'content-type': ctype,
    'content-length': Buffer.byteLength(body), ...(extra || {}) });
  res.end(body);
}

function proxyApi(req, res, url) {
  const target = new URL(API_BASE.href.replace(/\/$/, '')
    + url.pathname.replace(/^\/api\/player/, '') + url.search);
  const lib = target.protocol === 'https:' ? https : http;
  const headers = { ...req.headers, host: target.host };
  const up = lib.request(target, { method: req.method, headers }, (upRes) => {
    res.writeHead(upRes.statusCode, upRes.headers);
    upRes.pipe(res);
  });
  up.on('error', () => {
    if (!res.headersSent) {
      send(res, 502, JSON.stringify(
        { ok: false, error: 'player api unreachable' }),
        'application/json; charset=utf-8');
    } else res.end();
  });
  req.pipe(up);
}

function serveStatic(req, res, pathname) {
  let rel = pathname.replace(/^\//, '');
  // vercel.json rewrites that were filesystem-shaped
  if (/^(playlist|now)\/[^/]+\/?$/.test(rel)) {
    rel = rel.split('/')[0] + '/index.html';
  }
  const full = path.normalize(path.join(ROOT, rel));
  if (!full.startsWith(ROOT + path.sep) && full !== ROOT) {
    return send(res, 404, 'not found\n', 'text/plain; charset=utf-8');
  }
  let file = full;
  try {
    if (fs.statSync(file).isDirectory()) file = path.join(file, 'index.html');
  } catch { /* missing: 404 below */ }
  // never serve code/secrets trees that ride the sync for the
  // handler's sake (api/, service/, tunes-add/) as statics
  const relFile = path.relative(ROOT, file);
  if (/^(api|service|tunes-add|tools|docs)\//.test(relFile)
      || relFile.startsWith('.')
      || /\.(py|sh)$/.test(relFile)
      || ['middleware.js', 'vercel.json', 'yung-innanet.json',
        'suno-covers.json'].includes(relFile)) {
    return send(res, 404, 'not found\n', 'text/plain; charset=utf-8');
  }
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) {
      return send(res, 404, 'not found\n', 'text/plain; charset=utf-8');
    }
    const ctype = MIME[path.extname(file)] || 'application/octet-stream';
    const headers = { 'content-type': ctype,
      'cache-control': 'public, max-age=60, must-revalidate' };
    if (relFile === 'sw.js') {
      // vercel.json header, preserved: the worker must never be
      // edge/browser cached or sw fixes never reach phones
      headers['cache-control'] = 'no-cache, no-store, must-revalidate';
    }
    const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
    if (range && req.method === 'GET') {
      const start = range[1] ? Number(range[1]) : 0;
      const end = range[2] ? Math.min(Number(range[2]), st.size - 1)
        : st.size - 1;
      if (start > end) {
        res.writeHead(416, { 'content-range': `bytes */${st.size}` });
        return res.end();
      }
      res.writeHead(206, { ...headers,
        'content-range': `bytes ${start}-${end}/${st.size}`,
        'content-length': end - start + 1, 'accept-ranges': 'bytes' });
      return fs.createReadStream(file, { start, end }).pipe(res);
    }
    res.writeHead(200, { ...headers, 'content-length': st.size,
      'accept-ranges': 'bytes' });
    if (req.method === 'HEAD') return res.end();
    fs.createReadStream(file).pipe(res);
  });
}

async function route(req, res) {
  const url = new URL(req.url || '/', 'http://localhost');
  const pathname = decodeURIComponent(url.pathname);
  if (pathname === '/health') {
    return send(res, 200, JSON.stringify(
      { ok: true, service: 'player-prod' }),
      'application/json; charset=utf-8');
  }
  if (pathname === '/.deploy-token') {
    try {
      const tok = fs.readFileSync(path.join(ROOT, '.deploy-token'), 'utf8');
      return send(res, 200, tok, 'text/plain; charset=utf-8',
        { 'cache-control': 'no-store' });
    } catch {
      return send(res, 404, 'no deploy token\n', 'text/plain; charset=utf-8');
    }
  }
  if (pathname === '/api/player' || pathname.startsWith('/api/player/')) {
    return proxyApi(req, res, url);
  }
  if (SSR_EXACT.has(pathname)
      || SSR_PREFIXES.some((p) => pathname.startsWith(p))) {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      return send(res, 405, JSON.stringify(
        { ok: false, error: 'method not allowed' }),
        'application/json; charset=utf-8');
    }
    const ssr = require('../api/player/_ssr');
    if (pathname === '/data.json') {
      // streamed (wave 3 cap work), same bytes as renderPage.
      const lib = await ssr.getLibrary();
      res.writeHead(200, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control':
          'public, s-maxage=60, stale-while-revalidate=3600' });
      if (req.method === 'HEAD') return res.end();
      return ssr.writeDataJson(res, lib);
    }
    const r = await ssr.renderPage(pathname);
    return send(res, r.status, req.method === 'HEAD' ? '' : r.body,
      r.contentType, { 'cache-control': r.status === 200
        ? 'public, s-maxage=60, stale-while-revalidate=3600'
        : 'public, s-maxage=60' });
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    return send(res, 405, 'method not allowed\n', 'text/plain; charset=utf-8');
  }
  return serveStatic(req, res, pathname);
}

if (require.main === module) {
  const port = Number(process.env.PORT) || 8094;
  const server = http.createServer((req, res) => {
    route(req, res).catch((e) => {
      console.error('player-prod error', e);
      if (!res.headersSent) {
        send(res, 500, 'player prod error\n', 'text/plain; charset=utf-8');
      } else res.end();
    });
  });
  server.headersTimeout = 10000;
  // radio.mp3 proxies a long-lived stream: no request timeout
  server.requestTimeout = 0;
  server.keepAliveTimeout = 75000;
  server.listen(port, '127.0.0.1',
    () => console.log(`player-prod :${port} root=${ROOT}`));
}

module.exports = { route };
