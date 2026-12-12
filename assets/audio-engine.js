// assets/audio-engine.js — webaudio graph for eq + crossfade
// (dec 12, 2026; promoted from the dec 12 background-playback
// probe, assets/webaudio-probe.js, which proved the path on oz's
// iphone: navigator.audioSession.type='playback' claimed before
// context creation, main element captured -> gain -> 3 biquads ->
// destination, context stayed "running" through hidden).
//
// why a graph at all: ios ignores HTMLMediaElement.volume, so
// fades cannot be element-volume ramps — they are GainNode ramps
// here. eq is the same graph. dec 10 evidence stands for the
// ambient session type (capture killed background playback; the
// viz shadow element is that workaround and is untouched). the
// playback session type is the difference; where audioSession is
// unsupported (older ios, desktop) the graph still works in the
// foreground and settings copy says background may stop.
//
// shape: each deck element is captured exactly once ever
// (createMediaElementSource is once-per-element) into its own
// deck gain; deck gains sum into master gain -> low/mid/high
// biquads -> destination. crossfade ramps the two deck gains on
// equal-power curves (cos out / sin in) so perceived loudness
// holds through the overlap. toggling eq/crossfade off flattens
// eq + master and stops fading; full detach needs a reload, and
// the settings copy says so.
//
// defaults: eq off, crossfade off. off means untouched — no
// context, no capture, current hard-cut playback exactly. the
// probe's stored toggle/eq values migrate: probe on -> eq on,
// same eq storage key, same transition log (now "diagnostics").
(function () {
  var LS_EQ_ON = 'player:audioEq';
  var LS_PROBE_ON = 'player:webaudioProbe'; // migrated once
  var LS_XFADE_ON = 'player:crossfade';
  var LS_XFADE_SECS = 'player:crossfadeSecs';
  var LS_EQ = 'player:webaudioProbeEq'; // {gain, low, mid, high} db
  var LS_LOG = 'player:webaudioProbeLog';
  var LOG_CAP = 200;
  var XFADE_DEFAULT_SECS = 4;
  var XFADE_MAX_SECS = 12;

  var graph = null; // {ctx, master, low, mid, high}
  var graphFailed = false;
  var decks = []; // [{el, src, gain}] captured elements, once each

  function lsGet(k) { try { return window.localStorage.getItem(k); } catch (e) { return null; } }
  function lsSet(k, v) { try { window.localStorage.setItem(k, v); } catch (e) {} }

  // one-time migration: the probe toggle was the eq path; if it was
  // left on, eq starts on. the probe key is then cleared so the
  // migration never re-runs over a later explicit eq-off.
  (function migrate() {
    if (lsGet(LS_EQ_ON) === null && lsGet(LS_PROBE_ON) === '1') {
      lsSet(LS_EQ_ON, '1');
    }
    if (lsGet(LS_PROBE_ON) !== null) {
      try { window.localStorage.removeItem(LS_PROBE_ON); } catch (e) {}
    }
  })();

  function eqOn() { return lsGet(LS_EQ_ON) === '1'; }
  function xfadeOn() { return lsGet(LS_XFADE_ON) === '1'; }
  function xfadeSecs() {
    var v = parseFloat(lsGet(LS_XFADE_SECS));
    if (!isFinite(v)) return XFADE_DEFAULT_SECS;
    return Math.max(0, Math.min(XFADE_MAX_SECS, v));
  }
  // the graph is needed when either feature is on; crossfade alone
  // captures with eq flat.
  function enabled() { return eqOn() || xfadeOn(); }
  function settings() {
    return { eqOn: eqOn(), xfadeOn: xfadeOn(), xfadeSecs: xfadeSecs() };
  }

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

  // set the session type BEFORE creating/resuming the context —
  // that ordering is what the probe proved. feature-detected,
  // fail-soft: unsupported browsers still get eq/crossfade in the
  // foreground.
  function claimPlaybackSession() {
    var info = audioSessionInfo();
    if (!info.supported) { logEvent('audioSession unsupported on this browser'); return info; }
    if (info.type !== 'playback') {
      try {
        navigator.audioSession.type = 'playback';
        logEvent('audioSession.type set to playback (was ' + info.type + ')');
      } catch (e) {
        logEvent('audioSession.type=playback threw: ' + (e && e.message || e));
      }
    }
    return audioSessionInfo();
  }

  function applyEq() {
    if (!graph) return;
    var v = eqOn() ? eqValues() : { gain: 0, low: 0, mid: 0, high: 0 };
    // master gain slider is db too, converted; flat = unity.
    graph.master.gain.value = Math.pow(10, v.gain / 20);
    graph.low.gain.value = v.low;
    graph.mid.gain.value = v.mid;
    graph.high.gain.value = v.high;
  }

  function ensureGraph(reason) {
    if (!enabled() || graphFailed) return null;
    if (!graph) {
      claimPlaybackSession();
      try {
        var AC = window.AudioContext || window.webkitAudioContext;
        if (!AC) { graphFailed = true; logEvent('no AudioContext on this browser'); return null; }
        var ctx = new AC();
        var master = ctx.createGain();
        var low = ctx.createBiquadFilter(); low.type = 'lowshelf'; low.frequency.value = 200;
        var mid = ctx.createBiquadFilter(); mid.type = 'peaking'; mid.frequency.value = 1000; mid.Q.value = 0.9;
        var high = ctx.createBiquadFilter(); high.type = 'highshelf'; high.frequency.value = 4000;
        master.connect(low); low.connect(mid); mid.connect(high);
        high.connect(ctx.destination);
        graph = { ctx: ctx, master: master, low: low, mid: mid, high: high };
        ctx.addEventListener('statechange', function () {
          logEvent('context state -> ' + ctx.state + ' (visibility ' + document.visibilityState + ')');
          renderReadout();
        });
        logEvent('graph built (' + reason + '): decks -> master -> low/mid/high -> destination; context ' + ctx.state);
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

  function deckFor(el) {
    for (var i = 0; i < decks.length; i++) if (decks[i].el === el) return decks[i];
    return null;
  }

  // capture an element into its deck gain (once ever per element).
  // returns the deck {el, src, gain} or null when the graph is off
  // or unavailable — callers fall back to hard-cut playback.
  function ensureDeck(el, reason) {
    if (!el || !enabled()) return null;
    var existing = deckFor(el);
    if (existing) { ensureGraph(reason || 'deck'); return existing; }
    var g = ensureGraph(reason || 'deck');
    if (!g) return null;
    try {
      var src = g.ctx.createMediaElementSource(el);
      var gain = g.ctx.createGain();
      gain.gain.value = 1;
      src.connect(gain);
      gain.connect(g.master);
      var deck = { el: el, src: src, gain: gain };
      decks.push(deck);
      logEvent('deck captured (' + (el.id || 'deck') + ')');
      return deck;
    } catch (e) {
      logEvent('deck capture failed: ' + (e && e.message || e));
      return null;
    }
  }

  // immediate deck level, cancelling any scheduled ramp. used to
  // reset a deck after a fade completes or is cancelled.
  function setDeckLevel(el, v) {
    var d = deckFor(el);
    if (!d || !graph) return;
    try {
      d.gain.gain.cancelScheduledValues(graph.ctx.currentTime);
      d.gain.gain.setValueAtTime(v, graph.ctx.currentTime);
    } catch (e) { d.gain.gain.value = v; }
  }

  // equal-power crossfade: outgoing cos, incoming sin, sampled
  // into value curves. returns false (caller hard-cuts) when the
  // graph or either deck is unavailable.
  function fade(outEl, inEl, secs) {
    if (!(secs > 0)) return false;
    var out = ensureDeck(outEl, 'crossfade');
    var inc = ensureDeck(inEl, 'crossfade');
    if (!out || !inc || !graph) return false;
    var t0 = graph.ctx.currentTime;
    var steps = Math.max(8, Math.round(secs * 20));
    var outCurve = new Float32Array(steps + 1);
    var inCurve = new Float32Array(steps + 1);
    for (var i = 0; i <= steps; i++) {
      var x = i / steps;
      outCurve[i] = Math.cos(x * Math.PI / 2);
      inCurve[i] = Math.sin(x * Math.PI / 2);
    }
    try {
      out.gain.gain.cancelScheduledValues(t0);
      inc.gain.gain.cancelScheduledValues(t0);
      out.gain.gain.setValueCurveAtTime(outCurve, t0, secs);
      inc.gain.gain.setValueCurveAtTime(inCurve, t0, secs);
    } catch (e) {
      // older engines without value curves: linear ramps still fade.
      out.gain.gain.setValueAtTime(1, t0);
      out.gain.gain.linearRampToValueAtTime(0, t0 + secs);
      inc.gain.gain.setValueAtTime(0, t0);
      inc.gain.gain.linearRampToValueAtTime(1, t0 + secs);
    }
    logEvent('crossfade ' + secs + 's (equal-power)');
    return true;
  }

  // transition logging, only while a feature is enabled, so the
  // diagnostics log stays the experiment record the probe started.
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
    // any gesture while enabled is a chance to build/resume inside
    // the gesture chain ios wants. capture of the main deck itself
    // is index-player's call (it owns the decks).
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
      + ' · eq: ' + (eqOn() ? 'on' : 'off')
      + ' · crossfade: ' + (xfadeOn() ? xfadeSecs() + 's' : 'off');
  }
  function renderReadout() {
    var el = document.getElementById('audio-readout');
    if (el) el.textContent = readoutText();
  }
  function renderLog() {
    var el = document.getElementById('audio-log');
    if (!el) return;
    var entries = readLog();
    el.textContent = entries.length
      ? entries.map(function (e) { return e.t.slice(11, 19) + '  ' + e.what; }).join('\n')
      : '(no audio events yet)';
  }

  function initSettings() {
    var eqToggle = document.getElementById('set-audio-eq');
    if (!eqToggle) return;
    eqToggle.checked = eqOn();
    eqToggle.addEventListener('change', function () {
      lsSet(LS_EQ_ON, eqToggle.checked ? '1' : '0');
      logEvent('eq toggled ' + (eqToggle.checked ? 'on' : 'off')
        + (eqToggle.checked ? '' : ' (graph bypassed flat; reload to fully detach)'));
      if (eqToggle.checked) {
        ensureGraph('settings toggle');
        var main = document.getElementById('player');
        if (main) ensureDeck(main, 'settings toggle');
      } else applyEq();
      renderReadout();
    });
    var xfToggle = document.getElementById('set-crossfade');
    if (xfToggle) {
      xfToggle.checked = xfadeOn();
      xfToggle.addEventListener('change', function () {
        lsSet(LS_XFADE_ON, xfToggle.checked ? '1' : '0');
        logEvent('crossfade toggled ' + (xfToggle.checked ? 'on' : 'off'));
        if (xfToggle.checked) {
          ensureGraph('settings toggle');
          var main = document.getElementById('player');
          if (main) ensureDeck(main, 'settings toggle');
        }
        renderReadout();
      });
    }
    var xfSecs = document.getElementById('set-crossfade-secs');
    var xfSecsVal = document.getElementById('set-crossfade-secs-val');
    if (xfSecs) {
      xfSecs.value = String(xfadeSecs());
      if (xfSecsVal) xfSecsVal.textContent = xfSecs.value + 's';
      xfSecs.addEventListener('input', function () {
        lsSet(LS_XFADE_SECS, xfSecs.value);
        if (xfSecsVal) xfSecsVal.textContent = xfSecs.value + 's';
        renderReadout();
      });
    }
    ['gain', 'low', 'mid', 'high'].forEach(function (band) {
      var slider = document.getElementById('audio-eq-' + band);
      var val = document.getElementById('audio-eq-' + band + '-val');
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
    var clear = document.getElementById('audio-log-clear');
    if (clear) clear.addEventListener('click', function () {
      lsSet(LS_LOG, '[]');
      renderLog();
    });
    renderReadout();
    renderLog();
  }

  wireLogging();
  window.PlayerAudio = {
    initSettings: initSettings,
    ensureGraph: ensureGraph,
    ensureDeck: ensureDeck,
    fade: fade,
    setDeckLevel: setDeckLevel,
    enabled: enabled,
    settings: settings,
    _graph: function () { return graph; },
    _decks: function () { return decks.slice(); },
    _log: readLog,
  };
  // back-compat for anything still probing the old global.
  window.__webaudioProbe = window.PlayerAudio;
})();
