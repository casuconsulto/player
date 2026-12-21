/* casu pet — tacitus, live. one shared module, vendored byte-identical
   into properties that host him (hub hero, dashboard header).
   source of truth: ozmos343/themes pet.js; feature table in PET.md.
   oz dec 16 2026: full printable ascii texture, rainbow; then
   "put him in the dashboard too... responsive to the themes, but
   not just different color schemes — different features."
   so each of the 24 themes changes his glyph set, motion,
   accessory, or behaviour — colour is the least of it. hub theme
   is the identity: all 95 printable ascii, rainbow, no accessory.
   reads <html data-theme> live (MutationObserver), so selector
   draft previews morph him before apply. gaze follows cursor/
   touch, poke flinches, five quick pokes scatter + stray glyph
   remembered per browser. reduced-motion: one still frame per
   theme/poke, texture + accessory kept, motion killed. rAF
   uncapped, dt-scaled time (dec 17 2026: the old 30fps cap made
   him move at half the mini pet's smoothness — oz called it);
   cells precomputed, integer hash, quantized cached colours,
   space glyphs skipped (a sprite cache was tried dec 17 and
   thrashed: hue rotation makes glyph x colour combos
   unbounded — measured 139ms/frame vs ~35 fillText).
   hidden-tab pause. no dependencies, system mono stack. */
(function (global) {
  'use strict';
  /* full printable ascii (0x20-0x7e) ordered by measured ink
     coverage in bold mono: space = void, B = core. */
  var FULL = " `.'_-,~:^\";!/\\*|><r+)(?=c[]lvL7%zx}{Ttfis1JYjCuno2IywF4a53eVkXhS$PZAmG#9E6UpqbdK80OH&DNRWgQ@MB";
  /* feature table: glyphs (density-ordered ramp), color mode,
     motion, accessory, bg. every theme differs from hub in at
     least one of glyphs/motion/accessory — pinned in tests. */
  var FEATURES = {
    hub:          { toy: 'stray-glyph', glyphs: FULL, color: 'rainbow', motion: 'drift',    accessory: 'none',     bg: '#000000' },
    phosphor:     { toy: 'decay-orb', glyphs: ' .:-=+*#%@', color: 'hue', hue: 120, motion: 'decay', accessory: 'scanlines', bg: '#021202', glow: 6 },
    terminal:     { toy: 'cursor-block', glyphs: ' .:-=+*#', color: 'hue', hue: 130, motion: 'typein', accessory: 'cursor', bg: '#000d00', sparse: 0.18 },
    bbs:          { toy: 'ansi-box', glyphs: ' .:+#[]{}<>', color: 'duo', hue: 45, hue2: 190, motion: 'typein-slow', accessory: 'frame-double', bg: '#0a0a18' },
    classic:      { toy: 'window', glyphs: ' .,;:ilI1tfLCG08@', color: 'duo', hue: 210, hue2: 40, motion: 'still', accessory: 'frame-bevel', bg: '#c0c0c0' },
    gameboy:      { toy: 'cartridge', glyphs: ' .:*#@', color: 'shades', shades: ['#9bbc0f', '#8bac0f', '#306230', '#0f380f'], motion: 'pixel', accessory: 'none', bg: '#9bbc0f', colsFactor: 0.64, sparse: -0.18 },
    c64:          { toy: 'stripes-ball', glyphs: ' .:+*#%@', color: 'duo', hue: 230, hue2: 200, motion: 'raster', accessory: 'raster-bars', bg: '#352879' },
    vhs:          { toy: 'tape-reel', glyphs: FULL, color: 'bands', motion: 'tear', accessory: 'tracking', bg: '#0b0b14', chroma: 1 },
    paper:        { toy: 'paper-plane', glyphs: ' .,;:irsXA253hMHGS#9B&@', color: 'ink', motion: 'still', accessory: 'ruled', bg: '#f4ecd8', bleed: 1 },
    midnight:     { toy: 'moon', glyphs: ' .:-=+*#', color: 'hue', hue: 250, motion: 'drift-slow', accessory: 'glass', bg: '#0a0e1e', sparse: 0.12, dim: 0.75 },
    synthwave:    { toy: 'sun', glyphs: ' .:-=+*#%@', color: 'duo', hue: 320, hue2: 190, motion: 'drift', accessory: 'horizon', bg: '#12041f', glow: 8 },
    studio:       { toy: 'fader', glyphs: ' .|/\\=+*#', color: 'hue', hue: 35, motion: 'bounce', accessory: 'vu', bg: '#16130e' },
    helm:         { toy: 'radar-blip', glyphs: ' .:-=+*#', color: 'hue', hue: 175, motion: 'radar', accessory: 'reticle', bg: '#04141a' },
    playa:        { toy: 'beach-ball', glyphs: ' ~.:-=+*', color: 'duo', hue: 45, hue2: 180, motion: 'wave', accessory: 'frame-dotted', bg: '#fdf3d8' },
    renoise:      { toy: 'step-block', glyphs: ' .0123456789ABCDEF', color: 'hue', hue: 35, motion: 'step16', accessory: 'step-dots', bg: '#141210' },
    fasttracker2: { toy: 'pattern-block', glyphs: ' .:+#%@', color: 'duo', hue: 200, hue2: 45, motion: 'step8', accessory: 'frame-double', bg: '#101820', colsFactor: 0.8 },
    impulse:      { toy: 'slab-block', glyphs: ' .:-=+*#%@', color: 'hue', hue: 270, motion: 'thunk', accessory: 'frame-slab', bg: '#181222' },
    protracker:   { toy: 'floppy', glyphs: ' .:+*#@', color: 'duo', hue: 215, hue2: 0, motion: 'dither', accessory: 'none', bg: '#0055aa' },
    milky:        { toy: 'bubble', glyphs: ' .:-=+*#', color: 'pastel', motion: 'pulse', accessory: 'frame-pill', bg: '#1c1626' },
    lsdj:         { toy: 'note-block', glyphs: ' .+-x#', color: 'shades', shades: ['#cfe8a8', '#9bbc0f', '#306230', '#0f380f'], motion: 'gridstep', accessory: 'grid', bg: '#9bbc0f', colsFactor: 0.8, sparse: -0.12 },
    famitracker:  { toy: 'pixel-heart', glyphs: ' .:*#@', color: 'duo', hue: 0, hue2: 210, motion: 'pixelstep', accessory: 'scanlines', bg: '#101010', colsFactor: 0.8 },
    deflemask:    { toy: 'chip', glyphs: ' .[]+-=#', color: 'hue', hue: 160, motion: 'gridlock', accessory: 'accent-edge', bg: '#0e1611' },
    sunvox:       { toy: 'dot-planet', glyphs: ' .oO0@', color: 'duo', hue: 330, hue2: 45, motion: 'orbit', accessory: 'dot-orbit', bg: '#160a14', glow: 6 },
    nanoloop:     { toy: 'tiny-dot', glyphs: ' .:', color: 'duo', hue: 220, hue2: 20, motion: 'pulse-slow', accessory: 'none', bg: '#f2f2ee', sparse: 0.1 }
  };
  function featureFor(theme) { return FEATURES[theme] || FEATURES.hub; }
  function hash(x, y, s) {
    var n = Math.imul(x | 0, 374761393) + Math.imul(y | 0, 668265263) +
      Math.imul(s | 0, 974634211);
    n = Math.imul(n ^ (n >>> 13), 1274126177);
    return ((n ^ (n >>> 16)) >>> 0) / 4294967296;
  }
  /* quantized colour strings, cached: hue/lightness step so the
     glyph sprite cache below actually hits. steps are below
     what the eye catches in a moving glyph field. */
  var colorCache = {};
  function hsl(h, sat, light) {
    h = ((Math.round(h / 6) * 6) % 360 + 360) % 360;
    light = Math.round(light / 4) * 4;
    var k = h + ',' + sat + ',' + light;
    return colorCache[k] || (colorCache[k] =
      'hsl(' + h + ',' + sat + '%,' + light + '%)');
  }
  function mount(pet, opts) {
    opts = opts || {};
    if (!pet || !pet.getContext) return null;
    var ctx = pet.getContext('2d');
    if (!ctx) return null;
    var W = pet.width, H = pet.height, t = 0, poke = 0;
    var pokes = [], scatter = 0, scars = 0;
    var gazeX = 0, gazeY = 0, gazeAt = 0, eyeX = 0, eyeY = 0;
    var baseCols = opts.cols || 44;
    var still = global.matchMedia &&
      global.matchMedia('(prefers-reduced-motion: reduce)').matches;
    /* toy: per-theme object he plays with (oz dec 16 20:22).
       drag/throw it; gaze follows it while it moves. */
    var toy = { x: 0.78, y: 0.72, vx: 0, vy: 0, drag: false,
      lastX: 0, lastY: 0, lastT: 0, moved: 0 };
    /* guide hooks (oz dec 16 20:23, future): pet will be the face
       of a site assistant/guide. states + caption surface exist
       now, unused by any assistant in this pass. */
    var guideState = 'idle';
    var theme = (document.documentElement.dataset &&
      document.documentElement.dataset.theme) || opts.theme || 'hub';
    var feat = featureFor(theme);
    pet.dataset.petTheme = theme;
    pet.dataset.petFeature = feat.motion + '/' + feat.accessory;
    pet.dataset.petToy = feat.toy;
    pet.dataset.petState = guideState;
    function setState(state, caption) {
      if (['idle','listening','thinking','speaking','error'].indexOf(state) < 0) return;
      guideState = state;
      pet.dataset.petState = state;
      var cap = opts.captionEl ||
        (pet.parentNode && pet.parentNode.querySelector &&
         pet.parentNode.querySelector('[data-pet-caption]'));
      if (cap && caption != null) cap.textContent = caption;
      if (still) draw();
    }
    function setTheme(next) {
      if (!next || next === theme && feat === featureFor(next)) return;
      theme = next; feat = featureFor(theme);
      pet.dataset.petTheme = theme;
      pet.dataset.petFeature = feat.motion + '/' + feat.accessory;
      pet.dataset.petToy = feat.toy;
      loadThemeJs(theme);
      if (still) draw();
    }
    /* theme-carried js (v2 bundles): if the host sets
       data-pet-theme-js="<base>", lazy-load <base>/<theme>/pet.js
       once per theme and merge its feature over the registry.
       missing/failing theme js = registry fallback, never break. */
    var themeJsBase = pet.dataset.petThemeJs || opts.themeJsBase;
    var themeJsTried = {};
    function loadThemeJs(name) {
      if (!themeJsBase || themeJsTried[name] || typeof document === 'undefined') return;
      themeJsTried[name] = true;
      var sc = document.createElement('script');
      sc.src = themeJsBase.replace(/\/$/, '') + '/' + name + '/pet.js';
      sc.async = true;
      sc.onload = function () {
        var over = global.CasuThemePet && global.CasuThemePet[name];
        if (over && name === theme) {
          feat = Object.assign({}, feat, over,
            over.glyphs === 'full-95' ? { glyphs: FULL } : {});
          pet.dataset.petToy = feat.toy;
          if (still) draw();
        }
      };
      sc.onerror = function () { /* registry fallback stands */ };
      document.head.appendChild(sc);
    }
    loadThemeJs(theme);
    if (global.MutationObserver) {
      new MutationObserver(function () {
        setTheme(document.documentElement.dataset.theme);
      }).observe(document.documentElement,
        { attributes: true, attributeFilter: ['data-theme'] });
    }
    function gazeToward(cx, cy) {
      var r = pet.getBoundingClientRect();
      if (!r.width) return;
      var dx = cx - (r.left + r.width / 2);
      var dy = cy - (r.top + r.height / 2);
      var d = Math.sqrt(dx * dx + dy * dy) || 1;
      var cell = W / baseCols;
      var lean = Math.min(1, d / 240) * cell * 2.2;
      gazeX = dx / d * lean; gazeY = dy / d * lean * 0.7;
      gazeAt = Date.now();
    }
    document.addEventListener('mousemove', function (ev) {
      gazeToward(ev.clientX, ev.clientY);
    });
    document.addEventListener('touchstart', function (ev) {
      var t0 = ev.touches && ev.touches[0];
      if (t0) gazeToward(t0.clientX, t0.clientY);
    }, { passive: true });
    document.addEventListener('touchmove', function (ev) {
      var t0 = ev.touches && ev.touches[0];
      if (t0) gazeToward(t0.clientX, t0.clientY);
    }, { passive: true });
    pet.addEventListener('focus', function () {
      gazeX = 0; gazeY = 0; gazeAt = Date.now();
    });
    try { scars = Math.min(12, parseInt(localStorage.getItem('tacitus-pet-scars') || '0', 10) || 0); } catch (e) {}
    function pokePet() {
      poke = 30;
      var now = Date.now();
      pokes = pokes.filter(function (p) { return now - p < 2500; });
      pokes.push(now);
      if (pokes.length >= 5) {
        scatter = 90; pokes = [];
        scars = Math.min(12, scars + 1);
        try { localStorage.setItem('tacitus-pet-scars', String(scars)); } catch (e) {}
      }
      if (opts.onPoke) opts.onPoke();
      if (still) draw();
    }
    function toyPoint(ev) {
      var r = pet.getBoundingClientRect();
      return { x: (ev.clientX - r.left) / r.width,
               y: (ev.clientY - r.top) / r.height };
    }
    pet.addEventListener('pointerdown', function (ev) {
      var pt = toyPoint(ev);
      if (Math.hypot(pt.x - toy.x, pt.y - toy.y) < 0.14) {
        toy.drag = true; toy.moved = 0;
        toy.vx = 0; toy.vy = 0;
        toy.lastX = pt.x; toy.lastY = pt.y; toy.lastT = Date.now();
        if (pet.setPointerCapture) {
          try { pet.setPointerCapture(ev.pointerId); } catch (e) {}
        }
      }
    });
    pet.addEventListener('pointermove', function (ev) {
      if (!toy.drag) return;
      var pt = toyPoint(ev), now = Date.now();
      var dt = Math.max(1, now - toy.lastT);
      toy.vx = (pt.x - toy.lastX) / dt * 16;
      toy.vy = (pt.y - toy.lastY) / dt * 16;
      toy.moved += Math.hypot(pt.x - toy.x, pt.y - toy.y);
      toy.x = Math.min(0.94, Math.max(0.06, pt.x));
      toy.y = Math.min(0.94, Math.max(0.06, pt.y));
      toy.lastX = pt.x; toy.lastY = pt.y; toy.lastT = now;
      gazeAt = now;
      if (still) draw();
    });
    function endDrag() {
      if (!toy.drag) return;
      toy.drag = false;
      toy.vx = Math.max(-0.03, Math.min(0.03, toy.vx));
      toy.vy = Math.max(-0.03, Math.min(0.03, toy.vy - 0.004));
      if (still) { toy.vx = 0; toy.vy = 0; draw(); }
    }
    pet.addEventListener('pointerup', endDrag);
    pet.addEventListener('pointercancel', endDrag);
    pet.addEventListener('click', function () {
      if (toy.moved > 0.03) { toy.moved = 0; return; }
      pokePet();
    });
    pet.addEventListener('keydown', function (ev) {
      if (ev.key === 'Enter' || ev.key === ' ') {
        ev.preventDefault(); pokePet();
      }
    });
    function colorFor(gx, gy, density, cols) {
      var dim = feat.dim || 1;
      if (feat.color === 'rainbow' || feat.color === 'pastel') {
        var hue = (gx / cols * 300 + gy / cols * 140 + t * 0.7) % 360;
        return hsl(hue, feat.color === 'pastel' ? 70 : 100,
          (feat.color === 'pastel' ? 72 : 52 + density * 22) * dim);
      }
      if (feat.color === 'bands') {
        var bh = (Math.floor(gy / 6) * 47 + t * 0.4) % 360;
        return hsl(bh, 90, 55 + density * 20);
      }
      if (feat.color === 'shades') {
        var idx = Math.min(feat.shades.length - 1,
          Math.max(1, 1 + Math.floor(Math.max(0, density - 0.3) / 0.7 *
            (feat.shades.length - 1))));
        return feat.shades[idx];
      }
      if (feat.color === 'ink') return 'rgba(43,36,28,' + (Math.round((0.55 + density * 0.45) * 10) / 10) + ')';
      if (feat.color === 'duo') {
        var h = density > 0.62 ? feat.hue : feat.hue2;
        var l = feat.bg === '#f2f2ee' || feat.bg === '#fdf3d8' || feat.bg === '#c0c0c0'
          ? 32 + density * 18 : 52 + density * 22;
        return hsl(h, 85, l * dim);
      }
      return hsl(feat.hue, 95, (48 + density * 30) * dim);
    }
    function accessory(cell) {
      var a = feat.accessory, u = W / 528;
      ctx.save();
      ctx.lineWidth = Math.max(1, 2 * u);
      if (a === 'frame-double' || a === 'frame-bevel' || a === 'frame-slab' ||
          a === 'frame-dotted' || a === 'frame-pill' || a === 'reticle' ||
          a === 'accent-edge') {
        ctx.strokeStyle = colorFor(0, 0, 0.8, baseCols);
        if (a === 'frame-dotted') ctx.setLineDash([2 * u, 6 * u]);
        if (a === 'frame-slab') ctx.lineWidth = Math.max(2, 10 * u);
        var inset = a === 'frame-slab' ? 8 * u : 4 * u;
        if (a === 'frame-pill' && ctx.roundRect) {
          ctx.beginPath(); ctx.roundRect(inset, inset, W - inset * 2, H - inset * 2, 60 * u); ctx.stroke();
        } else ctx.strokeRect(inset, inset, W - inset * 2, H - inset * 2);
        if (a === 'frame-double') ctx.strokeRect(10 * u, 10 * u, W - 20 * u, H - 20 * u);
        if (a === 'frame-bevel') {
          ctx.strokeStyle = 'rgba(255,255,255,.75)';
          ctx.beginPath(); ctx.moveTo(4 * u, H - 4 * u); ctx.lineTo(4 * u, 4 * u); ctx.lineTo(W - 4 * u, 4 * u); ctx.stroke();
          ctx.strokeStyle = 'rgba(0,0,0,.55)';
          ctx.beginPath(); ctx.moveTo(W - 4 * u, 4 * u); ctx.lineTo(W - 4 * u, H - 4 * u); ctx.lineTo(4 * u, H - 4 * u); ctx.stroke();
        }
        if (a === 'accent-edge') { ctx.fillStyle = colorFor(0, 0, 0.9, baseCols); ctx.fillRect(0, 0, 6 * u, H); }
        if (a === 'reticle') {
          ctx.beginPath();
          ctx.arc(W / 2, H / 2, W * 0.46, 0, Math.PI * 2);
          ctx.moveTo(W / 2 - W * 0.48, H / 2); ctx.lineTo(W / 2 - W * 0.38, H / 2);
          ctx.moveTo(W / 2 + W * 0.38, H / 2); ctx.lineTo(W / 2 + W * 0.48, H / 2);
          ctx.moveTo(W / 2, H / 2 - H * 0.48); ctx.lineTo(W / 2, H / 2 - H * 0.38);
          ctx.moveTo(W / 2, H / 2 + H * 0.38); ctx.lineTo(W / 2, H / 2 + H * 0.48);
          ctx.stroke();
        }
      } else if (a === 'scanlines' || a === 'tracking' || a === 'ruled' || a === 'grid') {
        ctx.strokeStyle = a === 'ruled' ? 'rgba(90,120,200,.35)' :
          a === 'grid' ? 'rgba(15,56,15,.25)' : 'rgba(0,0,0,.35)';
        ctx.lineWidth = 1;
        var step = a === 'tracking' ? cell * 2 : cell;
        ctx.beginPath();
        for (var y = step; y < H; y += step) { ctx.moveTo(0, y); ctx.lineTo(W, y); }
        if (a === 'grid') for (var x = cell; x < W; x += cell) { ctx.moveTo(x, 0); ctx.lineTo(x, H); }
        ctx.stroke();
        if (a === 'ruled') {
          ctx.strokeStyle = 'rgba(200,80,80,.5)';
          ctx.beginPath(); ctx.moveTo(W * 0.12, 0); ctx.lineTo(W * 0.12, H); ctx.stroke();
        }
      } else if (a === 'raster-bars') {
        for (var i = 0; i < 5; i++) {
          var ry = ((t * 2 + i * H / 5) % H);
          ctx.fillStyle = 'hsla(' + ((i * 72 + t) % 360) + ',100%,60%,.28)';
          ctx.fillRect(0, ry, W, cell * 1.4);
        }
      } else if (a === 'horizon') {
        ctx.strokeStyle = 'hsla(320,100%,65%,.8)';
        ctx.beginPath(); ctx.moveTo(0, H * 0.78); ctx.lineTo(W, H * 0.78); ctx.stroke();
        ctx.strokeStyle = 'hsla(190,100%,60%,.45)';
        ctx.beginPath();
        for (var gx2 = -5; gx2 <= 5; gx2++) {
          ctx.moveTo(W / 2 + gx2 * cell * 1.2, H * 0.78);
          ctx.lineTo(W / 2 + gx2 * cell * 3.2, H);
        }
        for (var r2 = 1; r2 < 4; r2++) {
          var hy = H * 0.78 + r2 * r2 * cell * 0.55;
          ctx.moveTo(0, hy); ctx.lineTo(W, hy);
        }
        ctx.stroke();
      } else if (a === 'cursor') {
        if (still || Math.floor(t / 16) % 2 === 0) {
          ctx.fillStyle = colorFor(0, 0, 0.9, baseCols);
          ctx.fillRect(W * 0.62, H * 0.82, cell * 0.9, cell * 1.3);
        }
      } else if (a === 'vu') {
        var level = poke > 0 ? poke / 30 : 0.25 + 0.2 * Math.sin(t / 9);
        for (var v = 0; v < 12; v++) {
          ctx.fillStyle = 'hsl(' + (120 - v * 10) + ',95%,55%)';
          if (v / 12 < level) ctx.fillRect(W * 0.14 + v * cell * 1.55, H * 0.9, cell, cell * 1.6);
        }
      } else if (a === 'glass') {
        var grad = ctx.createLinearGradient(0, 0, W, H);
        grad.addColorStop(0, 'rgba(255,255,255,.20)');
        grad.addColorStop(0.45, 'rgba(255,255,255,.03)');
        grad.addColorStop(1, 'rgba(255,255,255,0)');
        ctx.fillStyle = grad; ctx.fillRect(0, 0, W, H);
      } else if (a === 'step-dots') {
        var cur = Math.floor(t / 8) % 16;
        for (var s2 = 0; s2 < 16; s2++) {
          ctx.fillStyle = s2 === cur ? colorFor(0, 0, 0.95, baseCols) : 'rgba(255,255,255,.25)';
          ctx.beginPath();
          ctx.arc(W * 0.1 + s2 * (W * 0.8 / 15), H * 0.92, (s2 % 4 === 0 ? 5 : 3) * u + 1, 0, Math.PI * 2);
          ctx.fill();
        }
      } else if (a === 'dot-orbit') {
        for (var d2 = 0; d2 < 8; d2++) {
          var ang2 = t / 45 + d2 * Math.PI / 4;
          ctx.fillStyle = 'hsla(330,100%,70%,.85)';
          ctx.beginPath();
          ctx.arc(W / 2 + Math.cos(ang2) * W * 0.45, H / 2 + Math.sin(ang2) * H * 0.45, 4 * u + 1, 0, Math.PI * 2);
          ctx.fill();
        }
      }
      ctx.restore();
    }
    function drawToy(cell) {
      var x = toy.x * W, y = toy.y * H, u = W / 528, r = cell * 1.15;
      var kind = feat.toy;
      ctx.save();
      ctx.lineWidth = Math.max(1.5, 2.5 * u);
      ctx.strokeStyle = colorFor(0, 0, 0.9, baseCols);
      ctx.fillStyle = colorFor(3, 3, 0.75, baseCols);
      ctx.font = 'bold ' + Math.round(cell * 1.1) +
        "px ui-monospace, 'SF Mono', Menlo, Consolas, monospace";
      function circle(rr, fill) {
        ctx.beginPath(); ctx.arc(x, y, rr, 0, Math.PI * 2);
        if (fill) ctx.fill(); ctx.stroke();
      }
      function rect(w, h, fill) {
        if (fill) ctx.fillRect(x - w / 2, y - h / 2, w, h);
        ctx.strokeRect(x - w / 2, y - h / 2, w, h);
      }
      if (kind === 'stray-glyph') {
        ctx.fillText(FULL[30 + (Math.floor(t / 20) % 50)], x, y);
        circle(r * 0.95, false);
      } else if (kind === 'decay-orb' || kind === 'bubble' || kind === 'tiny-dot') {
        ctx.globalAlpha = kind === 'bubble' ? 0.5 : 0.9;
        circle(kind === 'tiny-dot' ? r * 0.45 : r, kind !== 'bubble');
        ctx.globalAlpha = 1;
        if (kind === 'bubble') { ctx.beginPath(); ctx.arc(x - r * 0.35, y - r * 0.35, r * 0.22, 0, Math.PI * 2); ctx.stroke(); }
      } else if (kind === 'cursor-block') { rect(r * 1.1, r * 1.6, true); }
      else if (kind === 'ansi-box') { rect(r * 1.8, r * 1.8, false); ctx.fillText('#', x, y); }
      else if (kind === 'window') {
        rect(r * 2.1, r * 1.6, true);
        ctx.beginPath(); ctx.moveTo(x - r * 1.05, y - r * 0.35); ctx.lineTo(x + r * 1.05, y - r * 0.35); ctx.stroke();
        ctx.fillText('x', x + r * 0.75, y - r * 0.58);
      } else if (kind === 'cartridge') {
        rect(r * 1.7, r * 2, true);
        ctx.beginPath();
        for (var i = -2; i <= 2; i++) { ctx.moveTo(x + i * r * 0.3, y + r * 0.55); ctx.lineTo(x + i * r * 0.3, y + r); }
        ctx.stroke(); ctx.fillText('GB', x, y - r * 0.3);
      } else if (kind === 'stripes-ball' || kind === 'beach-ball') {
        circle(r, true);
        ctx.save(); ctx.beginPath(); ctx.arc(x, y, r, 0, Math.PI * 2); ctx.clip();
        for (var s3 = -2; s3 < 3; s3++) {
          ctx.fillStyle = 'hsla(' + ((s3 * 70 + 360) % 360) + ',95%,60%,.75)';
          if (kind === 'stripes-ball') ctx.fillRect(x - r, y + s3 * r * 0.42, r * 2, r * 0.24);
          else ctx.fillRect(x + s3 * r * 0.42, y - r, r * 0.24, r * 2);
        }
        ctx.restore();
      } else if (kind === 'tape-reel') {
        circle(r, false); circle(r * 0.3, true);
        for (var h2 = 0; h2 < 3; h2++) {
          var a2 = t / 25 + h2 * Math.PI * 2 / 3;
          ctx.beginPath(); ctx.arc(x + Math.cos(a2) * r * 0.62, y + Math.sin(a2) * r * 0.62, r * 0.2, 0, Math.PI * 2); ctx.stroke();
        }
      } else if (kind === 'paper-plane') {
        ctx.beginPath();
        ctx.moveTo(x + r * 1.3, y); ctx.lineTo(x - r, y - r * 0.8);
        ctx.lineTo(x - r * 0.45, y); ctx.lineTo(x - r, y + r * 0.8);
        ctx.closePath(); ctx.fill(); ctx.stroke();
      } else if (kind === 'moon') {
        circle(r, true);
        ctx.fillStyle = feat.bg;
        ctx.beginPath(); ctx.arc(x + r * 0.45, y - r * 0.25, r * 0.85, 0, Math.PI * 2); ctx.fill();
      } else if (kind === 'sun') {
        circle(r * 0.75, true);
        ctx.beginPath();
        for (var ray = 0; ray < 8; ray++) {
          var ra = ray * Math.PI / 4 + t / 90;
          ctx.moveTo(x + Math.cos(ra) * r * 0.9, y + Math.sin(ra) * r * 0.9);
          ctx.lineTo(x + Math.cos(ra) * r * 1.3, y + Math.sin(ra) * r * 1.3);
        }
        ctx.stroke();
      } else if (kind === 'fader') {
        ctx.beginPath(); ctx.moveTo(x - r * 1.3, y); ctx.lineTo(x + r * 1.3, y); ctx.stroke();
        rect(r * 0.55, r * 1.5, true);
      } else if (kind === 'radar-blip') {
        circle(r * (0.5 + 0.4 * Math.abs(Math.sin(t / 18))), false);
        circle(r * 0.22, true);
      } else if (kind === 'step-block' || kind === 'pattern-block' || kind === 'slab-block' || kind === 'note-block') {
        rect(r * 1.7, r * 1.7, true);
        ctx.fillStyle = feat.bg;
        ctx.fillText(kind === 'note-block' ? 'd' : kind === 'step-block' ? 'F' :
          kind === 'pattern-block' ? '0A' : '=', x, y);
      } else if (kind === 'floppy') {
        rect(r * 1.9, r * 1.9, true);
        ctx.strokeRect(x - r * 0.55, y - r * 0.95, r * 1.1, r * 0.8);
        ctx.fillText('3.5', x, y + r * 0.55);
      } else if (kind === 'pixel-heart') {
        var px = r / 3.5, heart = ['.##.##.', '#######', '#######', '.#####.', '..###..', '...#...'];
        for (var hy = 0; hy < heart.length; hy++)
          for (var hx = 0; hx < 7; hx++)
            if (heart[hy][hx] === '#') ctx.fillRect(x + (hx - 3.5) * px, y + (hy - 3) * px, px, px);
      } else if (kind === 'chip') {
        rect(r * 1.6, r * 1.6, true);
        ctx.beginPath();
        for (var pin = -1; pin <= 1; pin++) {
          ctx.moveTo(x + pin * r * 0.55, y - r * 0.8); ctx.lineTo(x + pin * r * 0.55, y - r * 1.15);
          ctx.moveTo(x + pin * r * 0.55, y + r * 0.8); ctx.lineTo(x + pin * r * 0.55, y + r * 1.15);
          ctx.moveTo(x - r * 0.8, y + pin * r * 0.55); ctx.lineTo(x - r * 1.15, y + pin * r * 0.55);
          ctx.moveTo(x + r * 0.8, y + pin * r * 0.55); ctx.lineTo(x + r * 1.15, y + pin * r * 0.55);
        }
        ctx.stroke();
      } else if (kind === 'dot-planet') {
        circle(r * 0.8, true);
        ctx.beginPath(); ctx.ellipse(x, y, r * 1.45, r * 0.42, -0.35, 0, Math.PI * 2); ctx.stroke();
      }
      ctx.restore();
    }

    /* static cell geometry per grid size: position, offset from
       centre, distance, density, hue base — computed once, not
       per frame (was sqrt + trig per cell per frame). */
    var cellCache = {};
    function cellsFor(cols, cell) {
      var c = cellCache[cols];
      if (c) return c;
      var n = cols * cols;
      c = { x: new Float32Array(n), y: new Float32Array(n),
        dx: new Float32Array(n), dy: new Float32Array(n),
        d: new Float32Array(n), density: new Float32Array(n) };
      for (var gy = 0; gy < cols; gy++) for (var gx = 0; gx < cols; gx++) {
        var i = gy * cols + gx;
        c.x[i] = (gx + 0.5) * cell; c.y[i] = (gy + 0.5) * cell;
        c.dx[i] = c.x[i] - W / 2; c.dy[i] = c.y[i] - H / 2;
        c.d[i] = Math.sqrt(c.dx[i] * c.dx[i] + c.dy[i] * c.dy[i]);
        c.density[i] = 1 - c.d[i] / (W * 0.55);
      }
      cellCache = {}; cellCache[cols] = c;
      return c;
    }
    function draw(units) {
      units = units == null ? 1 : units;
      t += units;
      if (poke > 0) poke = Math.max(0, poke - units);
      if (scatter > 0) scatter = Math.max(0, scatter - units);
      var cols = Math.max(16, Math.round(baseCols * (feat.colsFactor || 1)));
      var cell = W / cols;
      var ramp = feat.glyphs;
      /* phosphor decay: translucent wash leaves trails; others opaque */
      ctx.fillStyle = feat.motion === 'decay' && !still
        ? 'rgba(2,18,2,0.32)' : feat.bg;
      ctx.fillRect(0, 0, W, H);
      ctx.font = 'bold ' + Math.round(cell * 1.25) +
        "px ui-monospace, 'SF Mono', Menlo, Consolas, monospace";
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.shadowBlur = feat.glow || (feat.bleed ? 2 : 0);
      ctx.shadowColor = feat.bleed ? 'rgba(43,36,28,.6)' : 'currentColor';
      var bounce = (feat.motion === 'bounce' || feat.motion === 'thunk') && poke > 0
        ? Math.sin(poke / 30 * Math.PI) * cell * (feat.motion === 'thunk' ? 0.5 : 1.2) : 0;
      var amp = scatter > 0 ? cell * 1.6 : poke > 0 ? cell * 0.9 : cell * 0.22;
      if (feat.motion === 'still' || feat.motion === 'pulse-slow') amp *= 0.35;
      var flung = scatter > 0 ? scatter / 90 : 0;
      var blink = scatter > 0 || guideState === 'error' || (t % 240) > 232;
      /* gaze priority (oz dec 17 01:22): cursor by default, toy
         only while it is actually moving; toy settles -> back
         to last cursor. no cursor yet / long idle -> slow drift. */
      var toySpeed0 = Math.hypot(toy.vx, toy.vy);
      var gazeTarget;
      if (toy.drag || toySpeed0 > 0.0035) {
        gazeTarget = 'toy';
      } else if (gazeAt && Date.now() - gazeAt < 12000) {
        gazeTarget = 'cursor';
      } else gazeTarget = 'drift';
      var tx, ty;
      if (gazeTarget === 'toy') {
        tx = (toy.x - 0.5) * W * 0.09; ty = (toy.y - 0.5) * H * 0.07;
      } else if (gazeTarget === 'cursor') { tx = gazeX; ty = gazeY; }
      else {
        tx = Math.sin(t / 140) * cell * 0.8;
        ty = Math.cos(t / 190) * cell * 0.5;
      }
      var eyeK = 1 - Math.pow(0.94, units);
      eyeX += (tx - eyeX) * eyeK;
      eyeY += (ty - eyeY) * eyeK;
      if (pet.dataset.petGaze !== gazeTarget) pet.dataset.petGaze = gazeTarget;
      if (!still && !toy.drag) {
        toy.vy += 0.00045 * units;
        toy.x += toy.vx * units; toy.y += toy.vy * units;
        if (toy.x < 0.07 || toy.x > 0.93) { toy.vx *= -0.72; toy.x = Math.min(0.93, Math.max(0.07, toy.x)); }
        if (toy.y > 0.9) { toy.y = 0.9; toy.vy *= -0.45; toy.vx *= 0.92; if (Math.abs(toy.vy) < 0.0025) toy.vy = 0; if (Math.abs(toy.vx) < 0.0008) toy.vx = 0; }
        if (toy.y < 0.07) { toy.y = 0.07; toy.vy *= -0.6; }
      }
      var stepT = feat.motion === 'step16' || feat.motion === 'gridstep' ||
        feat.motion === 'pixelstep' ? Math.floor(t / 8) :
        feat.motion === 'step8' ? Math.floor(t / 12) : t;
      var flick = Math.floor(stepT / (guideState === 'thinking' ? 3 : 7));
      if (guideState === 'speaking') bounce += Math.abs(Math.sin(t / 6)) * cell * 0.35;
      var pulse = feat.motion === 'pulse' ? Math.sin(t / 22) * 0.02 :
        feat.motion === 'pulse-slow' ? Math.sin(t / 60) * 0.015 : 0;
      var tearY = feat.motion === 'tear' ? (t * 3) % H : -999;
      var reveal = feat.motion === 'typein' ? (t % 160) / 160 :
        feat.motion === 'typein-slow' ? (t % 320) / 320 : 1;
      var cells = cellsFor(cols, cell);
      var fontPx = Math.round(cell * 1.25);
      for (var gy = 0; gy < cols; gy++) {
        for (var gx = 0; gx < cols; gx++) {
          var ci = gy * cols + gx;
          var x = cells.x[ci], y = cells.y[ci] - bounce;
          var dx = cells.dx[ci], dy = cells.dy[ci] - bounce;
          var d = cells.d[ci];
          var wob = Math.sin(stepT / 14 + d / (cell * 2)) * amp;
          var edge = W * (0.36 + 0.22 * flung + pulse);
          if (d + wob >= edge) continue;
          if (gx / cols > reveal && hash(gx, gy, 3) > 0.15) continue;
          if (feat.motion === 'dither' && (gx + gy) % 2 === 0 && d > W * 0.22) continue;
          var density = cells.density[ci];
          if (hash(gx, gy, flick) > density + 0.25 - 0.3 * flung - (feat.sparse || 0)) continue;
          if (!blink) {
            var ex1 = W * 0.415 + eyeX, ex2 = W * 0.575 + eyeX;
            var ey = H * 0.46 + eyeY - bounce;
            if ((Math.abs(x - ex1) < cell * 0.85 || Math.abs(x - ex2) < cell * 0.85) &&
                Math.abs(y - ey) < cell * 1.15) continue;
          }
          var level = Math.max(0, Math.min(ramp.length - 1,
            Math.floor(((density - 0.34) / 0.66) * (ramp.length - 1) +
              (hash(gy, gx, flick) - 0.5) * Math.max(2, ramp.length / 10))));
          if (ramp[level] === ' ') continue;
          var out = d > 0 ? flung * cell * 1.5 / d : 0;
          var px = x + dx * out + (hash(gx, gy, stepT) - 0.5) * amp;
          var py = y + dy * out + (hash(gy, gx, stepT) - 0.5) * amp * 0.6;
          if (feat.motion === 'wave') px += Math.sin(py / (cell * 3) + t / 16) * cell * 0.7;
          if (feat.motion === 'tear' && Math.abs(py - tearY) < cell * 1.6) px += cell * 2.2;
          if (feat.motion === 'gridlock' || feat.motion === 'gridstep') {
            px = Math.round(px / cell) * cell; py = Math.round(py / cell) * cell;
          }
          if (feat.motion === 'radar') {
            var ang = Math.atan2(dy, dx);
            var sweep = (t / 40) % (Math.PI * 2);
            var diff = Math.abs(((ang - sweep) % (Math.PI * 2) + Math.PI * 3) % (Math.PI * 2) - Math.PI);
            if (diff > 2.4 && hash(gx, gy, flick) > 0.35) continue;
          }
          if (feat.chroma) {
            ctx.globalAlpha = 0.45;
            ctx.fillStyle = '#ff00c8'; ctx.fillText(ramp[level], px - cell * 0.35, py);
            ctx.fillStyle = '#00e5d0'; ctx.fillText(ramp[level], px + cell * 0.35, py);
            ctx.globalAlpha = 1;
          }
          ctx.fillStyle = colorFor(gx, gy, density, cols);
          ctx.fillText(ramp[level], px, py);
        }
      }
      ctx.shadowBlur = 0;
      accessory(cell);
      drawToy(cell);
      for (var s = 0; s < scars; s++) {
        var ang3 = t / 160 + s * 2.399963;
        var rad = W * 0.44 + Math.sin(t / 50 + s) * cell * 0.4;
        ctx.fillStyle = colorFor(s * 7, s * 3, 0.85, cols);
        ctx.fillText(ramp[1 + ((s * 37) % (ramp.length - 1))],
          W / 2 + Math.cos(ang3) * rad, H / 2 + Math.sin(ang3) * rad);
      }
    }
    if (still) { draw(); return { setTheme: setTheme, poke: pokePet, setState: setState, toy: toy,
      gaze: function () { return { x: eyeX, y: eyeY, target: pet.dataset.petGaze }; } }; }
    var last = 0;
    (function loop(now) {
      requestAnimationFrame(loop);
      if (document.hidden || !now) { last = now || 0; return; }
      var units = last ? Math.min(3, (now - last) / 16.667) : 1;
      last = now;
      draw(units);
    })(0);
    return { setTheme: setTheme, poke: pokePet, setState: setState, toy: toy,
      gaze: function () { return { x: eyeX, y: eyeY, target: pet.dataset.petGaze }; } };
  }
  global.CasuPet = { mount: mount, FEATURES: FEATURES, FULL: FULL, featureFor: featureFor };
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = global.CasuPet;
  }
  if (typeof document !== 'undefined' && document.querySelectorAll) {
    var boot = function () {
      var nodes = document.querySelectorAll('canvas[data-casu-pet]');
      for (var i = 0; i < nodes.length; i++) {
        mount(nodes[i], { cols: parseInt(nodes[i].dataset.cols || '44', 10) });
      }
    };
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', boot);
    } else boot();
  }
})(typeof window !== 'undefined' ? window : globalThis);
