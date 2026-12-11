#!/usr/bin/env python3
"""la.playa themes — generate assets/themes.css from tools/schemes.json.

Model (oz, Dec 10, 2026): a theme is a reskin (a visual language);
a palette is a color scheme inside a theme, wherever the theme has
palettes. terminal keeps its 34 palettes; bbs has five classics
(navy/amber/green/white/c64, defined below); hub and playa are
single-palette (hub's palette IS the site language, playa's palette
IS its identity), so they have one bare rule each and no palette
attribute. the bare :root[data-theme="terminal"] / [data-theme="bbs"]
rules hold each theme's default palette, so a missing palette still
looks like its theme; the [data-palette="..."] rules override them.

Terminal palettes: mbadolato/iTerm2-Color-Schemes, one .itermcolors
file each (palettes in tools/schemes.json). Mapping (same as
hardchats): --bg is the palette background, --text its foreground,
--green/--amber/--pink/--cyan/--red are ansi 2/3/5/6/1, --line is
ansi 8 (bright black), --muted is the foreground dimmed toward the
background (never under 3.5:1), --pane/--pane2 step 7%/13% toward
the foreground. --on-green/--on-cyan/--on-pink (text on the
green/cyan/pink buttons) are whichever of near-black / near-white
contrasts more with that button color, so they stay readable on
light and dark grounds.

Player extras (not in hardchats): --row (track-row separators, 5%
toward fg), --line-strong (dashed/emphasis borders, 20% toward fg),
--dim (disabled/dim elements, 35% toward fg), --tint (hover/selected
tint — pane2 on terminal palettes), --tint2 (playing/active tint —
bg 12% toward green, so the playing row keeps its green glow on
every palette). hub + playa + bbs-navy are hand-set below.

The base :root (defaults: hub theme, see build.py) lives in the CSS
template; this file only holds the per-theme overrides. regenerate,
don't hand-edit.
"""
import json, os

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)

def hx(h): return tuple(int(h[i:i+2], 16) for i in (1, 3, 5))
def tohex(rgb): return "#%02x%02x%02x" % tuple(max(0, min(255, round(c))) for c in rgb)
def mix(a, b, t):  # a -> b by t
    ra, ga, ba, rb, gb, bb = *hx(a), *hx(b)
    return tohex((ra + (rb - ra) * t, ga + (gb - ga) * t, ba + (bb - ba) * t))
def lum(h):
    def f(c):
        c /= 255
        return c / 12.92 if c <= 0.04045 else ((c + 0.055) / 1.055) ** 2.4
    r, g, b = hx(h)
    return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b)
def contrast(a, b):
    la, lb = sorted((lum(a), lum(b)), reverse=True)
    return (la + 0.05) / (lb + 0.05)

def on_color(button):
    # text on a button of this color: near-black or near-white, whichever contrasts more
    return "#04140a" if contrast("#04140a", button) >= contrast("#f8f8f2", button) else "#f8f8f2"

schemes = json.load(open(os.path.join(HERE, "schemes.json")))

def scheme_vars(s):
    bg, fg, ansi = s["bg"], s["fg"], s["ansi"]
    muted = None
    t = 0.30
    while t >= 0:
        cand = mix(fg, bg, t)
        if contrast(cand, bg) >= 3.5:
            muted = cand
            break
        t -= 0.05
    if muted is None:
        muted = fg
    green, cyan, pink = ansi[2], ansi[6], ansi[5]
    return {
        "--bg": bg,
        "--pane": mix(bg, fg, 0.07),
        "--pane2": mix(bg, fg, 0.13),
        "--row": mix(bg, fg, 0.05),
        "--line": ansi[8],
        "--line-strong": mix(bg, fg, 0.20),
        "--dim": mix(bg, fg, 0.35),
        "--text": fg,
        "--muted": muted,
        "--green": green,
        "--amber": ansi[3],
        "--pink": pink,
        "--cyan": cyan,
        "--red": ansi[1],
        "--tint": "var(--pane2)",
        "--tint2": mix(bg, green, 0.12),
        "--on-green": on_color(green),
        "--on-cyan": on_color(cyan),
        "--on-pink": on_color(pink),
    }

# hand-designed themes (not terminal schemes). playa is the player's
# current look, kept exactly as an option the way hardchats kept
# phosphor; hub is the site's visual language and the default. derived
# values (row/line-strong/dim/tint2) use the same mixes as the terminal
# schemes, from each theme's own bg/fg/green — except where noted.
def hand_vars(bg, fg, green, line, text, muted, amber, pink, cyan, red,
              tint, tint2, on_green, on_cyan, on_pink, pane, pane2):
    return {"--bg": bg, "--pane": pane, "--pane2": pane2,
            "--row": mix(bg, fg, 0.05), "--line": line,
            "--line-strong": mix(bg, fg, 0.20), "--dim": mix(bg, fg, 0.35),
            "--text": text, "--muted": muted, "--green": green,
            "--amber": amber, "--pink": pink, "--cyan": cyan, "--red": red,
            "--tint": tint, "--tint2": tint2, "--on-green": on_green,
            "--on-cyan": on_cyan, "--on-pink": on_pink}

EXTRA = {
 "playa": {
   "comment": "la.playa's current look, kept exactly: true black, pale mint text, phosphor green + teal cyan + hot pink. the default before themes existed.",
   # playa keeps every current value verbatim, so the mixes are
   # overridden back to the exact current hexes below.
   "vars": {"--bg": "#050505", "--pane": "#0a0a0a", "--pane2": "#111111", "--row": "#111111", "--line": "#222222", "--line-strong": "#333333", "--dim": "#555555", "--text": "#d8ffe9", "--muted": "#9aa79f", "--green": "#00ff66", "--amber": "#ffb000", "--pink": "#ff00c8", "--cyan": "#00e5d0", "--red": "#ff5d8f", "--tint": "#131a13", "--tint2": "#0d2b18", "--on-green": "#050505", "--on-cyan": "#050505", "--on-pink": "#050505"},
 },
 "hub": {
   "comment": "the hub's own palette, read from projects-hub/assets/site.css: warm off-white ink, gold amber, hot magenta, teal cyan on true black. the global default.",
   "vars": hand_vars("#050505", "#eceade", "#00ff66", "#26261f", "#eceade", "#a3a294", "#e8a020", "#ff00c8", "#00e5d0", "#ff2a00", "#131a13", "#0d2b18", "#04140a", "#04140a", "#04140a", "#0b0b0a", "#0e0e0c"),
 },
 "bbs": {
   "comment": "old-school BBS: deep navy, ANSI brights (white/cyan/magenta/yellow), warm-white text. a palette interpretation, not a replica of any one board.",
   # line-strong is hand-set: the 20% mix comes out darker than --line
   # on navy, and a dashed/emphasis border must read stronger, not weaker.
   "vars": dict(hand_vars("#00002b", "#e8e8d0", "#00ff66", "#2a2a8a", "#e8e8d0", "#8a8ab8", "#ffd700", "#ff00ff", "#00ffff", "#ff5555", "#0a0a55", "#001f32", "#04140a", "#04140a", "#04140a", "#000040", "#0a0a55"), **{"--line-strong": "#3a3a9a"}),
 },
}

VAR_ORDER = ["--bg", "--pane", "--pane2", "--row", "--line", "--line-strong",
             "--dim", "--text", "--muted", "--green", "--amber", "--pink",
             "--cyan", "--red", "--tint", "--tint2", "--on-green",
             "--on-cyan", "--on-pink"]

# bbs palettes (beyond navy, the hand-set default above): each is a
# {bg, fg, ansi[16]} run through scheme_vars, so muted/tint/on-*
# get the same contrast guarantees as the terminal palettes.
# amber/green/white are the classic phosphor terminals (P3 amber,
# P1 green, P4 white); c64 is the commodore 64 blue of the 8-bit
# bbs era (pepto palette). navy is NOT here — it stays the hand-set
# values in EXTRA, emitted as its own explicit rule below.
BBS_PALETTES = {
 "amber": {
   "name": "Amber phosphor",
   "bg": "#120b00", "fg": "#ffb000",
   "ansi": ["#120b00", "#ff5c00", "#ffc21a", "#ffb000", "#b57e00",
            "#ff8c00", "#ffe08a", "#ffbf40", "#6b4a00", "#ff7a2a",
            "#ffd24d", "#ffcf5c", "#cc8a00", "#ffa54d", "#ffedb0",
            "#ffe9b0"],
 },
 "green": {
   "name": "Green phosphor",
   "bg": "#001203", "fg": "#33ff66",
   "ansi": ["#001203", "#ff6b4a", "#33ff66", "#b6ff5c", "#1f9d3f",
            "#7dffb0", "#a8ffce", "#d8ffe0", "#145c22", "#ff8a70",
            "#66ff88", "#d0ff8a", "#2abb4d", "#a5ffc9", "#c8ffe0",
            "#eafff0"],
 },
 "white": {
   "name": "White phosphor",
   "bg": "#0a0a0a", "fg": "#f2f2e8",
   "ansi": ["#0a0a0a", "#ff9a8a", "#e8e8d0", "#fff2b0", "#a8a89c",
            "#ffffff", "#d8d8d8", "#f2f2e8", "#4a4a4a", "#ffb0a0",
            "#ffffff", "#fff8c8", "#c8c8bc", "#ffffff", "#ececec",
            "#ffffff"],
 },
 "c64": {
   "name": "Commodore 64",
   # fg is brightened from the authentic c64 light blue (#867ade,
   # 2.87:1 on the c64 blue — unreadable) to #a89eff (4.41:1).
   # the blue stays the authentic pepto #40318d.
   "bg": "#40318d", "fg": "#a89eff",
   "ansi": ["#000000", "#883932", "#55a049", "#bfce72", "#40318d",
            "#8b3f96", "#67b6bd", "#b3b3b3", "#505050", "#b86962",
            "#94e089", "#d8e09a", "#a89eff", "#b06bb0", "#8fd0d8",
            "#ffffff"],
 },
}

lines = []
lines.append("/* la.playa themes — generated by tools/generate_themes.py")
lines.append("   model: theme = reskin (visual language, see")
lines.append("   assets/themes-language.css); palette = color scheme inside")
lines.append("   a theme. terminal keeps 34 palettes, bbs has 5 (navy /")
lines.append("   amber / green / white / c64); hub and playa are")
lines.append("   single-palette, one bare rule each. the bare")
lines.append("   :root[data-theme=\"terminal\"] / [data-theme=\"bbs\"] rules")
lines.append("   hold each theme's default palette, so a missing palette")
lines.append("   still looks like its theme.")
lines.append("   terminal palettes: mbadolato/iTerm2-Color-Schemes, one")
lines.append("   .itermcolors file each (palettes in tools/schemes.json).")
lines.append("   mapping: --bg is the palette background, --text its")
lines.append("   foreground, --green/--amber/--pink/--cyan/--red are ansi")
lines.append("   2/3/5/6/1, --line is ansi 8 (bright black), --muted is the")
lines.append("   foreground dimmed toward the background (never under")
lines.append("   3.5:1), --pane/--pane2 step 7%/13% toward the foreground.")
lines.append("   --row/--line-strong/--dim step 5%/20%/35% toward the")
lines.append("   foreground. --tint is the hover/selected tint (pane2 on")
lines.append("   terminal palettes), --tint2 the playing/active tint (bg")
lines.append("   12% toward green). --on-green/--on-cyan/--on-pink (text")
lines.append("   on the green/cyan/pink buttons) are computed per palette")
lines.append("   so they stay readable on light and dark grounds.")
lines.append("   playa + hub + bbs-navy are hand-set (see comments). the")
lines.append("   base :root in style.css holds the hub defaults; the hub")
lines.append("   rule here restates them, so every theme is listed in one")
lines.append("   place. regenerate, don't hand-edit. */")
lines.append("")
for name, spec in EXTRA.items():
    lines.append(f"/* {name}: {spec['comment']} */")
    lines.append(f':root[data-theme="{name}"] {{')
    for k in VAR_ORDER:
        lines.append(f"  {k}: {spec['vars'][k]};")
    lines.append("}")
    lines.append("")
# bbs navy as an explicit palette rule too, so every stored palette
# has a matching rule (same values as the bare bbs rule above).
lines.append("/* bbs / navy (default — the hand-set values, restated) */")
lines.append(':root[data-theme="bbs"][data-palette="navy"] {')
for k in VAR_ORDER:
    lines.append(f"  {k}: {EXTRA['bbs']['vars'][k]};")
lines.append("}")
lines.append("")
for slug in sorted(BBS_PALETTES):
    s = BBS_PALETTES[slug]
    v = scheme_vars(s)
    lines.append(f"/* bbs / {s['name']} (bg {s['bg']}, fg {s['fg']}) */")
    lines.append(f':root[data-theme="bbs"][data-palette="{slug}"] {{')
    for k in VAR_ORDER:
        lines.append(f"  {k}: {v[k]};")
    lines.append("}")
    lines.append("")
    print(f"bbs/{slug:24s} text/bg {contrast(v['--text'], v['--bg']):5.2f}  muted/bg {contrast(v['--muted'], v['--bg']):5.2f}  on-green/green {contrast(v['--on-green'], v['--green']):5.2f}  on-cyan/cyan {contrast(v['--on-cyan'], v['--cyan']):5.2f}  on-pink/pink {contrast(v['--on-pink'], v['--pink']):5.2f}")
# terminal default (solarized-dark) as a bare rule, then the palettes.
_solarized = scheme_vars(schemes["solarized-dark"])
lines.append("/* terminal (default palette: solarized dark) */")
lines.append(':root[data-theme="terminal"] {')
for k in VAR_ORDER:
    lines.append(f"  {k}: {_solarized[k]};")
lines.append("}")
lines.append("")
for slug in sorted(schemes):
    s = schemes[slug]
    v = scheme_vars(s)
    lines.append(f"/* terminal / {s['name']} (itermcolors: bg {s['bg']}, fg {s['fg']}) */")
    lines.append(f':root[data-theme="terminal"][data-palette="{slug}"] {{')
    for k in VAR_ORDER:
        lines.append(f"  {k}: {v[k]};")
    lines.append("}")
    lines.append("")
    print(f"{slug:24s} text/bg {contrast(v['--text'], v['--bg']):5.2f}  muted/bg {contrast(v['--muted'], v['--bg']):5.2f}  on-green/green {contrast(v['--on-green'], v['--green']):5.2f}  on-cyan/cyan {contrast(v['--on-cyan'], v['--cyan']):5.2f}  on-pink/pink {contrast(v['--on-pink'], v['--pink']):5.2f}")

out = os.path.join(ROOT, "assets", "themes.css")
open(out, "w").write("\n".join(lines))
print("\nwrote %s: %d rules" % (out, sum(1 for l in lines if l.startswith(":root"))))
