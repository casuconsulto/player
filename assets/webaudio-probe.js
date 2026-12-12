// assets/webaudio-probe.js — ios webaudio background-playback probe
// (dec 12, 2026). question: does navigator.audioSession.type =
// 'playback' (safari 16.4+) keep an AudioContext running through
// lock/background when the main <audio id="player"> is captured via
// MediaElementSource -> gain -> 3 biquads -> destination? dec 10
// evidence: capture without it killed background playback (the viz
// shadow element is the workaround). this probe gates crossfade +
// eq: ios ignores HTMLMediaElement.volume, so fades need a GainNode
// in the same graph.
//
// default off, and off means untouched: no context, no capture, no
// listeners that matter. an element can be captured exactly once
// ever, so once the graph exists toggling off only flattens
// gain/eq (bypass) — full detach needs a reload, and the settings
// copy says so. the viz shadow path is a separate element + context
// and keeps working either way.
//
// readout: audioSession support/type, live context state, visibility,
// and a timestamped transition log persisted in localstorage (capped)
// so oz can lock the phone, come back, and read what happened.
(function () {
  var LS_ON = 'player:webaudioProbe';
  var LS_EQ = 'player:webaudioProbeEq'; // {gain, low, mid, high} db-ish
  var LS_LOG = 'player:webaudioProbeLog';
  var LOG_CAP = 200;

  var graph = null; // {ctx, src, gain, low, mid, high}
  var graphFailed = false;

  function lsGet(k) { try { return window.localStorage.getItem(k); } catch (e) { return null; } }
  function lsSet(k, v) { try { window.localStorage.setItem(k, v); } catch (e) {} }

  function enabled() { return lsGet(LS_ON) === '1'; }

  function eqValues() {
    var d = { gain: 0, low: 0, mid: 0, high: 0 };
    try {
      var raw = JSON.parse(lsGet(LS_EQ) || 'null');
      if (raw) ['gain', 'low', 'mid', 'high'].forEach(function (k) {
        var v = parseFloat(raw[k]);
        if (isFinite(v)) d[k] = Math.max(-12, Math.min(12, v));
      });
    } catch (e) {}
    return d;
  }

  function readLog() {
    try { return JSON.parse(lsGet(LS_LOG) || '[]') || []; } catch (e) { return []; }
  }
  function logEvent(what) {
    var entries = readLog();
    entries.push({ t: new Date().toISOString(), what: what });
    if (entries.length > LOG_CAP) entries = entries.slice(entries.length - LOG_CAP);
    lsSet(LS_LOG, JSON.stringify(entries));
    renderLog();
  }

  function audioSessionInfo() {
    if (!('audioSession' in navigator) || !navigator.audioSession) {
      return { supported: false, type: null };
    }
    var type = null;
    try { type = navigator.audioSession.type; } catch (e) {}
    return { supported: true, type: type };
  }

  // set the session type BEFORE creating/resuming the context — that
  // ordering is the whole hypothesis. feature-detected, fail-soft.
  function claimPlaybackSession() {
    var info = audioSessionInfo();
    if (!info.supported) { logEvent('audioSession unsupported on this browser'); return info; }
    try {
      navigator.audioSession.type = 'playback';
      logEvent('audioSession.type set to playback (was ' + info.type + ')');
    } catch (e) {
      logEvent('audioSession.type=playback threw: ' + (e && e.message || e));
    }
    return audioSessionInfo();
  }

  function applyEq() {
    if (!graph) return;
    var v = enabled() ? eqValues() : { gain: 0, low: 0, mid: 0, high: 0 };
    // gain slider is db too, converted; flat = unity.
    graph.gain.gain.value = Math.pow(10, v.gain / 20);
    graph.low.gain.value = v.low;
    graph.mid.gain.value = v.mid;
    graph.high.gain.value = v.high;
  }

  // build (once) and resume. call from a user gesture where possible:
  // the settings toggle, or any pointer/key gesture while enabled.
  function ensureGraph(reason) {
    if (!enabled() || graphFailed) return null;
    var audio = document.getElementById('player');
    if (!audio) return null;
    if (!graph) {
      claimPlaybackSession();
      try {
        var AC = window.AudioContext || window.webkitAudioContext;
        if (!AC) { graphFailed = true; logEvent('no AudioContext on this browser'); return null; }
        var ctx = new AC();
        var src = ctx.createMediaElementSource(audio);
        var gain = ctx.createGain();
        var low = ctx.createBiquadFilter(); low.type = 'lowshelf'; low.frequency.value = 200;
        var mid = ctx.createBiquadFilter(); mid.type = 'peaking'; mid.frequency.value = 1000; mid.Q.value = 0.9;
        var high = ctx.createBiquadFilter(); high.type = 'highshelf'; high.frequency.value = 4000;
        src.connect(gain); gain.connect(low); low.connect(mid); mid.connect(high);
        high.connect(ctx.destination);
        graph = { ctx: ctx, src: src, gain: gain, low: low, mid: mid, high: high };
        ctx.addEventListener('statechange', function () {
          logEvent('context state -> ' + ctx.state + ' (visibility ' + document.visibilityState + ')');
          renderReadout();
        });
        logEvent('graph built (' + reason + '): main element captured -> gain -> low/mid/high -> destination; context ' + ctx.state);
      } catch (e) {
        graphFailed = true;
        logEvent('graph build failed: ' + (e && e.message || e));
        return null;
      }
    }
    applyEq();
    if (graph.ctx.state !== 'running' && graph.ctx.resume) {
      graph.ctx.resume().then(function () {
        logEvent('context resume ok -> ' + graph.ctx.state + ' (' + reason + ')');
        renderReadout();
      }).catch(function (e) {
        logEvent('context resume rejected: ' + (e && e.message || e));
      });
    }
    renderReadout();
    return graph;
  }

  // transition logging: visibility + element play/pause, only while
  // the probe is enabled, so the log is the experiment record.
  var wired = false;
  function wireLogging() {
    if (wired) return;
    wired = true;
    document.addEventListener('visibilitychange', function () {
      if (!enabled()) return;
      logEvent('visibility -> ' + document.visibilityState
        + ' (context ' + (graph ? graph.ctx.state : 'none') + ')');
      renderReadout();
    });
    var audio = document.getElementById('player');
    if (audio) {
      ['play', 'pause', 'ended'].forEach(function (ev) {
        audio.addEventListener(ev, function () {
          if (!enabled()) return;
          logEvent('audio ' + ev + ' (context ' + (graph ? graph.ctx.state : 'none')
            + ', visibility ' + document.visibilityState + ')');
          if (ev === 'play') ensureGraph('audio play event');
        });
      });
    }
    // any gesture while enabled is a chance to build/resume inside
    // the gesture chain ios wants.
    ['pointerdown', 'keydown'].forEach(function (ev) {
      document.addEventListener(ev, function () {
        if (enabled()) ensureGraph(ev + ' gesture');
      }, true);
    });
  }

  function readoutText() {
    var info = audioSessionInfo();
    return 'audioSession: ' + (info.supported ? 'supported, type=' + info.type : 'unsupported')
      + ' · context: ' + (graph ? graph.ctx.state : (graphFailed ? 'failed' : 'not built'))
      + ' · visibility: ' + document.visibilityState
      + ' · probe: ' + (enabled() ? 'on' : 'off');
  }
  function renderReadout() {
    var el = document.getElementById('probe-readout');
    if (el) el.textContent = readoutText();
  }
  function renderLog() {
    var el = document.getElementById('probe-log');
    if (!el) return;
    var entries = readLog();
    el.textContent = entries.length
      ? entries.map(function (e) { return e.t.slice(11, 19) + '  ' + e.what; }).join('\n')
      : '(no probe events yet)';
  }

  function initSettings() {
    var toggle = document.getElementById('set-webaudio-probe');
    if (!toggle) return;
    toggle.checked = enabled();
    toggle.addEventListener('change', function () {
      lsSet(LS_ON, toggle.checked ? '1' : '0');
      logEvent('probe toggled ' + (toggle.checked ? 'on' : 'off')
        + (toggle.checked ? '' : ' (graph bypassed flat; reload to fully detach)'));
      if (toggle.checked) ensureGraph('settings toggle');
      else applyEq();
      renderReadout();
    });
    ['gain', 'low', 'mid', 'high'].forEach(function (band) {
      var slider = document.getElementById('probe-eq-' + band);
      var val = document.getElementById('probe-eq-' + band + '-val');
      if (!slider) return;
      slider.value = String(eqValues()[band]);
      if (val) val.textContent = slider.value + ' db';
      slider.addEventListener('input', function () {
        var v = eqValues();
        v[band] = parseFloat(slider.value) || 0;
        lsSet(LS_EQ, JSON.stringify(v));
        if (val) val.textContent = slider.value + ' db';
        applyEq();
      });
    });
    var clear = document.getElementById('probe-log-clear');
    if (clear) clear.addEventListener('click', function () {
      lsSet(LS_LOG, '[]');
      renderLog();
    });
    renderReadout();
    renderLog();
  }

  wireLogging();
  // probe left on across a reload: rebuild on first gesture (the
  // listeners above), and say so in the log when settings renders.
  window.__webaudioProbe = {
    initSettings: initSettings,
    ensureGraph: ensureGraph,
    enabled: enabled,
    _graph: function () { return graph; },
    _log: readLog,
  };
})();
