// assets/player.js — custom js player for track pages.
// the <audio> element is the streaming engine (progressive playback,
// seeking works, fine on ios safari); js owns the controls and the
// tracking. there are no native controls on the page — the direct mp3
// link under the player is the fallback. the copy link button copies
// the /listen/<id> share url for this track (same target as the
// long-press copy action on track rows); the button label flips to
// "copied" for two seconds as the confirmation.
// a play counts once 30 seconds of actual listening have accumulated
// (or the whole track, for tracks under 30 seconds) — seeking past 30
// seconds does not count; only seconds really played do. logged once per
// page load to /api/player/play.
// listened time is counted separately: raw seconds actually played —
// pause-aware, driven by timeupdate/currenttime, and seeking back and
// replaying a section counts again. the accumulated seconds are sent as
// deltas to /api/player/listen on pause, on ended, and on pagehide (via
// sendbeacon so the last chunk survives tab close). the play event carries
// listened_seconds as it always has.
(function () {
  var audio = document.getElementById('player');
  var bigPlay = document.getElementById('jp-play');
  var seek = document.getElementById('jp-seek');
  var elapsed = document.getElementById('jp-elapsed');
  var total = document.getElementById('jp-total');
  var pp = document.getElementById('pp');
  if (!audio) return;
  var trackId = document.body.getAttribute('data-track-id');
  var durationMs = parseInt(document.body.getAttribute('data-duration-ms') || '0', 10);
  // track pages are direct-link entries by definition — a listen that
  // starts here is a visitor listen, so its events carry via:'share'
  // and stay out of oz's personal stats (same rule as the shell in
  // assets/index-player.js). the check is the same shape as the
  // shell's, so this file still does the right thing if it ever loads
  // elsewhere; no sessionStorage here — a track page is one load, one
  // track, no spa navigation.
  var playingParam = '';
  try { playingParam = new URLSearchParams(window.location.search).get('playing') || ''; } catch (e) { playingParam = ''; }
  var viaShare = /^\/(listen|playlist|track)\//.test(window.location.pathname || '') || !!playingParam;
  // identity, same as the shell (assets/index-player.js): a fingerprint
  // sid minted once per browser, plus the oz token when this device is
  // logged in as oz. the server splits personal from visitor on that
  // basis — without the sid, a visitor's track-page listen would look
  // like a legacy (personal) event. no heartbeat here: track pages are
  // direct-link entries, so they never write now-playing state.
  var SID_KEY = 'player:session';
  var OZ_TOKEN_KEY = 'player:ozToken';
  function mintSid() {
    try {
      if (window.crypto && window.crypto.randomUUID) return window.crypto.randomUUID();
    } catch (e) { /* fall through */ }
    var hex = '0123456789abcdef';
    var s = '';
    for (var i = 0; i < 32; i++) s += hex[Math.floor(Math.random() * 16)];
    return s.slice(0, 8) + '-' + s.slice(8, 12) + '-' + s.slice(12, 16) + '-' + s.slice(16, 20) + '-' + s.slice(20, 32);
  }
  var sessionId = '';
  try {
    sessionId = window.localStorage.getItem(SID_KEY) || '';
    if (!sessionId) {
      sessionId = mintSid();
      window.localStorage.setItem(SID_KEY, sessionId);
    }
  } catch (e) {
    if (!sessionId) sessionId = mintSid();
  }
  function identityFields() {
    var f = { sid: sessionId };
    try {
      var tok = window.localStorage.getItem(OZ_TOKEN_KEY) || '';
      if (tok) f.oztoken = tok;
    } catch (e) { /* private mode */ }
    return f;
  }
  var logged = false;
  var listened = 0; // raw seconds actually played this page load
  var reported = 0; // seconds already sent to the server
  var lastTime = null; // currenttime at the last timeupdate while playing
  var scrubbing = false;

  function fmt(s) {
    s = Math.max(0, Math.floor(s || 0));
    return Math.floor(s / 60) + ':' + ('0' + (s % 60)).slice(-2);
  }
  function setButtons(state) {
    var label = state === 'playing' ? 'pause' : 'play';
    if (bigPlay) bigPlay.textContent = label;
    if (pp) pp.textContent = label;
  }
  function toggle() {
    if (audio.paused) audio.play().catch(function () {});
    else audio.pause();
  }
  function postListen(beacon) {
    var delta = Math.round(listened) - reported;
    if (delta < 1 || !trackId) return;
    reported += delta;
    var payload = { track_id: trackId, listened_seconds: delta };
    if (viaShare) payload.via = 'share';
    var idf = identityFields();
    payload.sid = idf.sid;
    if (idf.oztoken) payload.oztoken = idf.oztoken;
    var body = JSON.stringify(payload);
    if (beacon && navigator.sendBeacon) {
      navigator.sendBeacon('/api/player/listen', new Blob([body], { type: 'application/json' }));
    } else {
      fetch('/api/player/listen', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: body,
      }).catch(function () {});
    }
  }
  // seconds of real listening needed for a play: 30, or the whole track
  // when it is shorter than 30 seconds.
  function playThreshold() {
    if (!durationMs || durationMs <= 0) return 30;
    return Math.min(30, durationMs / 1000);
  }
  function maybeLogPlay() {
    if (!logged && listened >= playThreshold()) logPlay();
  }
  function logPlay() {
    if (logged || !trackId) return;
    logged = true;
    // send only the seconds not already reported as listen deltas, so the
    // play event never double-counts time the server already has.
    var delta = Math.round(listened) - reported;
    reported = Math.round(listened);
    var payload = { track_id: trackId, listened_seconds: delta };
    if (viaShare) payload.via = 'share';
    var idf = identityFields();
    payload.sid = idf.sid;
    if (idf.oztoken) payload.oztoken = idf.oztoken;
    fetch('/api/player/play', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }).catch(function () {});
  }

  audio.addEventListener('loadedmetadata', function () {
    if (audio.duration && isFinite(audio.duration)) {
      if (seek) seek.max = audio.duration;
      if (total) total.textContent = fmt(audio.duration);
    }
  });
  audio.addEventListener('timeupdate', function () {
    if (!audio.paused) {
      if (lastTime !== null) {
        var d = audio.currentTime - lastTime;
        // timeupdate fires ~4x a second; anything bigger is a seek or a
        // throttled timer, not listened time.
        if (d >= 0 && d <= 1.5) listened += d;
      }
      lastTime = audio.currentTime;
    }
    if (!scrubbing && seek) seek.value = audio.currentTime;
    if (elapsed) elapsed.textContent = fmt(audio.currentTime);
    maybeLogPlay();
  });
  audio.addEventListener('play', function () {
    lastTime = audio.currentTime;
    setButtons('playing');
  });
  audio.addEventListener('pause', function () {
    lastTime = null;
    setButtons('paused');
    postListen(false);
  });
  audio.addEventListener('ended', function () {
    // count the tail between the last timeupdate and the end, then only
    // count the play if enough was really listened to.
    if (lastTime !== null) {
      var tail = audio.currentTime - lastTime;
      if (tail >= 0 && tail <= 1.5) listened += tail;
      lastTime = null;
    }
    maybeLogPlay();
    postListen(false);
    var links = document.querySelectorAll('#nowbar a[href^="/track/"]');
    var nextUrl = null;
    links.forEach(function (a) {
      if (a.textContent.indexOf('next') > -1) nextUrl = a.getAttribute('href');
    });
    if (nextUrl) window.location.href = nextUrl + '?autoplay=1';
  });

  if (seek) {
    seek.addEventListener('input', function () {
      scrubbing = true;
      audio.currentTime = parseFloat(seek.value) || 0;
      lastTime = audio.currentTime;
      if (elapsed) elapsed.textContent = fmt(audio.currentTime);
    });
    seek.addEventListener('change', function () { scrubbing = false; });
  }
  if (bigPlay) bigPlay.addEventListener('click', toggle);
  if (pp) pp.addEventListener('click', toggle);
  // visible copy link: the /listen/<id> share url for this track.
  var copyBtn = document.getElementById('jp-copy');
  if (copyBtn) copyBtn.addEventListener('click', function () {
    if (!trackId) return;
    var url = window.location.origin + '/listen/' + trackId + '/';
    var reset = function (label) {
      setTimeout(function () { copyBtn.textContent = 'copy link'; }, 2000);
      copyBtn.textContent = label;
    };
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(url).then(
        function () { reset('copied'); },
        function () { reset('copy failed'); }
      );
    } else {
      // old browsers: select-all + execCommand fallback.
      var ta = document.createElement('textarea');
      ta.value = url;
      document.body.appendChild(ta);
      ta.select();
      try {
        if (document.execCommand('copy')) reset('copied');
        else reset('copy failed');
      } catch (e) { reset('copy failed'); }
      document.body.removeChild(ta);
    }
  });
  // delete, for downloaded tracks only: the button is baked into the
  // page by build.py only when the track came from /add. it stays
  // hidden unless this browser holds a live /add passcode session —
  // the same GET /api/queue probe the shell uses — so visitors never
  // see it. same call as /add's delete button: native confirm showing
  // the title, then POST /api/delete with the session cookie. on
  // success the button reads "deleted" and disables; the track is
  // gone from the built library on the next rebuild. on failure the
  // button flips to the service error, verbatim, for two seconds.
  var delBtn = document.getElementById('jp-delete');
  var delService = (window.__addService || '').replace(/\/+$/, '');
  var delTitle = (document.querySelector('h1') || {}).textContent || trackId;
  if (delBtn && !delService) delBtn.remove();
  if (delBtn && delService) {
    fetch(delService + '/api/queue', { credentials: 'include' })
      .then(function (r) {
        if (!r.ok) { delBtn.remove(); return; }
        delBtn.addEventListener('click', function () {
          if (!window.confirm('delete "' + delTitle + '" from the library? the mp3 and cover are removed from the disk.')) return;
          delBtn.disabled = true;
          delBtn.textContent = 'deleting…';
          fetch(delService + '/api/delete', {
            method: 'POST',
            credentials: 'include',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ id: trackId }),
          }).then(function (r2) {
            return r2.json().then(function (d) { return { status: r2.status, body: d }; });
          }).then(function (res) {
            var d = res.body || {};
            if (d.error) {
              delBtn.disabled = false;
              delBtn.textContent = d.error;
              setTimeout(function () {
                if (res.status === 401) { delBtn.remove(); return; }
                delBtn.textContent = 'delete';
              }, 2000);
              return;
            }
            delBtn.textContent = 'deleted';
          }).catch(function () {
            delBtn.disabled = false;
            delBtn.textContent = 'delete';
          });
        });
      })
      .catch(function () { delBtn.remove(); });
  }
  document.addEventListener('visibilitychange', function () {
    if (document.hidden) postListen(true);
  });
  window.addEventListener('pagehide', function () { postListen(true); });

  // remote control (phone -> projector -> this demo) — same protocol
  // as the index player (assets/index-player.js), but track pages only
  // need play / pause / toggle: one track, no queue. origin-checked,
  // allow-list only, and every accepted command gets a best-effort
  // {type:'demo-state', demo:'tunes-track', ...} reply to the sender.
  // note: audio.play() needs a user gesture somewhere on the projector
  // page first (browser autoplay rules).
  window.addEventListener('message', function (ev) {
    if (ev.origin !== 'https://casuconsulto.click'
      && !/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(ev.origin || '')) return;
    var msg = ev.data || {};
    if (msg.type !== 'demo-command') return;
    var ok = true;
    if (msg.cmd === 'play') audio.play().catch(function () {});
    else if (msg.cmd === 'pause') audio.pause();
    else if (msg.cmd === 'toggle') toggle();
    else if (msg.cmd === 'status') { /* no action, just the reply */ }
    else ok = false;
    var src = ev.source;
    var origin = ev.origin;
    setTimeout(function () {
      if (!src || !src.postMessage) return;
      try {
        src.postMessage({
          type: 'demo-state', demo: 'tunes-track', ok: ok, cmd: msg.cmd,
          state: audio.paused ? 'paused' : 'playing',
          track: trackId ? { id: trackId } : null,
        }, origin);
      } catch (e) { /* gone */ }
    }, 200);
  });

  // ?autoplay=1 — best effort continuous play; browsers may block it
  // without a gesture, in which case the direct mp3 link is right there.
  if (window.location.search.indexOf('autoplay=1') > -1) {
    audio.play().catch(function () {});
  }
})();
