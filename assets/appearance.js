// assets/appearance.js — theme selector mount + legacy migration +
// track-row column visibility + living-background switch for la.playa.
//
// the picker itself is the shared component from
// themes.casuconsulto.click (selector.js, loaded deferred just
// before this file; contract: CONTRACT.md in ozmos343/themes). it
// owns theme/palette/font state, preview/apply/cancel, and the
// casu-theme cookie that remembers the pick across the whole site.
// this file owns: mounting it on /settings/ (and re-mounting after
// spa swaps), transcribing the pre-adoption player:* keys into the
// cookie once, the column toggles (player:columns), and telling the
// living-background scripts when hub is active.
//
// model (oz, Dec 10-11, 2026): a theme is a reskin, a palette is a
// color scheme inside a theme, font follows theme unless locked.
// the player offers the full 16-theme catalogue (dec 13, 2026
// parity + material pilot): hub/bbs/terminal from
// assets/themes.css, playa from assets/themes-playa.css, the
// other twelve vendored central in assets/themes-central.css
// (lsdj/nanoloop extracted from trackist, origin trackist in the
// selector's grouping). a cookie pick outside the catalogue
// falls back to hub here, cookie preserved. defaults: hub + gohu.
// symbols is fallback-only, never selectable, not in FONTS.
(function () {
  var FONT_KEY = 'player:font';       // legacy, read once by the shim
  var THEME_KEY = 'player:theme';     // legacy
  var PALETTES_KEY = 'player:palettes'; // legacy theme->palette map
  var SCHEME_KEY = 'player:scheme';   // legacy, terminal only
  var LB_KEY = 'player:living-bg'; // 'off' turns the living background off; anything else (or absent) is on
  var COLUMNS_KEY = 'player:columns'; // {artist,src,dur} booleans; absent/true = shown
  var FONT_DEFAULT = 'gohu';
  var THEME_DEFAULT = 'hub';
  var FONTS = ['gohu', 'hack', '3270', 'bigblueterm', 'daddytimemono', 'departuremono', 'fantasquesansm', 'heavydata', 'hurmit', 'iosevkatermslab', 'lekton', 'monofur', 'monoid', 'mononoki', 'mplus', 'opendyslexic', 'profont', 'proggyclean', 'shuretechmono', 'terminess', 'system'];
  var THEMES = ['hub', 'phosphor', 'terminal', 'bbs', 'classic',
    'gameboy', 'c64', 'vhs', 'paper', 'midnight', 'synthwave',
    'studio', 'helm', 'playa', 'lsdj', 'nanoloop'];
  // preferred font per theme (oz, Dec 10) — the shim compares the
  // legacy font against this to decide whether it was a manual pick.
  var THEME_FONTS = { hub: 'gohu', phosphor: 'gohu',
    terminal: 'mononoki', bbs: 'bigblueterm', classic: 'system',
    gameboy: 'proggyclean', c64: 'shuretechmono', vhs: 'hack',
    paper: 'daddytimemono', midnight: 'lekton',
    synthwave: 'fantasquesansm', studio: 'hack', helm: '3270',
    playa: 'gohu', lsdj: 'heavydata', nanoloop: 'gohu' };

  function lsGet(key) {
    try { return localStorage.getItem(key); } catch (e) { return null; }
  }

  // ---- migration shim ----------------------------------------------
  // pre-adoption picks live in player:theme / player:font /
  // player:palettes (+ legacy player:scheme, terminal only). on
  // first load with no casu-theme cookie, transcribe them into the
  // cookie — the contract's one sanctioned write besides Apply,
  // carrying the user's existing pick, not inventing one. after
  // that the cookie is the only theme state; the old keys are never
  // written again. bbs navy transcribes as ansi, its central name.
  // a legacy font that differs from the theme's preferred font was
  // a manual pick that persisted across reloads in the old model,
  // so it transcribes as locked — same look, and oz can unlock it
  // in the selector. a font equal to the preferred one transcribes
  // as unlocked, so theme-follow keeps working exactly as before.
  function cookieState() {
    var parts = document.cookie ? document.cookie.split(';') : [];
    for (var i = 0; i < parts.length; i++) {
      var part = parts[i].trim();
      if (part.indexOf('casu-theme=') === 0) {
        try {
          var s = JSON.parse(decodeURIComponent(part.slice(11)));
          return (s && s.v === 1) ? s : 'unknown-version';
        } catch (e) { return 'unknown-version'; }
      }
    }
    return null;
  }
  function adoptLegacy() {
    if (cookieState()) return; // cookie wins; never overwrite
    var theme = lsGet(THEME_KEY);
    var font = lsGet(FONT_KEY);
    var rawPalettes = lsGet(PALETTES_KEY);
    var scheme = lsGet(SCHEME_KEY);
    if (!theme && !font && !rawPalettes && !scheme) return;
    if (THEMES.indexOf(theme) < 0) theme = THEME_DEFAULT;
    var palettes = {};
    if (rawPalettes) {
      try {
        var m = JSON.parse(rawPalettes);
        if (m && typeof m === 'object') {
          ['terminal', 'bbs'].forEach(function (t) {
            if (typeof m[t] === 'string') {
              palettes[t] = (t === 'bbs' && m[t] === 'navy') ? 'ansi' : m[t];
            }
          });
        }
      } catch (e) { /* untrusted storage: skip the map */ }
    }
    if (!palettes.terminal && scheme) palettes.terminal = scheme;
    var state = {
      v: 1, theme: theme, random: false, palettes: palettes,
      font: null, fontLock: false,
    };
    if (font && FONTS.indexOf(font) > -1 && font !== THEME_FONTS[theme]) {
      state.font = font;
      state.fontLock = true;
    }
    var secure = window.location.protocol === 'https:' ? '; Secure' : '';
    document.cookie = 'casu-theme=' +
      encodeURIComponent(JSON.stringify(state)) +
      '; Domain=.casuconsulto.click; Path=/; Max-Age=31536000; SameSite=Lax' +
      secure;
  }

  // ---- track-row columns (oz, dec 11, 2026) -------------------------
  // artist/source/duration can each be hidden to give titles room at
  // phone width. defaults all shown; a stored false hides. the state
  // lives on <html> as data-col-<name>="off" (set pre-paint by
  // build.py's legacy script, maintained here) and the row css does
  // the rest — zeroed grid track + display:none.
  var COLUMN_NAMES = ['artist', 'src', 'dur'];
  function storedColumns() {
    var cols = { artist: true, src: true, dur: true };
    try {
      var raw = localStorage.getItem(COLUMNS_KEY);
      if (raw) {
        var m = JSON.parse(raw);
        if (m && typeof m === 'object') {
          for (var i = 0; i < COLUMN_NAMES.length; i++) {
            if (m[COLUMN_NAMES[i]] === false) cols[COLUMN_NAMES[i]] = false;
          }
        }
      }
    } catch (e) { /* no storage: defaults */ }
    return cols;
  }
  function applyColumns(cols) {
    var d = document.documentElement;
    for (var i = 0; i < COLUMN_NAMES.length; i++) {
      var name = COLUMN_NAMES[i];
      var attr = 'col' + name.charAt(0).toUpperCase() + name.slice(1);
      if (cols[name] === false) d.dataset[attr] = 'off';
      else delete d.dataset[attr];
      var chk = document.getElementById('set-col-' + name);
      if (chk) chk.checked = cols[name] !== false;
    }
    try { localStorage.setItem(COLUMNS_KEY, JSON.stringify(cols)); } catch (e) { /* no storage */ }
  }

  // ---- living background (hub theme only) ---------------------------
  function storedLivingBg() {
    try { return localStorage.getItem(LB_KEY) !== 'off'; } catch (e) { return true; }
  }
  function applyLivingBg() {
    var on = storedLivingBg();
    var btn = document.getElementById('bgToggle');
    if (btn) {
      btn.setAttribute('aria-pressed', on ? 'true' : 'false');
      btn.textContent = on ? 'Living background · on' : 'Living background · off';
    }
    if (window.__lbSetUserOff) window.__lbSetUserOff(!on);
  }
  // the component previews/applies by setting data-theme on <html>;
  // watch it rather than hooking every path, so preview, apply,
  // cancel and boot all gate the living background the same way.
  function syncHub() {
    var hub = document.documentElement.dataset.theme === 'hub';
    var lbRow = document.getElementById('livingBgRow');
    if (lbRow) lbRow.hidden = !hub;
    if (window.__lbSetHub) window.__lbSetHub(hub);
    if (window.__glyph && window.__glyph.redraw) window.__glyph.redraw();
  }
  var hubObserver = null;
  function watchHub() {
    if (hubObserver || typeof MutationObserver === 'undefined') return;
    hubObserver = new MutationObserver(syncHub);
    hubObserver.observe(document.documentElement, {
      attributes: true, attributeFilter: ['data-theme'],
    });
  }

  // ---- selector mount ------------------------------------------------
  // one mount at a time, on /settings/. spa swaps discard the mount
  // node; destroying the orphaned mount reverts any dirty preview
  // draft, so leaving settings mid-preview never strands a theme.
  var mountHandle = null;
  var mountEl = null;
  function mountSelector() {
    var el = document.getElementById('theme-selector');
    if (mountHandle && mountEl !== el) {
      mountHandle.destroy();
      mountHandle = null;
      mountEl = null;
    }
    if (!el || mountHandle) return;
    if (!window.CasuThemes) {
      // endpoint down: progressive enhancement — theme still
      // applies from the boot snippet, selector just absent.
      el.innerHTML = '<p class="sub">theme selector unavailable right now — your current theme still applies.</p>';
      return;
    }
    el.innerHTML = '';
    mountHandle = window.CasuThemes.mount(el, {
      host: 'la.playa',
      defaultTheme: THEME_DEFAULT,
      themes: THEMES.slice(),
      fonts: FONTS.slice(),
      mode: 'both',
    });
    mountEl = el;
  }

  function init() {
    adoptLegacy();
    var bg = document.getElementById('bgToggle');
    if (bg && !bg.dataset.appearanceWired) {
      bg.dataset.appearanceWired = '1';
      bg.addEventListener('click', function () {
        var on = !storedLivingBg();
        try { localStorage.setItem(LB_KEY, on ? 'on' : 'off'); } catch (e) { /* no storage */ }
        applyLivingBg();
      });
    }
    COLUMN_NAMES.forEach(function (name) {
      var chk = document.getElementById('set-col-' + name);
      if (chk && !chk.dataset.columnsWired) {
        chk.dataset.columnsWired = '1';
        chk.addEventListener('change', function () {
          var cols = storedColumns();
          cols[name] = !!chk.checked;
          applyColumns(cols);
        });
      }
    });
    mountSelector();
    watchHub();
    syncHub();
    applyLivingBg();
    applyColumns(storedColumns());
  }

  window.__appearance = {
    init: init,
    storedColumns: storedColumns,
    applyColumns: applyColumns,
    FONTS: FONTS,
    THEMES: THEMES,
  };
  init();
})();
