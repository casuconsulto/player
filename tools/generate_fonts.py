#!/usr/bin/env python3
"""la.playa fonts — generate assets/fonts.css from tools/fonts-manifest.json.

Subset-first (dec 16 2026 fonts everywhere, batch 3): each full
face is preceded by its canonical latin+symbols subset
(ozmos343/themes fonts/, faces + extraFaces; vendored beside the
full faces in assets/fonts/) declared "<family> Subset" with a
unicode-range, first in the stack; out-of-range glyphs fall
through to the full face, then a metric-matched local fallback.
One @font-face per woff2 (regular 400, bold 700 where the font has
one), plus one :root[data-font="<slug>"] rule per font swapping
--mono (and --sans, which stays the system stack — the player is a
mono app). The Symbols Nerd Font Mono sits behind every other font
in the stack, so nerd icon glyphs render no matter which font is
picked. Family names come from the font name tables (recorded in
the manifest by the fetch script) — never guessed. regenerate,
don't hand-edit.
"""
import json, os

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)

# display order: the default theme's preferred font first, then the
# rest. symbols is NOT selectable (fallback-only, never in the
# picker) but keeps its @font-face below — the stacks reference it,
# so the face must exist for nerd glyphs to render.
FONTS = ["gohu", "hack", "3270", "bigblueterm", "daddytimemono",
         "departuremono", "fantasquesansm", "heavydata", "hurmit",
         "iosevkatermslab", "lekton", "monofur", "monoid", "mononoki",
         "mplus", "opendyslexic", "profont", "proggyclean",
         "shuretechmono", "terminess", "system"]

SYSTEM_STACK = 'ui-monospace, SFMono-Regular, Menlo, Consolas, "Liberation Mono", monospace'
SANS_STACK = 'system-ui, -apple-system, "Segoe UI", Roboto, sans-serif'
SYMBOLS = "Symbols Nerd Font Mono"
UR = 'U+0000-036F,U+1E00-1EFF,U+2000-20BF,U+2100-214F,U+2190-23FF,U+2460-27BF,U+2B00-2BFF,U+3000-303F,U+FE00-FE0F,U+FE20-FE2F,U+FF00-FFEF'
LOCALS = ('local("SF Mono"),local("Menlo"),local("Consolas"),'
          'local("Liberation Mono"),local("DejaVu Sans Mono")')
# canonical subsets + fallback metrics (themes fonts/manifest.json)
SUBSETS = {'gohu': {'fallback': {'family': 'GohuFont Fallback', 'sizeAdjust': 95.2, 'ascentOverride': 82.6, 'descentOverride': 22.5}, 'subsets': {}}, 'bigblueterm': {'fallback': {'family': 'BigBlueTerm437 Nerd Font Mono Fallback', 'sizeAdjust': 111.1, 'ascentOverride': 75.0, 'descentOverride': 15.0}, 'subsets': {'bigblueterm-regular.woff2': 'bigblueterm-regular-subset.woff2'}}, 'shuretechmono': {'fallback': {'family': 'ShureTechMono Nerd Font Mono Fallback', 'sizeAdjust': 90.0, 'ascentOverride': 98.3, 'descentOverride': 26.9}, 'subsets': {'shuretechmono-regular.woff2': 'shuretechmono-regular-subset.woff2'}}, 'proggyclean': {'fallback': {'family': 'ProggyClean Nerd Font Mono Fallback', 'sizeAdjust': 72.9, 'ascentOverride': 85.7, 'descentOverride': 25.7}, 'subsets': {'proggyclean-regular.woff2': 'proggyclean-regular-subset.woff2'}}, '3270': {'fallback': {'family': '3270 Nerd Font Mono Fallback', 'sizeAdjust': 90.0, 'ascentOverride': 94.6, 'descentOverride': 26.5}, 'subsets': {'3270-regular.woff2': '3270-regular-subset.woff2'}}, 'lekton': {'fallback': {'family': 'Lekton Nerd Font Mono Fallback', 'sizeAdjust': 83.3, 'ascentOverride': 90.0, 'descentOverride': 30.0}, 'subsets': {'lekton-regular.woff2': 'lekton-regular-subset.woff2', 'lekton-bold.woff2': 'lekton-bold-subset.woff2'}}, 'daddytimemono': {'fallback': {'family': 'DaddyTimeMono Nerd Font Mono Fallback', 'sizeAdjust': 98.0, 'ascentOverride': 102.4, 'descentOverride': 28.3}, 'subsets': {'daddytimemono-regular.woff2': 'daddytimemono-regular-subset.woff2'}}, 'hack': {'fallback': {'family': 'Hack Nerd Font Mono Fallback', 'sizeAdjust': 100.3, 'ascentOverride': 92.5, 'descentOverride': 23.5}, 'subsets': {'hack-regular.woff2': 'hack-regular-subset.woff2', 'hack-bold.woff2': 'hack-bold-subset.woff2'}}, 'fantasquesansm': {'fallback': {'family': 'FantasqueSansM Nerd Font Mono Fallback', 'sizeAdjust': 86.3, 'ascentOverride': 96.2, 'descentOverride': 25.4}, 'subsets': {'fantasquesansm-regular.woff2': 'fantasquesansm-regular-subset.woff2', 'fantasquesansm-bold.woff2': 'fantasquesansm-bold-subset.woff2'}}, 'mononoki': {'fallback': {'family': 'Mononoki Nerd Font Mono Fallback', 'sizeAdjust': 93.6, 'ascentOverride': 93.9, 'descentOverride': 26.1}, 'subsets': {'mononoki-regular.woff2': 'mononoki-regular-subset.woff2', 'mononoki-bold.woff2': 'mononoki-bold-subset.woff2'}}, 'heavydata': {'fallback': {'family': 'HeavyData Nerd Font Fallback', 'sizeAdjust': 89.6, 'ascentOverride': 102.8, 'descentOverride': 25.5}, 'subsets': {'heavydata-regular.woff2': 'heavydata-regular-subset.woff2'}}, 'departuremono': {'fallback': {'family': 'DepartureMono Nerd Font Mono Fallback', 'sizeAdjust': 106.1, 'ascentOverride': 94.3, 'descentOverride': 25.7}, 'subsets': {'departuremono-regular.woff2': 'departuremono-regular-subset.woff2'}}, 'monoid': {'fallback': {'family': 'Monoid Nerd Font Mono Fallback', 'sizeAdjust': 111.1, 'ascentOverride': 97.5, 'descentOverride': 22.5}, 'subsets': {'monoid-regular.woff2': 'monoid-regular-subset.woff2', 'monoid-bold.woff2': 'monoid-bold-subset.woff2'}}, 'profont': {'fallback': {'family': 'ProFontWindows Nerd Font Mono Fallback', 'sizeAdjust': 83.3, 'ascentOverride': 90.0, 'descentOverride': 30.0}, 'subsets': {'profont-regular.woff2': 'profont-regular-subset.woff2'}}, 'hurmit': {'fallback': {'family': 'Hurmit Nerd Font Mono Fallback', 'sizeAdjust': 103.0, 'ascentOverride': 97.1, 'descentOverride': 40.2}, 'subsets': {'hurmit-regular.woff2': 'hurmit-regular-subset.woff2', 'hurmit-bold.woff2': 'hurmit-bold-subset.woff2'}}, 'monofur': {'fallback': {'family': 'Monofur Nerd Font Mono Fallback', 'sizeAdjust': 83.3, 'ascentOverride': 97.6, 'descentOverride': 22.6}, 'subsets': {'monofur-regular.woff2': 'monofur-regular-subset.woff2', 'monofur-bold.woff2': 'monofur-bold-subset.woff2'}}, 'mplus': {'fallback': {'family': 'M+CodeLat60 Nerd Font Mono Fallback', 'sizeAdjust': 100.0, 'ascentOverride': 100.0, 'descentOverride': 23.5}, 'subsets': {'mplus-regular.woff2': 'mplus-regular-subset.woff2', 'mplus-bold.woff2': 'mplus-bold-subset.woff2'}}, 'iosevkatermslab': {'fallback': {'family': 'IosevkaTermSlab Nerd Font Mono Fallback', 'sizeAdjust': 83.3, 'ascentOverride': 115.8, 'descentOverride': 34.2}, 'subsets': {'iosevkatermslab-regular.woff2': 'iosevkatermslab-regular-subset.woff2', 'iosevkatermslab-bold.woff2': 'iosevkatermslab-bold-subset.woff2'}}, 'opendyslexic': {'fallback': {'family': 'OpenDyslexicM Nerd Font Mono Fallback', 'sizeAdjust': 122.0, 'ascentOverride': 102.5, 'descentOverride': 41.0}, 'subsets': {'opendyslexic-regular.woff2': 'opendyslexic-regular-subset.woff2', 'opendyslexic-bold.woff2': 'opendyslexic-bold-subset.woff2'}}, 'terminess': {'fallback': {'family': 'Terminess Nerd Font Mono Fallback', 'sizeAdjust': 83.3, 'ascentOverride': 105.4, 'descentOverride': 25.4}, 'subsets': {'terminess-regular.woff2': 'terminess-regular-subset.woff2', 'terminess-bold.woff2': 'terminess-bold-subset.woff2'}}}

manifest = json.load(open(os.path.join(HERE, "fonts-manifest.json")))

lines = []
lines.append("/* la.playa fonts — generated by tools/generate_fonts.py")
lines.append("   from tools/fonts-manifest.json (family names read from the")
lines.append("   font name tables). all woff2, self-hosted in assets/fonts/,")
lines.append("   no external loads. the symbols font sits behind every other")
lines.append("   font in the stack, so nerd glyphs render in any of them.")
lines.append("   regenerate, don't hand-edit. */")
lines.append("")

for slug in FONTS + ["symbols"]:
    if slug == "system":
        continue
    entry = manifest.get(slug)
    if not entry:
        print("WARNING: %s not in manifest, skipping" % slug)
        continue
    fam = entry["family"]
    for kind in ("regular", "bold"):
        info = entry["files"].get(kind)
        if not info:
            continue
        weight = 400 if kind == "regular" else 700
        sub = SUBSETS.get(slug, {}).get("subsets", {}).get(info["woff2"])
        if sub:
            lines.append(
                f'@font-face{{font-family:"{fam} Subset";font-style:normal;'
                f'font-weight:{weight};font-display:swap;'
                f'src:url("/assets/fonts/{sub}") format("woff2");'
                f'unicode-range:{UR}}}')
        lines.append("@font-face {")
        lines.append(f"  font-family: '{fam}';")
        lines.append(f"  src: url(/assets/fonts/{info['woff2']}) format('woff2');")
        lines.append(f"  font-weight: {weight};")
        lines.append("  font-style: normal;")
        lines.append("  font-display: swap;")
        lines.append("}")
    fb = SUBSETS.get(slug, {}).get("fallback")
    if fb:
        lines.append(
            f'@font-face{{font-family:"{fb["family"]}";src:{LOCALS};'
            f'size-adjust:{fb["sizeAdjust"]}%;'
            f'ascent-override:{fb["ascentOverride"]}%;'
            f'descent-override:{fb["descentOverride"]}%;'
            f'line-gap-override:0%}}')
    lines.append("")

for slug in FONTS:
    if slug == "system":
        lines.append("/* system mono: no webfont — the system stack, with symbols behind it for nerd glyphs. */")
        lines.append(':root[data-font="system"] {')
        lines.append(f"  --mono: '{SYMBOLS}', {SYSTEM_STACK};")
        lines.append(f"  --sans: {SANS_STACK};")
        lines.append("}")
        lines.append("")
        continue
    entry = manifest.get(slug)
    if not entry:
        continue
    fam = entry["family"]
    head = f"'{fam} Subset', " if SUBSETS.get(slug, {}).get("subsets") else ""
    stack = f"{head}'{fam}', '{SYMBOLS}', '{fam} Fallback', {SYSTEM_STACK}"
    lines.append(f':root[data-font="{slug}"] {{')
    lines.append(f"  --mono: {stack};")
    lines.append(f"  --sans: {SANS_STACK};")
    lines.append("}")
    lines.append("")

out = os.path.join(ROOT, "assets", "fonts.css")
open(out, "w").write("\n".join(lines))
nfaces = sum(1 for l in lines if l.startswith("@font-face"))
nrules = sum(1 for l in lines if l.startswith(":root"))
print("wrote %s: %d @font-face, %d data-font rules" % (out, nfaces, nrules))
