// assets/player.js — custom js player for track pages.
// the <audio> element is the streaming engine (progressive playback,
// seeking works, fine on ios safari); js owns the controls and the
// tracking. there are no native controls on the page — the direct mp3
// link under the player is the fallback.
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
    var body = JSON.stringify({ track_id: trackId, listened_seconds: delta });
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
    fetch('/api/player/play', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ track_id: trackId, listened_seconds: delta }),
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
