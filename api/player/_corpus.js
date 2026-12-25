// _corpus.js — the baked library, held once (one-box wave 3,
// player cap 35). before this, the corpus lived in heap three
// times: _tracks.js (full rows, ssr), _meta.js (id -> field
// subset, play api handlers — every meta field is an exact
// subset of the track row, verified against the baked seed),
// and the rebuild copies in _ssr. now _tracks.js is the single
// baked copy, loaded lazily on first use; _meta.js is a
// generated shim over meta() below, whose entries ARE the track
// rows (no per-field copies). handlers keep reading META[id]
// exactly as before.
//
// lazy: importing a handler must not parse 4.3mb of baked
// library; the parse happens on first meta/library access and
// is charged to the player tenant once, explicitly.
'use strict';

let baked = null; // _tracks.js array (seed + added snapshot)
let metaObj = null; // id -> track row (same objects as baked)
let scMeta = null;

function tracks() {
  if (!baked) baked = require('./_tracks');
  return baked;
}

function meta() {
  if (!metaObj) {
    metaObj = {};
    for (const t of tracks()) metaObj[t.id] = t;
  }
  return metaObj;
}

// META-shaped lazy view for the generated _meta.js shim: access
// (get / has / ownKeys) loads the corpus, import does not.
function metaProxy() {
  return new Proxy({}, {
    get: (_t, k) => meta()[k],
    has: (_t, k) => k in meta(),
    ownKeys: () => Reflect.ownKeys(meta()),
    getOwnPropertyDescriptor: (_t, k) =>
      Object.getOwnPropertyDescriptor(meta(), k),
  });
}

function soundcloudMeta() {
  if (!scMeta) scMeta = require('./_sc-meta');
  return scMeta;
}

module.exports = { tracks, meta, metaProxy, soundcloudMeta,
  _loaded: () => Boolean(baked) };
