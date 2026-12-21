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
// eq v2 (dec 13, 2026, oz: eq proven on device, make it proper):
// two modes sharing one biquad chain between master and
// destination. graphic: customizable band count (presets or free
// input 1..64), bands log-spaced across hearing, end bands
// shelves, inner peaking, q from spacing. parametric (fruity
// parametric inspired): arbitrary filters, each type/freq/q/gain,
// canvas curve with draggable nodes. mode/count/type changes
// rebuild the chain; value drags update params in place. state
// versioned (player:eqV2); the old 3-band values migrate in.
//
// shape: each deck element is captured exactly once ever
// (createMediaElementSource is once-per-element) into its own
// deck gain; deck gains sum into master gain -> eq biquad chain
// -> destination. crossfade ramps the two deck gains on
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
  var LS_EQ = 'player:webaudioProbeEq'; // legacy {gain, low, mid, high} db
  var LS_EQ2 = 'player:eqV2';
  var LS_LOG = 'player:webaudioProbeLog';
  var FREQ_MIN = 20, FREQ_MAX = 20000;
  var FILTER_TYPES = ['peaking', 'lowshelf', 'highshelf', 'lowpass', 'highpass', 'bandpass', 'notch'];
  var GAIN_TYPES = { peaking: 1, lowshelf: 1, highshelf: 1 };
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

  function clamp(v, lo, hi) { v = parseFloat(v); return isFinite(v) ? Math.max(lo, Math.min(hi, v)) : lo; }

  // band center frequencies for graphic mode: log-spaced around
  // the geometric center of hearing (~632hz). the span widens
  // with band count — 3 bands over 2 decades (63..6.3k, shelves
  // where they do something), 31 bands nearly the full
  // 20hz..20khz. span decades = 3 * (1 - 1/n).
  function bandFreqs(n) {
    n = Math.max(1, Math.min(64, Math.round(n) || 1));
    if (n === 1) return [1000];
    var center = Math.sqrt(FREQ_MIN * FREQ_MAX);
    var decades = 3 * (1 - 1 / n);
    var lo = center / Math.pow(10, decades / 2);
    var out = [];
    for (var i = 0; i < n; i++) out.push(lo * Math.pow(10, decades * i / (n - 1)));
    return out;
  }
  // peaking q so adjacent bands tile: bandwidth = spacing in
  // octaves, q = sqrt(2^bw) / (2^bw - 1).
  function bandQ(n) {
    if (n < 2) return 0.9;
    var bw = (3 * (1 - 1 / n) / (n - 1)) * Math.log2(10);
    var p = Math.pow(2, bw);
    return Math.max(0.3, Math.min(12, Math.sqrt(p) / (p - 1)));
  }
  function fmtFreq(f) {
    if (f >= 1000) return (Math.round(f / 100) / 10).toString().replace(/\.0$/, '') + 'k';
    return String(Math.round(f));
  }

  function defaultEqState() {
    return {
      v: 2, mode: 'graphic', gain: 0,
      graphic: { count: 10, gains: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
      parametric: { filters: [
        { type: 'lowshelf', freq: 200, q: 0.707, gain: 0 },
        { type: 'peaking', freq: 1000, q: 0.9, gain: 0 },
        { type: 'highshelf', freq: 4000, q: 0.707, gain: 0 },
      ] },
    };
  }
  function sanitizeFilter(f) {
    f = f || {};
    return {
      type: FILTER_TYPES.indexOf(f.type) >= 0 ? f.type : 'peaking',
      freq: clamp(f.freq, FREQ_MIN, FREQ_MAX),
      q: clamp(f.q, 0.1, 18),
      gain: clamp(f.gain, -18, 18),
    };
  }
  function sanitizeEqState(s) {
    var d = defaultEqState();
    if (!s || s.v !== 2) return d;
    d.mode = s.mode === 'parametric' ? 'parametric' : 'graphic';
    d.gain = clamp(s.gain, -12, 12);
    if (s.graphic) {
      d.graphic.count = Math.max(1, Math.min(64, Math.round(s.graphic.count) || 10));
      var g = Array.isArray(s.graphic.gains) ? s.graphic.gains : [];
      d.graphic.gains = [];
      for (var i = 0; i < d.graphic.count; i++) d.graphic.gains.push(clamp(g[i] || 0, -12, 12));
    }
    if (s.parametric && Array.isArray(s.parametric.filters)) {
      d.parametric.filters = s.parametric.filters.slice(0, 32).map(sanitizeFilter);
    }
    return d;
  }
  // load v2 state; first run migrates the legacy 3-band values
  // into graphic-3 + the equivalent parametric shelves/peaking.
  function eqState() {
    try {
      var raw = JSON.parse(lsGet(LS_EQ2) || 'null');
      if (raw) return sanitizeEqState(raw);
    } catch (e) {}
    var s = defaultEqState();
    try {
      var old = JSON.parse(lsGet(LS_EQ) || 'null');
      if (old) {
        s.gain = clamp(old.gain || 0, -12, 12);
        s.graphic = { count: 3, gains: [clamp(old.low || 0, -12, 12), clamp(old.mid || 0, -12, 12), clamp(old.high || 0, -12, 12)] };
        s.parametric.filters[0].gain = s.graphic.gains[0];
        s.parametric.filters[1].gain = s.graphic.gains[1];
        s.parametric.filters[2].gain = s.graphic.gains[2];
      }
    } catch (e) {}
    lsSet(LS_EQ2, JSON.stringify(s));
    return s;
  }
  function saveEqState(s) { lsSet(LS_EQ2, JSON.stringify(sanitizeEqState(s))); }

  // the filter list the chain should realize right now.
  function eqFilterSpecs(s) {
    if (s.mode === 'parametric') return s.parametric.filters.map(sanitizeFilter);
    var freqs = bandFreqs(s.graphic.count);
    var q = bandQ(s.graphic.count);
    return freqs.map(function (f, i) {
      var type = s.graphic.count === 1 ? 'peaking'
        : i === 0 ? 'lowshelf' : i === freqs.length - 1 ? 'highshelf' : 'peaking';
      return { type: type, freq: f, q: type === 'peaking' ? q : 0.707, gain: s.graphic.gains[i] || 0 };
    });
  }
  // sample a graphic curve (gains at band freqs) at a new count,
  // linear in log-freq, clamped at the ends — count changes keep
  // the shape instead of resetting it.
  function resampleGains(oldCount, oldGains, newCount) {
    var of = bandFreqs(oldCount), nf = bandFreqs(newCount);
    return nf.map(function (f) {
      if (oldCount === 1) return oldGains[0] || 0;
      var x = Math.log(f);
      if (x <= Math.log(of[0])) return oldGains[0] || 0;
      if (x >= Math.log(of[of.length - 1])) return oldGains[oldGains.length - 1] || 0;
      for (var i = 1; i < of.length; i++) {
        if (x <= Math.log(of[i])) {
          var t = (x - Math.log(of[i - 1])) / (Math.log(of[i]) - Math.log(of[i - 1]));
          return (oldGains[i - 1] || 0) + t * ((oldGains[i] || 0) - (oldGains[i - 1] || 0));
        }
      }
      return 0;
    }).map(function (g) { return Math.round(clamp(g, -12, 12) * 10) / 10; });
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

  // realize the eq state in the graph. structure changes (mode,
  // band count, filter types/count) rebuild the biquad chain
  // between master and destination; value-only changes update
  // params in place so slider/node drags stay smooth. eq off =
  // master straight to destination (true bypass, not flat
  // biquads) and master gain unity.
  function applyEq() {
    if (!graph) return;
    var s = eqState();
    graph.master.gain.value = eqOn() ? Math.pow(10, s.gain / 20) : 1;
    var specs = eqOn() ? eqFilterSpecs(s) : [];
    var sig = specs.map(function (f) { return f.type; }).join(',');
    if (sig !== graph.eqSig) {
      try { graph.master.disconnect(); } catch (e) {}
      graph.filters.forEach(function (n) { try { n.disconnect(); } catch (e) {} });
      graph.filters = specs.map(function (f) {
        var n = graph.ctx.createBiquadFilter();
        n.type = f.type;
        return n;
      });
      var head = graph.master;
      graph.filters.forEach(function (n) { head.connect(n); head = n; });
      head.connect(graph.ctx.destination);
      graph.eqSig = sig;
    }
    graph.filters.forEach(function (n, i) {
      var f = specs[i];
      n.frequency.value = f.freq;
      n.Q.value = f.q;
      n.gain.value = GAIN_TYPES[f.type] ? f.gain : 0;
    });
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
        master.connect(ctx.destination); // applyEq splices the chain in
        graph = { ctx: ctx, master: master, filters: [], eqSig: '' };
        ctx.addEventListener('statechange', function () {
          logEvent('context state -> ' + ctx.state + ' (visibility ' + document.visibilityState + ')');
          renderReadout();
        });
        logEvent('graph built (' + reason + '): decks -> master -> eq chain -> destination; context ' + ctx.state);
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

  // ---- eq v2 settings ui -------------------------------------
  var eqSel = 0; // selected parametric filter index
  var PRESETS = {
    flat: function () { return 0; },
    'bass boost': function (f) { return f < 250 ? 6 : f < 1000 ? 2 : 0; },
    vocal: function (f) { return f < 150 ? -3 : f < 400 ? 0 : f < 4000 ? 4 : f < 8000 ? 2 : 0; },
    lofi: function (f) { return f < 200 ? -6 : f < 3000 ? 3 : -9; },
  };

  function el(tag, cls, text) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  }
  function mutateEq(fn) {
    var s = eqState();
    fn(s);
    saveEqState(s);
    applyEq();
    return eqState();
  }

  function renderGraphic() {
    var host = document.getElementById('eq-bands');
    if (!host) return;
    var s = eqState();
    var freqs = bandFreqs(s.graphic.count);
    host.textContent = '';
    freqs.forEach(function (f, i) {
      var col = el('div', 'eq-band');
      var val = el('span', 'eq-band-val', (s.graphic.gains[i] || 0) + '');
      var slider = el('input', 'eq-band-slider');
      slider.type = 'range'; slider.min = '-12'; slider.max = '12'; slider.step = '0.5';
      slider.value = String(s.graphic.gains[i] || 0);
      slider.setAttribute('aria-label', fmtFreq(f) + 'hz eq db');
      slider.addEventListener('input', function () {
        val.textContent = slider.value;
        mutateEq(function (st) { st.graphic.gains[i] = parseFloat(slider.value) || 0; });
      });
      col.appendChild(val);
      col.appendChild(slider);
      col.appendChild(el('span', 'eq-band-freq', fmtFreq(f)));
      host.appendChild(col);
    });
    var count = document.getElementById('eq-band-count');
    if (count && document.activeElement !== count) count.value = String(s.graphic.count);
  }

  function setBandCount(n) {
    n = Math.max(1, Math.min(64, Math.round(n) || 10));
    mutateEq(function (s) {
      s.graphic.gains = resampleGains(s.graphic.count, s.graphic.gains, n);
      s.graphic.count = n;
    });
    renderGraphic();
  }

  // parametric curve: summed magnitude response. uses live
  // biquads' getFrequencyResponse when the graph exists; before
  // capture, computes from specs with throwaway filters on an
  // OfflineAudioContext if available, else a flat line + nodes.
  var curveCtx = null;
  function curveDb(specs, freqs) {
    var total = freqs.map(function () { return 0; });
    try {
      if (!curveCtx) {
        var OAC = window.OfflineAudioContext || window.webkitOfflineAudioContext;
        if (!OAC) return total;
        curveCtx = new OAC(1, 128, 48000);
      }
      var mag = new Float32Array(freqs.length);
      var phase = new Float32Array(freqs.length);
      specs.forEach(function (f) {
        var n = curveCtx.createBiquadFilter();
        n.type = f.type; n.frequency.value = f.freq; n.Q.value = f.q;
        n.gain.value = GAIN_TYPES[f.type] ? f.gain : 0;
        n.getFrequencyResponse(new Float32Array(freqs), mag, phase);
        for (var i = 0; i < freqs.length; i++) total[i] += 20 * Math.log10(Math.max(mag[i], 1e-6));
      });
    } catch (e) {}
    return total;
  }
  function freqToX(f, w) { return Math.log(f / FREQ_MIN) / Math.log(FREQ_MAX / FREQ_MIN) * w; }
  function xToFreq(x, w) { return FREQ_MIN * Math.pow(FREQ_MAX / FREQ_MIN, Math.max(0, Math.min(1, x / w))); }
  var DB_RANGE = 18;
  function dbToY(db, h) { return h / 2 - (db / DB_RANGE) * (h / 2); }
  function yToDb(y, h) { return clamp((h / 2 - y) / (h / 2) * DB_RANGE, -DB_RANGE, DB_RANGE); }

  function drawParametric() {
    var canvas = document.getElementById('eq-canvas');
    if (!canvas || !canvas.getContext) return;
    var s = eqState();
    var specs = s.parametric.filters;
    var w = canvas.width, h = canvas.height;
    var ctx2 = canvas.getContext('2d');
    if (!ctx2) return;
    var cs = getComputedStyle(document.documentElement);
    var accent = cs.getPropertyValue('--cyan').trim() || '#0ff';
    var green = cs.getPropertyValue('--green').trim() || '#0f0';
    var muted = cs.getPropertyValue('--muted').trim() || '#888';
    ctx2.clearRect(0, 0, w, h);
    ctx2.strokeStyle = muted; ctx2.globalAlpha = 0.35; ctx2.lineWidth = 1;
    [100, 1000, 10000].forEach(function (f) {
      var x = freqToX(f, w);
      ctx2.beginPath(); ctx2.moveTo(x, 0); ctx2.lineTo(x, h); ctx2.stroke();
    });
    ctx2.beginPath(); ctx2.moveTo(0, h / 2); ctx2.lineTo(w, h / 2); ctx2.stroke();
    ctx2.globalAlpha = 1;
    var freqs = [];
    for (var i = 0; i <= 96; i++) freqs.push(xToFreq(i / 96 * w, w));
    var db = curveDb(specs, freqs);
    ctx2.strokeStyle = accent; ctx2.lineWidth = 2; ctx2.beginPath();
    freqs.forEach(function (f, j) {
      var x = j / 96 * w, y = dbToY(clamp(db[j], -DB_RANGE, DB_RANGE), h);
      if (j === 0) ctx2.moveTo(x, y); else ctx2.lineTo(x, y);
    });
    ctx2.stroke();
    specs.forEach(function (f, j) {
      var x = freqToX(f.freq, w);
      var y = dbToY(GAIN_TYPES[f.type] ? f.gain : 0, h);
      ctx2.beginPath();
      ctx2.arc(x, y, j === eqSel ? 8 : 6, 0, Math.PI * 2);
      ctx2.fillStyle = j === eqSel ? green : accent;
      ctx2.fill();
    });
  }

  function renderParametric() {
    var s = eqState();
    var filters = s.parametric.filters;
    if (eqSel >= filters.length) eqSel = Math.max(0, filters.length - 1);
    var list = document.getElementById('eq-filter-list');
    if (list) {
      list.textContent = '';
      filters.forEach(function (f, i) {
        var b = el('button', 'eq-filter-chip' + (i === eqSel ? ' sel' : ''),
          f.type + ' ' + fmtFreq(f.freq) + 'hz q' + f.q + (GAIN_TYPES[f.type] ? ' ' + f.gain + 'db' : ''));
        b.type = 'button';
        b.addEventListener('click', function () { eqSel = i; renderParametric(); });
        list.appendChild(b);
      });
      if (!filters.length) list.appendChild(el('span', 'sub', 'no filters — flat. add one.'));
    }
    var f = filters[eqSel];
    var typeSel = document.getElementById('eq-f-type');
    if (typeSel && f) typeSel.value = f.type;
    [['eq-f-freq', f ? Math.log(f.freq) : 0], ['eq-f-q', f ? f.q : 1], ['eq-f-gain', f ? f.gain : 0]]
      .forEach(function (pair) {
        var n = document.getElementById(pair[0]);
        if (n) { n.value = String(pair[1]); n.disabled = !f; }
      });
    var gainRow = document.getElementById('eq-f-gain');
    if (gainRow) gainRow.disabled = !f || !GAIN_TYPES[f.type];
    var readout = document.getElementById('eq-f-readout');
    if (readout) readout.textContent = f
      ? f.type + ' · ' + Math.round(f.freq) + 'hz · q ' + f.q + (GAIN_TYPES[f.type] ? ' · ' + f.gain + 'db' : '')
      : 'no filter selected';
    drawParametric();
  }

  function renderEqMode() {
    var s = eqState();
    var g = document.getElementById('eq-graphic');
    var p = document.getElementById('eq-parametric');
    if (g) g.hidden = s.mode !== 'graphic';
    if (p) p.hidden = s.mode !== 'parametric';
    document.querySelectorAll('input[name="eq-mode"]').forEach(function (r) {
      r.checked = r.value === s.mode;
    });
    if (s.mode === 'graphic') renderGraphic(); else renderParametric();
  }

  function initEqUi() {
    var gain = document.getElementById('audio-eq-gain');
    if (gain) {
      gain.value = String(eqState().gain);
      var gv = document.getElementById('audio-eq-gain-val');
      if (gv) gv.textContent = gain.value + ' db';
      gain.addEventListener('input', function () {
        if (gv) gv.textContent = gain.value + ' db';
        mutateEq(function (s) { s.gain = parseFloat(gain.value) || 0; });
      });
    }
    document.querySelectorAll('input[name="eq-mode"]').forEach(function (r) {
      r.addEventListener('change', function () {
        if (!r.checked) return;
        mutateEq(function (s) { s.mode = r.value; });
        renderEqMode();
      });
    });
    document.querySelectorAll('[data-eq-bands]').forEach(function (b) {
      b.addEventListener('click', function () { setBandCount(parseInt(b.getAttribute('data-eq-bands'), 10)); });
    });
    var count = document.getElementById('eq-band-count');
    if (count) count.addEventListener('change', function () { setBandCount(parseInt(count.value, 10)); });
    var flat = document.getElementById('eq-flat');
    if (flat) flat.addEventListener('click', function () {
      mutateEq(function (s) { s.graphic.gains = s.graphic.gains.map(function () { return 0; }); });
      renderGraphic();
    });
    document.querySelectorAll('[data-eq-preset]').forEach(function (b) {
      b.addEventListener('click', function () {
        var fn = PRESETS[b.getAttribute('data-eq-preset')];
        if (!fn) return;
        mutateEq(function (s) {
          s.graphic.gains = bandFreqs(s.graphic.count).map(function (f) { return clamp(fn(f), -12, 12); });
        });
        renderGraphic();
      });
    });
    // parametric controls
    var add = document.getElementById('eq-f-add');
    if (add) add.addEventListener('click', function () {
      var s = mutateEq(function (st) {
        st.parametric.filters.push({ type: 'peaking', freq: 1000, q: 1, gain: 0 });
      });
      eqSel = s.parametric.filters.length - 1;
      renderParametric();
    });
    var del = document.getElementById('eq-f-delete');
    if (del) del.addEventListener('click', function () {
      mutateEq(function (st) { st.parametric.filters.splice(eqSel, 1); });
      renderParametric();
    });
    var typeSel = document.getElementById('eq-f-type');
    if (typeSel) typeSel.addEventListener('change', function () {
      mutateEq(function (st) { if (st.parametric.filters[eqSel]) st.parametric.filters[eqSel].type = typeSel.value; });
      renderParametric();
    });
    [['eq-f-freq', function (v) { return Math.exp(v); }, 'freq'],
     ['eq-f-q', function (v) { return v; }, 'q'],
     ['eq-f-gain', function (v) { return v; }, 'gain']].forEach(function (cfg) {
      var n = document.getElementById(cfg[0]);
      if (!n) return;
      n.addEventListener('input', function () {
        var v = cfg[1](parseFloat(n.value));
        mutateEq(function (st) {
          if (st.parametric.filters[eqSel]) st.parametric.filters[eqSel][cfg[2]] = Math.round(v * 100) / 100;
        });
        renderParametric();
      });
    });
    var canvas = document.getElementById('eq-canvas');
    if (canvas) {
      var dragging = -1;
      function pos(ev) {
        var r = canvas.getBoundingClientRect();
        var cx = (ev.touches ? ev.touches[0].clientX : ev.clientX);
        var cy = (ev.touches ? ev.touches[0].clientY : ev.clientY);
        return { x: (cx - r.left) / r.width * canvas.width, y: (cy - r.top) / r.height * canvas.height };
      }
      function nodeAt(p) {
        var filters = eqState().parametric.filters;
        var best = -1, bestD = 24 * 24;
        filters.forEach(function (f, i) {
          var dx = freqToX(f.freq, canvas.width) - p.x;
          var dy = dbToY(GAIN_TYPES[f.type] ? f.gain : 0, canvas.height) - p.y;
          var d = dx * dx + dy * dy;
          if (d < bestD) { bestD = d; best = i; }
        });
        return best;
      }
      canvas.addEventListener('pointerdown', function (ev) {
        var i = nodeAt(pos(ev));
        if (i >= 0) { eqSel = i; dragging = i; canvas.setPointerCapture(ev.pointerId); renderParametric(); }
      });
      canvas.addEventListener('pointermove', function (ev) {
        if (dragging < 0) return;
        var p = pos(ev);
        mutateEq(function (st) {
          var f = st.parametric.filters[dragging];
          if (!f) return;
          f.freq = Math.round(xToFreq(p.x, canvas.width));
          if (GAIN_TYPES[f.type]) f.gain = Math.round(yToDb(p.y, canvas.height) * 2) / 2;
        });
        renderParametric();
      });
      ['pointerup', 'pointercancel'].forEach(function (ev) {
        canvas.addEventListener(ev, function () { dragging = -1; });
      });
      canvas.addEventListener('dblclick', function (ev) {
        var p = pos(ev);
        var s = mutateEq(function (st) {
          st.parametric.filters.push({
            type: 'peaking', freq: Math.round(xToFreq(p.x, canvas.width)),
            q: 1, gain: Math.round(yToDb(p.y, canvas.height) * 2) / 2,
          });
        });
        eqSel = s.parametric.filters.length - 1;
        renderParametric();
      });
      canvas.addEventListener('wheel', function (ev) {
        var i = nodeAt(pos(ev));
        if (i < 0) return;
        ev.preventDefault();
        eqSel = i;
        mutateEq(function (st) {
          var f = st.parametric.filters[i];
          if (f) f.q = Math.round(clamp(f.q * (ev.deltaY < 0 ? 1.15 : 1 / 1.15), 0.1, 18) * 100) / 100;
        });
        renderParametric();
      }, { passive: false });
    }
    renderEqMode();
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
    initEqUi();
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
    _eq: { state: eqState, save: saveEqState, bandFreqs: bandFreqs, bandQ: bandQ, specs: eqFilterSpecs, resample: resampleGains, curveDb: curveDb, apply: applyEq },
  };
  // back-compat for anything still probing the old global.
  window.__webaudioProbe = window.PlayerAudio;
})();
