// /api/player/router — the single player serverless function.
// consolidated dec 11, 2026 (oz directive): player used to be 8 separate
// functions; vercel's hobby plan caps a project at 12, so the handlers now
// live in this dir as underscore-prefixed modules (vercel does not make
// functions out of _-prefixed files) and this router dispatches to them by
// the ?route= param that vercel.json rewrites add. every public url is
// unchanged, so clients need no changes.
//
// the requires below are STATIC on purpose: vercel's bundler only includes
// files it can see in literal require() calls. a dynamic
// require('./_' + name) passes local tests but ships a bundle without the
// handlers (the hub bouncer's first router deploy, dec 9, 2026). do not
// "simplify" this into a dynamic require.
'use strict';

const HANDLERS = {
  'auth': require('./_auth'),
  'passkey': require('./_passkey'),
  'command': require('./_command'),
  'events': require('./_events'),
  'handoff': require('./_handoff'),
  'listen': require('./_listen'),
  'now': require('./_now'),
  'play': require('./_play'),
  'playlist': require('./_playlist'),
  'playlists': require('./_playlists'),
  'radio': require('./_radio'),
  'station': require('./_station'),
  'remix': require('./_remix'),
  'stats': require('./_stats'),
  'ssr': require('./_ssr'),
};

/**
 * Dispatch one request to the handler named by ?route=.
 * Unknown or missing routes answer 404 json; handlers own their own
 * method/auth checks exactly as they did as standalone functions.
 */
module.exports = async (req, res) => {
  let route = req.query && typeof req.query.route === 'string'
    ? req.query.route : '';
  if (!route) {
    try {
      route = new URL(req.url || '/', 'http://localhost')
        .searchParams.get('route') || '';
    } catch (e) { route = ''; }
  }
  const handler = HANDLERS[route];
  if (!handler) {
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    return res.status(404).json({ ok: false, error: 'unknown player route' });
  }
  return handler(req, res);
};
