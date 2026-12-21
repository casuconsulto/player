#!/usr/bin/env python3
"""Generate the player's own artwork: og-image (1200x630), apple-touch-icon
(180x180), icon-192 and icon-512. black ground, neon green/pink glitch bars,
lowercase 'la.playa_' wordmark. no external fonts — PIL default bitmap font,
drawn large via pixel scaling."""
import os
from PIL import Image, ImageDraw

HOME = os.path.expanduser("~")
SRC = os.path.join(HOME, "workspace/vercel-apps/player")
BG = (5, 5, 5)
GREEN = (0, 255, 102)
CYAN = (0, 229, 208)
PINK = (255, 0, 200)
DIM = (154, 167, 159)


def scanlines(d, w, h, step=4, alpha=14):
    for y in range(0, h, step):
        d.line([(0, y), (w, y)], fill=(0, 255, 102, alpha) if False else (20, 20, 20))


def glitch_bars(d, w, h):
    import random
    random.seed(343)
    for _ in range(26):
        y = random.randrange(0, h - 4)
        x = random.randrange(0, max(1, w - 120))
        ln = random.randrange(40, 260)
        col = random.choice([GREEN, CYAN, PINK])
        d.rectangle([x, y, x + ln, y + 2], fill=col)


def draw_word(d, x, y, scale, text="la.playa_"):
    # 5x7-ish bitmap letters drawn as blocks, so no font file is needed.
    glyphs = {
        'p': ["11110", "10001", "10001", "11110", "10000", "10000", "10000"],
        'l': ["10000", "10000", "10000", "10000", "10000", "10000", "11111"],
        'a': ["01110", "10001", "10001", "11111", "10001", "10001", "10001"],
        'y': ["10001", "10001", "10001", "01110", "00100", "00100", "00100"],
        'e': ["11111", "10000", "10000", "11110", "10000", "10000", "11111"],
        'r': ["11110", "10001", "10001", "11110", "10100", "10010", "10001"],
        '.': ["00000", "00000", "00000", "00000", "00000", "00000", "01100"],
        '_': ["00000", "00000", "00000", "00000", "00000", "00000", "11111"],
    }
    cx = x
    for ch in text:
        g = glyphs[ch]
        for row_i, row in enumerate(g):
            for col_i, bit in enumerate(row):
                if bit == '1':
                    d.rectangle([cx + col_i * scale, y + row_i * scale,
                                 cx + col_i * scale + scale - 1, y + row_i * scale + scale - 1],
                                fill=GREEN)
        cx += 6 * scale
    return cx


def make(path, w, h, scale, text="la.playa_"):
    img = Image.new("RGB", (w, h), BG)
    d = ImageDraw.Draw(img)
    glitch_bars(d, w, h)
    scanlines(d, w, h)
    tw = len(text) * 6 * scale
    th = 7 * scale
    x = (w - tw) // 2
    y = (h - th) // 2
    # pink/cyan ghost offsets, then the green wordmark on top
    for dx, dy, col in [(-4, 2, PINK), (4, -2, CYAN)]:
        pass  # ghosts drawn as shifted bars instead — keep the word clean
    draw_word(d, x, y, scale, text)
    # pink underscore bar under the wordmark
    d.rectangle([x, y + th + scale, x + tw, y + th + scale + max(2, scale // 4)], fill=PINK)
    img.save(path)
    print("wrote", path, img.size)


os.makedirs(os.path.join(SRC, "assets"), exist_ok=True)
make(os.path.join(SRC, "assets/og-image.png"), 1200, 630, 14)
make(os.path.join(SRC, "apple-touch-icon.png"), 180, 180, 3)
make(os.path.join(SRC, "assets/icon-192.png"), 192, 192, 3)
make(os.path.join(SRC, "assets/icon-512.png"), 512, 512, 8)
