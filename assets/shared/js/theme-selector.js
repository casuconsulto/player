/* shared/js/theme-selector.js — unified theme selector mount for
   the hub-language properties (dec 13 2026 rollout).
   SINGLE SOURCE OF TRUTH: edit here, run shared/sync-themes.py,
   redeploy adopters. do not edit copies in individual properties.

   what it does:
   - replaces the legacy theme-toggle.js behaviour: the existing
     #themeToggle button (labelled "◐ theme") opens a panel that
     mounts the shared selector component hosted at
     themes.casuconsulto.click (progressive enhancement: endpoint
     down = panel says so, theme still applies, page usable).
   - on load, mounts once into a hidden node so a legacy
     casuconsulto-theme light/dark pick is adopted into the
     casu-theme cookie per CONTRACT.md (light->paper, dark->hub);
     the boot snippet already painted it pre-paint.
   - animation slots (CONTRACT.md "animation slots", dec 13 2026
     pilot): the panel carries the open/close hooks —
     .material-open on open, .material-close on close, hiding
     immediately when the theme states no close animation and on
     animationend/timeout when it does. theme-enter itself is
     the hosted selector's + boot snippet's job, not this mount's.
   - hub easter egg: with data-gate="pet" the button stays hidden
     until the pet has been poked data-pokes times (default 7) —
     the mini-glitch (button.casu-pet, upper left) or the hero
     pet (#hero-pet) where a property has one; both are the pet,
     pokes pool (oz tapped the big one 7 times dec 16 2026 and
     nothing opened); the recursion-window mini pet (#rec-pet)
     pools too — every tacitus on the page is the pet. once
     unlocked it stays unlocked (oz dec 17 2026): localStorage
     'casu-theme-unlocked' on this origin, button visible at
     the top on later loads like other surfaces; panel carries
     a re-lock button to undo. hub-scoped on purpose: selector
     is already visible everywhere else. hub default face is
     otherwise unchanged.

   configure on the script tag:
     <script src="/assets/shared/js/theme-selector.js"
             data-host="plates" data-default-theme="hub" defer></script>
   data-host = this property's origin slug (its themes list first;
   for hub-language properties with no origin themes it just names
   the host). data-themes optional subset. requires in <head>:
   boot snippet inline, themes-hub.css after site.css, hosted
   selector.css + selector.js (defer). */
(function () {
  'use strict';
  var script = document.currentScript;
  var cfg = (script && script.dataset) || {};
  /* no hardcoded theme list: the hosted component's catalogue is
     the list (24 since the material batch dec 13 2026,
     origin trackist, grouped by origin there). fonts are ours to
     declare — the slugs this pattern vendors. */
  var FONTS = ['gohu', 'bigblueterm', 'shuretechmono', 'system',
    'proggyclean', '3270', 'lekton', 'daddytimemono', 'hack',
    'fantasquesansm', 'mononoki', 'heavydata', 'departuremono',
    'monoid'];

  function mountOptions() {
    var opts = {
      host: cfg.host || location.hostname.split('.')[0],
      defaultTheme: cfg.defaultTheme || 'hub',
      fonts: FONTS,
      mode: 'both'
    };
    if (cfg.themes) opts.themes = cfg.themes.split(',');
    return opts;
  }

  var panel = null, mountEl = null, mounted = null, adopted = false;

  function ensurePanel() {
    if (panel) return panel;
    panel = document.createElement('section');
    panel.className = 'casu-theme-panel';
    panel.setAttribute('role', 'dialog');
    panel.setAttribute('aria-label', 'theme selector');
    panel.hidden = true;
    var head = document.createElement('div');
    head.className = 'casu-theme-head';
    var h = document.createElement('h2');
    h.textContent = 'theme · palette · font';
    var close = document.createElement('button');
    close.type = 'button';
    close.textContent = '× close';
    close.addEventListener('click', closePanel);
    head.appendChild(h);
    if (cfg.gate === 'pet') {
      var relock = document.createElement('button');
      relock.type = 'button';
      relock.textContent = 're-lock';
      relock.title = 'hide the theme button again (pet pokes re-unlock)';
      relock.addEventListener('click', function () {
        try { localStorage.removeItem('casu-theme-unlocked'); } catch (e) {}
        var b = document.getElementById('themeToggle');
        if (b) b.hidden = true;
        closePanel();
      });
      head.appendChild(relock);
    }
    head.appendChild(close);
    mountEl = document.createElement('div');
    panel.appendChild(head);
    panel.appendChild(mountEl);
    /* append to <html>, not <body>: during theme-enter the
       animated body is a containing block, so a fixed panel
       inside it anchors to the body and jumps by the scroll
       offset for the enter's duration (measured on plates
       dec 13 2026: top 28px -> -573px at scrollY 600, back
       after). outside body it stays fixed to the viewport. */
    document.documentElement.appendChild(panel);
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && !panel.hidden) closePanel();
    });
    return panel;
  }

  /* open/close slot hooks: read the computed animation the
     theme actually states; stillness = no waiting, ever. */
  function slotMs(el) {
    var cs = window.getComputedStyle(el);
    if (!cs || !cs.animationName || cs.animationName === 'none') {
      return 0;
    }
    var dur = parseFloat(cs.animationDuration) || 0;
    var delay = parseFloat(cs.animationDelay) || 0;
    return (dur + delay) * 1000;
  }

  function hookSlot(el, cls, done) {
    el.classList.remove('material-open', 'material-close');
    void el.offsetWidth; // re-trigger restarts the animation
    el.classList.add(cls);
    var ms = slotMs(el);
    if (!ms) {
      el.classList.remove(cls);
      if (done) done();
      return;
    }
    var finished = false;
    var finish = function () {
      if (finished) return;
      finished = true;
      el.removeEventListener('animationend', onEnd);
      el.classList.remove(cls);
      if (done) done();
    };
    var onEnd = function (e) { if (e.target === el) finish(); };
    el.addEventListener('animationend', onEnd);
    setTimeout(finish, ms + 50);
  }

  function openPanel() {
    ensurePanel();
    panel.hidden = false;
    panel.style.pointerEvents = '';
    hookSlot(panel, 'material-open');
    if (!window.CasuThemes) {
      /* hosted selector.js may load async so it cannot stall the
         pet gate (dec 16 2026); wait briefly for it, then say so. */
      mountEl.innerHTML = '<p class="casu-unavailable">theme ' +
        'selector loading…</p>';
      var waited = 0;
      (function waitHosted() {
        if (panel.hidden) return;
        if (window.CasuThemes) { openPanel(); return; }
        waited += 150;
        if (waited >= 6000) {
          mountEl.innerHTML = '<p class="casu-unavailable">theme ' +
            'selector unavailable right now — your current theme ' +
            'still applies.</p>';
          return;
        }
        setTimeout(waitHosted, 150);
      })();
      return;
    }
    if (!mounted) {
      mountEl.innerHTML = '';
      var opts = mountOptions();
      /* picks persist immediately (oz dec 18 2026): no apply
         button, selecting must not close; x/escape closes. */
      mounted = window.CasuThemes.mount(mountEl, opts);
      adopted = true;
    }
  }

  function closePanel() {
    /* x/escape just closes: picks already persisted on select
       (oz dec 18 2026). destroy reverts nothing. */
    if (mounted && mounted.destroy) mounted.destroy();
    mounted = null;
    if (!panel || panel.hidden) return;
    panel.style.pointerEvents = 'none';
    hookSlot(panel, 'material-close', function () {
      panel.hidden = true;
      panel.style.pointerEvents = '';
    });
  }

  /* legacy adoption: one hidden mount on load transcribes a
     legacy pick into the cookie (contract's single exception to
     write-only-on-pick). no legacy pick + no cookie = the
     component writes nothing. */
  function adoptLegacy() {
    if (adopted || !window.CasuThemes) return;
    var tmp = document.createElement('div');
    tmp.hidden = true;
    document.body.appendChild(tmp);
    var opts = mountOptions(); opts.mode = 'themes';
    var m = window.CasuThemes.mount(tmp, opts);
    adopted = true;
    if (m && m.destroy) m.destroy();
    tmp.remove();
  }

  function init() {
    var btn = document.getElementById('themeToggle');
    if (btn) {
      btn.textContent = '◐ theme';
      btn.setAttribute('aria-label', 'open the theme selector');
      btn.removeAttribute('aria-pressed');
      btn.addEventListener('click', openPanel);
    }
    if (cfg.gate === 'pet') {
      /* hub easter egg: selector only behind poking the pet
         mini-glitch in the upper left (oz, dec 11 2026). */
      var unlocked = false;
      try { unlocked = localStorage.getItem('casu-theme-unlocked') === '1'; } catch (e) {}
      if (btn) btn.hidden = !unlocked;
      var pet = document.querySelector('.casu-pet');
      if (!pet) {
        pet = document.createElement('button');
        pet.type = 'button';
        pet.className = 'casu-pet';
        pet.textContent = '◐';
        pet.setAttribute('aria-label', 'pet mini-glitch');
        /* <html>, not <body>: fixed chrome must not jump during
           theme-enter (see ensurePanel). */
        document.documentElement.appendChild(pet);
      }
      var pokes = 0;
      var need = parseInt(cfg.pokes || '7', 10);
      /* ascii texture, rainbow: the mini cycles glyph + hue per
         poke, same identity as the hero pet's glyph field. full
         printable ascii set (oz dec 16 2026 20:07), density-
         ordered like the hero ramp; step 37 is coprime with 95,
         so pokes traverse every character before repeating. */
      var glyphs = " `.'_-,~:^\";!/\\*|><r+)(?=c[]lvL7%zx}{Ttfis1JYjCuno2IywF4a53eVkXhS$PZAmG#9E6UpqbdK80OH&DNRWgQ@MB";
      var glyphAt = 0;
      function countPoke() {
        pokes += 1;
        glyphAt = (glyphAt + 37) % glyphs.length;
        pet.textContent = glyphs[glyphAt];
        pet.style.color = 'hsl(' + ((pokes * 51) % 360) +
          ',100%,65%)';
        if (pokes >= need) {
          pokes = 0;
          try { localStorage.setItem('casu-theme-unlocked', '1'); } catch (e) {}
          if (btn) btn.hidden = false;
          openPanel();
          if (btn) btn.focus();
        }
      }
      pet.addEventListener('click', countPoke);
      var hero = document.getElementById('hero-pet');
      if (hero) {
        hero.addEventListener('click', countPoke);
        hero.addEventListener('keydown', function (e) {
          if (e.key === 'Enter' || e.key === ' ') countPoke();
        });
      }
      var rec = document.getElementById('rec-pet');
      if (rec) rec.addEventListener('click', countPoke);
    }
    /* selector.js is deferred like us; if it beat us here adopt
       now, else wait for load. */
    if (window.CasuThemes) adoptLegacy();
    else window.addEventListener('load', adoptLegacy);
  }

  /* deferred scripts run after parsing but DOMContentLoaded waits
     on every deferred script — a slow hosted selector.js left the
     pet gate unarmed for seconds (measured dec 16 2026). if the
     body is already parsed, arm now. */
  if (document.readyState === 'loading' && !document.body) {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
