// paste inline in <head> with data-host / data-default-theme /
// data-themes / data-fonts attributes on the script tag.
// contract: CONTRACT.md in ozmos343/themes.
/* casu themes — pre-paint boot snippet. paste inline in <head>,
 * before any stylesheet that cares about the theme. reads the
 * casu-theme cookie (CONTRACT.md, ozmos343/themes) and sets
 * data-theme / data-palette / data-font on <html> before first
 * paint. local and synchronous on purpose: it must never wait on
 * the network. it never writes the cookie.
 *
 * config rides on the script tag itself:
 *   <script data-host="dashboard" data-default-theme="hub"
 *           data-themes="hub,playa,terminal"
 *           data-fonts="gohu,mononoki"> ...this snippet...
 * (no closing tag in this comment on purpose: a literal one would
 * terminate the script element the snippet is pasted into.)
 * data-themes / data-fonts optional (default: whole catalogue).
 * the boot map below is injected at generation time; regenerate
 * when definitions change (build-vendored.mjs, or fetch
 * /boot-snippet.txt from themes.casuconsulto.click and paste).
 */
(function () {
  'use strict';
  var BOOT = {"hub":{"font":"gohu","palettes":[],"defaultPalette":null},"phosphor":{"font":"gohu","palettes":["green","amber","white"],"defaultPalette":"green"},"terminal":{"font":"mononoki","palettes":["afterglow","argonaut","atom","ayu-dark","ayu-light","ayu-mirage","batman","catppuccin-frappe","catppuccin-latte","catppuccin-macchiato","catppuccin-mocha","dracula","everforest-dark","everforest-light","gruvbox-dark","gruvbox-light","kanagawa","kanagawa-lotus","monokai","night-owl","nord","one-dark","one-light","oxocarbon","rose-pine","rose-pine-dawn","rose-pine-moon","solarized-dark","solarized-light","tango-dark","tokyo-night","tomorrow-night","tomorrow-night-bright","ubuntu"],"defaultPalette":"solarized-dark"},"bbs":{"font":"bigblueterm","palettes":["ansi","teal","magenta","mono","amber","green","white","c64"],"defaultPalette":"ansi"},"classic":{"font":"system","palettes":[],"defaultPalette":null},"gameboy":{"font":"proggyclean","palettes":[],"defaultPalette":null},"c64":{"font":"shuretechmono","palettes":[],"defaultPalette":null},"vhs":{"font":"hack","palettes":[],"defaultPalette":null},"paper":{"font":"daddytimemono","palettes":[],"defaultPalette":null},"midnight":{"font":"lekton","palettes":[],"defaultPalette":null},"synthwave":{"font":"fantasquesansm","palettes":[],"defaultPalette":null},"studio":{"font":"hack","palettes":[],"defaultPalette":null},"helm":{"font":"3270","palettes":[],"defaultPalette":null},"playa":{"font":"gohu","palettes":[],"defaultPalette":null},"lsdj":{"font":"heavydata","palettes":[],"defaultPalette":null},"nanoloop":{"font":"gohu","palettes":[],"defaultPalette":null}};
  if (!BOOT) return;
  var script = document.currentScript;
  var cfg = (script && script.dataset) || {};
  var offered = cfg.themes
    ? cfg.themes.split(',').filter(function (id) { return BOOT[id]; })
    : Object.keys(BOOT);
  var fonts = cfg.fonts ? cfg.fonts.split(',') : null;
  var fallback = (cfg.defaultTheme && BOOT[cfg.defaultTheme])
    ? cfg.defaultTheme : offered[0];

  var cookiePresent = false;
  function readCookie() {
    var prefix = 'casu-theme=';
    var parts = document.cookie ? document.cookie.split(';') : [];
    for (var i = 0; i < parts.length; i++) {
      var part = parts[i].trim();
      if (part.indexOf(prefix) === 0) {
        cookiePresent = true;
        try {
          var state = JSON.parse(
            decodeURIComponent(part.slice(prefix.length)));
          return (state && state.v === 1) ? state : null;
        } catch (e) {
          return null;
        }
      }
    }
    return null;
  }

  // legacy prefs, applied for paint only when no cookie exists
  // yet; the component adopts them into the cookie on mount. two
  // shapes exist in the wild: dashboard localStorage
  // muse-dash-prefs, and the older site-wide toggle key
  // casuconsulto-theme ("light" / "dark" — gigglebitch and the
  // hub-language properties; light maps to paper, dark to hub).
  // the host's own shape wins: dashboard reads its prefs first,
  // everyone else reads the toggle key first.
  function readLegacyDash() {
    try {
      var raw = window.localStorage &&
        window.localStorage.getItem('muse-dash-prefs');
      if (!raw) return null;
      var prefs = JSON.parse(raw);
      if (!prefs || typeof prefs !== 'object') return null;
      var state = { theme: null, palettes: {}, font: null,
                    fontLock: false };
      if (prefs.theme === 'random') {
        // legacy random has no recorded roll: roll one for paint.
        // the component adopts this same painted theme on mount,
        // so paint and adopted state agree (no flash, no switch).
        state.theme = offered[Math.floor(
          Math.random() * offered.length)];
      } else if (typeof prefs.theme === 'string' && BOOT[prefs.theme]) {
        state.theme = prefs.theme;
        if (typeof prefs.palette === 'string') {
          state.palettes[prefs.theme] = prefs.palette;
        }
      }
      if (prefs.fontOverride && typeof prefs.font === 'string') {
        state.font = prefs.font;
        state.fontLock = true;
      }
      return (state.theme || state.font) ? state : null;
    } catch (e) {
      return null;
    }
  }

  function readLegacyCasu() {
    try {
      var raw = window.localStorage &&
        window.localStorage.getItem('casuconsulto-theme');
      var theme = raw === 'light' ? 'paper'
        : raw === 'dark' ? 'hub' : null;
      if (!theme || offered.indexOf(theme) < 0) return null;
      return { theme: theme, palettes: {}, font: null,
               fontLock: false };
    } catch (e) {
      return null;
    }
  }

  function readLegacy() {
    return cfg.host === 'dashboard'
      ? (readLegacyDash() || readLegacyCasu())
      : (readLegacyCasu() || readLegacyDash());
  }

  var cookieState = readCookie();
  var state = cookieState ||
    (cookiePresent ? null : readLegacy()) ||
    { theme: null, palettes: {}, font: null, fontLock: false };

  var themeId = (state.theme && offered.indexOf(state.theme) >= 0)
    ? state.theme : fallback;
  var theme = BOOT[themeId];
  var root = document.documentElement;
  if (themeId) root.dataset.theme = themeId;

  if (theme && theme.palettes.length) {
    var wanted = state.palettes && state.palettes[themeId];
    root.dataset.palette =
      (theme.palettes.indexOf(wanted) >= 0)
        ? wanted : theme.defaultPalette;
  } else {
    delete root.dataset.palette;
  }

  var font = null;
  if (state.fontLock && state.font &&
      (!fonts || fonts.indexOf(state.font) >= 0)) {
    font = state.font;
  } else if (theme && (!fonts || fonts.indexOf(theme.font) >= 0)) {
    font = theme.font;
  }
  if (font) root.dataset.font = font;
  else delete root.dataset.font;
})();

