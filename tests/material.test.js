// material layer pilot (dec 13, 2026): the 16-theme catalogue
// (lsdj/nanoloop extracted from trackist), vendored material.css,
// and the settings surface's --mat-* bindings must make pilot
// themes differ in material, not just palette. signature = the
// canonical --theme-* material vars each theme emits; every pair
// of pilot themes must differ in at least 4 signature properties.
// requires `python3 build.py` first (assets/style.css is a build
// product). run: node --test tests/material.test.js
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');

const CATALOGUE = ['hub', 'phosphor', 'terminal', 'bbs', 'classic',
  'gameboy', 'c64', 'vhs', 'paper', 'midnight', 'synthwave',
  'studio', 'helm', 'playa', 'lsdj', 'nanoloop'];
const PILOT = ['vhs', 'gameboy', 'paper', 'lsdj', 'playa'];
const SIGNATURE_VARS = [
  '--theme-border-panel-style', '--theme-card-border-width',
  '--theme-border-separator-style', '--theme-border-width',
  '--theme-border-control-style', '--theme-radius-card',
  '--theme-radius-control', '--theme-card-shadow',
  '--theme-typography-heading-case',
  '--theme-typography-heading-letter-spacing',
  '--theme-heading-text-shadow', '--theme-density-row-padding-y',
  '--theme-texture-image', '--theme-texture-opacity',
  '--theme-motion-animation',
];

// canonical material vars per theme, from the vendored css. local
// themes (hub/bbs/terminal) hand-set theirs in themes-language.css.
function materialVars() {
  const css = read('assets/themes-central.css') +
    read('assets/themes-playa.css') +
    read('assets/themes-language.css');
  const out = {};
  for (const theme of CATALOGUE) {
    const vars = {};
    const ruleRe = new RegExp(
      ':root\\[data-theme="' + theme + '"\\]\\s*\\{([^}]*)\\}', 'g');
    for (const m of css.matchAll(ruleRe)) {
      for (const v of m[1].matchAll(/(--theme-[\w-]+)\s*:\s*([^;]+);/g)) {
        vars[v[1]] = v[2].trim();
      }
    }
    out[theme] = vars;
  }
  return out;
}

test('catalogue: appearance.js offers 16 themes incl lsdj/nanoloop', () => {
  const js = read('assets/appearance.js');
  const m = js.match(/var THEMES = \[([\s\S]*?)\];/);
  const themes = [...m[1].matchAll(/'([\w-]+)'/g)].map((x) => x[1]);
  assert.deepStrictEqual(themes, CATALOGUE);
  assert.ok(js.includes("lsdj: 'heavydata'"), 'lsdj preferred font heavydata');
  assert.ok(js.includes("nanoloop: 'gohu'"), 'nanoloop preferred font gohu');
});

test('catalogue: boot map + build.py data-themes carry all 16', () => {
  const boot = read('assets/theme-boot.js');
  const m = boot.match(/var BOOT = (\{.*?\});/);
  const map = JSON.parse(m[1]);
  assert.deepStrictEqual(Object.keys(map), CATALOGUE);
  assert.strictEqual(map.lsdj.font, 'heavydata');
  assert.strictEqual(map.nanoloop.font, 'gohu');
  const build = read('build.py');
  assert.ok(build.includes(
    'data-themes="hub,phosphor,terminal,bbs,classic,gameboy,c64,' +
    'vhs,paper,midnight,synthwave,studio,helm,playa,lsdj,nanoloop"'));
});

test('material.css vendored, linked after theme css, precached', () => {
  const mat = read('assets/material.css');
  assert.ok(mat.includes('vendored verbatim from ozmos343/themes'));
  assert.ok(mat.includes('body::before'));
  assert.ok(mat.includes('var(--theme-border-panel-style'));
  assert.ok(mat.includes('prefers-reduced-motion'));
  const build = read('build.py');
  const central = build.indexOf('/assets/themes-central.css');
  const material = build.indexOf('/assets/material.css');
  const language = build.indexOf('/assets/themes-language.css');
  assert.ok(central < material && material < language,
    'head link order: central < material < language');
  assert.ok(/f"\/assets\/material\.css\?v=\{ASSET_V\}",/.test(build),
    'sw precache includes material.css');
});

test('every catalogue theme emits the material signature vars', () => {
  const all = materialVars();
  for (const theme of CATALOGUE) {
    const missing = SIGNATURE_VARS.filter((v) => !(v in all[theme]));
    assert.deepStrictEqual(missing, [], theme + ' missing ' + missing);
  }
});

test('playa material is dotted panel + dotted separator', () => {
  const playa = materialVars().playa;
  assert.strictEqual(playa['--theme-border-panel-style'], 'dotted');
  assert.strictEqual(playa['--theme-border-separator-style'], 'dotted');
  assert.strictEqual(playa['--theme-border-control-style'], 'solid');
});

test('pilot themes differ in >=4 material properties pairwise', () => {
  const all = materialVars();
  for (let i = 0; i < PILOT.length; i++) {
    for (let j = i + 1; j < PILOT.length; j++) {
      const a = all[PILOT[i]];
      const b = all[PILOT[j]];
      const diff = SIGNATURE_VARS.filter((v) => a[v] !== b[v]);
      assert.ok(diff.length >= 4,
        PILOT[i] + ' vs ' + PILOT[j] + ' differ only in ' + diff);
    }
  }
});

test('settings surface binds material roles in generated style.css', () => {
  const stylePath = path.join(ROOT, 'assets/style.css');
  assert.ok(fs.existsSync(stylePath),
    'assets/style.css missing — run python3 build.py');
  const css = read('assets/style.css');
  // --mat-* aliases map canonical vars with playa fallbacks
  assert.ok(css.includes(
    '--mat-panel-border-style:var(--theme-border-panel-style,dotted)'));
  assert.ok(css.includes(
    '--mat-separator-border-style:var(--theme-border-separator-style,dotted)'));
  assert.ok(css.includes(
    '--mat-control-border-style:var(--theme-border-control-style,solid)'));
  // panels, rows, headings, empty/add panels consume the roles
  assert.ok(css.includes(
    'border:var(--mat-panel-border-width) var(--mat-panel-border-style)'));
  assert.ok(css.includes(
    'border-bottom:var(--mat-separator-border-width) ' +
    'var(--mat-separator-border-style)'));
  assert.ok(css.includes('text-transform:var(--mat-heading-case)'));
  assert.ok(css.includes('box-shadow:var(--mat-panel-shadow)'));
  assert.ok(css.includes('border-radius:var(--mat-panel-radius)'));
  // no hardcoded dashed/dotted borders left in component rules
  const hardcoded = css.match(/border[^;:]*:\s*[\d.]+px (?:dashed|dotted)/g);
  assert.strictEqual(hardcoded, null,
    'hardcoded dashed/dotted borders remain: ' + hardcoded);
});
