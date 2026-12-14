// assets/api-base.js — point /api/player/* fetches at the api box
// (cutover dec 13 2026, oz approved; docs/api-box-migration.md).
// default: https://api.casuconsulto.click/player
// override: localStorage player:apiBase = '<base>' or 'same-origin'
// (rollback: 'same-origin' restores vercel /api/player/* exactly).
// loaded before other player scripts.
(function () {
  'use strict';
  var DEFAULT_BASE = 'https://api.casuconsulto.click/player';
  var base = DEFAULT_BASE;
  try {
    var v = localStorage.getItem('player:apiBase');
    if (v === 'same-origin' || v === '') base = '';
    else if (v) base = v.replace(/\/$/, '');
  } catch (e) { /* keep default */ }
  if (!base) return;
  if (navigator.sendBeacon) {
    var origBeacon = navigator.sendBeacon.bind(navigator);
    navigator.sendBeacon = function (url, data) {
      var m = String(url).match(/^(?:https?:\/\/[^/]+)?\/api\/player(\/[^?#]*)?(\?[^#]*)?$/);
      return origBeacon(m ? base + (m[1] || '') + (m[2] || '') : url, data);
    };
  }
  if (!window.fetch) return;
  var orig = window.fetch.bind(window);
  window.fetch = function (input, init) {
    try {
      var url = typeof input === 'string' ? input : (input && input.url) || '';
      var m = url.match(/^(?:https?:\/\/[^/]+)?\/api\/player(\/[^?#]*)?(\?[^#]*)?$/);
      if (m) {
        var next = base + (m[1] || '') + (m[2] || '');
        if (typeof input === 'string') return orig(next, init);
        return orig(new Request(next, input), init);
      }
    } catch (e) { /* fall through */ }
    return orig(input, init);
  };
})();
