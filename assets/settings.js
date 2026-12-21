// assets/settings.js — settings page wiring (/settings/). the page has
// no track list, so it needs its own small script. same localstorage
// keys as the player (player:tapAction, player:openPlayer), so a
// preference set here applies on the library and artist pages.
//
// spa shape: init() wires the (fresh) settings controls on the current
// page, destroy() is a no-op — the listeners live on nodes that are
// discarded when the content swaps out. the script auto-runs on a full
// load; the player calls window.__spaSettings.init() after an in-app
// navigation to /settings/.
(function () {
  var LS_TAP = 'player:tapAction';
  var LS_OPEN = 'player:openPlayer';
  var LS_OZ_TOKEN = 'player:ozToken';
  var LS_KNOWN_OZ = 'player:knownOz'; // this browser has logged in as oz before — the shell offers a login prompt on later visits, never auto-login

  // oz login: a passcode in /settings/ marks this device as oz. the
  // token from /api/player/auth lives in localstorage and rides along
  // with play/listen/heartbeat events; the server treats a valid
  // token as oz-personal and a fingerprint-only session as a visitor.
  // a log-out clears the token. the token survives refresh; a new
  // browser isn't oz until the passcode is entered there. the passcode
  // value is never stored anywhere — only the token is.
  function refreshOzUI() {
    var status = document.getElementById('oz-status');
    var form = document.getElementById('oz-login-form');
    var out = document.getElementById('oz-logout');
    var input = document.getElementById('oz-passcode');
    var token = '';
    try { token = window.localStorage.getItem(LS_OZ_TOKEN) || ''; } catch (e) { token = ''; }
    if (!status) return;
    var pkLogin = document.getElementById('oz-passkey-login');
    var pkEnroll = document.getElementById('oz-passkey-enroll');
    var pkOk = !!(window.__playerPasskey && window.__playerPasskey.supported());
    // passkey login only makes sense logged out; enroll stays
    // available logged in (add another device's passkey) and logged
    // out (bootstrapped by the passcode in the form).
    if (pkLogin) pkLogin.hidden = !pkOk || !!token;
    if (pkEnroll) pkEnroll.hidden = !pkOk;
    if (token) {
      status.textContent = 'this device is logged in as oz — its plays count as yours, and its now-playing is what /now/ shows.';
      if (form) form.hidden = true;
      if (out) out.hidden = false;
    } else {
      status.textContent = 'not logged in as oz — plays from this browser count as a visitor, not as yours.';
      if (form) form.hidden = false;
      if (out) out.hidden = true;
      if (input) input.value = '';
    }
  }

  function init() {
    var tap = 'replace';
    var openPlayer = false;
    try {
      var st = window.localStorage.getItem(LS_TAP);
      // 'here' and the old single-song 'replace' both mean 'replace'
      // now; only a stored 'add' stays 'add'.
      tap = (st === 'add') ? 'add' : 'replace';
      openPlayer = window.localStorage.getItem(LS_OPEN) === '1';
    } catch (e) { /* private mode: settings just don't persist */ }
    function save() {
      try {
        window.localStorage.setItem(LS_TAP, tap);
        window.localStorage.setItem(LS_OPEN, openPlayer ? '1' : '0');
      } catch (e) {}
    }
    document.querySelectorAll('input[name="tap-action"]').forEach(function (r) {
      if (r.value === tap) r.checked = true;
      r.addEventListener('change', function () {
        if (r.checked) {
          tap = r.value;
          save();
        }
      });
    });
    var openChk = document.getElementById('set-open-player');
    if (openChk) {
      openChk.checked = openPlayer;
      openChk.addEventListener('change', function () {
        openPlayer = !!openChk.checked;
        save();
      });
    }
    var loginForm = document.getElementById('oz-login-form');
    var loginBtn = document.getElementById('oz-login-btn');
    var input = document.getElementById('oz-passcode');
    var msg = document.getElementById('oz-msg');
    // the login is a real <form> now (with a named password field and
    // a username field, so bitwarden sees a complete login form and
    // offers to fill it). submit — button click or enter — runs the
    // same auth fetch; the form never posts natively.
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
              refreshOzUI();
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
    var logoutBtn = document.getElementById('oz-logout');
    if (logoutBtn) {
      logoutBtn.addEventListener('click', function () {
        try { window.localStorage.removeItem(LS_OZ_TOKEN); } catch (e) {}
        if (msg) msg.textContent = '';
        refreshOzUI();
      });
    }
    // passkey login + enroll (assets/passkey.js, dec 17, 2026). the
    // passcode form above stays as the fallback; enroll is gated by
    // the passcode typed there, or by this device's oz token when
    // already logged in.
    var pkMsg = document.getElementById('oz-passkey-msg') || msg;
    var pkLoginBtn = document.getElementById('oz-passkey-login');
    if (pkLoginBtn && window.__playerPasskey) {
      pkLoginBtn.addEventListener('click', function () {
        if (pkMsg) pkMsg.textContent = 'waiting for your passkey\u2026';
        window.__playerPasskey.login().then(function () {
          if (pkMsg) pkMsg.textContent = '';
          refreshOzUI();
        }).catch(function (e) {
          if (pkMsg) pkMsg.textContent = (e && e.message) || 'passkey login failed — the passcode still works.';
        });
      });
    }
    var pkEnrollBtn = document.getElementById('oz-passkey-enroll');
    if (pkEnrollBtn && window.__playerPasskey) {
      pkEnrollBtn.addEventListener('click', function () {
        var token = '';
        try { token = window.localStorage.getItem(LS_OZ_TOKEN) || ''; } catch (e) { token = ''; }
        var passcode = input ? (input.value || '').trim() : '';
        if (!token && !passcode) {
          if (pkMsg) pkMsg.textContent = 'enter the passcode above first — enrollment is gated by it (or log in, then enroll).';
          return;
        }
        if (pkMsg) pkMsg.textContent = 'waiting for your passkey\u2026';
        window.__playerPasskey.enroll(token ? { oztoken: token } : { passcode: passcode })
          .then(function () {
            if (input) input.value = '';
            refreshOzUI();
            if (pkMsg) pkMsg.textContent = 'passkey enrolled — this device can log in with it now.';
          }).catch(function (e) {
            if (pkMsg) pkMsg.textContent = (e && e.message) || 'passkey enrollment failed.';
          });
      });
    }
    // custom keybinds editor (assets/keybinds.js): renders the op
    // list into #keybind-list when this page has it. guarded — the
    // editor is a no-op anywhere the section doesn't exist.
    if (window.__keybindsEditor) window.__keybindsEditor.init();
    // font + theme picker (assets/appearance.js): wires the selects
    // when this page has them, and re-applies the stored choices.
    if (window.__appearance) window.__appearance.init();
    // audio engine (assets/audio-engine.js): eq + crossfade
    // toggles/sliders, diagnostics readout + persisted log.
    if (window.PlayerAudio) window.PlayerAudio.initSettings();
    initDeviceSession();
    refreshOzUI();
  }

  // device session editor + list (dec 13, docs/session-targeting.md)
  function initDeviceSession() {
    var label = document.getElementById('device-label');
    var cls = document.getElementById('device-class');
    var list = document.getElementById('session-list');
    if (!label || !cls) return;
    var tag = (window.__playerDevice && window.__playerDevice.tag()) || {};
    label.value = tag.label || '';
    cls.value = tag.device_class || 'web';
    function save() {
      try {
        window.localStorage.setItem('player:device',
          JSON.stringify({ device_class: cls.value, label: label.value.trim() || cls.value }));
      } catch (e) {}
    }
    label.addEventListener('change', save);
    cls.addEventListener('change', save);
    if (!list) return;
    fetch('/api/player/now').then(function (r) { return r.json(); }).then(function (d) {
      var sessions = (d && d.sessions) || [];
      if (!sessions.length) { list.textContent = 'no registered sessions yet — play something or wait for a poll.'; return; }
      var mySid = window.__playerDevice && window.__playerDevice.sid();
      list.textContent = '';
      sessions.forEach(function (e) {
        var row = document.createElement('div');
        row.className = 'set-row';
        var np = e.now_playing && e.now_playing.track_id
          ? (e.now_playing.is_playing ? 'playing ' : 'paused ') + e.now_playing.track_id : 'idle';
        row.textContent = e.label + ' · ' + e.device_class
          + (e.session_id === mySid ? ' · this device' : '')
          + (e.stale ? ' · stale' : ' · live') + ' · ' + np;
        list.appendChild(row);
      });
    }).catch(function () { list.textContent = 'session list unavailable.'; });
  }

  window.__spaSettings = {
    init: init,
    destroy: function () { /* listeners die with the swapped-out nodes */ },
  };
  if (document.getElementById('settings')) init();
})();
