// assets/now.js — renders /now/ as a compact badge from /api/player/now.
//
// oz's now-playing, live: a badge with the cover art big, the track
// title + artist, a playing/paused indicator, position/duration and
// since-when, and a link to the track's share page (/listen/<id>/ —
// the /np irc command reads the same api). /now/<sid>/ shows one
// fingerprint session's now-playing instead (the sid comes from the
// pathname). polls every 15s; a stale state (no heartbeat for ~90s)
// renders as paused with a "last seen" note. an empty state means
// nothing is playing and nothing ever was.
//
// the current state is also written into the page after each poll, so
// anything reading the rendered page can extract it without the api:
// a <script type="application/json" id="now-data"> block carrying the
// api response shape (track { track_id, title, artist, source,
// cover_url, listen_url } | null, is_playing, started_at, position,
// duration, last_seen, stale), plus data attributes on the badge
// element (data-track-id, data-title, data-artist, data-listen-url,
// data-cover-url, data-is-playing). the json api (GET /api/player/now)
// stays the primary machine contract — the embedded json is a
// convenience for page readers; a scraper that doesn't run js uses
// the api, which is expected and fine.
//
// spa shape: init() wires the (fresh) state box and starts polling,
// destroy() stops the timer. the script auto-runs on a full load; the
// player calls window.__spaNow.init() after an in-app navigation to
// /now/ (or /now/<sid>/).
(function () {
  var POLL_MS = 15000;
  var timer = null;

  function esc(s) {
    return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }
  function fmt(s) {
    s = Math.max(0, Math.floor(s || 0));
    return Math.floor(s / 60) + ':' + ('0' + (s % 60)).slice(-2);
  }
  function ago(iso) {
    var t = Date.parse(iso || '');
    if (!Number.isFinite(t)) return '';
    var sec = Math.max(0, Math.round((Date.now() - t) / 1000));
    if (sec < 60) return sec + 's ago';
    if (sec < 3600) return Math.floor(sec / 60) + 'm ago';
    return Math.floor(sec / 3600) + 'h ago';
  }

  // the embedded machine-readable copy of the state. textContent, never
  // innerHTML, so a "</script>" in a title can't break out of the block.
  // written on every poll outcome — a track state, an empty state
  // (track null), or an unavailable state (ok false, track null) — so
  // the block never disagrees with what's on screen.
  function writeNowData(d) {
    var el = document.getElementById('now-data');
    if (!el) return;
    var payload = (d && d.ok) ? d : { ok: false, track: null, is_playing: false, started_at: null, position: 0, duration: 0, last_seen: null, stale: false };
    el.textContent = JSON.stringify(payload);
  }

  function render(box, d) {
    writeNowData(d);
    if (!d || !d.ok) {
      box.innerHTML = '<div class="empty">now playing is unavailable right now.</div>';
      return;
    }
    if (!d.track) {
      box.innerHTML = '<div class="empty">nothing playing.<br/>play a track in the library and it will show up here.</div>';
      return;
    }
    var t = d.track;
    var h = '<div class="now-badge">';
    if (t.cover_url) {
      h += '<img class="album-cover" src="' + esc(t.cover_url) + '" alt="" />';
    } else {
      h += '<div class="now-art-ph" aria-hidden="true">&#9834;</div>';
    }
    h += '<h2>' + esc(t.title) + '</h2>';
    h += '<p class="sub">' + esc(t.artist) + '</p>';
    h += '<p class="meta"><span class="now-dot ' + (d.is_playing ? 'now-playing' : 'now-paused') + '"></span>'
      + (d.is_playing ? '<b class="green">playing</b>' : '<b>paused</b>')
      + ' &middot; ' + fmt(d.position) + ' / ' + fmt(d.duration)
      + (d.started_at ? ' &middot; since ' + esc(new Date(d.started_at).toLocaleTimeString()) : '')
      + '</p>';
    if (d.stale && d.last_seen) {
      h += '<p class="sub">last seen ' + esc(ago(d.last_seen)) + ' — the player stopped reporting, so this is the last track, paused.</p>';
    }
    h += '<p class="meta"><a href="' + esc(t.listen_url) + '">open the track</a> &middot; <a href="/api/player/now">api</a></p>';
    h += '</div>';
    box.innerHTML = h;
    // the same metadata as data attributes on the badge, for readers
    // that would rather scrape attributes than parse the json block.
    var badge = box.querySelector('.now-badge');
    if (badge) {
      badge.setAttribute('data-track-id', t.track_id);
      badge.setAttribute('data-title', t.title);
      badge.setAttribute('data-artist', t.artist);
      badge.setAttribute('data-listen-url', t.listen_url);
      badge.setAttribute('data-cover-url', t.cover_url || '');
      badge.setAttribute('data-is-playing', d.is_playing ? 'true' : 'false');
    }
  }

  function init() {
    var box = document.getElementById('now-state');
    if (!box) return;
    // /now/<sid>/ shows one fingerprint session; /now/ shows oz.
    var m = window.location.pathname.match(/^\/now\/([^/]+)\/?$/);
    var url = '/api/player/now' + (m ? '?session=' + encodeURIComponent(m[1]) : '');
    function load() {
      fetch(url)
        .then(function (r) { return r.json(); })
        .then(function (d) { render(box, d); })
        .catch(function () {
          writeNowData(null);
          box.innerHTML = '<div class="empty">now playing is unavailable right now.</div>';
        });
    }
    load();
    if (timer) clearInterval(timer);
    timer = setInterval(load, POLL_MS);
  }

  function destroy() {
    if (timer) { clearInterval(timer); timer = null; }
  }

  window.__spaNow = {
    init: init,
    destroy: destroy,
  };
  if (document.getElementById('now-state')) init();
})();
