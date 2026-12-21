// assets/remote.js — the /remote/ page: control oz's playing
// session from a phone, cross-device. postMessage can't reach
// across devices, so the server is the middleman: this page POSTs
// commands to /api/player/command and the playing session polls for
// them (see assets/index-player.js, pollRemoteCommands). state comes
// from GET /api/player/now, the same endpoint the /now/ badge reads.
//
// oz-only: a passcode (POST /api/player/auth, same flow as
// /settings/) or a passkey (assets/passkey.js) mints a token into
// localstorage player:ozToken; every
// command POST carries it, and a 401 (expired/revoked token) drops
// back to the passcode entry. the state poll is public and works
// without a token — only commands need one. no audio element here:
// this page is a remote, not a player.
//
// standalone page (no shell, no index-player.js): init on load.
// usage: open /remote/ on the phone, log in once, tap controls.
(function () {
  var LS_OZ_TOKEN = 'player:ozToken';
  var LS_KNOWN_OZ = 'player:knownOz'; // this browser has logged in as oz before — the shell offers a login prompt on later visits, never auto-login
  var POLL_MS = 5000;
  var stateTimer = null;
  var lastVolSent = 0;

  function $(id) { return document.getElementById(id); }
  function esc(s) {
    return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }
  function fmt(s) {
    s = Math.max(0, Math.floor(s || 0));
    return Math.floor(s / 60) + ':' + ('0' + (s % 60)).slice(-2);
  }
  function token() {
    try { return window.localStorage.getItem(LS_OZ_TOKEN) || ''; }
    catch (e) { return ''; }
  }
  function showAuth(msg) {
    var a = $('remote-auth'), m = $('remote-main');
    if (a) a.hidden = false;
    if (m) m.hidden = true;
    if (msg) {
      var el = $('remote-auth-msg');
      if (el) el.textContent = msg;
    }
    if (stateTimer) { clearInterval(stateTimer); stateTimer = null; }
  }
  function showMain() {
    var a = $('remote-auth'), m = $('remote-main');
    if (a) a.hidden = true;
    if (m) m.hidden = false;
    var msg = $('remote-auth-msg');
    if (msg) msg.textContent = '';
    loadState();
    if (stateTimer) clearInterval(stateTimer);
    stateTimer = setInterval(loadState, POLL_MS);
  }

  // ---- state ---------------------------------------------------------
  // same shape as /now/: track { track_id, title, artist, source,
  // cover_url, listen_url, short_url } | null, is_playing, position,
  // duration, last_seen, stale, plus queue_position / queue_total /
  // shuffle / repeat (added Dec 10, 2026 for this page).
  function renderState(d) {
    var box = $('remote-state');
    if (!box) return;
    if (!d || !d.ok) {
      box.innerHTML = '<div class="empty">now playing is unavailable right now.</div>';
      return;
    }
    if (!d.track) {
      box.innerHTML = '<div class="empty">nothing playing.<br/>play a track in the library and it will show up here.</div>';
      setToggleLabels(d);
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
      + (d.queue_position && d.queue_total ? ' &middot; ' + d.queue_position + ' / ' + d.queue_total : '')
      + '</p>';
    if (d.stale && d.last_seen) {
      h += '<p class="sub">last seen a while ago — the player stopped reporting, so this is the last track, paused.</p>';
    }
    h += '<p class="meta"><a href="' + esc(t.listen_url) + '">open the track</a></p>';
    h += '</div>';
    box.innerHTML = h;
    setToggleLabels(d);
  }
  // the toggle buttons show the CURRENT state: play/pause follows
  // is_playing, shuffle/repeat show their state and act as toggles.
  function setToggleLabels(d) {
    var play = $('remote-play');
    if (play) play.textContent = (d && d.is_playing) ? '\u275a\u275a pause' : '\u25b6 play';
    var sh = $('remote-shuffle');
    if (sh) {
      sh.textContent = 'shuffle: ' + ((d && d.shuffle) ? 'on' : 'off');
      sh.setAttribute('aria-pressed', (d && d.shuffle) ? 'true' : 'false');
    }
    var rp = $('remote-repeat');
    if (rp) {
      var mode = (d && d.repeat) || 'off';
      rp.textContent = 'repeat: ' + mode;
      rp.setAttribute('aria-pressed', mode === 'off' ? 'false' : 'true');
    }
  }
  function loadState() {
    fetch('/api/player/now')
      .then(function (r) { return r.json(); })
      .then(function (d) { renderState(d); })
      .catch(function () {
        var box = $('remote-state');
        if (box) box.innerHTML = '<div class="empty">now playing is unavailable right now.</div>';
      });
  }

  // ---- commands ------------------------------------------------------
  // POST /api/player/command { token, cmd, ...args }. 401 means the
  // token is dead: drop it and show the passcode entry. anything
  // else failing just notes it in the status line — the next tap
  // retries, and the playing session only ever takes a command once.
  function sendCommand(cmd, args, statusText) {
    var tok = token();
    if (!tok) { showAuth('log in to send commands.'); return; }
    var body = { token: tok, cmd: cmd };
    if (args) {
      Object.keys(args).forEach(function (k) { body[k] = args[k]; });
    }
    var st = $('remote-status');
    if (st && statusText) st.textContent = statusText;
    fetch('/api/player/command', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }).then(function (r) {
      if (r.status === 401) {
        try { window.localStorage.removeItem(LS_OZ_TOKEN); } catch (e) {}
        showAuth('session expired — log in again.');
        return null;
      }
      return r.json();
    }).then(function (d) {
      if (!d) return;
      if (!d.ok) {
        if (st) st.textContent = 'command failed: ' + (d.error || 'unknown error');
        return;
      }
      if (st) st.textContent = '';
      // the playing session polls every ~5s, so the state on screen
      // catches up on the next poll; refresh now for the impatient.
      setTimeout(loadState, 1200);
    }).catch(function () {
      if (st) st.textContent = 'command failed — check the connection and try again.';
    });
  }
  function bind(id, fn) {
    var el = $(id);
    if (el) el.addEventListener('click', fn);
  }

  function init() {
    var input = $('remote-passcode');
    var loginForm = $('remote-auth-form');
    var msg = $('remote-auth-msg');
    // real <form> now (named password field + username field, so
    // bitwarden sees a complete login form). submit runs the auth
    // fetch; the form never posts natively.
    if (loginForm && input) {
      loginForm.addEventListener('submit', function (ev) {
        ev.preventDefault();
        var passcode = (input.value || '').trim();
        if (!passcode) return;
        if (msg) msg.textContent = 'checking\u2026';
        fetch('/api/player/auth', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ passcode: passcode }),
        }).then(function (r) { return r.json().then(function (d) { return { status: r.status, d: d }; }); })
          .then(function (out) {
            if (out.status === 200 && out.d && out.d.token) {
              try {
                window.localStorage.setItem(LS_OZ_TOKEN, out.d.token);
                // mark this browser as oz's — later visits with no
                // token get a "log in?" prompt, never an auto-login.
                window.localStorage.setItem(LS_KNOWN_OZ, '1');
              } catch (e) {}
              input.value = '';
              if (msg) msg.textContent = '';
              showMain();
            } else if (out.status === 503) {
              if (msg) msg.textContent = 'oz login is not set up on the server yet.';
            } else {
              if (msg) msg.textContent = 'wrong passcode.';
            }
          })
          .catch(function () {
            if (msg) msg.textContent = 'login failed — try again.';
          });
      });
    }
    // passkey login (dec 17, 2026): same token as the passcode,
    // which stays right above as the fallback.
    var pkBtn = $('remote-passkey-login');
    if (pkBtn) {
      if (!(window.__playerPasskey && window.__playerPasskey.supported())) pkBtn.hidden = true;
      else pkBtn.addEventListener('click', function () {
        if (msg) msg.textContent = 'waiting for your passkey\u2026';
        window.__playerPasskey.login().then(function () {
          if (msg) msg.textContent = '';
          showMain();
        }).catch(function (e) {
          if (msg) msg.textContent = (e && e.message) || 'passkey login failed — the passcode still works.';
        });
      });
    }
    var logoutBtn = $('remote-logout');
    if (logoutBtn) {
      logoutBtn.addEventListener('click', function () {
        try { window.localStorage.removeItem(LS_OZ_TOKEN); } catch (e) {}
        showAuth('');
      });
    }
    bind('remote-prev', function () { sendCommand('prev', null, 'previous\u2026'); });
    bind('remote-play', function () { sendCommand('toggle', null, ''); });
    bind('remote-next', function () { sendCommand('next', null, 'next\u2026'); });
    bind('remote-seek-back', function () { sendCommand('seek', { seconds: -10 }, 'back 10s\u2026'); });
    bind('remote-seek-fwd', function () { sendCommand('seek', { seconds: 10 }, 'forward 10s\u2026'); });
    bind('remote-mute', function () { sendCommand('mute', null, ''); });
    bind('remote-shuffle', function () { sendCommand('shuffle', null, ''); });
    bind('remote-repeat', function () { sendCommand('repeat', null, ''); });
    bind('remote-stop', function () { sendCommand('stop', null, 'stopped.'); });
    // volume: send on release, and throttled while dragging (a drag
    // fires input constantly; the playing session only takes the
    // latest command anyway, so there's no point spamming it).
    var vol = $('remote-volume');
    if (vol) {
      vol.addEventListener('input', function () {
        var now = Date.now();
        if (now - lastVolSent < 150) return;
        lastVolSent = now;
        sendCommand('volume', { level: parseFloat(vol.value) }, '');
      });
      vol.addEventListener('change', function () {
        lastVolSent = Date.now();
        sendCommand('volume', { level: parseFloat(vol.value) }, '');
      });
    }
    // a stored token means this device is oz: show the controls at
    // once. a dead token reveals itself on the first command (401)
    // and drops back to the passcode entry — the state poll is
    // public and never validates the token, so it can't probe it.
    if (token()) showMain();
    else showAuth('');
  }

  if (document.getElementById('remote-auth') || document.getElementById('remote-main')) init();
})();
