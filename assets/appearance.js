// assets/appearance.js — font + theme + palette choice for la.playa.
// model (oz, Dec 10, 2026): a theme is a reskin — a whole visual
// language — and a palette is a color scheme inside a theme, wherever
// the theme has palettes. terminal keeps its 34 palettes; bbs has a
// small classic set (navy/amber/green/white/c64); hub and playa are
// single-palette (hub's palette IS the site language, playa's palette
// IS its identity), so the palette picker hides for them.
// font follows the theme (oz, confirmed Dec 10): picking a theme
// switches to that theme's preferred font; a manual font pick after
// that sticks until the next theme change. on load, the stored font
// and stored theme are applied independently, so a manual font
// survives a reload — the follow happens only in the theme picker.
// palettes persist per theme (localStorage player:palettes, a
// theme->palette map), so returning to a theme restores its palette.
// player:scheme is the legacy single key (terminal only); it is read
// once to seed the map and never written again.
// the living background (hub theme only, ported from the hub's shared
// files — assets/living-background.js + glyph-field.js + css) is
// gated on the theme here: applyTheme() tells the scripts when hub
// is active and redraws the glyph field, and the settings toggle
// below flips player:living-bg (default on). the scripts own the
// layers; this file owns the switch and the persistence.
// the defaults are the global ones: hub theme, gohu font.
// gohufont is the default font for the entire site (oz, Dec 10) —
// every project starts on gohu unless a theme's preferred font
// takes over on theme pick. symbols is fallback-only: it sits
// font in the stack so nerd glyphs render, but it is not a
// selectable font and is not in FONTS.
(function () {
  var FONT_KEY = 'player:font';
  var THEME_KEY = 'player:theme';
  var PALETTES_KEY = 'player:palettes';
  var LB_KEY = 'player:living-bg'; // 'off' turns the living background off; anything else (or absent) is on
  var SCHEME_KEY = 'player:scheme'; // legacy, terminal only, read once
  var FONT_DEFAULT = 'gohu';
  var THEME_DEFAULT = 'hub';
  var FONTS = ['gohu', 'hack', '3270', 'bigblueterm', 'daddytimemono', 'departuremono', 'fantasquesansm', 'heavydata', 'hurmit', 'iosevkatermslab', 'lekton', 'monofur', 'monoid', 'mononoki', 'mplus', 'opendyslexic', 'profont', 'proggyclean', 'shuretechmono', 'terminess', 'system'];
  var THEMES = ['hub', 'playa', 'bbs', 'terminal'];
  // preferred font per theme — the font a theme switch follows to.
  // confirmed by oz, Dec 10: hub -> gohu, playa -> gohu, bbs ->
  // bigblueterm ("bigterm feels more appropriate for bbs"),
  // terminal -> mononoki. playa keeps the player's current look,
  // whose default is already gohufont. 3270 stays selectable, just
  // not any theme's preferred font.
  var THEME_FONTS = { hub: 'gohu', playa: 'gohu', bbs: 'bigblueterm', terminal: 'mononoki' };
  // palettes per theme: slug, label, group (for the terminal optgroups).
  // terminal: the 34 iterm2 schemes (palettes in tools/schemes.json).
  // bbs: five classics — navy (the current bbs palette, default),
  // amber + green + white phosphor, and c64 (commodore 64 blue).
  // hub and playa have no entry: single-palette themes.
  var PALETTES = {
    terminal: [
      { slug: 'solarized-dark', label: 'Solarized Dark', group: 'dark' },
      { slug: 'monokai', label: 'Monokai', group: 'dark' },
      { slug: 'dracula', label: 'Dracula', group: 'dark' },
      { slug: 'nord', label: 'Nord', group: 'dark' },
      { slug: 'gruvbox-dark', label: 'Gruvbox Dark', group: 'dark' },
      { slug: 'one-dark', label: 'One Dark', group: 'dark' },
      { slug: 'tokyo-night', label: 'Tokyo Night', group: 'dark' },
      { slug: 'catppuccin-mocha', label: 'Catppuccin Mocha', group: 'dark' },
      { slug: 'catppuccin-macchiato', label: 'Catppuccin Macchiato', group: 'dark' },
      { slug: 'catppuccin-frappe', label: 'Catppuccin Frappe', group: 'dark' },
      { slug: 'everforest-dark', label: 'Everforest Dark', group: 'dark' },
      { slug: 'kanagawa', label: 'Kanagawa', group: 'dark' },
      { slug: 'night-owl', label: 'Night Owl', group: 'dark' },
      { slug: 'ayu-dark', label: 'Ayu Dark', group: 'dark' },
      { slug: 'ayu-mirage', label: 'Ayu Mirage', group: 'dark' },
      { slug: 'rose-pine', label: 'Rosé Pine', group: 'dark' },
      { slug: 'rose-pine-moon', label: 'Rosé Pine Moon', group: 'dark' },
      { slug: 'oxocarbon', label: 'Oxocarbon', group: 'dark' },
      { slug: 'tomorrow-night', label: 'Tomorrow Night', group: 'dark' },
      { slug: 'tomorrow-night-bright', label: 'Tomorrow Night Bright', group: 'dark' },
      { slug: 'tango-dark', label: 'Tango Dark', group: 'dark' },
      { slug: 'ubuntu', label: 'Ubuntu', group: 'dark' },
      { slug: 'afterglow', label: 'Afterglow', group: 'dark' },
      { slug: 'argonaut', label: 'Argonaut', group: 'dark' },
      { slug: 'atom', label: 'Atom', group: 'dark' },
      { slug: 'batman', label: 'Batman', group: 'dark' },
      { slug: 'solarized-light', label: 'Solarized Light', group: 'light' },
      { slug: 'gruvbox-light', label: 'Gruvbox Light', group: 'light' },
      { slug: 'one-light', label: 'One Light', group: 'light' },
      { slug: 'catppuccin-latte', label: 'Catppuccin Latte', group: 'light' },
      { slug: 'everforest-light', label: 'Everforest Light', group: 'light' },
      { slug: 'kanagawa-lotus', label: 'Kanagawa Lotus', group: 'light' },
      { slug: 'ayu-light', label: 'Ayu Light', group: 'light' },
      { slug: 'rose-pine-dawn', label: 'Rosé Pine Dawn', group: 'light' }
    ],
    bbs: [
      { slug: 'navy', label: 'Navy (default)', group: '' },
      { slug: 'amber', label: 'Amber phosphor', group: '' },
      { slug: 'green', label: 'Green phosphor', group: '' },
      { slug: 'white', label: 'White phosphor', group: '' },
      { slug: 'c64', label: 'Commodore 64', group: '' }
    ]
  };
  var PALETTE_DEFAULTS = { terminal: 'solarized-dark', bbs: 'navy' };

  function storedFont() {
    try { return localStorage.getItem(FONT_KEY) || FONT_DEFAULT; } catch (e) { return FONT_DEFAULT; }
  }
  function storedTheme() {
    try { return localStorage.getItem(THEME_KEY) || THEME_DEFAULT; } catch (e) { return THEME_DEFAULT; }
  }
  function storedPalettes() {
    try {
      var raw = localStorage.getItem(PALETTES_KEY);
      if (!raw) return {};
      var m = JSON.parse(raw);
      return (m && typeof m === 'object') ? m : {};
    } catch (e) { return {}; }
  }
  function paletteSlugs(theme) {
    var list = PALETTES[theme] || [];
    var out = [];
    for (var i = 0; i < list.length; i++) out.push(list[i].slug);
    return out;
  }
  function storedPalette(theme) {
    var slugs = paletteSlugs(theme);
    if (!slugs.length) return null;
    var map = storedPalettes();
    if (map[theme] && slugs.indexOf(map[theme]) > -1) return map[theme];
    // legacy: player:scheme held the terminal palette alone.
    if (theme === 'terminal') {
      try {
        var legacy = localStorage.getItem(SCHEME_KEY);
        if (legacy && slugs.indexOf(legacy) > -1) return legacy;
      } catch (e) { /* no storage */ }
    }
    return PALETTE_DEFAULTS[theme];
  }
  function savePalettes(map) {
    try { localStorage.setItem(PALETTES_KEY, JSON.stringify(map)); } catch (e) { /* no storage */ }
  }

  function storedLivingBg() {
    try { return localStorage.getItem(LB_KEY) !== 'off'; } catch (e) { return true; }
  }
  // the settings toggle: renders the button state and tells the
  // living-background script (which owns the layers). the script may
  // not exist yet on first load (it is deferred after this file), so
  // the hook call is guarded — the script reads the stored value and
  // the current theme itself when it loads.
  function applyLivingBg() {
    var on = storedLivingBg();
    var btn = document.getElementById('bgToggle');
    if (btn) {
      btn.setAttribute('aria-pressed', on ? 'true' : 'false');
      btn.textContent = on ? 'Living background · on' : 'Living background · off';
    }
    if (window.__lbSetUserOff) window.__lbSetUserOff(!on);
  }
  function applyFont(name) {
    var value = FONTS.indexOf(name) > -1 ? name : FONT_DEFAULT;
    document.documentElement.dataset.font = value;
    var sel = document.getElementById('fontSelect');
    if (sel) sel.value = value;
    try { localStorage.setItem(FONT_KEY, value); } catch (e) { /* no storage */ }
  }
  function renderPaletteOptions(theme) {
    var sel = document.getElementById('paletteSelect');
    if (!sel) return;
    var list = PALETTES[theme] || [];
    sel.innerHTML = '';
    var groups = {};
    for (var i = 0; i < list.length; i++) {
      var p = list[i];
      var parent = sel;
      if (p.group) {
        if (!groups[p.group]) {
          var og = document.createElement('optgroup');
          og.label = p.group;
          sel.appendChild(og);
          groups[p.group] = og;
        }
        parent = groups[p.group];
      }
      var opt = document.createElement('option');
      opt.value = p.slug;
      opt.textContent = p.label;
      parent.appendChild(opt);
    }
  }
  function applyPalette(theme, slug) {
    var slugs = paletteSlugs(theme);
    var value = (slugs.indexOf(slug) > -1) ? slug : PALETTE_DEFAULTS[theme] || null;
    if (value) {
      document.documentElement.dataset.palette = value;
      var map = storedPalettes();
      map[theme] = value;
      savePalettes(map);
    } else {
      delete document.documentElement.dataset.palette;
    }
    var sel = document.getElementById('paletteSelect');
    if (sel) sel.value = value || '';
  }
  // the "(current)" marker follows the applied theme. the static
  // markup labels hub "(default)" — a stable fact, hub is the
  // default theme — and no theme "(current)", because the marker is
  // state, not identity. it is re-applied on every theme apply,
  // including init, so a stored theme shows its marker on load.
  var THEME_LABELS = { hub: 'Hub (default)', playa: 'Playa', bbs: 'BBS', terminal: 'Terminal' };
  function markCurrentTheme(sel, value) {
    for (var i = 0; i < sel.options.length; i++) {
      var opt = sel.options[i];
      var base = THEME_LABELS[opt.value] || opt.value;
      opt.textContent = base + (opt.value === value ? ' (current)' : '');
    }
  }
  function applyTheme(name) {
    var value = THEMES.indexOf(name) > -1 ? name : THEME_DEFAULT;
    document.documentElement.dataset.theme = value;
    var sel = document.getElementById('themeSelect');
    if (sel) sel.value = value;
    if (sel) markCurrentTheme(sel, value);
    var row = document.getElementById('paletteRow');
    if (row) row.hidden = !PALETTES[value];
    renderPaletteOptions(value);
    applyPalette(value, storedPalette(value));
    // living background lives only under hub: show its toggle row
    // only there, tell the scripts the theme changed, and redraw
    // the glyph field (it draws on hub, clears on any other theme).
    // the hooks may not exist yet on first load (the scripts are
    // deferred after this file), so both calls are guarded — the
    // scripts read the stored value and the current theme on load.
    var lbRow = document.getElementById('livingBgRow');
    if (lbRow) lbRow.hidden = value !== 'hub';
    if (window.__lbSetHub) window.__lbSetHub(value === 'hub');
    if (window.__glyph && window.__glyph.redraw) window.__glyph.redraw();
    try { localStorage.setItem(THEME_KEY, value); } catch (e) { /* no storage */ }
  }
  // picking a theme follows its preferred font; a manual font pick
  // after that sticks until the next theme change. init() below does
  // NOT follow — it restores the stored font and theme independently.
  function pickTheme(name) {
    var value = THEMES.indexOf(name) > -1 ? name : THEME_DEFAULT;
    applyTheme(value);
    applyFont(THEME_FONTS[value]);
  }

  function init() {
    var fs = document.getElementById('fontSelect');
    if (fs && !fs.dataset.appearanceWired) {
      fs.dataset.appearanceWired = '1';
      fs.addEventListener('change', function () { applyFont(fs.value); });
    }
    var ts = document.getElementById('themeSelect');
    if (ts && !ts.dataset.appearanceWired) {
      ts.dataset.appearanceWired = '1';
      ts.addEventListener('change', function () { pickTheme(ts.value); });
    }
    var ps = document.getElementById('paletteSelect');
    if (ps && !ps.dataset.appearanceWired) {
      ps.dataset.appearanceWired = '1';
      ps.addEventListener('change', function () { applyPalette(storedTheme(), ps.value); });
    }
    var bg = document.getElementById('bgToggle');
    if (bg && !bg.dataset.appearanceWired) {
      bg.dataset.appearanceWired = '1';
      bg.addEventListener('click', function () {
        var on = !storedLivingBg();
        try { localStorage.setItem(LB_KEY, on ? 'on' : 'off'); } catch (e) { /* no storage */ }
        applyLivingBg();
      });
    }
    applyFont(storedFont());
    applyTheme(storedTheme());
    applyLivingBg();
  }

  window.__appearance = {
    init: init,
    applyFont: applyFont,
    applyTheme: applyTheme,
    pickTheme: pickTheme,
    applyPalette: applyPalette,
    storedFont: storedFont,
    storedTheme: storedTheme,
    storedPalette: storedPalette,
    FONTS: FONTS,
    THEMES: THEMES,
    THEME_FONTS: THEME_FONTS,
    PALETTES: PALETTES,
    PALETTE_DEFAULTS: PALETTE_DEFAULTS
  };
  init();
})();
