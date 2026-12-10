#!/usr/bin/env python3
"""Build the player static site: oz's web media player.

Seed (nothing else):
- 626 SoundCloud downloads (~/workspace/vercel-apps/music/data.json)
- 606 published Suno tracks (suno-explorer data.json + uploaded file lists)

Output: one combined data.json + index + one static page per track + recaps shell.
Run from anywhere; writes into ~/workspace/vercel-apps/player/.

Instance-specific hosts are env vars, defaulting to the live values:
- PLAYER_AUDIO_HOST (default https://audio.casuconsulto.click) — baked
  into the suno audio_url values build.py constructs. note: the 626
  soundcloud audio_url values pass through verbatim from the music
  source data (vercel-apps/music/data.json) and do NOT follow this var
  — a fork needs its own music source data, or the soundcloud tracks
  keep pointing at oz's audio host.
- PLAYER_SITE_URL (default https://tunes.casuconsulto.click) — og urls
  and every track/artist page url
"""
import html
import json
import os
import re
import shutil
import sqlite3
import sys
import unicodedata
import urllib.parse
import urllib.request
from collections import OrderedDict

HOME = os.path.expanduser("~")
SRC = os.path.join(HOME, "workspace/vercel-apps/player")
MUSIC_DATA = os.path.join(HOME, "workspace/vercel-apps/music/data.json")
SUNO_DATA = os.path.join(HOME, "workspace/vercel-apps/suno-explorer/assets/data.json")
V45_LIST = os.path.join(HOME, "workspace/.suno-upload/v45.txt")
PUB_LIST = os.path.join(HOME, "workspace/.suno-upload/published.txt")
AUDIO_HOST = os.environ.get("PLAYER_AUDIO_HOST", "https://audio.casuconsulto.click")
SITE = os.environ.get("PLAYER_SITE_URL", "https://tunes.casuconsulto.click")  # custom subdomain, oz's call Dec 7 2026
ADD_SERVICE_URL = os.environ.get("ADD_SERVICE_URL", "https://add.casuconsulto.click")
ADDED_CACHE = os.path.join(SRC, "added.json")

# the /add interface lives in the tunes-add repo (ui/): the client
# (add.js) + the page fragment (add.html). build.py syncs both at build
# time and fails loudly if that checkout is missing — a stale player
# copy of the interface must never ship. override for local work:
# TUNES_ADD_UI_DIR.
TUNES_ADD_UI_DIR = os.environ.get(
    "TUNES_ADD_UI_DIR",
    os.path.join(HOME, "workspace/media-downloader/tunes-add-repo/ui"),
)
SUNO_DB = os.path.join(HOME, "workspace/suno/ozmos.db")

UUID_RE = re.compile(r"\[([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\]\.mp3$")


def esc(s):
    return html.escape(str(s), quote=True)


def dur(ms):
    s = int(round(ms / 1000.0))
    return f"{s // 60}:{s % 60:02d}"


def plural(n):
    return f"{n} track{'s' if n != 1 else ''}"


def load_suno_files():
    """clip id -> (group, basename) from the uploaded file lists."""
    out = {}
    for path, group in [(V45_LIST, "v45-originals"), (PUB_LIST, "published")]:
        with open(path) as f:
            for line in f:
                line = line.strip()
                if not line:
                    continue
                base = os.path.basename(line)
                m = UUID_RE.search(base)
                assert m, f"no clip id in {base}"
                out[m.group(1)] = (group, base)
    return out


def load_suno_lyrics():
    """clip id -> lyrics text for seed suno tracks, from ozmos.db.

    the lyrics column holds the plain-text lyrics suno was given (or
    "[Instrumental]" for instrumental tracks). empty / missing stays
    out of the map, so those tracks get lyrics=None. 541 of the 606
    public tracks have lyrics; the other 65 stay lyric-less.
    """
    out = {}
    con = sqlite3.connect(f"file:{SUNO_DB}?mode=ro", uri=True)
    for clip, lyrics in con.execute("SELECT id, lyrics FROM suno_songs"):
        if lyrics and lyrics.strip():
            out[clip] = lyrics
    con.close()
    return out


def load_added():
    """completed /add downloads, from the tunes-add service.

    the service is the source of truth (GET {ADD_SERVICE_URL}/api/
    library.json). fetched at build time and cached locally as added.json
    so a build never silently drops the added tracks: if the fetch fails
    and a cache exists, warn and use the cache; if the fetch fails and
    there is no cache, fail loudly instead of building without them.
    entries: id (yt:<vid>, sc:<tid> or suno:<clip-id>), title, artist,
    album, duration (seconds), audio_url, cover_url (or null), added_at,
    origin_url, source, lyrics (plain text or ""), synced_lyrics (LRC
    text or ""). duration defensively accepts milliseconds too (>10000).
    """
    data = None
    try:
        req = urllib.request.Request(ADD_SERVICE_URL.rstrip("/") + "/api/library.json")
        with urllib.request.urlopen(req, timeout=15) as r:
            data = json.load(r)
        assert isinstance(data, list), "library.json is not a list"
        with open(ADDED_CACHE, "w") as f:
            json.dump(data, f, indent=1)
            f.write("\n")
    except Exception as e:
        if os.path.exists(ADDED_CACHE):
            print(f"warn: could not fetch added list from {ADD_SERVICE_URL} ({e}); using cache", file=sys.stderr)
            data = json.load(open(ADDED_CACHE))
        else:
            raise SystemExit(f"cannot fetch added list from {ADD_SERVICE_URL} and no cache at {ADDED_CACHE}: {e}")
    out = []
    seen = set()
    for e in data:
        for k in ("id", "title", "artist", "duration", "audio_url", "source"):
            assert k in e, f"added entry missing {k}: {e}"
        assert e["source"] in ("youtube", "soundcloud", "suno"), f"bad added source: {e['source']}"
        if e["id"] in seen:
            print(f"warn: duplicate added id {e['id']}, keeping first", file=sys.stderr)
            continue
        seen.add(e["id"])
        out.append(e)
    return out


def sync_add_ui():
    """Sync the /add interface from the tunes-add ui/ checkout.

    Copies ui/add.js to assets/add.js and returns the ui/add.html
    fragment (between the ADD-INTERFACE markers, stripped so the
    assembled page matches the old inline build byte for byte). Fails
    loudly — exit, no files written — if the checkout, either file, or
    any placeholder is missing, so the build never ships a stale or
    half-synced /add. Also asserts the synced client still carries the
    Dec 9 fixes (collectionKind noun, refreshResultsHeader) and the
    standalone row rule (canPlayInline) — a wrong add.js (e.g. an old
    copy) must not slip through the sync.
    """
    for name in ("add.js", "add.html"):
        p = os.path.join(TUNES_ADD_UI_DIR, name)
        if not os.path.exists(p):
            raise SystemExit(
                f"tunes-add ui/ missing: {p} not found "
                f"(checkout at {TUNES_ADD_UI_DIR} — see ui/README.md)")
    with open(os.path.join(TUNES_ADD_UI_DIR, "add.js")) as f:
        js = f.read()
    for marker in ("collectionKind", "refreshResultsHeader", "canPlayInline"):
        assert marker in js, f"synced add.js is missing {marker} — stale ui/ checkout?"
    os.makedirs(os.path.join(SRC, "assets"), exist_ok=True)
    with open(os.path.join(SRC, "assets/add.js"), "w") as f:
        f.write(js)
    with open(os.path.join(TUNES_ADD_UI_DIR, "add.html")) as f:
        template = f.read()
    begin = "<!-- ADD-INTERFACE-BEGIN -->"
    end = "<!-- ADD-INTERFACE-END -->"
    if begin not in template or end not in template:
        raise SystemExit(f"{TUNES_ADD_UI_DIR}/add.html is missing the ADD-INTERFACE markers")
    fragment = template.split(begin, 1)[1].split(end, 1)[0]
    for placeholder in ("{{SERVICE_URL}}", "{{RECENT_COUNT}}", "<!-- ADD-RECENT-ROWS -->"):
        if placeholder not in fragment:
            raise SystemExit(f"{TUNES_ADD_UI_DIR}/add.html is missing placeholder {placeholder}")
    return fragment.strip()


# the interface sync runs before anything is read or written: a missing
# ui/ checkout stops the build here, with the player tree untouched.
ADD_TEMPLATE = sync_add_ui()
print(f"add ui: synced from {TUNES_ADD_UI_DIR}")


# ---- combined index ----------------------------------------------------
music = json.load(open(MUSIC_DATA))
assert len(music) == 626, len(music)

suno_raw = json.load(open(SUNO_DATA))["songs"]
suno_pub = [s for s in suno_raw if s.get("visibility") == "public"]
assert len(suno_pub) == 606, len(suno_pub)

suno_files = load_suno_files()
assert len(suno_files) == 606, len(suno_files)

added = load_added()
print(f"added: {len(added)} tracks from {ADD_SERVICE_URL} "
      f"({sum(1 for e in added if e['source'] == 'youtube')} youtube, "
      f"{sum(1 for e in added if e['source'] == 'soundcloud')} soundcloud)")

tracks = []
for t in music:
    tracks.append({
        "id": f"sc:{t['sc_id']}",
        "slug": f"sc-{t['sc_id']}",
        "title": t["title"],
        "artist": t["account"],
        "album": None,
        "cover_url": None,
        "duration_ms": int(t["duration_ms"]),
        "audio_url": t["audio_url"],
        "source": "soundcloud",
        "suno_group": None,
        "permalink_url": t["permalink_url"],
        "lyrics": None,
        "synced_lyrics": None,
    })

suno_lyrics = load_suno_lyrics()
print(f"suno lyrics: {len([c for c in suno_lyrics if c in {s['id'] for s in suno_pub}])} of {len(suno_pub)} public tracks have lyrics in ozmos.db")

v45_n = 0
for s in suno_pub:
    clip = s["id"]
    assert clip in suno_files, f"public suno track with no uploaded mp3: {clip}"
    group, base = suno_files[clip]
    if group == "v45-originals":
        v45_n += 1
    tracks.append({
        "id": f"suno:{clip}",
        "slug": f"suno-{clip}",
        "title": s["title"],
        "artist": "ozmos",
        "album": None,
        "cover_url": None,
        "duration_ms": int(round(float(s["duration"]) * 1000)),
        "audio_url": f"{AUDIO_HOST}/suno/{group}/{urllib.parse.quote(base)}",
        "source": "suno",
        "suno_group": group,
        "permalink_url": f"https://suno.com/song/{clip}",
        "created_at": s.get("created_at"),
        "model": s.get("model"),
        "lyrics": suno_lyrics.get(clip),
        "synced_lyrics": None,
    })
assert v45_n == 71, v45_n

# added tracks (from /add): youtube gets its own section, suno gets its
# own "suno — added" section; soundcloud downloads join the soundcloud
# section under their uploader. ids are yt:<video_id> / sc:<track_id> /
# suno:<clip-id> — a download of a track already in the seed is refused
# by the service's dedup, but assert here too so a stale cache can never
# silently double a track. lyrics / synced_lyrics pass through from the
# service entry (plain text / LRC, or "" when absent).
_seed_ids = {t["id"] for t in tracks}
for e in added:
    assert e["id"] not in _seed_ids, f"added track already in the library: {e['id']}"
    dur_s = float(e["duration"])
    if dur_s > 10000:  # milliseconds, not seconds
        dur_s = dur_s / 1000.0
    slug_prefix = {"youtube": "yt-", "soundcloud": "sc-", "suno": "suno-"}[e["source"]]
    tracks.append({
        "id": e["id"],
        "slug": slug_prefix + e["id"].split(":", 1)[1],
        "title": e["title"],
        "artist": e["artist"],
        "album": (e.get("album") or "").strip() or None,
        "cover_url": e.get("cover_url") or None,
        "duration_ms": int(round(dur_s * 1000)),
        "audio_url": e["audio_url"],
        "source": e["source"],
        "suno_group": None,
        "permalink_url": e.get("origin_url") or e["audio_url"],
        "created_at": e.get("added_at"),
        "added": True,
        "lyrics": (e.get("lyrics") or "").strip() or None,
        "synced_lyrics": (e.get("synced_lyrics") or "").strip() or None,
    })
assert len(tracks) == 1232 + len(added), len(tracks)

# counts (dynamic now — the added tracks move the totals).
SC_N = len([t for t in tracks if t["source"] == "soundcloud"])
SUNO_N = len([t for t in tracks if t["source"] == "suno"])
YT_N = len([t for t in tracks if t["source"] == "youtube"])
TOTAL_N = len(tracks)

# order: soundcloud by account then title, suno newest first (reverse
# chronological), youtube newest first by added_at.
sc_seed = sorted([t for t in tracks if t["source"] == "soundcloud" and not t.get("added")],
                 key=lambda t: (t["artist"].lower(), t["title"].lower()))
sc = sorted([t for t in tracks if t["source"] == "soundcloud"],
            key=lambda t: (t["artist"].lower(), t["title"].lower()))
su_v45 = sorted(sorted([t for t in tracks if t.get("suno_group") == "v45-originals"],
                       key=lambda t: t["title"].lower()),
                key=lambda t: t.get("created_at") or "", reverse=True)
su_pub = sorted(sorted([t for t in tracks if t.get("suno_group") == "published"],
                       key=lambda t: t["title"].lower()),
                key=lambda t: t.get("created_at") or "", reverse=True)
yt = sorted([t for t in tracks if t["source"] == "youtube"],
            key=lambda t: t.get("created_at") or "", reverse=True)
su_added = sorted([t for t in tracks if t["source"] == "suno" and t.get("added")],
                  key=lambda t: t.get("created_at") or "", reverse=True)
tracks = sc + su_v45 + su_pub + su_added + yt

# next/prev links follow data.json order
for i, t in enumerate(tracks):
    t["prev_slug"] = tracks[i - 1]["slug"] if i > 0 else None
    t["next_slug"] = tracks[i + 1]["slug"] if i < len(tracks) - 1 else None

# ---- suno match: which soundcloud tracks are already on suno ----------
# source of truth: ~/workspace/suno/ozmos.db (table suno_songs), read at
# build time — no live suno calls at runtime. conservative join: the
# normalized titles must be equal (lowercase, alphanumeric only, unicode
# aware) AND the durations within 3 seconds. closest duration wins; a tie
# for closest, or several clips at the same gap, matches nothing rather
# than guessing wrong. matched tracks get a suno_clip_id field, which the
# share-to-remix action uses.
MATCH_TOL_S = 3.0


def norm_title(s):
    return "".join(c for c in (s or "").lower() if c.isalnum())


def suno_match(sc_tracks):
    con = sqlite3.connect(f"file:{SUNO_DB}?mode=ro", uri=True)
    by_title = {}
    for clip, title, dur in con.execute("SELECT id, title, duration FROM suno_songs"):
        n = norm_title(title)
        if n and dur is not None:
            by_title.setdefault(n, []).append((clip, float(dur)))
    db_n = con.execute("SELECT COUNT(*) FROM suno_songs").fetchone()[0]
    up_n = con.execute("SELECT COUNT(*) FROM suno_songs WHERE type='upload' AND origin='upload'").fetchone()[0]
    db_max = con.execute("SELECT MAX(created_at) FROM suno_songs").fetchone()[0]
    con.close()
    matched, ambiguous = {}, 0
    for t in sc_tracks:
        n = norm_title(t["title"])
        if not n:
            continue
        cands = by_title.get(n)
        if not cands:
            continue
        sc_dur = t["duration_ms"] / 1000.0
        close = sorted(
            ((clip, abs(d - sc_dur)) for clip, d in cands if abs(d - sc_dur) <= MATCH_TOL_S),
            key=lambda x: x[1],
        )
        if not close:
            continue
        if len(close) > 1 and close[0][1] == close[1][1]:
            ambiguous += 1
            continue
        matched[t["id"]] = close[0][0]
    return matched, ambiguous, db_n, up_n, db_max


# the match runs on the seeded soundcloud tracks only — /add downloads
# are not suno clips and are skipped (the count stays 64/626).
_sc_match, _sc_amb, _db_n, _db_up, _db_max = suno_match(sc_seed)
for t in tracks:
    if t["id"] in _sc_match:
        t["suno_clip_id"] = _sc_match[t["id"]]
print(f"suno match: {len(_sc_match)}/{len(sc_seed)} soundcloud tracks matched a suno clip "
      f"({len(_sc_match)} all upload/upload; { _sc_amb} ambiguous skipped) "
      f"— db {SUNO_DB} has {_db_n} songs ({_db_up} uploads), newest {_db_max}")

with open(os.path.join(SRC, "data.json"), "w") as f:
    json.dump(tracks, f, indent=1)
    f.write("\n")

ids = sorted(t["id"] for t in tracks)
os.makedirs(os.path.join(SRC, "api/player"), exist_ok=True)
with open(os.path.join(SRC, "api/player/_ids.js"), "w") as f:
    f.write(f"// known track ids (generated from the combined index: {SC_N} soundcloud + {SUNO_N} suno + {YT_N} youtube).\n")
    f.write("module.exports = new Set(" + json.dumps(ids) + ");\n")

# _meta.js — id -> { title, artist, source } for the play/stats api.
meta = {t["id"]: {"title": t["title"], "artist": t["artist"], "source": t["source"]} for t in tracks}
with open(os.path.join(SRC, "api/player/_meta.js"), "w") as f:
    f.write("// track metadata for the play api (generated from the combined index).\n")
    f.write("module.exports = " + json.dumps(meta) + ";\n")

# ---- css ---------------------------------------------------------------
CSS = """*{box-sizing:border-box}
/* bottom padding must clear the fixed now-playing bar, which runs to
   three rows tall on narrow screens (~168px: buttons, wrapped queue
   button, seek), or the last rows of a list sit under the bar and
   cannot be tapped — the /artists/ bug. */
body{background:#050505;color:#d8ffe9;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,"Liberation Mono",monospace;margin:0 auto;padding:0 16px calc(188px + env(safe-area-inset-bottom));line-height:1.5;max-width:780px}
body::after{content:"";position:fixed;inset:0;pointer-events:none;z-index:50;background:repeating-linear-gradient(0deg,rgba(0,255,102,.014) 0 1px,transparent 1px 4px)}
a{color:#00e5d0;text-decoration:none}
a:hover{color:#00ff66;text-decoration:underline}
h1{color:#00ff66;font-size:clamp(28px,6vw,56px);margin:24px 0 4px;letter-spacing:.04em}
h1.glitch{animation:flick 9s infinite}
@keyframes flick{0%,93%,96%,100%{opacity:1}94%,95%{opacity:.55}}
h2{color:#ff00c8;font-size:20px;margin:32px 0 8px;border-bottom:1px solid #222;padding-bottom:4px}
h2 .count{color:#00e5d0;font-size:14px}
details.group summary.ghead{color:#ff00c8;font-size:20px;margin:32px 0 8px;border-bottom:1px solid #222;padding-bottom:4px;cursor:pointer;list-style:none}
details.group summary.ghead::-webkit-details-marker{display:none}
details.group summary.ghead::before{content:"▸  ";color:#00e5d0}
details.group[open] summary.ghead::before{content:"▾  ";color:#00e5d0}
details.group summary.ghead .count{color:#00e5d0;font-size:14px}
.sub{color:#9aa79f}.accent{color:#ff00c8}
.cyan{color:#00e5d0}
.green{color:#00ff66}
#filter{width:100%;max-width:560px;background:#0a0a0a;color:#d8ffe9;border:1px solid #00e5d0;padding:10px 12px;font:inherit;margin-top:16px}
#filter:focus{outline:2px solid #00ff66}
ul.tracks{list-style:none;margin:0;padding:0}
ul.tracks li{padding:5px 0;border-bottom:1px solid #111}
ul.tracks li .dur{color:#9aa79f}
ul.tracks li .src{color:#ff00c8;font-size:12px}
ul.tracks li a.t{color:#d8ffe9}
ul.tracks li a.t:hover{color:#00ff66}
.back{margin-top:20px;display:inline-block}
#player{display:none}
.jp{max-width:640px;margin:16px 0}
.jp-row{display:flex;gap:12px;align-items:center}
.jp-play{background:#00ff66;color:#050505;border:0;padding:0 20px;font:inherit;font-weight:700;cursor:pointer;min-height:56px;min-width:96px;font-size:18px}
.jp-play:hover{background:#00e5d0}
.jp-time{color:#9aa79f;white-space:nowrap}
.jp-seek{width:100%;max-width:640px;accent-color:#00ff66;height:36px;margin:8px 0 0;cursor:pointer}
.meta{color:#9aa79f}
.meta b{color:#d8ffe9}
.tag{display:inline-block;border:1px solid #ff00c8;color:#ff00c8;padding:1px 8px;font-size:12px;margin-right:8px}
.tag.cyan{border-color:#00e5d0;color:#00e5d0}
#nowbar{position:fixed;left:0;right:0;bottom:0;background:#0a0a0a;border-top:1px solid #00e5d0;border-radius:14px 14px 0 0;box-shadow:0 -8px 28px rgba(0,0,0,.65);padding:10px 16px calc(10px + env(safe-area-inset-bottom));display:flex;gap:16px;align-items:center;z-index:60}
#nowbar .np-title{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:#d8ffe9}
#nowbar button{background:#00ff66;color:#050505;border:0;padding:6px 14px;font:inherit;font-weight:700;cursor:pointer;min-height:48px;border-radius:8px}
#nowbar button:hover{background:#00e5d0}
#nowbar a{color:#00e5d0}
select,input[type=number]{background:#0a0a0a;color:#d8ffe9;border:1px solid #00e5d0;padding:8px 10px;font:inherit}
table.stats{border-collapse:collapse;margin:16px 0;max-width:640px;width:100%}
table.stats td,table.stats th{border-bottom:1px solid #222;padding:6px 8px;text-align:left}
table.stats td.n,table.stats th.n{text-align:right;color:#00e5d0}
.empty{border:1px dashed #333;padding:24px;margin:24px 0;color:#9aa79f;max-width:640px}
[hidden]{display:none!important}
#nowbar{flex-wrap:wrap;row-gap:8px}
#nowbar .jp-seek{flex:1 1 100%;max-width:none;margin:0}
#nowbar .jp-time{color:#9aa79f;white-space:nowrap}
#nowbar .np-title a{color:#d8ffe9}
ul.tracks li.playing a.t{color:#00ff66}
ul.tracks li.playing a.t::before{content:"▶ ";color:#00ff66}
.add-btn{background:none;border:1px solid #222;color:#00e5d0;font:inherit;cursor:pointer;padding:0 10px;margin-left:8px;min-height:36px;border-radius:8px}
.add-btn:hover{border-color:#00ff66;color:#00ff66}
#playlists{margin:24px 0}
#playlists ul{list-style:none;margin:0;padding:0}
#playlists li{padding:6px 0;border-bottom:1px solid #111;display:flex;gap:10px;align-items:center;flex-wrap:wrap}
#playlists .pl-name{flex:1;min-width:0}
#playlists button{background:#0a0a0a;color:#00e5d0;border:1px solid #00e5d0;font:inherit;cursor:pointer;padding:6px 12px;min-height:36px}
#playlists button:hover{border-color:#00ff66;color:#00ff66}
#playlists button.danger{color:#ff00c8;border-color:#ff00c8}
#pl-create{display:flex;gap:8px;margin:8px 0;flex-wrap:wrap}
#pl-create input{flex:1;min-width:180px;background:#0a0a0a;color:#d8ffe9;border:1px solid #00e5d0;padding:10px 12px;font:inherit}
/* top bar: hamburger (side drawer) left, la.playa wordmark, 3-dot
   menu right. an app bar, not a page header: sticky to the top, solid
   background, safe-area top padding, thumb-sized buttons. the
   hamburger is a real side drawer sliding in from the left, driven by
   a checkbox (#nav-toggle) so it opens/closes with no javascript —
   the label is the button, the backdrop label closes it, the links
   inside navigate. the 3-dot menu stays a <details> dropdown (that
   pattern is right for it): its items that need js (filter, select
   all) simply do nothing without it, and settings is a plain link. */
.topbar{position:sticky;top:0;z-index:65;display:flex;align-items:center;gap:12px;background:#050505;border-bottom:1px solid #1c1c1c;padding:calc(10px + env(safe-area-inset-top)) 16px 10px;margin:0 -16px}
.wordmark{color:#00ff66;font-size:28px;letter-spacing:.04em;flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;animation:flick 9s infinite}
.wordmark:hover{color:#00ff66;text-decoration:none}
.wordmark a{color:#00ff66;text-decoration:none}
h1.wordmark{margin:0;font-size:28px}
.menu{position:relative;flex:none}
.menu summary{list-style:none;cursor:pointer;color:#00e5d0;font-size:22px;line-height:1;min-width:48px;min-height:48px;display:flex;align-items:center;justify-content:center;border:1px solid #00e5d0;border-radius:10px;background:#0a0a0a;padding:0 10px;transition:border-color .15s,color .15s,background .15s;-webkit-tap-highlight-color:transparent}
.menu summary::-webkit-details-marker{display:none}
.menu summary:hover{border-color:#00ff66;color:#00ff66}
.menu summary:active{background:#131a13}
.nav-toggle{position:absolute;opacity:0;pointer-events:none}
.menu-btn{flex:none;cursor:pointer;color:#00e5d0;font-size:22px;line-height:1;min-width:48px;min-height:48px;display:flex;align-items:center;justify-content:center;border:1px solid #00e5d0;border-radius:10px;background:#0a0a0a;padding:0 10px;transition:border-color .15s,color .15s,background .15s;-webkit-tap-highlight-color:transparent}
.menu-btn:hover{border-color:#00ff66;color:#00ff66}
.menu-btn:active{background:#131a13}
.drawer{position:fixed;top:0;left:0;bottom:0;width:min(320px,86vw);background:#0a0a0a;border-right:1px solid #00ff66;box-shadow:12px 0 32px rgba(0,0,0,.7);z-index:70;padding:8px;transform:translateX(-105%);transition:transform .25s ease;overflow-y:auto}
#nav-toggle:checked ~ .drawer{transform:translateX(0)}
.drawer-backdrop{position:fixed;inset:0;background:rgba(0,0,0,.6);z-index:69;opacity:0;pointer-events:none;transition:opacity .25s ease}
#nav-toggle:checked ~ .drawer-backdrop{opacity:1;pointer-events:auto}
.drawer-close{display:flex;align-items:center;justify-content:flex-end;min-height:48px;color:#00e5d0;cursor:pointer;padding:10px 12px;font-size:22px}
.drawer-close:hover{color:#00ff66}
.drawer a{display:flex;align-items:center;width:100%;min-height:48px;background:none;border:0;border-radius:8px;color:#d8ffe9;font:inherit;font-size:16px;cursor:pointer;padding:10px 12px;text-align:left;text-decoration:none;transition:background .15s,color .15s}
.drawer a:hover{background:#131a13;color:#00ff66;text-decoration:none}
.drawer a:active{background:#0d2b18}
.menu.dots .drawer{position:absolute;top:calc(100% + 8px);left:auto;right:0;bottom:auto;width:auto;transform:none;background:#0a0a0a;border:1px solid #00ff66;border-radius:12px;box-shadow:0 12px 32px rgba(0,0,0,.7);z-index:70;min-width:280px;max-width:86vw;padding:8px}
.menu.dots[open ] .drawer{animation:menu-in .18s ease}
@keyframes menu-in{from{opacity:0;transform:translateY(-6px)}to{opacity:1;transform:translateY(0)}}
.menu.dots .drawer a,.menu.dots .drawer button{display:flex;align-items:center;width:100%;min-height:48px;background:none;border:0;border-radius:8px;color:#d8ffe9;font:inherit;font-size:16px;cursor:pointer;padding:10px 12px;text-align:left;text-decoration:none;transition:background .15s,color .15s}
.menu.dots .drawer a:hover,.menu.dots .drawer button:hover{background:#131a13;color:#00ff66;text-decoration:none}
.menu.dots .drawer a:active,.menu.dots .drawer button:active{background:#0d2b18}
.drawer-head{display:block;color:#00ff66;font-size:13px;letter-spacing:.08em;padding:8px 12px 4px}
#filter-wrap{margin-top:16px}
#filter-wrap[hidden]{display:none}
#filter{min-height:48px}
/* playlists: the track expander inside each playlist row */
#playlists li .pl-tracks{flex:1 1 100%}
.pl-tracks summary{cursor:pointer;color:#00e5d0;padding:6px 0;min-height:36px}
.pl-tracks summary:hover{color:#00ff66}
/* tap feedback: rows press like app list rows, not web links */
ul.tracks li:active,ul.queue li:active{background:#0d2b18}
button{transition:background .15s,color .15s,border-color .15s}
a{transition:color .15s}
#pl-chooser{position:fixed;left:50%;top:50%;transform:translate(-50%,-50%);background:#0a0a0a;border:1px solid #00ff66;padding:16px;z-index:70;max-width:90vw;width:360px}
#pl-chooser h3{margin:0 0 12px;color:#00ff66;font-size:16px}
#pl-chooser ul{list-style:none;margin:0 0 12px;padding:0}
#pl-chooser li{padding:6px 0;border-bottom:1px solid #111}
#pl-chooser li button{background:none;border:0;color:#00e5d0;font:inherit;cursor:pointer;padding:4px 0;text-align:left}
#pl-chooser li button:hover{color:#00ff66}
#pl-chooser .row{display:flex;gap:8px}
#pl-chooser input{flex:1;min-width:0;background:#050505;color:#d8ffe9;border:1px solid #00e5d0;padding:8px 10px;font:inherit}
#pl-chooser .close{margin-top:12px;background:#0a0a0a;color:#9aa79f;border:1px solid #333;font:inherit;cursor:pointer;padding:6px 12px}
/* table rows: the whole row is the tap target, not just the words */
ul.tracks li{display:flex;align-items:center;gap:8px;padding:12px 4px;border-bottom:1px solid #111;-webkit-touch-callout:none;-webkit-user-select:none;user-select:none}
ul.tracks li a.t{flex:1;min-width:0;display:grid;grid-template-columns:minmax(0,1fr) auto auto auto;gap:10px;align-items:baseline;color:#d8ffe9}
ul.tracks li a.t.has-artist{grid-template-columns:minmax(0,1fr) auto auto auto auto}
ul.tracks li .t-artist{color:#9aa79f;font-size:12px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:120px}
ul.tracks li a.t:hover{color:#00ff66}
ul.tracks li .t-title{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
ul.tracks li .dur{color:#9aa79f;white-space:nowrap}
ul.tracks li .src{color:#ff00c8;font-size:12px;white-space:nowrap}
ul.tracks li .on-suno{color:#00e5d0;font-size:12px;border:1px solid #00e5d0;padding:0 6px;white-space:nowrap}
ul.tracks li.playing{background:#0d2b18}
ul.tracks li.selected{background:#131a13;outline:1px solid #00ff66}
ul.tracks li.pg-hidden{display:none}
.pg-sentinel{color:#9aa79f;font-size:12px}
/* settings */
#settings{margin:24px 0;border:1px dashed #333;padding:12px 16px}
#settings h2{margin:0 0 8px;border:0}
#settings .set-row{margin:10px 0;display:flex;gap:16px;align-items:center;flex-wrap:wrap}
#settings label{cursor:pointer}
#settings input[type=radio],#settings input[type=checkbox]{accent-color:#00ff66;width:18px;height:18px}
#settings button{background:#0a0a0a;color:#00e5d0;border:1px solid #00e5d0;font:inherit;cursor:pointer;padding:6px 12px;min-height:36px}
#settings button:hover{border-color:#00ff66;color:#00ff66}
/* full-screen player overlay — jetaudio-like: back nav on top, song
   info + art in the middle (scrolls), controls anchored to the bottom
   and always visible. the queue is NOT listed here: it lives in the
   slide-up sheet, opened from the queue button in the bottom bar. */
#fs{position:fixed;inset:0;background:#050505;z-index:80;display:flex;flex-direction:column}
#fs .fs-top{padding:calc(16px + env(safe-area-inset-top)) 16px 0;max-width:640px;width:100%;margin:0 auto}
#fs .fs-mid{flex:1;overflow-y:auto;padding:0 16px;max-width:640px;width:100%;margin:0 auto}
#fs .fs-bottom{flex:none;border-top:1px solid #00e5d0;background:#0a0a0a;padding:12px 16px calc(12px + env(safe-area-inset-bottom));max-width:640px;width:100%;margin:0 auto}
#fs-close{background:#0a0a0a;color:#00e5d0;border:1px solid #00e5d0;font:inherit;cursor:pointer;padding:8px 16px;min-height:44px}
.fs-art{border:1px solid #00ff66;margin:20px 0;padding:32px 16px;text-align:center;overflow:hidden}
.fs-art img{display:block;max-width:100%;max-height:38vh;margin:0 auto}
.fs-art span{display:block;font-size:clamp(28px,7vw,44px);color:#00ff66;letter-spacing:.02em;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;animation:flick 9s infinite}
#fs h2{border:0;margin:8px 0 4px;font-size:clamp(20px,5vw,28px)}
.fs-controls{display:flex;gap:10px;align-items:center;margin:12px 0;flex-wrap:wrap}
.fs-controls button{background:#00ff66;color:#050505;border:0;font:inherit;font-weight:700;cursor:pointer;min-height:64px;padding:0 16px;font-size:17px}
.fs-controls button:hover{background:#00e5d0}
.fs-controls button.small{background:#0a0a0a;color:#00e5d0;border:1px solid #00e5d0;min-height:48px;font-size:14px}
.fs-controls button.small.on{color:#050505;background:#00e5d0}
.fs-seek{height:44px}
#fs-share,#fs-queue-btn{background:#0a0a0a;color:#00e5d0;border:1px solid #00e5d0;font:inherit;cursor:pointer;padding:10px 16px;min-height:48px}
#fs-share:hover,#fs-queue-btn:hover{border-color:#00ff66;color:#00ff66}
#fs .fs-bottom .jp-time{margin:0 0 4px}
/* queue sheet: a bottom sheet, hidden unless engaged. slides up from
   the bottom, sits above the full-screen player so it can open from
   there too. the list scrolls inside; the handle chevron dismisses it,
   as does the backdrop. */
#qs-backdrop{position:fixed;inset:0;background:rgba(0,0,0,.6);z-index:84}
#qsheet{position:fixed;left:0;right:0;bottom:0;max-height:78dvh;background:#0a0a0a;border-top:1px solid #00ff66;z-index:85;display:flex;flex-direction:column;transform:translateY(102%);transition:transform .25s ease;padding-bottom:env(safe-area-inset-bottom)}
#qsheet.open{transform:translateY(0)}
#qsheet .qs-handle{text-align:center;padding:4px 0 0}
#qs-close{background:none;border:0;color:#00e5d0;font:inherit;font-size:22px;cursor:pointer;padding:4px 24px;min-height:36px}
#qsheet .qs-head{max-width:640px;width:100%;margin:0 auto;padding:0 16px}
#qsheet .qs-head h2{border:0;margin:0 0 4px;font-size:clamp(20px,5vw,28px)}
#qs-open-player{background:#0a0a0a;color:#00e5d0;border:1px solid #00e5d0;font:inherit;cursor:pointer;padding:8px 14px;min-height:44px}
#qs-open-player:hover{border-color:#00ff66;color:#00ff66}
#qs-list{flex:1;overflow-y:auto;max-width:640px;width:100%;margin:0 auto;padding:0 16px 16px}
#nowbar button#nb-queue{background:#0a0a0a;color:#00e5d0;border:1px solid #00e5d0}
/* queue rows: the same table as the track lists */
ul.queue{list-style:none;margin:0;padding:0}
ul.queue li{display:flex;align-items:center;gap:8px;padding:12px 4px;border-bottom:1px solid #111;-webkit-touch-callout:none;-webkit-user-select:none;user-select:none}
ul.queue li a.t{flex:1;min-width:0;display:grid;grid-template-columns:minmax(0,1fr) auto auto;gap:10px;align-items:baseline;color:#d8ffe9}
ul.queue li a.t:hover{color:#00ff66}
ul.queue li .t-title{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
ul.queue li .q-artist{color:#9aa79f;font-size:12px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:140px}
ul.queue li .dur{color:#9aa79f;white-space:nowrap}
ul.queue li.playing{background:#0d2b18}
ul.queue li.playing a.t{color:#00ff66}
ul.queue li.played a.t{color:#9aa79f}
/* albums */
.album-list{list-style:none;margin:0;padding:0}
.album-list li{padding:8px 0;border-bottom:1px solid #111;display:flex;gap:10px;align-items:baseline;flex-wrap:wrap}
.album-list li .count{color:#00e5d0;font-size:14px}
.album-list li .artist{color:#9aa79f;font-size:14px}
.album-cover{max-width:320px;border:1px solid #00ff66;margin:16px 0;display:block}
/* add page: search + download queue + disk */
#add-disk{border:1px dashed #333;padding:12px 16px;margin:16px 0;max-width:640px}
#add-disk .bar{height:10px;background:#111;margin:8px 0}
#add-disk .bar i{display:block;height:100%;background:#00ff66}
#add-search{display:flex;gap:8px;flex-wrap:wrap;margin:16px 0;max-width:640px}
#add-search input{flex:1;min-width:200px;background:#0a0a0a;color:#d8ffe9;border:1px solid #00e5d0;padding:10px 12px;font:inherit}
#add-search button{background:#00ff66;color:#050505;border:0;font:inherit;font-weight:700;cursor:pointer;padding:10px 16px;min-height:44px}
#add-results{max-width:640px}
#add-results .r-sec h3{color:#00e5d0;font-size:16px;margin:24px 0 4px}
#add-results .r-list{list-style:none;margin:0;padding:0}
#add-results .r-list li{display:flex;gap:12px;align-items:center;padding:10px 0;border-bottom:1px solid #111;cursor:default}
#add-results .r-list li.sel{background:#0a2418}
#add-results img{width:96px;height:54px;object-fit:cover;flex:none;border:1px solid #222}
#add-results .r-meta{flex:1;min-width:0}
#add-results .r-title{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
#add-results .r-sub{color:#9aa79f;font-size:12px}
#add-results .r-list button{background:#0a0a0a;color:#00e5d0;border:1px solid #00e5d0;font:inherit;cursor:pointer;padding:8px 14px;min-height:44px;flex:none}
#add-results .r-list button:disabled{color:#555;border-color:#333;cursor:default}
#add-results .r-more{background:#0a0a0a;color:#00e5d0;border:1px solid #00e5d0;font:inherit;cursor:pointer;padding:10px 16px;min-height:44px;margin:12px 0}
#add-results .r-more:disabled{color:#555;border-color:#333;cursor:default}
#add-results .r-empty{color:#9aa79f;font-size:14px;padding:8px 0}
#add-selbar{display:flex;gap:10px;align-items:center;flex-wrap:wrap;margin:12px 0;max-width:640px;padding:10px 12px;border:1px solid #ff00c8;background:#0a0a0a}
#add-selbar button{background:#0a0a0a;color:#00e5d0;border:1px solid #00e5d0;font:inherit;cursor:pointer;padding:8px 14px;min-height:44px}
#add-select-toggle{background:#0a0a0a;color:#00e5d0;border:1px solid #00e5d0;font:inherit;cursor:pointer;padding:8px 14px;min-height:44px;margin:12px 0}
#add-queue-list{list-style:none;margin:0;padding:0;max-width:640px}
#add-queue-list li{padding:8px 0;border-bottom:1px solid #111;display:flex;gap:10px;align-items:center;flex-wrap:wrap}
#add-queue-list .st{font-size:12px;padding:1px 8px;border:1px solid #00e5d0;color:#00e5d0;white-space:nowrap}
#add-queue-list .st.failed{border-color:#ff00c8;color:#ff00c8}
#add-queue-list .st.done{border-color:#00ff66;color:#00ff66}
#add-queue-list .st.downloading{border-color:#ffb000;color:#ffb000}
#add-queue-list .st.tagging{border-color:#00e5d0;color:#00e5d0}
#add-pass{border:1px dashed #ff00c8;padding:16px;margin:16px 0;max-width:640px}
#add-pass input{background:#0a0a0a;color:#d8ffe9;border:1px solid #ff00c8;padding:10px 12px;font:inherit;margin-right:8px}
#add-pass button{background:#ff00c8;color:#050505;border:0;font:inherit;font-weight:700;cursor:pointer;padding:10px 16px;min-height:44px}
/* context menu + toast + multi-select bar */
#ctx{position:fixed;z-index:90;background:#0a0a0a;border:1px solid #00ff66;padding:8px;min-width:240px;max-width:90vw}
#ctx h3{margin:0 0 8px;color:#00ff66;font-size:14px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
#ctx button{display:block;width:100%;background:none;border:0;color:#d8ffe9;font:inherit;cursor:pointer;padding:10px 8px;text-align:left}
#ctx button:hover{background:#131a13;color:#00ff66}
#ctx button:disabled{color:#555;cursor:default}
#toast{position:fixed;left:50%;bottom:88px;transform:translateX(-50%);background:#0a0a0a;border:1px solid #00e5d0;color:#d8ffe9;padding:10px 16px;z-index:95;max-width:90vw}
#selbar{position:fixed;left:0;right:0;bottom:0;background:#0a0a0a;border-top:1px solid #ff00c8;padding:10px 16px calc(10px + env(safe-area-inset-bottom));display:flex;gap:10px;align-items:center;z-index:65;flex-wrap:wrap}
#selbar button{background:#0a0a0a;color:#00e5d0;border:1px solid #00e5d0;font:inherit;cursor:pointer;padding:8px 14px;min-height:44px}
#selbar button:hover{border-color:#00ff66;color:#00ff66}
#selbar .sel-count{flex:1;color:#d8ffe9}
body.selecting #nowbar{bottom:64px}
/* while selecting, the 64px selection bar sits under the now-playing
   bar, so the padding has to clear both. */
body.selecting{padding-bottom:calc(252px + env(safe-area-inset-bottom))}
body.selecting #toast{bottom:152px}
.artist-list{list-style:none;margin:0;padding:0}
.artist-list li{padding:8px 0;border-bottom:1px solid #111;display:flex;gap:10px;align-items:baseline}
.artist-list li .count{color:#00e5d0;font-size:14px}
/* artist rows on the index: the whole row is the link to the artist page */
ul.artist-rows{list-style:none;margin:0;padding:0}
ul.artist-rows li{padding:0;border-bottom:1px solid #111}
ul.artist-rows li a{display:flex;gap:10px;align-items:baseline;padding:8px 4px;color:#d8ffe9}
ul.artist-rows li a:hover{color:#00ff66;text-decoration:none}
ul.artist-rows li a .count{color:#00e5d0;font-size:14px}
/* lyrics: track pages + the full-screen player panel. plain text,
   pre-wrapped, readable — never a placeholder when there are none. */
.lyrics{margin:24px 0;max-width:640px}
.lyrics h2{margin:0 0 8px}
.lyrics pre{white-space:pre-wrap;word-wrap:break-word;margin:0;color:#d8ffe9;font:inherit;font-size:14px;line-height:1.6}
#fs-lyrics{margin:16px 0 24px;border-top:1px solid #222;padding-top:12px}
#fs-lyrics h2{border:0;margin:0 0 8px;font-size:16px}
#fs-lyrics pre{white-space:pre-wrap;word-wrap:break-word;margin:0;color:#d8ffe9;font:inherit;font-size:14px;line-height:1.6;max-height:40vh;overflow-y:auto}
"""
os.makedirs(os.path.join(SRC, "assets"), exist_ok=True)
with open(os.path.join(SRC, "assets/style.css"), "w") as f:
    f.write(CSS)

# ---- shared head -------------------------------------------------------
def head(title, desc, url, og_img):
    return f"""<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
<title>{esc(title)}</title>
<meta name="description" content="{esc(desc)}" />
<meta property="og:type" content="website" />
<meta property="og:url" content="{esc(url)}" />
<meta property="og:site_name" content="la.playa" />
<meta property="og:title" content="{esc(title)}" />
<meta property="og:description" content="{esc(desc)}" />
<meta property="og:image" content="{esc(og_img)}" />
<meta property="og:image:width" content="1200" />
<meta property="og:image:height" content="630" />
<meta property="og:image:alt" content="{esc(title)}" />
<meta name="twitter:card" content="summary_large_image" />
<meta name="twitter:title" content="{esc(title)}" />
<meta name="twitter:description" content="{esc(desc)}" />
<meta name="twitter:image" content="{esc(og_img)}" />
<meta name="theme-color" content="#050505" />
<meta name="apple-mobile-web-app-capable" content="yes" />
<meta name="apple-mobile-web-app-status-bar-style" content="black-translucent" />
<meta name="apple-mobile-web-app-title" content="la.playa" />
<link rel="apple-touch-icon" href="/apple-touch-icon.png" />
<link rel="manifest" href="/manifest.json" />
<link rel="stylesheet" href="/assets/style.css" />
<link rel="icon" href="/apple-touch-icon.png" />
</head>
"""

OG = SITE + "/assets/og-image.png"

# ---- index -------------------------------------------------------------
def track_li(t, search_extra, show_artist=False):
    # data-* attributes feed the index player (assets/index-player.js):
    # the track registry is built from the list, no extra fetch needed.
    # data-suno-clip marks a track that is on suno — every suno track, and
    # soundcloud tracks matched to a suno clip at build time.
    # show_artist puts the artist name in the row (the flat list on
    # /files/ has no group header to carry it). data-album / data-cover
    # feed the albums view and the full-screen player art.
    src = t["source"]
    clip = t.get("suno_clip_id") or (t["id"][5:] if t["source"] == "suno" else "")
    suno_attr = f' data-suno-clip="{esc(clip)}"' if clip else ""
    album_attr = f' data-album="{esc(t.get("album") or "")}"' if t.get("album") else ""
    cover_attr = f' data-cover="{esc(t["cover_url"])}"' if t.get("cover_url") else ""
    on_suno = '<span class="on-suno" title="also on suno">on suno</span>' if t.get("suno_clip_id") else ""
    artist = f'<span class="t-artist">{esc(t["artist"])}</span>' if show_artist else ""
    cls = "t has-artist" if show_artist else "t"
    return (
        f'<li data-title="{esc(t["title"].lower())} {esc(search_extra.lower())}">'
        f'<a class="{cls}" href="/track/{t["slug"]}/" data-id="{esc(t["id"])}" '
        f'data-url="{esc(t["audio_url"])}" data-dur="{t["duration_ms"]}" data-artist="{esc(t["artist"])}" '
        f'data-source="{src}"{suno_attr}{album_attr}{cover_attr}>'
        f'<span class="t-title">{esc(t["title"])}</span>{artist}'
        f'<span class="src">{src}</span>{on_suno}'
        f'<span class="dur">[{dur(t["duration_ms"])}]</span></a></li>'
    )


def slugify(s):
    # NFKD-fold first: a stylised artist name like 𝐀𝐈𝐝𝐚𝐭𝐚 (mathematical
    # bold) folds to plain ascii "aidata" instead of collapsing to the
    # "artist" fallback — which would collide the moment a second
    # all-non-ascii artist arrives and trip the uniqueness assert.
    folded = unicodedata.normalize("NFKD", s)
    ascii_s = "".join(c for c in folded if not unicodedata.combining(c))
    ascii_s = ascii_s.encode("ascii", "ignore").decode("ascii")
    return re.sub(r"[^a-z0-9]+", "-", ascii_s.lower()).strip("-") or "artist"


# artists: one page per artist — soundcloud accounts, soundcloud /
# youtube / suno uploaders from /add, plus ozmos as one artist for the
# seed suno tracks (artist "ozmos"). keyed by artist name across ALL
# tracks: the old filter (source != "suno") dropped added suno tracks
# entirely, so a real artist who only arrives via a suno download got
# no page at all. slugs must be unique.
artist_names = sorted({t["artist"] for t in tracks})
artist_slug = {a: slugify(a) for a in artist_names}
assert len(set(artist_slug.values())) == len(artist_slug), "artist slug collision"

# every artist's tracks, in data.json order — for ozmos that is the
# seed groups in order (v45 originals, then published), since the
# combined list is ordered that way.
artist_tracks = {}
for a in artist_names:
    artist_tracks[a] = [t for t in tracks if t["artist"] == a]

# soundcloud section on the index: seeded accounts + /add uploaders.
sc_artists = sorted({t["artist"] for t in tracks if t["source"] == "soundcloud"})

# albums: keyed by (artist, album). no album tag -> "Unknown Album",
# like any other media player — the track still sits under its artist.
UNKNOWN_ALBUM = "Unknown Album"
albums = {}
for t in tracks:
    alb = (t.get("album") or "").strip() or UNKNOWN_ALBUM
    albums.setdefault((t["artist"], alb), []).append(t)
album_keys = sorted(albums.keys(), key=lambda k: (k[0].lower(), k[1].lower()))
album_slug = {}
for a, alb in album_keys:
    base = slugify(a + " - " + alb)
    slug = base
    n = 2
    while slug in album_slug.values():
        slug = f"{base}-{n}"
        n += 1
    album_slug[(a, alb)] = slug


# ---- shared header -----------------------------------------------------
# hamburger side drawer (all music-browsing nav: library, files,
# artists, albums, queue, recaps, add, playlists) + la.playa wordmark
# + optional 3-dot menu (filter, select all, settings). the drawer is
# a checkbox-driven side panel with plain links, so it works with no
# javascript; the queue item points at /#queue: on pages with the
# player it opens the queue sheet in place (index-player.js intercepts
# it); anywhere else it takes you to the library, which opens the sheet
# from the hash on load. on the index the wordmark is the h1; elsewhere
# it is a plain link and the page has its own h1 below.
def site_header(with_more=False, wordmark_h1=False):
    wm = '<h1 class="wordmark"><a href="/">la.playa</a></h1>' if wordmark_h1 else '<a class="wordmark" href="/">la.playa</a>'
    more = ('<details class="menu dots" id="more-menu"><summary aria-label="more options">&#8942;</summary>'
            '<div class="drawer"><button id="more-filter" type="button">filter</button>'
            '<button id="more-select" type="button">select all</button>'
            '<a href="/settings/">settings</a></div></details>') if with_more else ''
    return (f'<header class="topbar">'
            f'<input type="checkbox" id="nav-toggle" class="nav-toggle" />'
            f'<label for="nav-toggle" class="menu-btn" aria-label="menu">&#9776;</label>'
            f'<nav class="drawer" aria-label="browse"><span class="drawer-head">la.playa</span>'
            f'<label for="nav-toggle" class="drawer-close" aria-label="close menu">&times;</label>'
            f'<a href="/">library</a><a href="/files/">files</a><a href="/artists/">artists</a>'
            f'<a href="/albums/">albums</a><a href="/#queue" id="nav-queue">queue</a>'
            f'<a href="/recaps/">recaps</a><a href="/add/">add</a><a href="/playlists/">playlists</a>'
            f'</nav><label for="nav-toggle" class="drawer-backdrop" aria-hidden="true"></label>'
            f'{wm}{more}</header>')


def filter_input():
    # hidden until the 3-dot menu's filter item reveals it (index-player.js).
    return ('<div id="filter-wrap" hidden><input id="filter" type="search" '
            'placeholder="filter tracks / artists &hellip;" aria-label="filter tracks" /></div>')


# ---- settings markup (lives on /settings/ now, not on the index) ------
def settings_markup():
    return """<section id="settings">
<h2>settings</h2>
<div class="set-row"><span>tap a track:</span>
<label><input type="radio" name="tap-action" value="here" checked /> play here</label>
<label><input type="radio" name="tap-action" value="add" /> add to queue &amp; play</label>
<label><input type="radio" name="tap-action" value="replace" /> replace queue &amp; play</label>
</div>
<div class="set-row"><label><input type="checkbox" id="set-open-player" /> open the full-screen player when a song starts</label></div>
</section>"""


# ---- shared player chrome (every browsing page) ----------------------
# the same ids everywhere, so assets/index-player.js works unmodified on
# any page that carries the chrome. track pages do NOT use this chrome.
# the chrome + the header + the filter input are the persistent app
# shell: they sit OUTSIDE #spa-content, so in-app navigation (fetch +
# swap #spa-content + pushState, in assets/index-player.js) never
# re-creates the <audio> element or the queue — playback survives
# navigation. every browsing page carries the full shell, so a direct
# load or refresh of any of them still gets the whole player. the
# per-page scripts (add / settings / recaps) load here too, once, and
# re-init through their window.__spa* hooks after a content swap.
# the queue is a bottom sheet (#qsheet), hidden by default and revealed
# only when engaged — tap the now-bar / its chevron, the nav queue item,
# or the queue button in the full-screen player. it is never on screen
# uninvited: no inline queue list in the full-screen player, no queue
# section on browsing pages. a separate page would stop playback and
# lose the in-memory queue, so the sheet is an overlay like the player.
def player_chrome():
    return f"""<div id="nowbar" hidden>
<button id="nb-prev" type="button" aria-label="previous">&larr;</button>
<button id="nb-play" type="button">play</button>
<button id="nb-next" type="button" aria-label="next">&rarr;</button>
<span class="np-title" id="nb-title">nothing playing</span>
<span class="jp-time"><span id="nb-elapsed">0:00</span> / <span id="nb-total">0:00</span></span>
<input id="nb-seek" class="jp-seek" type="range" min="0" max="0" step="1" value="0" aria-label="seek" />
<button id="nb-queue" type="button" aria-label="show queue">&uarr;</button>
</div>
<audio id="player" preload="metadata"></audio>
<div id="fs" hidden role="dialog" aria-label="now playing">
<div class="fs-top"><button id="fs-close" type="button">&larr; back</button></div>
<div class="fs-mid">
<div class="fs-art" aria-hidden="true"><img id="fs-art-img" alt="" hidden /><span id="fs-art-title">la.playa</span></div>
<h2 id="fs-title">nothing playing</h2>
<p class="sub" id="fs-artist"></p>
<p><button id="fs-share" type="button">share to tacitus &middot; remix on suno</button></p>
<section id="fs-lyrics" hidden><h2>lyrics</h2><pre id="fs-lyrics-text"></pre></section>
</div>
<div class="fs-bottom">
<p class="jp-time"><span id="fs-elapsed">0:00</span> / <span id="fs-total">0:00</span></p>
<input id="fs-seek" class="jp-seek fs-seek" type="range" min="0" max="0" step="1" value="0" aria-label="seek" />
<div class="fs-controls">
<button id="fs-shuffle" class="small" type="button">shuffle off</button>
<button id="fs-prev" type="button" aria-label="previous">&larr;</button>
<button id="fs-play" type="button">play</button>
<button id="fs-next" type="button" aria-label="next">&rarr;</button>
<button id="fs-repeat" class="small" type="button">repeat off</button>
</div>
<p><button id="fs-queue-btn" type="button">queue &uarr;</button></p>
</div>
</div>
<div id="qs-backdrop" hidden></div>
<div id="qsheet" hidden role="dialog" aria-label="queue">
<div class="qs-handle"><button id="qs-close" type="button" aria-label="close queue">&or;</button></div>
<div class="qs-head"><h2>queue</h2><p class="sub" id="qs-now">nothing playing — tap a track to start.</p><button id="qs-open-player" type="button">open player</button></div>
<ul class="queue" id="qs-list"></ul>
</div>
<div id="ctx" hidden role="menu"></div>
<div id="toast" hidden></div>
<div id="selbar" hidden>
<span class="sel-count" id="sel-count">0 selected</span>
<button id="sel-play" type="button">play</button>
<button id="sel-queue" type="button">add to queue</button>
<button id="sel-playlist" type="button">add to playlist</button>
<button id="sel-cancel" type="button">cancel</button>
</div>
<script defer src="/assets/index-player.js"></script>
<script defer src="/assets/add.js"></script>
<script defer src="/assets/settings.js"></script>
<script defer src="/assets/recaps.js"></script>
"""


# the index lists the soundcloud artists as link rows: tap an artist
# and you go to their page — the rows do not expand, do not list songs
# inline, and have no separate "artist page" link (the row itself is the
# link). the suno groups stay (a collection split, not artists). the flat
# list of all tracks lives on /files/ now.
sections = []
sc_rows = "\n".join(
    f'<li data-title="{esc(a.lower())}"><a href="/artist/{artist_slug[a]}/">{esc(a)} <span class="count">({plural(len(artist_tracks[a]))})</span></a></li>'
    for a in sc_artists
)
sections.append(
    f'<details class="group" data-group="soundcloud" id="soundcloud">\n'
    f'<summary class="ghead">soundcloud <span class="count">({plural(SC_N)})</span></summary>\n'
    f'<div id="sc-artists">\n<ul class="artist-rows">\n{sc_rows}\n</ul>\n</div>\n</details>'
)

for label, group, lst in [("suno — v45 originals", "v45-originals", su_v45),
                          ("suno — published", "published", su_pub)]:
    items = "\n".join(
        track_li(t, t["artist"] + " suno", show_artist=True)
        for t in lst
    )
    sections.append(
        f'<details class="group" data-group="suno-{group}" id="suno-{group}">\n'
        f'<summary class="ghead">{label} <span class="count">({plural(len(lst))})</span></summary>\n'
        f'<ul class="tracks">\n{items}\n</ul>\n</details>'
    )

# suno downloads from /add: their own group, newest first, artist in
# the row (the group is mixed artists, unlike the seed suno groups).
if su_added:
    su_added_items = "\n".join(track_li(t, t["artist"], show_artist=True) for t in su_added)
    sections.append(
        f'<details class="group" data-group="suno-added" id="suno-added">\n'
        f'<summary class="ghead">suno — added <span class="count">({plural(len(su_added))})</span></summary>\n'
        f'<ul class="tracks">\n{su_added_items}\n</ul>\n</details>'
    )

# youtube downloads from /add: their own group, newest first, artist in
# the row (the group is mixed artists, unlike the suno groups).
if yt:
    yt_items = "\n".join(track_li(t, t["artist"], show_artist=True) for t in yt)
    sections.append(
        f'<details class="group" data-group="youtube" id="youtube">\n'
        f'<summary class="ghead">youtube <span class="count">({plural(len(yt))})</span></summary>\n'
        f'<ul class="tracks">\n{yt_items}\n</ul>\n</details>'
    )


index_desc = ("la.playa — oz's music library: soundcloud tracks and published suno tracks, "
              "with year-end recaps.")
index_html = head("la.playa", index_desc, SITE + "/", OG) + f"""<body>
{site_header(with_more=True, wordmark_h1=True)}
{filter_input()}
<div id="spa-content">
<main>
{''.join(sections)}
</main>
</div>
{player_chrome()}
</body>
</html>
"""
with open(os.path.join(SRC, "index.html"), "w") as f:
    f.write(index_html)

# ---- files page --------------------------------------------------------
# the flat list of every track, in data.json order — the view for just
# the files. same chrome as the index (nav, now-bar, full-screen player,
# queue sheet, context menu, multi-select), same table rows, same inline
# play. the flat soundcloud list that used to sit on the index lives
# here now, as one list with all tracks.
files_items = "\n".join(
    track_li(t, t["artist"] if t["source"] == "soundcloud" else t["artist"] + " " + t["source"], show_artist=True)
    for t in tracks
)
files_desc = "every track in one flat list — tap one to play it here."
files_html = head("files — la.playa", files_desc, SITE + "/files/", OG) + f"""<body>
{site_header(with_more=True)}
{filter_input()}
<div id="spa-content">
<h1>files<span class="accent">_</span></h1>
<main>
<ul class="tracks">
{files_items}
</ul>
</main>
</div>
{player_chrome()}
</body>
</html>
"""
os.makedirs(os.path.join(SRC, "files"), exist_ok=True)
with open(os.path.join(SRC, "files/index.html"), "w") as f:
    f.write(files_html)
print(f"files: {TOTAL_N} tracks in one flat list")

# ---- artist pages ------------------------------------------------------
for artist, lst in artist_tracks.items():
    slug = artist_slug[artist]
    d = os.path.join(SRC, "artist", slug)
    os.makedirs(d, exist_ok=True)
    items = "\n".join(track_li(t, artist, show_artist=True) for t in lst)
    desc = f"{artist} — {len(lst)} tracks on la.playa."
    page = head(
        f"{artist} | la.playa",
        desc,
        f"{SITE}/artist/{slug}/",
        OG,
    ) + f"""<body>
{site_header(with_more=True)}
{filter_input()}
<div id="spa-content">
<h1>{esc(artist)}</h1>
<main>
<ul class="tracks">
{items}
</ul>
</main>
</div>
{player_chrome()}
</body>
</html>
"""
    with open(os.path.join(d, "index.html"), "w") as f:
        f.write(page)

# ---- artists index -----------------------------------------------------
art_rows = "\n".join(
    f'<li><a href="/artist/{artist_slug[a]}/">{esc(a)}</a> <span class="count">({plural(len(artist_tracks[a]))})</span></li>'
    for a in artist_names
)
artists_html = head("artists — la.playa", "every artist in the library, one page each.", SITE + "/artists/", OG) + f"""<body>
{site_header()}
{filter_input()}
<div id="spa-content">
<h1>artists<span class="accent">_</span></h1>
<p class="sub">one page each.</p>
<ul class="artist-list">
{art_rows}
</ul>
</div>
{player_chrome()}
</body>
</html>
"""
os.makedirs(os.path.join(SRC, "artists"), exist_ok=True)
with open(os.path.join(SRC, "artists/index.html"), "w") as f:
    f.write(artists_html)
print(f"artists: {len(artist_names)} pages + index")

# ---- albums ------------------------------------------------------------
# keyed by (artist, album); no album tag -> "Unknown Album". one page
# per album + an index, same shape as artists.
alb_rows = "\n".join(
    f'<li><a href="/album/{album_slug[(a, alb)]}/">{esc(alb)}</a> <span class="artist">{esc(a)}</span> <span class="count">({plural(len(albums[(a, alb)]))})</span></li>'
    for (a, alb) in album_keys
)
albums_html = head("albums — la.playa", "every album in the library, one page each.", SITE + "/albums/", OG) + f"""<body>
{site_header()}
{filter_input()}
<div id="spa-content">
<h1>albums<span class="accent">_</span></h1>
<p class="sub">tracks with no album tag sit under their artist's Unknown Album.</p>
<ul class="album-list">
{alb_rows}
</ul>
</div>
{player_chrome()}
</body>
</html>
"""
os.makedirs(os.path.join(SRC, "albums"), exist_ok=True)
with open(os.path.join(SRC, "albums/index.html"), "w") as f:
    f.write(albums_html)

for (a, alb) in album_keys:
    slug = album_slug[(a, alb)]
    lst = albums[(a, alb)]
    d = os.path.join(SRC, "album", slug)
    os.makedirs(d, exist_ok=True)
    items = "\n".join(track_li(t, alb + " " + t["artist"], show_artist=True) for t in lst)
    cover = next((t["cover_url"] for t in lst if t.get("cover_url")), None)
    cover_img = f'<img class="album-cover" src="{esc(cover)}" alt="" />' if cover else ""
    desc = f"{alb} — {a}. {len(lst)} tracks on la.playa."
    page = head(
        f"{alb} — {a} | la.playa",
        desc,
        f"{SITE}/album/{slug}/",
        OG,
    ) + f"""<body>
{site_header(with_more=True)}
{filter_input()}
<div id="spa-content">
<h1>{esc(alb)}</h1>
<p class="sub">{esc(a)}</p>
{cover_img}
<main>
<ul class="tracks">
{items}
</ul>
</main>
</div>
{player_chrome()}
</body>
</html>
"""
    with open(os.path.join(d, "index.html"), "w") as f:
        f.write(page)
print(f"albums: {len(album_keys)} pages + index")

# ---- settings page -----------------------------------------------------
# tap behaviour lives here now, not on the index. same localstorage keys
# (player:tapAction, player:openPlayer) as the player, wired by
# assets/settings.js — the page has no track list, so it needs its own
# small script. the section is NOT hidden: this is the page's content.
settings_html = head("settings — la.playa", "tap behaviour and full-screen player settings.", SITE + "/settings/", OG) + f"""<body>
{site_header()}
{filter_input()}
<div id="spa-content">
<h1>settings<span class="accent">_</span></h1>
<p class="sub">saved on this device — they apply on the library and artist pages.</p>
{settings_markup()}
</div>
{player_chrome()}
</body>
</html>
"""
os.makedirs(os.path.join(SRC, "settings"), exist_ok=True)
with open(os.path.join(SRC, "settings/index.html"), "w") as f:
    f.write(settings_html)

# ---- recaps shell ------------------------------------------------------
recaps_html = head("recaps — la.playa", "year-end recaps: top tracks, top artists, total plays and minutes.", SITE + "/recaps/", OG) + f"""<body>
{site_header()}
{filter_input()}
<div id="spa-content">
<h1>recaps<span class="accent">_</span></h1>
<p class="sub">every play, counted. pick a year.</p>
<p>
<label for="year">year</label>
<select id="year">
<option value="2026" selected>2026</option>
<option value="all">all time</option>
</select>
</p>
<div id="stats"><p class="sub">loading&hellip;</p></div>
</div>
{player_chrome()}
</body>
</html>
"""
os.makedirs(os.path.join(SRC, "recaps"), exist_ok=True)
with open(os.path.join(SRC, "recaps/index.html"), "w") as f:
    f.write(recaps_html)

# ---- add page (from the tunes-add ui/ source) --------------------------
# the interface fragment comes from ui/add.html (synced above); this
# block only substitutes the service url, the recent count, and the
# build-time recently-added rows, then wraps it in the player chrome
# (head, header/drawer, now-playing bar, index-player.js). the list
# always renders (even empty) with a stable id: assets/add.js refreshes
# it live from the service library, so the section never goes stale
# between builds. the build-time rows stay as the no-js fallback.
# recently added tracks (newest first, cap 50) get inline play through
# the shared chrome + index-player.js registry, like any track list.
recent = sorted([t for t in tracks if t.get("added")],
                key=lambda t: t.get("created_at") or "", reverse=True)[:50]
recent_items = "\n".join(track_li(t, t["artist"], show_artist=True) for t in recent)
if not recent:
    recent_items = '<li><span class="sub">nothing added yet — search above and queue a track.</span></li>'
add_body = (ADD_TEMPLATE
            .replace("{{SERVICE_URL}}", esc(ADD_SERVICE_URL))
            .replace("{{RECENT_COUNT}}", plural(len(recent)))
            .replace("<!-- ADD-RECENT-ROWS -->", recent_items))
add_html = head("add — la.playa", "search youtube, soundcloud and suno, queue downloads, grow the library.", SITE + "/add/", OG) + f"""<body>
{site_header(with_more=True)}
{filter_input()}
<div id="spa-content">
<h1>add<span class="accent">_</span></h1>
<p class="sub">one box: type to search youtube + soundcloud, or paste a link to download it. suno works by link — paste a suno song, playlist or album url, or a bare clip id.</p>
{add_body}
</div>
{player_chrome()}
</body>
</html>
"""
os.makedirs(os.path.join(SRC, "add"), exist_ok=True)
with open(os.path.join(SRC, "add/index.html"), "w") as f:
    f.write(add_html)
print(f"add: page + {len(recent)} recently added")

# ---- playlists page ----------------------------------------------------
# named playlists live on the server (KV, via /api/player/playlists) —
# the list itself renders at load from assets/index-player.js, and each
# playlist expands to its tracks (same registry, same inline play).
# creation still happens here and from multi-select / track actions
# (the + button on every row, the chooser). the page carries the shared
# chrome so tracks play inline and the queue sheet works.
playlists_html = head("playlists — la.playa", "named playlists, with their tracks.", SITE + "/playlists/", OG) + f"""<body>
{site_header(with_more=True)}
{filter_input()}
<div id="spa-content">
<h1>playlists<span class="accent">_</span></h1>
<main>
<section id="playlists">
<div id="pl-create"><input id="pl-name" type="text" placeholder="new playlist name" maxlength="100" aria-label="new playlist name" /><button id="pl-create-btn" type="button">create</button></div>
<ul id="playlist-list"></ul>
<p class="sub" id="pl-empty">no playlists yet — make one, then tap + on any track to add it.</p>
<noscript><p class="sub">playlists live on the server and need javascript to load.</p></noscript>
</section>
</main>
</div>
{player_chrome()}
</body>
</html>
"""
os.makedirs(os.path.join(SRC, "playlists"), exist_ok=True)
with open(os.path.join(SRC, "playlists/index.html"), "w") as f:
    f.write(playlists_html)
print("playlists: page")

# ---- track pages -------------------------------------------------------
for t in tracks:
    d = os.path.join(SRC, "track", t["slug"])
    os.makedirs(d, exist_ok=True)
    src_tag = {"soundcloud": "soundcloud", "youtube": "youtube"}.get(t["source"]) or (
        f"suno / {t['suno_group']}" if t.get("suno_group") else ("suno / added" if t.get("added") else "suno"))
    pl_label = {"soundcloud": "soundcloud permalink", "suno": "suno page", "youtube": "youtube page"}[t["source"]]
    album_bit = f" &middot; album <b>{esc(t['album'])}</b>" if t.get("album") else ""
    cover_img = f'<p><img class="album-cover" src="{esc(t["cover_url"])}" alt="" /></p>' if t.get("cover_url") else ""
    suno_tag = ""
    if t.get("suno_clip_id"):
        suno_tag = f' <a class="tag cyan" href="https://suno.com/song/{t["suno_clip_id"]}">on suno &nearr;</a>'
    prev_link = f'<a href="/track/{t["prev_slug"]}/">&larr; prev</a>' if t["prev_slug"] else '<span class="sub">&larr; prev</span>'
    next_link = f'<a href="/track/{t["next_slug"]}/">next &rarr;</a>' if t["next_slug"] else '<span class="sub">next &rarr;</span>'
    # lyrics section only when the track has lyrics — no section, no
    # placeholder, when it doesn't. escaped, pre-wrapped, below the
    # player controls so it never blocks playback.
    lyrics_html = (f'<section class="lyrics"><h2>lyrics</h2><pre>{esc(t["lyrics"])}</pre></section>'
                   if t.get("lyrics") else "")
    desc = f"{t['title']} — {t['artist']}. {dur(t['duration_ms'])}. {src_tag}."
    page = head(
        f"{t['title']} — {t['artist']} | la.playa",
        desc,
        f"{SITE}/track/{t['slug']}/",
        OG,
    ) + f"""<body data-track-id="{esc(t['id'])}" data-duration-ms="{t['duration_ms']}">
{site_header()}
<h1>{esc(t['title'])}</h1>
{cover_img}
<p class="meta"><span class="tag">{esc(src_tag)}</span>{suno_tag} artist <b>{esc(t['artist'])}</b>{album_bit} &middot; duration <b>{dur(t['duration_ms'])}</b> &middot; <a href="{esc(t['permalink_url'])}">{pl_label}</a></p>
<audio id="player" preload="metadata" src="{esc(t['audio_url'])}"></audio>
<div class="jp">
<div class="jp-row"><button id="jp-play" type="button">play</button><span class="jp-time"><span id="jp-elapsed">0:00</span> / <span id="jp-total">{dur(t['duration_ms'])}</span></span></div>
<input id="jp-seek" type="range" min="0" max="{t['duration_ms'] // 1000}" step="1" value="0" aria-label="seek" />
</div>
<p class="meta"><a href="{esc(t['audio_url'])}">download / open the mp3 directly</a></p>
{lyrics_html}
<div id="nowbar">
<button id="pp" type="button">play</button>
<span class="np-title">{esc(t['title'])} — {esc(t['artist'])}</span>
<span>{prev_link}</span>
<span>{next_link}</span>
</div>
<script src="/assets/player.js"></script>
</body>
</html>
"""
    with open(os.path.join(d, "index.html"), "w") as f:
        f.write(page)

# ---- prune stale generated pages --------------------------------------
# a deleted library entry leaves its generated page behind: build.py
# writes pages for tracks in the library but never removed pages for
# tracks that left it (the extraction's phase-2 cleanup deleted
# test-track pages by hand). after every build, drop the per-item page
# dirs whose track/artist/album is no longer in this build's library.
# an artist page goes away only when the artist has no tracks left;
# same for albums. only the three per-item dirs are pruned — section
# and index pages (artists/, albums/, files/, settings/, recaps/,
# playlists/, add/, root) are never touched, and a dir without an
# index.html is not a generated page, so it is left alone.
def prune_generated(subdir, live_slugs):
    base = os.path.join(SRC, subdir)
    removed = []
    if not os.path.isdir(base):
        return removed
    for name in sorted(os.listdir(base)):
        path = os.path.join(base, name)
        if not os.path.isdir(path) or name in live_slugs:
            continue
        if not os.path.exists(os.path.join(path, "index.html")):
            print(f"prune: leaving {subdir}/{name}/ alone (no index.html)", file=sys.stderr)
            continue
        shutil.rmtree(path)
        removed.append(f"{subdir}/{name}/")
    return removed


pruned = []
pruned += prune_generated("track", {t["slug"] for t in tracks})
pruned += prune_generated("artist", set(artist_slug.values()))
pruned += prune_generated("album", set(album_slug.values()))
if pruned:
    print(f"prune: removed {len(pruned)} stale generated page(s): {', '.join(pruned)}")
else:
    print("prune: nothing stale")

print(f"built: {TOTAL_N} tracks ({SC_N} soundcloud, {len(su_v45)} suno v45, {len(su_pub)} suno published, {YT_N} youtube)")
print("files:", sum(len(fs) for _, _, fs in os.walk(SRC)))
