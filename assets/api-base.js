// assets/api-base.js — point /api/player/* fetches at a configured api
// base (api box) instead of same-origin. default: same-origin, no-op.
// set localStorage player:apiBase = 'https://api.casuconsulto.click/player'
// (docs/api-box-migration.md). loaded before other player scripts.
(function () {
  'use strict';
  var base = '';
  try { base = (localStorage.getItem('player:apiBase') || '').replace(/\/$/, ''); } catch (e) { base = ''; }
  if (!base || !window.fetch) return;
  var orig = window.fetch.bind(window);
  window.fetch = function (input, init) {
    try {
      var url = typeof input === 'string' ? input : (input && input.url) || '';
      var m = url.match(/^(?:https?:\/\/[^/]+)?\/api\/player(\/.*)?$/);
      if (m) {
        var next = base + (m[1] || '');
        if (typeof input === 'string') return orig(next, init);
        return orig(new Request(next, input), init);
      }
    } catch (e) { /* fall through */ }
    return orig(input, init);
  };
})();
