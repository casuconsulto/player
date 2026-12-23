#!/usr/bin/env python3
"""Build the player static site: oz's web media player.

Seed (nothing else):
- 626 SoundCloud downloads (~/workspace/vercel-apps/music/data.json)
- 606 published Suno tracks (suno-explorer data.json + uploaded file lists)
- 193 Yung Innanet tracks (yung-innanet.json, committed seed data —
  the manifest's track data plus the fetched .lrc texts)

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
import hashlib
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
import uuid
from collections import OrderedDict

HOME = os.path.expanduser("~")
SRC = os.path.join(HOME, "workspace/vercel-apps/player")
MUSIC_DATA = os.path.join(HOME, "workspace/vercel-apps/music/data.json")
SUNO_DATA = os.path.join(HOME, "workspace/vercel-apps/suno-explorer/assets/data.json")
V45_LIST = os.path.join(HOME, "workspace/.suno-upload/v45.txt")
PUB_LIST = os.path.join(HOME, "workspace/.suno-upload/published.txt")
YIN_DATA = os.path.join(SRC, "yung-innanet.json")
YIN_ITEM_URL = "https://archive.org/details/yung-innanet-archive"
AUDIO_HOST = os.environ.get("PLAYER_AUDIO_HOST", "https://audio.casuconsulto.click")
SITE = os.environ.get("PLAYER_SITE_URL", "https://tunes.casuconsulto.click")  # custom subdomain, oz's call Dec 7 2026
ADD_SERVICE_URL = os.environ.get("ADD_SERVICE_URL", "https://add.casuconsulto.click")
ADDED_CACHE = os.path.join(SRC, "added.json")

# shell asset version (dec 22, 2026, oz phone stale layout): html is
# network-first but asset urls were unversioned, so an old service
# worker served old js/css cache-first under fresh html indefinitely
# when its update check never landed (ios pwa resume). stamping
# ?v=<hash> on shell asset urls makes fresh html miss the old shell
# cache and fetch current code from network, no sw update needed.
def _asset_version():
    h = hashlib.sha256()
    here = os.path.dirname(os.path.abspath(__file__))
    with open(os.path.join(here, "build.py"), "rb") as f:
        h.update(f.read())
    adir = os.path.join(here, "assets")
    for name in sorted(os.listdir(adir)):
        if name.endswith((".js", ".css")):
            h.update(name.encode())
            with open(os.path.join(adir, name), "rb") as f:
                h.update(f.read())
    return h.hexdigest()[:12]

ASSET_V = _asset_version()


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
# suno seed album art: committed cache manifest (clip -> {source_url,
# file, sha256, bytes}), built by fetch-suno-covers.py. the art files
# live on the audio host at suno/covers/<clip>.jpg (1024px, fetched
# from the suno cdn's image_large_ variant). the build reads the
# manifest only — it never fetches art itself, so rebuilds are cheap
# and a new public track just keeps its placeholder until the fetch
# script runs again.
SUNO_COVERS = os.path.join(SRC, "suno-covers.json")
# soundcloud display names + art: committed cache manifest built by
# fetch-soundcloud-meta.py (oEmbed author_name + thumbnail, avatar
# fallback). art files live on the audio host at
# soundcloud/covers/<sc_id>.jpg. build reads the manifest only.
SC_META = os.path.join(SRC, "soundcloud-meta.json")

UUID_RE = re.compile(r"\[([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\]\.mp3$")


def esc(s):
    return html.escape(str(s), quote=True)


# display artist renames: 888hgc shows as hgc (oz dec 17, 2026);
# ozmos shows as ożmøs (oz dec 18, 2026 — the new suno clip
# arrived as ożmøs and split the artist 576/1; ożmøs is canonical,
# ozmos the search alias). everywhere web — seed + added tracks
# alike. permalink/origin/audio urls are untouched (they still
# name the real account); the old name stays a search alias in
# track_li data-title.
ARTIST_RENAMES = {"888hgc": "hgc", "ozmos": "ożmøs"}
# canonical display name -> pre-rename name, kept searchable.
SEARCH_ALIASES = {"hgc": "888hgc", "ożmøs": "ozmos"}


def rename_artist(name):
    return ARTIST_RENAMES.get(name, name)


def search_alias(artist, account=None):
    alias = SEARCH_ALIASES.get(artist, "")
    alias = f" {alias}" if alias else ""
    if account and account not in alias:
        alias += " " + account
    return alias


def dur(ms):
    s = int(round(ms / 1000.0))
    return f"{s // 60}:{s % 60:02d}"


def plural(n):
    return f"{n} track{'s' if n != 1 else ''}"


def slugify(s):
    # NFKD-fold first: a stylised artist name like 𝐀𝐈𝐝𝐚𝐭𝐚 (mathematical
    # bold) folds to plain ascii "aidata" instead of collapsing to the
    # "artist" fallback — which would collide the moment a second
    # all-non-ascii artist arrives and trip the uniqueness assert.
    # (defined up here because the yung-innanet seed loader below needs
    # it before the artist/album code further down.)
    folded = unicodedata.normalize("NFKD", s)
    ascii_s = "".join(c for c in folded if not unicodedata.combining(c))
    ascii_s = ascii_s.encode("ascii", "ignore").decode("ascii")
    return re.sub(r"[^a-z0-9]+", "-", ascii_s.lower()).strip("-") or "artist"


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


def load_suno_covers():
    """clip id -> audio-host cover path for seed suno tracks.

    from the committed suno-covers.json manifest (built by
    fetch-suno-covers.py). a missing manifest fails loudly — the art
    is seed data now, like yung-innanet.json. a clip absent from the
    manifest (new public track, or a cover that genuinely 404d) just
    gets cover_url None and keeps its placeholder; the build prints
    the count so a gap is visible, never silent.
    """
    if not os.path.exists(SUNO_COVERS):
        raise SystemExit(
            f"suno covers manifest missing: {SUNO_COVERS} not found "
            "(run fetch-suno-covers.py)")
    with open(SUNO_COVERS) as f:
        data = json.load(f)
    assert isinstance(data, dict), "suno-covers.json is not an object"
    out = {}
    for clip, e in data.items():
        assert re.fullmatch(r"[0-9a-f-]{36}", clip), f"bad clip id in suno-covers.json: {clip}"
        assert e.get("file") == f"suno/covers/{clip}.jpg", f"bad file in suno-covers.json for {clip}: {e.get('file')}"
        assert e.get("sha256"), f"no sha256 in suno-covers.json for {clip}"
        out[clip] = e["file"]
    return out


def load_sc_meta():
    """soundcloud-meta.json -> (accounts, tracks).

    accounts: slug -> display name. tracks: sc_id -> manifest entry
    (account, name, art_kind, file, sha256, bytes). a missing
    manifest fails loudly — display names/art are seed data now,
    like suno covers. a track absent from the manifest (new /add
    download, oEmbed failure) falls back to slug artist + whatever
    cover the pond entry carries; the build prints the count.
    """
    if not os.path.exists(SC_META):
        raise SystemExit(
            f"soundcloud meta manifest missing: {SC_META} not found "
            "(run fetch-soundcloud-meta.py)")
    with open(SC_META) as f:
        data = json.load(f)
    accounts = {slug: e["name"] for slug, e in data["accounts"].items()}
    for sc_id, e in data["tracks"].items():
        assert e.get("file") == f"soundcloud/covers/{sc_id}.jpg", \
            f"bad file in soundcloud-meta.json for {sc_id}: {e.get('file')}"
        assert e.get("sha256"), f"no sha256 in soundcloud-meta.json for {sc_id}"
        assert e.get("name"), f"no display name in soundcloud-meta.json for {sc_id}"
    return accounts, data["tracks"]


def sc_account_slug(url):
    parts = [p for p in urllib.parse.urlparse(url or "").path.split("/") if p]
    return parts[0] if parts else ""


def load_yung_innanet():
    """yung innanet seed tracks, from the committed yung-innanet.json.

    the file is the manifest's track data plus the fetched .lrc texts
    (built once by ~/workspace/yung-innanet/fetch-lrc-and-build-json.py),
    so the build never depends on the manifest path or the live host.
    ids are yin:<folder-slug>-<nn>-<title-slug>, nn the filename track
    number — stable, and unique per album folder by construction
    (folder, nn) has no duplicates in the manifest. slugs yin-...,
    same shape. audio/cover urls are the audio host + the stored
    relative paths, quoted per segment. album stays null for the 85
    SoundCloud non-album tracks, so they group under Unknown Album
    like everything else without an album tag. lyrics is the plain
    text derived from the .lrc; synced_lyrics the raw .lrc text.
    returned sorted by album then track number — that is the group's
    order on the index, in data.json, and on the artist pages.
    """
    with open(YIN_DATA) as f:
        data = json.load(f)
    assert data["track_count"] == len(data["tracks"]), "yung-innanet.json count mismatch"
    # two folder covers are unusable, verified live Dec 10, 2026: the
    # SoundCloud non-album folder.jpg is a 500x500 solid-black
    # placeholder (1 unique color), and the sedoyak folder.jpg 404s.
    # those tracks get no cover_url, so the typographic panel shows
    # instead of a black square or a broken image.
    bad_covers = {
        "yung-innanet/SoundCloud (non-album tracks)/folder.jpg",
        "yung-innanet/sedoyak (early work 2011-2016)/folder.jpg",
    }
    out = []
    for t in data["tracks"]:
        folder_slug = slugify(t["folder"])
        title_slug = slugify(t["title"])
        nn = int(t["nn"])
        audio_url = AUDIO_HOST + "/" + "/".join(urllib.parse.quote(p) for p in t["audio_rel"].split("/"))
        cover_url = None if t["cover_rel"] in bad_covers else AUDIO_HOST + "/" + "/".join(urllib.parse.quote(p) for p in t["cover_rel"].split("/"))
        out.append({
            "id": f"yin:{folder_slug}-{nn:02d}-{title_slug}",
            "slug": f"yin-{folder_slug}-{nn:02d}-{title_slug}",
            "title": t["title"],
            "artist": rename_artist(t["artist"]),
            "album": (t.get("album") or "").strip() or None,
            "cover_url": cover_url,
            "duration_ms": int(round(float(t["duration_seconds"]) * 1000)),
            "audio_url": audio_url,
            "source": "yung-innanet",
            "suno_group": None,
            "permalink_url": YIN_ITEM_URL,
            "lyrics": (t.get("lyrics") or "").strip() or None,
            "synced_lyrics": (t.get("synced_lyrics") or "").strip() or None,
            "_yin_sort": ((t.get("album") or t["folder"]).lower(), nn),
        })
    out.sort(key=lambda t: t["_yin_sort"])
    for t in out:
        del t["_yin_sort"]
    assert len({t["id"] for t in out}) == len(out), "duplicate yung-innanet id"
    assert len({t["slug"] for t in out}) == len(out), "duplicate yung-innanet slug"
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
        assert e["source"] in ("youtube", "soundcloud", "suno", "stems"), f"bad added source: {e['source']}"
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
    for marker in ("collectionKind", "refreshResultsHeader", "canPlayInline",
                   "renderSkippedDeleted"):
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
# seed counts are derived from the loaded data, never literals: the
# build used to assert 626 / 606 / 71 / 1232 and broke (correctly but
# confusingly) whenever the seed changed. the counts below are the
# lengths of the inputs themselves; the asserts that stay are the
# structural ones (no duplicate ids, every public clip has an mp3).
music = json.load(open(MUSIC_DATA))
SC_SEED_N = len(music)
assert SC_SEED_N > 0, "no soundcloud seed tracks"

suno_raw = json.load(open(SUNO_DATA))["songs"]
suno_pub = [s for s in suno_raw if s.get("visibility") == "public"]
assert suno_pub, "no public suno tracks"

suno_files = load_suno_files()
# a newly-public suno song whose mp3 has not been uploaded to the
# seed lists yet must not crash every player build (dec 19 2026:
# "cat industrial" went public, explorer data refreshed, assert
# blocked all deploys). skip it by name — it enters the library
# through the pond-added path or the next seed upload.
_no_file = [s for s in suno_pub if s["id"] not in suno_files]
if _no_file:
    print("suno public without uploaded seed file, skipped: "
          + ", ".join(f'{s["title"]} [{s["id"]}]' for s in _no_file))
    suno_pub = [s for s in suno_pub if s["id"] in suno_files]
assert len(suno_files) == len(suno_pub), len(suno_files)

# [v5.5] remasters of v4.5 originals are not needed (oz, dec 16
# 2026): a suno track titled "<title> [v5.5]" is excluded when a
# v45-originals track with the same title exists. unique [v5.5]
# tracks (no v4.5 original) stay, except titles oz named
# explicitly (dec 16 2026: "Terra Firma (1213 v5.5)" — no bracket
# suffix, no v4.5 twin, excluded anyway). title match is exact
# after NFKC + casefold + whitespace trim — no fuzzy guessing.
def _norm_title(s):
    return unicodedata.normalize("NFKC", s or "").strip().casefold()

V45_TITLES = {_norm_title(s["title"]) for s in suno_pub
              if suno_files[s["id"]][0] == "v45-originals"}

EXCLUDED_TITLES = {_norm_title("Terra Firma (1213 v5.5)")}

def is_v55_remaster(title):
    if _norm_title(title) in EXCLUDED_TITLES:
        return True
    m = re.match(r"^(.*?)\s*\[v5\.5\]\s*$", title or "", re.IGNORECASE)
    return bool(m) and _norm_title(m.group(1)) in V45_TITLES

_v55_excluded = [s for s in suno_pub if is_v55_remaster(s["title"])]
if _v55_excluded:
    print(f"suno: excluding {len(_v55_excluded)} [v5.5] remaster(s) "
          f"with v4.5 originals: "
          f"{', '.join(s['title'] for s in _v55_excluded)}")
    _excluded_ids = {s["id"] for s in _v55_excluded}
    suno_pub = [s for s in suno_pub if s["id"] not in _excluded_ids]
SUNO_PUB_N = len(suno_pub)
assert SUNO_PUB_N > 0, "no public suno tracks after [v5.5] dedupe"

added = load_added()
print(f"added: {len(added)} tracks from {ADD_SERVICE_URL} "
      f"({sum(1 for e in added if e['source'] == 'youtube')} youtube, "
      f"{sum(1 for e in added if e['source'] == 'soundcloud')} soundcloud)")

added = load_added()
print(f"added: {len(added)} tracks from {ADD_SERVICE_URL} "
      f"({sum(1 for e in added if e['source'] == 'youtube')} youtube, "
      f"{sum(1 for e in added if e['source'] == 'soundcloud')} soundcloud)")

# same [v5.5]-remaster rule for pond-added suno tracks, so a future
# /add of one can't reintroduce what the seed filter excluded.
_added_v55 = [e for e in added
              if e["source"] == "suno" and is_v55_remaster(e["title"])]
if _added_v55:
    print(f"added: excluding {len(_added_v55)} [v5.5] remaster(s) "
          f"with v4.5 originals: "
          f"{', '.join(e['title'] for e in _added_v55)}")
    _added_excluded = {e["id"] for e in _added_v55}
    added = [e for e in added if e["id"] not in _added_excluded]

sc_accounts, sc_meta = load_sc_meta()
_sc_missing = [str(t["sc_id"]) for t in music if str(t["sc_id"]) not in sc_meta]
print(f"soundcloud meta: {len(music) - len(_sc_missing)} of {len(music)} seed tracks "
      f"have display name + art ({len(sc_accounts)} accounts)")
if _sc_missing:
    print(f"warn: {len(_sc_missing)} seed soundcloud track(s) without meta "
          f"(slug artist, no art): {', '.join(_sc_missing[:10])}"
          f"{'...' if len(_sc_missing) > 10 else ''}", file=sys.stderr)

tracks = []
for t in music:
    _m = sc_meta.get(str(t["sc_id"]))
    tracks.append({
        "id": f"sc:{t['sc_id']}",
        "slug": f"sc-{t['sc_id']}",
        "title": t["title"],
        # actual account display name, not the slug (oz dec 18,
        # 2026); the slug rides along as `account` for playlist
        # ids / mine-vs-others / search alias.
        "artist": _m["name"] if _m else rename_artist(t["account"]),
        "account": t["account"],
        "album": None,
        "cover_url": (f"{AUDIO_HOST}/{_m['file']}" if _m else None),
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

suno_covers = load_suno_covers()
_missing_covers = [s["id"] for s in suno_pub if s["id"] not in suno_covers]
print(f"suno covers: {len(suno_pub) - len(_missing_covers)} of {len(suno_pub)} public tracks have album art")
if _missing_covers:
    print(f"warn: {len(_missing_covers)} public suno track(s) without album art (placeholder kept): "
          f"{', '.join(_missing_covers[:10])}{'...' if len(_missing_covers) > 10 else ''}", file=sys.stderr)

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
        "artist": rename_artist("ozmos"),
        "album": None,
        "cover_url": (f"{AUDIO_HOST}/{suno_covers[clip]}" if clip in suno_covers else None),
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
# v45 count, derived two ways — the loop above and the group split
# below must agree; that is the check now, not a literal.
V45_N = v45_n
yin_seed = load_yung_innanet()
YIN_N = len(yin_seed)
assert YIN_N > 0, "no yung innanet seed tracks"
# no id/slug collision with the existing seeds is possible by
# construction (yin: / yin- prefixes), but assert it anyway — a stale
# yung-innanet.json must never silently double a track.
assert not ({t["id"] for t in yin_seed} & {t["id"] for t in tracks}), "yung-innanet id collides with a seed track"
assert not ({t["slug"] for t in yin_seed} & {t["slug"] for t in tracks}), "yung-innanet slug collides with a seed track"
tracks.extend(yin_seed)
print(f"seed: {SC_SEED_N} soundcloud + {SUNO_PUB_N} public suno ({V45_N} v45 originals) + {YIN_N} yung innanet")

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
    slug_prefix = {"youtube": "yt-", "soundcloud": "sc-", "suno": "suno-", "stems": "stems-"}[e["source"]]
    _sc = sc_meta.get(e["id"].split(":", 1)[1]) if e["source"] == "soundcloud" else None
    _account = sc_account_slug(e.get("origin_url")) if e["source"] == "soundcloud" else None
    tracks.append({
        "id": e["id"],
        "slug": slug_prefix + e["id"].split(":", 1)[1],
        "title": e["title"],
        "artist": _sc["name"] if _sc else rename_artist(e["artist"]),
        **({"account": _account} if _account else {}),
        "album": (e.get("album") or "").strip() or None,
        "cover_url": (f"{AUDIO_HOST}/{_sc['file']}" if _sc
                      else e.get("cover_url") or None),
        "duration_ms": int(round(dur_s * 1000)),
        "audio_url": e["audio_url"],
        "source": e["source"],
        # pond-added suno is a published song, not a v4.5 original
        "suno_group": "published" if e["source"] == "suno" else None,
        "permalink_url": e.get("origin_url") or e["audio_url"],
        "created_at": e.get("added_at"),
        "added": True,
        # tag-editor fields pass through when the service entry carries
        # them (manual edits / re-tagging write them pond-side).
        "year": e.get("year") or None,
        "track_number": e.get("track_number") or None,
        "lyrics": (e.get("lyrics") or "").strip() or None,
        "synced_lyrics": (e.get("synced_lyrics") or "").strip() or None,
        # pond source-playlist facts (dec 22, 2026): la.playa
        # derives downloaded playlists from these.
        "source_playlist": e.get("source_playlist")
            if isinstance(e.get("source_playlist"), dict) else None,
    })
assert len(tracks) == SC_SEED_N + SUNO_PUB_N + YIN_N + len(added), len(tracks)

# counts (dynamic now — the added tracks move the totals).
SC_N = len([t for t in tracks if t["source"] == "soundcloud"])
SUNO_N = len([t for t in tracks if t["source"] == "suno"])
YT_N = len([t for t in tracks if t["source"] == "youtube"])
# YIN_N is set at load time, above (no /add download can be
# yung-innanet — load_added only accepts youtube/soundcloud/suno).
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
su_pub = sorted(sorted([t for t in tracks if t.get("suno_group") == "published" and not t.get("added")],
                       key=lambda t: t["title"].lower()),
                key=lambda t: t.get("created_at") or "", reverse=True)
assert V45_N == len(su_v45), (V45_N, len(su_v45))
yt = sorted([t for t in tracks if t["source"] == "youtube"],
            key=lambda t: t.get("created_at") or "", reverse=True)
su_added = sorted([t for t in tracks if t["source"] == "suno" and t.get("added")],
                  key=lambda t: t.get("created_at") or "", reverse=True)
# yung innanet: the loader's order already (album, then track number).
yin = [t for t in tracks if t["source"] == "yung-innanet"]
stems = sorted([t for t in tracks if t["source"] == "stems"],
               key=lambda t: (t.get("album") or "", t.get("track_number") or 0, t["title"].lower()))
tracks = sc + su_v45 + su_pub + su_added + yt + yin + stems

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

# ---- short ids: opaque, short, deterministic -----------------------
# every track gets a short id (8 alphanumeric chars, letters +
# digits, no hyphens) in addition to its semantic id (sc:/suno:/
# yt:/yin:). it is derived deterministically from the semantic id,
# so the same track always gets the same short id across rebuilds —
# a random id per build would rot every shared short link, and a
# committed mapping file would be one more thing to keep in sync
# with the library. scheme: sha-256 of the semantic id, first 6
# bytes mod 62**8, base62-encoded (0-9A-Za-z), zero-padded to 8
# chars. (the first attempt shipped Dec 10 00:08 as a 36-char uuid
# v5 — oz's verdict: "those are not short ids, those are rather
# long ids". the uuid form lives on as a legacy alias, below.)
# collision math: 62**8 = 218,340,105,584,896 possible ids. with n
# tracks the birthday-collision probability is ~n^2 / (2 * 62**8):
# n = 1,460 -> ~5e-9 (about 1 in 200 million); n = 10,000 -> ~2e-7;
# n = 100,000 -> ~2e-5. 8 chars holds the library with enormous
# margin; the build still asserts uniqueness and fails loudly on
# any collision — never silently ship a duplicate.
B62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz"


def _b62(n, width):
    s = ""
    while n:
        s = B62[n % 62] + s
        n //= 62
    return s.rjust(width, "0")


def short_id_for(track_id):
    digest = hashlib.sha256(track_id.encode("utf-8")).digest()
    return _b62(int.from_bytes(digest[:6], "big") % 62**8, 8)


# the 36-char uuid v5 ids that shipped Dec 10 00:08: kept only so
# /listen/<uuid>/ keeps resolving — the uuid dir now serves a
# redirect to the short form instead of a player page (see
# write_uuid_redirect_page, below). computed on the fly, never
# stored on the track dict or in data.json.
SHORT_ID_NS = uuid.UUID("b22c032a-21a6-48cd-9257-fe92588a9237")


def uuid_alias_for(track_id):
    return str(uuid.uuid5(SHORT_ID_NS, track_id))


for t in tracks:
    t["short_id"] = short_id_for(t["id"])
_shorts = [t["short_id"] for t in tracks]
assert len(set(_shorts)) == len(_shorts), "short id collision"
assert all(re.fullmatch(r"[0-9A-Za-z]{8}", s) for s in _shorts), "short id not 8 alnum chars"
assert not (set(_shorts) & {t["id"] for t in tracks}), "short id collides with a semantic id"
assert not (set(_shorts) & {uuid_alias_for(t["id"]) for t in tracks}), "short id collides with a legacy uuid alias"

with open(os.path.join(SRC, "data.json"), "w") as f:
    json.dump(tracks, f, indent=1)
    f.write("\n")

ids = sorted(t["id"] for t in tracks)
os.makedirs(os.path.join(SRC, "api/player"), exist_ok=True)
with open(os.path.join(SRC, "api/player/_ids.js"), "w") as f:
    f.write(f"// known track ids (generated from the combined index: {SC_N} soundcloud + {SUNO_N} suno + {YT_N} youtube + {YIN_N} yung-innanet).\n")
    f.write("module.exports = new Set(" + json.dumps(ids) + ");\n")

# _meta.js — id -> { title, artist, source, cover_url, short_id, album,
# audio_url, duration_ms, permalink_url, suno_clip_id } for the
# play/stats api. cover_url rides along for the now-playing endpoint
# (the /np bouncer command needs the art with the track); null when the
# track has no cover (seed suno tracks) — the reader decides how to
# render that, never the endpoint. short_id rides along so the
# now-playing endpoint can serve the compact /listen/<short>/ url
# (short_url) next to the semantic listen_url. album/audio_url/
# duration_ms/permalink_url/suno_clip_id ride along for the remix
# route (dec 11, 2026): the bidipoqo job payload carries the song
# context server-side, resolved from here, never from the client.
meta = {t["id"]: {"title": t["title"], "artist": t["artist"], "source": t["source"], "cover_url": t.get("cover_url"), "short_id": t["short_id"], "album": t.get("album"), "audio_url": t.get("audio_url"), "duration_ms": t.get("duration_ms"), "permalink_url": t.get("permalink_url"), "suno_clip_id": t.get("suno_clip_id"), "suno_group": t.get("suno_group"), "account": t.get("account")} for t in tracks}
with open(os.path.join(SRC, "api/player/_meta.js"), "w") as f:
    f.write("// track metadata for the play api (generated from the combined index).\n")
    f.write("module.exports = " + json.dumps(meta) + ";\n")

# _sc-meta.js — soundcloud account slug -> display name + per-track
# art file, for the ssr live pond merge (api/player/_ssr.js): a
# pond-added soundcloud track that is not baked yet still renders
# with the account's real name and backfilled art instead of the
# slug the pond entry carries.
with open(os.path.join(SRC, "api/player/_sc-meta.js"), "w") as f:
    f.write("// soundcloud display names + art (generated from soundcloud-meta.json).\n")
    f.write("module.exports = " + json.dumps({
        "accounts": sc_accounts,
        "tracks": {sc_id: {"account": e["account"], "name": e["name"],
                           "file": e["file"]}
                   for sc_id, e in sc_meta.items()},
    }) + ";\n")

# _tracks.js — the full baked library for the ssr handler
# (api/player/_ssr.js): seed tracks are truth until the next deploy,
# added tracks are the fallback snapshot when the live pond fetch
# fails. same array as data.json, compact.
with open(os.path.join(SRC, "api/player/_tracks.js"), "w") as f:
    f.write("// baked library for ssr (generated from the combined index).\n")
    f.write("module.exports = " + json.dumps(tracks) + ";\n")

# ---- css ---------------------------------------------------------------
CSS = """:root{--bg:#050505;--pane:#0b0b0a;--pane2:#0e0e0c;--row:#111010;--line:#26261f;--line-strong:#333330;--dim:#565551;--text:#eceade;--muted:#a3a294;--green:#00ff66;--amber:#e8a020;--pink:#ff00c8;--cyan:#00e5d0;--red:#ff2a00;--tint:#131a13;--tint2:#0d2b18;--on-green:#04140a;--on-cyan:#04140a;--on-pink:#04140a;--mono:'GohuFont','Symbols Nerd Font Mono',ui-monospace,SFMono-Regular,Menlo,Consolas,"Liberation Mono",monospace;--sans:system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
/* canonical --theme-* aliases for the shared selector component
   (themes.casuconsulto.click/selector.css tints from canonical
   tokens only; without these it renders neutral-dark in every
   theme — dashboard adoption lesson, dec 11, 2026). they alias the
   player vars, so they follow theme + palette automatically.
   attention has no player var; amber is the closest signal. */
:root{--theme-background:var(--bg);--theme-surface:var(--pane);--theme-surface-raised:var(--pane2);--theme-separator:var(--row);--theme-border:var(--line);--theme-border-strong:var(--line-strong);--theme-dim:var(--dim);--theme-text:var(--text);--theme-muted:var(--muted);--theme-positive:var(--green);--theme-warning:var(--amber);--theme-attention:var(--amber);--theme-highlight:var(--pink);--theme-info:var(--cyan);--theme-danger:var(--red);--theme-tint:var(--tint);--theme-tint-active:var(--tint2);--theme-on-positive:var(--on-green);--theme-on-info:var(--on-cyan);--theme-on-highlight:var(--on-pink)}
/* material role aliases (dec 13, 2026 pilot): --mat-* is this
   stylesheet's vocabulary for the canonical --theme-* material
   vars the vendored theme css emits (panel/control/separator
   border roles, card radius/shadow, heading case/spacing/shadow,
   density, texture). fallbacks are playa's material (dotted
   panel + separator, solid controls), so a theme with no
   material vars still renders playa-shaped. hub/bbs/terminal
   hand-set the canonical vars in themes-language.css.
   --mat-motion is deliberately NOT the theme motion token: that
   token is the texture animation (7s tracking drift), not a ui
   transition duration. */
:root{--mat-panel-border-width:var(--theme-card-border-width,1px);--mat-panel-border-style:var(--theme-border-panel-style,dotted);--mat-panel-radius:var(--theme-radius-card,0px);--mat-panel-shadow:var(--theme-card-shadow,4px 4px 0 var(--tint));--mat-control-border-width:var(--theme-border-width,1px);--mat-control-border-style:var(--theme-border-control-style,solid);--mat-separator-border-width:var(--theme-border-width,1px);--mat-separator-border-style:var(--theme-border-separator-style,dotted);--mat-surface-texture:var(--theme-texture-image,none);--mat-surface-texture-size:var(--theme-texture-size,auto);--mat-heading-letter-spacing:var(--theme-typography-heading-letter-spacing,.04em);--mat-heading-case:var(--theme-typography-heading-case,lowercase);--mat-heading-shadow:var(--theme-heading-text-shadow,none);--mat-density-row-padding:var(--theme-density-row-padding-y,10px);--mat-motion:.15s}
/* theme vars: the base :root above holds the hub defaults (the global
   default). --mono is gohufont: gohu is the default font for the
   entire site (oz, Dec 10) — every project starts on gohu unless a
   theme's preferred font takes over on theme pick. :root[data-theme]
   rules in assets/themes.css override the colors per theme and per
   palette; :root[data-font] rules in assets/fonts.css swap --mono.
   playa's rule is vendored from the central themes repo
   (ozmos343/themes) as assets/themes-playa.css, and the other
   twelve catalogue themes as assets/themes-central.css, both
   linked after themes.css (full 16-theme parity, dec 13, 2026
   material pilot). assets/material.css (vendored from the same
   repo) links after them and binds the canonical --theme-*
   material vars to generic roles; the --mat-* aliases below map
   those vars onto this stylesheet's components (settings surface
   especially). the reskin layer lives in
   assets/themes-language.css (linked after material.css, higher
   specificity): hub/bbs/terminal restate the chrome there and
   hand-set their material vars, the rest ride this base with
   their vendored colors + structure tokens. (the old .fs-art border line this comment used to
   protect is gone — the art-border branch removed it.) */
*{box-sizing:border-box}
/* themed scrollbars site-wide (oz, dec 13 2026): native chrome bars
   are off-theme and painful on the track/fullscreen pages. thin,
   accent-tinted thumb on transparent track, theme vars so every
   theme/palette follows. firefox via scrollbar-*, webkit via
   pseudo-elements; containers (lyrics, drawer, queue) inherit. */
*{scrollbar-width:thin;scrollbar-color:color-mix(in srgb,var(--cyan) 45%,transparent) transparent}
::-webkit-scrollbar{width:8px;height:8px}
::-webkit-scrollbar-track{background:transparent}
::-webkit-scrollbar-thumb{background:color-mix(in srgb,var(--cyan) 45%,transparent);border-radius:4px}
::-webkit-scrollbar-thumb:hover{background:var(--cyan)}
::-webkit-scrollbar-corner{background:transparent}
/* share sheet: full vs short link, copy or native share */
#share-sheet{position:fixed;left:50%;top:50%;transform:translate(-50%,-50%);background:var(--pane);border:1px solid var(--green);padding:16px;z-index:95;max-width:90vw;width:360px}
#share-sheet h3{margin:0 0 4px;color:var(--green);font-size:16px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
#share-sheet .sub{margin:0 0 12px;word-break:break-all}
#share-sheet button{display:block;width:100%;background:none;border:0;color:var(--text);font:inherit;cursor:pointer;padding:10px 8px;text-align:left}
#share-sheet button:hover{background:var(--tint);color:var(--green)}
#share-sheet button:disabled{color:var(--dim);cursor:default}
#share-sheet .close{color:var(--muted)}
/* bottom padding must clear the fixed now-playing bar, which runs to
   three rows tall on narrow screens (~168px: buttons, wrapped queue
   button, seek), or the last rows of a list sit under the bar and
   cannot be tapped — the /artists/ bug. */
body{background:var(--bg);color:var(--text);font-family:var(--mono);margin:0 auto;padding:0 16px calc(188px + env(safe-area-inset-bottom));line-height:1.5;max-width:780px}
body::after{content:"";position:fixed;inset:0;pointer-events:none;z-index:50;background:repeating-linear-gradient(0deg,color-mix(in srgb,var(--green) 1.4%,transparent) 0 1px,transparent 1px 4px)}
a{color:var(--cyan);text-decoration:none}
a:hover{color:var(--green);text-decoration:underline}
h1{color:var(--green);font-size:clamp(28px,6vw,56px);margin:24px 0 4px;letter-spacing:.04em}
h1.glitch{animation:flick 9s infinite}
@keyframes flick{0%,93%,96%,100%{opacity:1}94%,95%{opacity:.55}}
h2{color:var(--pink);font-size:20px;margin:32px 0 8px;border-bottom:var(--mat-separator-border-width) var(--mat-separator-border-style) var(--line);padding-bottom:4px}
h2 .count{color:var(--cyan);font-size:14px}
details.group summary.ghead{color:var(--pink);font-size:20px;margin:32px 0 8px;border-bottom:var(--mat-separator-border-width) var(--mat-separator-border-style) var(--line);padding-bottom:4px;cursor:pointer;list-style:none}
details.group summary.ghead::-webkit-details-marker{display:none}
details.group summary.ghead::before{content:"▸  ";color:var(--cyan)}
details.group[open] summary.ghead::before{content:"▾  ";color:var(--cyan)}
details.group summary.ghead .count{color:var(--cyan);font-size:14px}
.sub{color:var(--muted)}.accent{color:var(--pink)}
.cyan{color:var(--cyan)}
.green{color:var(--green)}
#filter{width:100%;max-width:560px;background:var(--pane);color:var(--text);border:1px solid var(--cyan);padding:10px 12px;font:inherit;margin-top:16px}
#filter:focus{outline:2px solid var(--green)}
ul.tracks{list-style:none;margin:0;padding:0}
ul.tracks li{padding:5px 0;border-bottom:1px solid var(--row)}
ul.tracks li .dur{color:var(--muted)}
ul.tracks li .src{color:var(--pink);font-size:12px}
ul.tracks li a.t{color:var(--text)}
ul.tracks li a.t:hover{color:var(--green)}
.back{margin-top:20px;display:inline-block}
#player{display:none}
.jp{max-width:640px;margin:16px 0}
.jp-row{display:flex;gap:12px;align-items:center}
.jp-play{background:var(--green);color:var(--on-green);border:0;padding:0 20px;font:inherit;font-weight:700;cursor:pointer;min-height:56px;min-width:96px;font-size:18px}
.jp-play:hover{background:var(--cyan)}
.jp-time{color:var(--muted);white-space:nowrap}
.jp-seek{width:100%;max-width:640px;accent-color:var(--green);height:36px;margin:8px 0 0;cursor:pointer}
#jp-copy,#jp-delete,#pl-share-copy{background:var(--pane);color:var(--cyan);border:1px solid var(--cyan);font:inherit;cursor:pointer;padding:6px 12px;min-height:44px}
#jp-copy:hover,#jp-delete:hover,#pl-share-copy:hover{border-color:var(--green);color:var(--green)}
.meta{color:var(--muted)}
.meta b{color:var(--text)}
.tag{display:inline-block;border:1px solid var(--pink);color:var(--pink);padding:1px 8px;font-size:12px;margin-right:8px}
.tag.cyan{border-color:var(--cyan);color:var(--cyan)}
#nowbar{position:fixed;left:0;right:0;bottom:0;background:var(--pane);border-top:1px solid var(--cyan);border-radius:14px 14px 0 0;box-shadow:0 -8px 28px rgba(0,0,0,.65);padding:10px 16px calc(10px + env(safe-area-inset-bottom));display:flex;gap:12px;align-items:center;z-index:60}
#nowbar .np-art{flex:none;width:56px;height:56px;border-radius:10px;overflow:hidden}
#nowbar .np-art img{width:100%;height:100%;object-fit:cover;display:block}
#nowbar .np-art .np-art-ph{width:100%;height:100%;display:block}
#nowbar .np-art .np-art-ph[hidden]{display:none}
#nowbar .np-info{flex:1;min-width:0;display:flex;flex-direction:column;justify-content:center;gap:2px}
#nowbar .np-title{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--text);font-size:17px}
#nowbar .np-sub{display:flex;gap:8px;align-items:center;min-width:0;color:var(--muted);font-size:14px}
#nowbar .np-artist{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0}
#nowbar .np-qpos{flex:none;background:var(--line);color:var(--text);border-radius:6px;padding:2px 8px;font-size:13px;white-space:nowrap}
#nowbar button{background:transparent;color:var(--text);border:0;cursor:pointer;min-width:48px;min-height:48px;padding:6px;display:flex;align-items:center;justify-content:center}
#nowbar button:hover{color:var(--green)}
#nowbar button .ic{width:28px;height:28px;display:block}
#nowbar #nb-play .ic{width:36px;height:36px}
#nowbar #nb-play .ic[hidden]{display:none}
select,input[type=number]{background:var(--pane);color:var(--text);border:1px solid var(--cyan);padding:8px 10px;font:inherit}
table.stats{border-collapse:collapse;margin:16px 0;max-width:640px;width:100%}
table.stats td,table.stats th{border-bottom:1px solid var(--line);padding:6px 8px;text-align:left}
table.stats td.n,table.stats th.n{text-align:right;color:var(--cyan)}
.empty{border:var(--mat-panel-border-width) var(--mat-panel-border-style) var(--line-strong);border-radius:var(--mat-panel-radius);padding:24px;margin:24px 0;color:var(--muted);max-width:640px}
.visually-hidden{position:absolute;width:1px;height:1px;margin:0;padding:0;border:0;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap}
[hidden]{display:none!important}
ul.tracks li.playing a.t{color:var(--green)}
ul.tracks li.playing::before{content:"▶";color:var(--green);flex:none}
.add-btn{background:none;border:1px solid var(--line);color:var(--cyan);font:inherit;cursor:pointer;padding:0 10px;margin-left:8px;min-height:36px;border-radius:8px}
.add-btn:hover{border-color:var(--green);color:var(--green)}
#playlists{margin:24px 0}
#playlists ul{list-style:none;margin:0;padding:0}
/* playlist rows (oz dec 22, 2026): name full width, count inline,
   actions compact on their own line — the old one-line flex row
   gave the buttons their full width first and squeezed the name
   into a word-by-word column beside them. */
#playlists li.pl-row{padding:10px 0;border-bottom:1px solid var(--row)}
#playlists .pl-head{display:flex;gap:10px;align-items:baseline}
#playlists .pl-name{flex:1;min-width:0;overflow-wrap:anywhere;text-transform:lowercase}
#playlists a.pl-name{color:var(--text)}
#playlists .pl-count{flex:none;color:var(--muted);font-size:14px;white-space:nowrap}
#playlists .pl-actions{display:flex;gap:8px;margin-top:8px}
#playlists button{flex:1 1 0;min-width:0;background:var(--pane);color:var(--cyan);border:1px solid var(--cyan);font:inherit;cursor:pointer;padding:6px 4px;min-height:44px;text-transform:lowercase;overflow-wrap:anywhere}
#playlists button:hover{border-color:var(--green);color:var(--green)}
#playlists button.pl-play{background:var(--green);border-color:var(--green);color:var(--on-green);font-weight:700}
#playlists button.pl-play:hover{background:var(--cyan);border-color:var(--cyan);color:var(--on-cyan)}
#playlists button.danger{color:var(--pink);border-color:var(--pink)}
@media (min-width:640px){
#playlists button{flex:0 1 auto;padding:6px 18px}
#playlists button.pl-play{min-width:140px}
}
#pl-create{display:flex;gap:8px;margin:8px 0;flex-wrap:wrap}
#pl-create input{flex:1;min-width:180px;background:var(--pane);color:var(--text);border:1px solid var(--cyan);padding:10px 12px;font:inherit}
/* top bar: hamburger (side drawer) left, la.playa wordmark, 3-dot
   menu right. an app bar, not a page header: sticky to the top, solid
   background, safe-area top padding, thumb-sized buttons. the
   hamburger is a real side drawer sliding in from the left, driven by
   a checkbox (#nav-toggle) so it opens/closes with no javascript —
   the label is the button, the backdrop label closes it, the links
   inside navigate. the 3-dot menu stays a <details> dropdown (that
   pattern is right for it): its items that need js (filter, select
   all) simply do nothing without it, and settings is a plain link. */
.topbar{position:sticky;top:0;z-index:65;display:flex;align-items:center;gap:12px;background:var(--bg);border-bottom:1px solid var(--line);padding:calc(10px + env(safe-area-inset-top)) 16px 10px;margin:0 -16px}
#oz-prompt{display:flex;gap:10px;align-items:center;background:var(--pane);border-bottom:1px solid var(--cyan);padding:8px 16px;font-size:13px}
#oz-prompt span{flex:1}
#oz-prompt button{background:var(--pane);color:var(--cyan);border:1px solid var(--cyan);font:inherit;cursor:pointer;padding:6px 12px;min-height:36px}
#oz-prompt button:hover{border-color:var(--green);color:var(--green)}
#oz-prompt #oz-prompt-x{border-color:var(--line);color:var(--muted);padding:6px 10px}
.wordmark{color:var(--green);font-size:22px;letter-spacing:.04em;flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;animation:flick 9s infinite}
.wordmark:hover{color:var(--green);text-decoration:none}
.wordmark a{color:var(--green);text-decoration:none}
h1.wordmark{margin:0;font-size:22px}
/* narrow screens: the wordmark truncated to "la.play…" at phone width
   (oz, dec 11, 2026) — four 48px header buttons + 12px gaps + padding
   left it ~118px, and wider theme fonts overflow that. tighten the
   bar and shrink the wordmark a step so the whole word fits; buttons
   stay >=44px touch targets. */
@media (max-width:480px){
.topbar{gap:4px;padding-left:12px;padding-right:12px}
.menu-btn,.menu summary{min-width:44px;padding:0 6px}
.wordmark{font-size:18px;letter-spacing:0}
}
.menu{position:relative;flex:none}
.menu summary{list-style:none;cursor:pointer;color:var(--cyan);font-size:22px;line-height:1;min-width:48px;min-height:48px;display:flex;align-items:center;justify-content:center;border:0;background:transparent;padding:0 10px;transition:color .15s,background .15s;-webkit-tap-highlight-color:transparent}
.menu summary::-webkit-details-marker{display:none}
.menu summary:hover{color:var(--green)}
.menu summary:active{background:var(--tint)}
.nav-toggle{position:absolute;opacity:0;pointer-events:none}
.menu-btn{flex:none;cursor:pointer;color:var(--cyan);font-size:22px;line-height:1;min-width:48px;min-height:48px;display:flex;align-items:center;justify-content:center;border:0;background:transparent;padding:0 10px;transition:color .15s,background .15s;-webkit-tap-highlight-color:transparent}
.menu-btn:hover{color:var(--green)}
.menu-btn:active{background:var(--tint)}
#filter-btn .ic{width:24px;height:24px;display:block}
#sel-toggle .ic{width:24px;height:24px;display:block}
#sel-toggle[aria-pressed="true"]{color:var(--green)}
.drawer{position:fixed;top:0;left:0;bottom:0;width:min(320px,86vw);background:var(--pane);border-right:1px solid var(--green);box-shadow:12px 0 32px rgba(0,0,0,.7);z-index:70;padding:8px;transform:translateX(-105%);transition:transform .25s ease;overflow-y:auto}
#nav-toggle:checked ~ .drawer{transform:translateX(0)}
.drawer-backdrop{position:fixed;inset:0;background:rgba(0,0,0,.6);z-index:69;opacity:0;pointer-events:none;transition:opacity .25s ease}
#nav-toggle:checked ~ .drawer-backdrop{opacity:1;pointer-events:auto}
.drawer-close{display:flex;align-items:center;justify-content:flex-end;min-height:48px;color:var(--cyan);cursor:pointer;padding:10px 12px;font-size:22px}
.drawer-close:hover{color:var(--green)}
.drawer a{display:flex;align-items:center;width:100%;min-height:48px;background:none;border:0;border-radius:8px;color:var(--text);font:inherit;font-size:16px;cursor:pointer;padding:10px 12px;text-align:left;text-decoration:none;transition:background .15s,color .15s}
.drawer a:hover{background:var(--tint);color:var(--green);text-decoration:none}
.drawer a:active{background:var(--tint2)}
.menu.dots .drawer{position:absolute;top:calc(100% + 8px);left:auto;right:0;bottom:auto;width:auto;transform:none;background:var(--pane);border:1px solid var(--green);border-radius:12px;box-shadow:0 12px 32px rgba(0,0,0,.7);z-index:70;min-width:280px;max-width:86vw;padding:8px}
.menu.dots[open ] .drawer{animation:menu-in .18s ease}
@keyframes menu-in{from{opacity:0;transform:translateY(-6px)}to{opacity:1;transform:translateY(0)}}
.menu.dots .drawer a,.menu.dots .drawer button{display:flex;align-items:center;width:100%;min-height:48px;background:none;border:0;border-radius:8px;color:var(--text);font:inherit;font-size:16px;cursor:pointer;padding:10px 12px;text-align:left;text-decoration:none;transition:background .15s,color .15s}
.menu.dots .drawer a:hover,.menu.dots .drawer button:hover{background:var(--tint);color:var(--green);text-decoration:none}
.menu.dots .drawer a:active,.menu.dots .drawer button:active{background:var(--tint2)}
.drawer-head{display:block;color:var(--green);font-size:13px;letter-spacing:.08em;padding:8px 12px 4px}
#filter-wrap{margin-top:16px}
#filter-wrap[hidden]{display:none}
#filter{min-height:48px}
/* playlists: the track expander inside each playlist row */
.pl-tracks summary{cursor:pointer;color:var(--cyan);padding:6px 0;min-height:44px;display:flex;align-items:center}
.pl-tracks summary:hover{color:var(--green)}
/* tap feedback: rows press like app list rows, not web links */
ul.tracks li:active,ul.queue li:active{background:var(--tint2)}
button{transition:background .15s,color .15s,border-color .15s}
a{transition:color .15s}
#pl-chooser{position:fixed;left:50%;top:50%;transform:translate(-50%,-50%);background:var(--pane);border:1px solid var(--green);padding:16px;z-index:70;max-width:90vw;width:360px}
#pl-chooser h3{margin:0 0 12px;color:var(--green);font-size:16px}
#pl-chooser ul{list-style:none;margin:0 0 12px;padding:0}
#pl-chooser li{padding:6px 0;border-bottom:1px solid var(--row)}
#pl-chooser li button{background:none;border:0;color:var(--cyan);font:inherit;cursor:pointer;padding:4px 0;text-align:left}
#pl-chooser li button:hover{color:var(--green)}
#pl-chooser .row{display:flex;gap:8px}
#pl-chooser input{flex:1;min-width:0;background:var(--bg);color:var(--text);border:1px solid var(--cyan);padding:8px 10px;font:inherit}
#pl-chooser .close{margin-top:12px;background:var(--pane);color:var(--muted);border:1px solid var(--line-strong);font:inherit;cursor:pointer;padding:6px 12px}
/* tag editor sheet (dec 11, 2026): mobile-first bottom sheet, theme
   tokens only so hub/playa/bbs/terminal all reskin it. */
#tag-sheet{position:fixed;left:50%;bottom:0;transform:translateX(-50%);background:var(--pane);border:1px solid var(--green);border-bottom:0;padding:16px calc(16px + env(safe-area-inset-right)) calc(16px + env(safe-area-inset-bottom));z-index:72;width:min(480px,100vw);max-height:88dvh;overflow-y:auto;box-sizing:border-box}
#tag-sheet h3{margin:0 0 12px;color:var(--green);font-size:16px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
#tag-sheet .tag-field{display:block;margin:0 0 12px}
#tag-sheet .tag-field span{display:block;color:var(--muted);font-size:13px;margin-bottom:4px}
#tag-sheet input[type="text"],#tag-sheet textarea{width:100%;box-sizing:border-box;background:var(--bg);color:var(--text);border:1px solid var(--cyan);padding:10px;font:inherit;min-height:44px}
#tag-sheet textarea{resize:vertical}
#tag-sheet .tag-err{color:var(--pink);margin:0 0 12px}
#tag-sheet .tag-force{display:flex;gap:10px;align-items:center;margin:0 0 14px;cursor:pointer;min-height:44px}
#tag-sheet .tag-force input{accent-color:var(--green);width:20px;height:20px}
#tag-sheet .tag-btns{display:flex;gap:10px}
#tag-sheet .tag-btns button{flex:1;background:var(--pane);color:var(--cyan);border:1px solid var(--cyan);font:inherit;cursor:pointer;padding:10px 14px;min-height:48px}
#tag-sheet .tag-btns button:hover{border-color:var(--green);color:var(--green)}
#tag-sheet .tag-btns button:disabled{color:var(--muted);border-color:var(--line-strong);cursor:default}
/* table rows: the whole row is the tap target, not just the words */
ul.tracks li{display:flex;align-items:center;gap:8px;padding:12px 4px;border-bottom:1px solid var(--row);-webkit-touch-callout:none;-webkit-user-select:none;user-select:none}
/* track-row columns (oz, dec 11, 2026): the title wins. the old grid
   (minmax(0,1fr) auto auto auto) gave artist/source/duration/+ their
   full width first and the title the leftovers — 3-4 chars at phone
   width. now title/artist/source share the flexible space 3:1:1 and
   duration (and the on-suno badge) size to content, so every column
   ellipsizes instead of the title starving. artist/source text is
   capped (180/140px) so wide rows don't balloon them; the leftover
   goes to the title. column visibility is a settings toggle
   (assets/appearance.js, player:columns): hiding a column zeroes its
   track via the --trk-* vars and display:none's the spans, so all 8
   combinations lay out with no template variants. spacing is
   padding-left on the spans, not grid gap, so a hidden (0px) track
   costs no gap. explicit grid-column placement keeps the on-suno
   badge's presence/absence from shifting duration. the + button is
   a flex sibling of the link in the li, outside this grid. */
:root{--trk-artist:minmax(0,1fr);--trk-src:minmax(0,1fr);--trk-dur:auto}
html[data-col-artist="off"]{--trk-artist:0px}
html[data-col-src="off"]{--trk-src:0px}
html[data-col-dur="off"]{--trk-dur:0px}
html[data-col-artist="off"] ul.tracks li .t-artist,html[data-col-artist="off"] ul.queue li .q-artist{display:none}
html[data-col-src="off"] ul.tracks li .src{display:none}
html[data-col-dur="off"] ul.tracks li .dur,html[data-col-dur="off"] ul.queue li .dur{display:none}
ul.tracks li a.t{flex:1;min-width:0;display:grid;grid-template-columns:minmax(0,3fr) var(--trk-src) auto var(--trk-dur);align-items:baseline;color:var(--text)}
ul.tracks li a.t.has-artist{grid-template-columns:minmax(0,3fr) var(--trk-artist) var(--trk-src) auto var(--trk-dur)}
ul.tracks li .t-title{grid-column:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
ul.tracks li .t-artist{grid-column:2;color:var(--muted);font-size:12px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;min-width:0;max-width:180px;padding-left:10px}
ul.tracks li a.t .src{grid-column:2}
ul.tracks li a.t.has-artist .src{grid-column:3}
ul.tracks li a.t .on-suno{grid-column:3}
ul.tracks li a.t.has-artist .on-suno{grid-column:4}
ul.tracks li a.t .dur{grid-column:4}
ul.tracks li a.t.has-artist .dur{grid-column:5}
ul.tracks li a.t:hover{color:var(--green)}
ul.tracks li .dur{color:var(--muted);white-space:nowrap;padding-left:10px}
ul.tracks li .src{color:var(--pink);font-size:12px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;min-width:0;max-width:140px;padding-left:10px}
ul.tracks li .on-suno{color:var(--cyan);font-size:12px;border:1px solid var(--cyan);padding:0 6px;margin-left:10px;white-space:nowrap}
ul.tracks li.playing{background:var(--tint2)}
ul.tracks li.selected{background:var(--tint);outline:1px solid var(--green)}
li.pg-hidden{display:none!important}
/* shared list pager (oz dec 22, 2026): « ‹ page x of y · a–b of n › ».
   sits directly under its list; 44px targets, no sideways scroll. */
.list-pager{display:flex;gap:6px;align-items:center;margin:10px 0}
.list-pager .pager-btn{flex:none;min-width:44px;min-height:44px;background:var(--pane);color:var(--cyan);border:1px solid var(--cyan);font:inherit;cursor:pointer;padding:6px 10px}
.list-pager .pager-btn:hover:not(:disabled){border-color:var(--green);color:var(--green)}
.list-pager .pager-btn:disabled{color:var(--dim);border-color:var(--line);cursor:default}
.list-pager .pager-label{flex:1;min-width:0;text-align:center;color:var(--muted);font-size:14px;overflow-wrap:anywhere}
/* first search match: glyph + outline, never color alone. */
li.pg-match{position:relative;outline:1px solid var(--green);outline-offset:-1px;box-shadow:inset 4px 0 0 var(--green)}
li.pg-match::before{content:"▸";color:var(--green);position:absolute;left:-15px;top:8px}
/* settings page (redesign dec 13, 2026 — oz: native chrome felt
   imported from win3). section cards, label-left/control-right
   rows, custom toggles + range sliders in theme vars so every
   theme reskins it. ids/functionality unchanged. */
/* material roles (dec 13, 2026 pilot): panels / controls /
   separators / headings bind to the --mat-* aliases of the
   canonical material vars (defined at :root above), so the
   settings surface reskins with the theme's material — playa
   dotted, vhs dashed separators + chroma headings, gameboy/lsdj
   3px solid + hard shadow, paper dotted + ruled texture. */
#oz-login,#device-session,#settings,#shortcuts,#keybinds,#library-tags,#storage,#audio,#appearance{
  margin:20px 0;border:var(--mat-panel-border-width) var(--mat-panel-border-style) var(--line-strong);
  border-radius:var(--mat-panel-radius);
  background:var(--pane);background-image:var(--mat-surface-texture);background-size:var(--mat-surface-texture-size);
  padding:18px 20px 14px;box-shadow:var(--mat-panel-shadow)}
#oz-login h2,#device-session h2,#settings h2,#shortcuts h2,#keybinds h2,#library-tags h2,#storage h2,#audio h2,#appearance h2{
  margin:0 0 14px;border:0;padding:0 0 8px;border-bottom:var(--mat-separator-border-width) var(--mat-separator-border-style) var(--line);
  color:var(--green);text-transform:var(--mat-heading-case);letter-spacing:var(--mat-heading-letter-spacing);text-shadow:var(--mat-heading-shadow)}
#oz-login h2::before,#device-session h2::before,#settings h2::before,#shortcuts h2::before,#keybinds h2::before,#library-tags h2::before,#storage h2::before,#audio h2::before,#appearance h2::before{content:"▸ ";color:var(--pink)}
.set-row{margin:0;padding:var(--mat-density-row-padding) 0;display:flex;gap:14px;align-items:center;flex-wrap:wrap;border-bottom:var(--mat-separator-border-width) var(--mat-separator-border-style) var(--line)}
.set-row:last-child{border-bottom:0}
.set-row>label:first-child,.set-row>span:first-child{min-width:150px;color:var(--text)}
.set-row label{cursor:pointer;display:inline-flex;align-items:center;gap:8px}
#oz-login button,#settings button,#keybinds button,#library-tags button,#storage button,#audio button,#appearance button{
  background:transparent;color:var(--cyan);border:var(--mat-control-border-width) var(--mat-control-border-style) var(--cyan);font:inherit;
  cursor:pointer;padding:7px 14px;min-height:38px;text-transform:lowercase}
#oz-login button:hover,#settings button:hover,#keybinds button:hover,#library-tags button:hover,#storage button:hover,#audio button:hover,#appearance button:hover{
  border-color:var(--green);color:var(--green);background:var(--tint)}
/* custom toggle switch for checkboxes */
.set-row input[type=checkbox]{appearance:none;-webkit-appearance:none;width:44px;height:24px;flex:none;
  border:var(--mat-control-border-width) var(--mat-control-border-style) var(--cyan);background:var(--bg);cursor:pointer;position:relative;margin:0;transition:background var(--mat-motion)}
.set-row input[type=checkbox]::after{content:"";position:absolute;top:2px;left:2px;width:18px;height:18px;
  background:var(--cyan);transition:left .15s,background .15s}
.set-row input[type=checkbox]:checked{background:var(--tint);border-color:var(--green)}
.set-row input[type=checkbox]:checked::after{left:22px;background:var(--green)}
.set-row input[type=checkbox]:focus-visible{outline:2px solid var(--pink);outline-offset:2px}
/* radio pills */
.set-row input[type=radio]{appearance:none;-webkit-appearance:none;width:18px;height:18px;flex:none;margin:0;
  border:var(--mat-control-border-width) var(--mat-control-border-style) var(--cyan);border-radius:50%;background:var(--bg);cursor:pointer;position:relative}
.set-row input[type=radio]:checked{border-color:var(--green)}
.set-row input[type=radio]:checked::after{content:"";position:absolute;inset:3px;border-radius:50%;background:var(--green)}
.set-row input[type=radio]:focus-visible{outline:2px solid var(--pink);outline-offset:2px}
/* themed range sliders */
.set-row input[type=range]{appearance:none;-webkit-appearance:none;flex:1 1 160px;max-width:340px;height:24px;background:transparent;cursor:pointer}
.set-row input[type=range]::-webkit-slider-runnable-track{height:4px;background:var(--line-strong)}
.set-row input[type=range]::-webkit-slider-thumb{-webkit-appearance:none;width:18px;height:18px;margin-top:-7px;
  background:var(--bg);border:2px solid var(--green);border-radius:0}
.set-row input[type=range]::-moz-range-track{height:4px;background:var(--line-strong)}
.set-row input[type=range]::-moz-range-thumb{width:14px;height:14px;background:var(--bg);border:2px solid var(--green);border-radius:0}
.set-row input[type=range]:focus-visible{outline:2px solid var(--pink);outline-offset:2px}
.set-row select,.set-row input[type=number],.set-row input[type=text],.set-row input[type=password]{
  background:var(--bg);color:var(--text);border:var(--mat-control-border-width) var(--mat-control-border-style) var(--cyan);font:inherit;padding:8px 10px;min-height:38px}
.set-row select:focus,.set-row input[type=number]:focus{outline:2px solid var(--pink);outline-offset:1px}
#audio .sub,#settings .sub{color:var(--muted);line-height:1.5}
#audio-diagnostics{margin-top:12px;border-top:var(--mat-separator-border-width) var(--mat-separator-border-style) var(--line);padding-top:10px}
#audio-diagnostics summary{cursor:pointer;color:var(--cyan);text-transform:lowercase;padding:6px 0}
@media (max-width:600px){
  #oz-login,#device-session,#settings,#shortcuts,#keybinds,#library-tags,#storage,#audio,#appearance{padding:14px 14px 10px}
  .set-row{gap:10px}
  .set-row>label:first-child,.set-row>span:first-child{min-width:0;flex:1 1 100%}
  .set-row input[type=range]{max-width:none}
}
/* eq v2 (dec 13): graphic bands + parametric canvas */
#eq-bands{display:flex;gap:4px;overflow-x:auto;padding:8px 2px;align-items:flex-end}
.eq-band{display:flex;flex-direction:column;align-items:center;gap:4px;min-width:34px}
.eq-band-val{font-size:11px;color:var(--muted)}
.eq-band-freq{font-size:11px;color:var(--cyan)}
.eq-band-slider{writing-mode:vertical-lr;direction:rtl;width:24px;height:140px;accent-color:var(--green);cursor:pointer}
#eq-band-count{width:64px;background:var(--pane);color:var(--fg,inherit);border:var(--mat-control-border-width) var(--mat-control-border-style) var(--cyan);font:inherit;padding:4px 6px}
#eq-canvas{width:100%;max-width:640px;height:auto;background:var(--pane);border:var(--mat-panel-border-width) var(--mat-panel-border-style) var(--line-strong);border-radius:var(--mat-panel-radius);touch-action:none;cursor:crosshair}
.eq-filter-chip.sel{border-color:var(--green);color:var(--green)}
@media (max-width:600px){.eq-band-slider{height:110px}.eq-band{min-width:30px}}

/* custom keybinds editor (assets/keybinds.js renders the rows) */
#keybinds{margin:24px 0;border:var(--mat-panel-border-width) var(--mat-panel-border-style) var(--line-strong);padding:12px 16px}
#keybinds h2{margin:0 0 8px;border:0}
.kb-row{display:flex;gap:12px;align-items:center;flex-wrap:wrap;margin:8px 0}
.kb-label{width:190px;color:var(--muted)}
.kb-binds{display:flex;gap:6px;flex-wrap:wrap}
.kb-chip{display:inline-flex}
.kb-chip button{background:var(--pane);color:var(--cyan);border:var(--mat-control-border-width) var(--mat-control-border-style) var(--cyan);font:inherit;cursor:pointer;padding:4px 10px;min-height:32px}
.kb-chip button:hover{border-color:var(--green);color:var(--green)}
.kb-chip .kb-del{border-left:0;color:var(--red)}
.kb-chip.kb-capturing button{border-color:var(--red);color:var(--red)}
.kb-add,.kb-reset{background:transparent;color:var(--muted);border:var(--mat-control-border-width) var(--mat-control-border-style) var(--line-strong);font:inherit;cursor:pointer;padding:4px 10px;min-height:32px}
.kb-add:hover,.kb-reset:hover{border-color:var(--green);color:var(--green)}
.kb-fixed-note{color:var(--muted);font-size:12px}
.kb-warn{color:var(--red)}
.kb-warn button{background:var(--pane);color:var(--cyan);border:var(--mat-control-border-width) var(--mat-control-border-style) var(--cyan);font:inherit;cursor:pointer;padding:4px 10px;min-height:32px;margin-left:8px}
.kb-reset-all{background:var(--pane);color:var(--cyan);border:var(--mat-control-border-width) var(--mat-control-border-style) var(--cyan);font:inherit;cursor:pointer;padding:6px 12px;min-height:36px;margin-top:8px}
.kb-reset-all:hover{border-color:var(--green);color:var(--green)}
/* font + theme picker (shared selector component mounts here;
   assets/appearance.js wires the mount + living-bg toggle) */
#appearance{margin:24px 0;border:var(--mat-panel-border-width) var(--mat-panel-border-style) var(--line-strong);padding:12px 16px}
#appearance h2{margin:0 0 8px;border:0}
/* full-screen player overlay — jetaudio-like: back nav on top, song
   info + art in the middle (scrolls), controls anchored to the bottom
   and always visible. the queue is NOT listed here: it lives in the
   slide-up sheet, opened from the queue button in the bottom bar. */
#fs{position:fixed;inset:0;background:var(--bg);z-index:80;display:flex;flex-direction:column;overscroll-behavior:contain}
#fs .fs-top{padding:calc(16px + env(safe-area-inset-top)) 16px 0;max-width:640px;width:100%;margin:0 auto}
#fs .fs-mid{flex:1;overflow-y:auto;overscroll-behavior:contain;padding:0 16px;max-width:640px;width:100%;margin:0 auto}
#fs .fs-bottom{flex:none;border-top:1px solid var(--cyan);background:var(--pane);padding:12px 16px calc(12px + env(safe-area-inset-bottom));max-width:640px;width:100%;margin:0 auto}
html.fs-open,html.fs-open body{overflow:hidden}
#fs-close{background:var(--pane);color:var(--cyan);border:1px solid var(--cyan);font:inherit;cursor:pointer;padding:8px 16px;min-height:44px}
.fs-art{position:relative;margin:20px 0;padding:32px 16px;text-align:center;overflow:hidden}
.fs-art img{display:block;max-width:100%;max-height:38vh;margin:0 auto}
.fs-art span{display:block;font-size:clamp(28px,7vw,44px);color:var(--green);letter-spacing:.02em;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;animation:flick 9s infinite}
#fs h2{border:0;margin:8px 0 4px;font-size:clamp(20px,5vw,28px)}
.fs-controls{display:flex;gap:4px;align-items:center;justify-content:space-between;margin:12px 0}
.fs-controls button{background:transparent;color:var(--cyan);border:0;cursor:pointer;min-width:52px;min-height:52px;padding:6px;display:flex;align-items:center;justify-content:center}
.fs-controls button:hover{color:var(--green)}
.fs-controls button.on{color:var(--on-cyan);background:var(--cyan)}
.fs-controls .ic{width:28px;height:28px;display:block}
#fs-play{min-width:72px;min-height:72px;background:var(--green);color:var(--on-green)}
#fs-play:hover{background:var(--cyan);color:var(--on-cyan)}
#fs-play .ic{width:38px;height:38px}
#fs-play .ic[hidden]{display:none}
#fs-repeat{position:relative}
#fs-repeat .rep-one{position:absolute;top:2px;right:8px;font-size:12px;line-height:1;font-weight:700}
.fs-seek{height:44px}
#fs-share,#fs-copy,#fs-remix{background:var(--pane);color:var(--cyan);border:1px solid var(--cyan);font:inherit;cursor:pointer;padding:10px 16px;min-height:48px}
#fs-share:hover,#fs-copy:hover,#fs-remix:hover{border-color:var(--green);color:var(--green)}
#fs .fs-top{display:flex;justify-content:space-between;align-items:center}
#fs-queue-btn{background:var(--pane);color:var(--cyan);border:1px solid var(--cyan);cursor:pointer;min-width:48px;min-height:48px;border-radius:50%;display:flex;align-items:center;justify-content:center;padding:0}
#fs-queue-btn:hover{border-color:var(--green);color:var(--green)}
#fs-queue-btn .ic{width:24px;height:24px;display:block}
#fs-viz{position:absolute;inset:0;width:100%;height:100%;border:0;pointer-events:none;z-index:0}
#fs .fs-top,#fs .fs-mid,#fs .fs-bottom,#fs .fs-viz-ctl{position:relative;z-index:1}
#fs.viz-on .fs-art #fs-art-img,#fs.viz-on .fs-art #fs-art-title{display:none}
#fs.viz-on .fs-art{min-height:38vh}
.fs-top-btns{display:flex;gap:12px;align-items:center}
#fs-viz-btn{background:var(--pane);color:var(--cyan);border:1px solid var(--cyan);cursor:pointer;min-width:48px;min-height:48px;border-radius:50%;display:flex;align-items:center;justify-content:center;padding:0}
#fs-viz-btn:hover{border-color:var(--green);color:var(--green)}
#fs-viz-btn[aria-pressed="true"]{border-color:var(--green);color:var(--green)}
#fs-viz-btn .ic{width:24px;height:24px;display:block}
.fs-viz-ctl{display:flex;gap:10px;align-items:center;padding:2px 16px 8px;font-size:13px;flex-wrap:wrap;max-width:640px;width:100%;margin:0 auto}
#fs:not(.viz-on) .fs-viz-ctl{display:none}
.fs-viz-ctl label{color:var(--muted)}
.fs-viz-ctl select{background:var(--pane);color:var(--text);border:1px solid var(--line);font:inherit;padding:6px 8px;min-height:36px}
.fs-viz-ctl input[type="range"]{accent-color:var(--green);width:120px}
.fs-viz-ctl .fs-viz-sens-val{color:var(--muted);min-width:3ch}
#fs-viz-fs-btn{background:var(--pane);color:var(--cyan);border:1px solid var(--cyan);cursor:pointer;min-width:44px;min-height:36px;border-radius:4px;display:flex;align-items:center;justify-content:center;padding:0 8px}
#fs-viz-fs-btn:hover{border-color:var(--green);color:var(--green)}
#fs-viz-fs-btn[aria-pressed="true"]{border-color:var(--green);color:var(--green)}
#fs-viz-fs-btn .ic{width:20px;height:20px;display:block}
#fs-viz-fs-exit{display:none;position:absolute;top:calc(12px + env(safe-area-inset-top));right:12px;z-index:2;background:rgba(0,0,0,.6);color:#fff;border:1px solid rgba(255,255,255,.5);border-radius:50%;width:48px;height:48px;cursor:pointer;font-size:20px;align-items:center;justify-content:center}
#fs.viz-fs #fs-viz-fs-exit{display:flex}
#fs .fs-bottom .jp-time{margin:0 0 4px}
/* queue sheet: a bottom sheet, hidden unless engaged. slides up from
   the bottom, sits above the full-screen player so it can open from
   there too. the list scrolls inside; the handle chevron dismisses it,
   as does the backdrop. */
#qs-backdrop{position:fixed;inset:0;background:rgba(0,0,0,.6);z-index:84}
#qsheet{position:fixed;left:0;right:0;bottom:0;max-height:78dvh;background:var(--pane);border-top:1px solid var(--green);z-index:85;display:flex;flex-direction:column;transform:translateY(102%);transition:transform .25s ease;padding-bottom:env(safe-area-inset-bottom)}
#qsheet.open{transform:translateY(0)}
#qsheet .qs-handle{text-align:center;padding:4px 0 0}
#qs-close{background:none;border:0;color:var(--cyan);font:inherit;font-size:22px;cursor:pointer;padding:4px 24px;min-height:36px}
#qs-close .ic{width:22px;height:22px;display:block;margin:0 auto}
#qsheet .qs-head{max-width:640px;width:100%;margin:0 auto;padding:0 16px}
#qsheet .qs-head h2{border:0;margin:0 0 4px;font-size:clamp(20px,5vw,28px)}
#qs-open-player,#qs-clear{background:var(--pane);color:var(--cyan);border:1px solid var(--cyan);font:inherit;cursor:pointer;padding:8px 14px;min-height:44px}
#qs-open-player:hover,#qs-clear:hover{border-color:var(--green);color:var(--green)}
#qs-list{flex:1;overflow-y:auto;max-width:640px;width:100%;margin:0 auto;padding:0 16px 16px}
/* queue rows: the same table as the track lists */
ul.queue{list-style:none;margin:0;padding:0}
ul.queue li{display:flex;align-items:center;gap:8px;padding:12px 4px;border-bottom:1px solid var(--row);-webkit-touch-callout:none;-webkit-user-select:none;user-select:none}
ul.queue li.selected{background:var(--pane2);outline:1px solid var(--pink)}
ul.queue li a.t{flex:1;min-width:0;display:grid;grid-template-columns:minmax(0,3fr) var(--trk-artist) var(--trk-dur);align-items:baseline;color:var(--text)}
ul.queue li a.t:hover{color:var(--green)}
ul.queue li .t-title{grid-column:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
ul.queue li .q-artist{grid-column:2;color:var(--muted);font-size:12px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;min-width:0;max-width:180px;padding-left:10px}
ul.queue li .dur{grid-column:3;color:var(--muted);white-space:nowrap;padding-left:10px}
ul.queue li.playing{background:var(--tint2)}
ul.queue li.playing a.t{color:var(--green)}
ul.queue li.played a.t{color:var(--muted)}
/* albums */
.album-list{list-style:none;margin:0;padding:0}
.album-list li{padding:8px 0;border-bottom:1px solid var(--row);display:flex;gap:10px;align-items:baseline;flex-wrap:wrap}
.album-list li .count{color:var(--cyan);font-size:14px}
.album-list li .artist{color:var(--muted);font-size:14px}
.album-cover{max-width:320px;border:1px solid var(--green);margin:16px 0;display:block}
/* now-playing badge: a compact card — cover big, title + artist, a
   playing/paused dot. measured glitch: one hard teal shadow and one
   pulsing green dot while playing, nothing else moving. */
.now-badge{max-width:420px;border:1px solid var(--cyan);background:var(--pane);padding:16px;box-shadow:6px 6px 0 color-mix(in srgb,var(--cyan) 18%,transparent);margin:16px 0}
.now-badge .album-cover{width:100%;max-width:none;margin:0 0 12px}
.now-badge h2{margin:0 0 4px;font-size:22px;line-height:1.2}
.now-badge .sub{margin:0 0 8px}
.now-badge .meta{margin:8px 0 0}
.now-art-ph{aspect-ratio:1/1;display:flex;align-items:center;justify-content:center;border:var(--mat-panel-border-width) var(--mat-panel-border-style) var(--line-strong);color:var(--dim);font-size:64px;margin:0 0 12px}
.now-dot{display:inline-block;width:9px;height:9px;border-radius:50%;background:var(--dim);vertical-align:1px;margin-right:6px}
.now-dot.now-playing{background:var(--green);animation:nowpulse 1.6s ease-in-out infinite}
@keyframes nowpulse{0%,100%{opacity:1}50%{opacity:.3}}
/* remote control page: same compact card as the now badge, plus big
   touch targets — this page is driven from a phone, one thumb. */
.remote{max-width:420px;margin:16px 0}
.remote-controls{display:grid;grid-template-columns:repeat(3,1fr);gap:10px;margin:16px 0}
.remote-btn{background:var(--pane);color:var(--text);border:1px solid var(--cyan);font:inherit;font-size:18px;cursor:pointer;padding:14px 8px;min-height:56px}
.remote-btn[aria-pressed="true"]{background:var(--green);color:var(--on-green);border-color:var(--green)}
#remote-volume{width:100%;margin:8px 0;min-height:44px}
.remote-row{display:flex;gap:10px;align-items:center;flex-wrap:wrap;margin:16px 0}
.remote-row input{flex:1;min-width:160px;background:var(--pane);color:var(--text);border:1px solid var(--cyan);padding:12px;font:inherit}
.remote-row button{background:var(--green);color:var(--on-green);border:0;font:inherit;font-weight:700;cursor:pointer;padding:12px 18px;min-height:48px}
/* login forms (/settings/, /remote/, /add/): stacked label + field
   rows, large inputs, in the site's own chrome. the username field
   is hidden again (dec 10, 2026) — the visible-username autofill
   experiment did not make bitwarden fill, it only offered copy, so
   it was reverted; the large-input styling was kept because oz
   likes it. */
.login-form{display:flex;flex-direction:column;gap:8px;max-width:420px;margin:16px 0}
.login-form label{color:var(--muted);font-size:14px}
.login-form input{background:var(--pane);color:var(--text);border:1px solid var(--cyan);padding:12px;font:inherit;min-height:48px}
.login-form button{align-self:flex-start;background:var(--pane);color:var(--cyan);border:1px solid var(--cyan);font:inherit;font-weight:700;cursor:pointer;padding:12px 18px;min-height:48px}
.login-form button:hover{border-color:var(--green);color:var(--green)}
/* add page: search + download queue + disk */
#add-disk{border:var(--mat-panel-border-width) var(--mat-panel-border-style) var(--line-strong);border-radius:var(--mat-panel-radius);padding:12px 16px;margin:16px 0;max-width:640px}
#add-disk .bar{height:10px;background:var(--pane2);margin:8px 0}
#add-disk .bar i{display:block;height:100%;background:var(--green)}
#add-delegates{max-width:640px;margin:0 0 16px}
#add-delegates:empty{display:none}
#add-delegates .delegate-line{margin:2px 0;color:var(--muted);font-size:14px;overflow-wrap:anywhere}
#add-delegates .delegate-line.offline{opacity:.55}
#add-delegates .delegate-name{color:var(--text)}
#add-delegates .delegate-wall.suspect,#add-delegates .delegate-wall.cooldown{color:var(--amber)}
#add-delegates .delegate-wall.walled{color:var(--pink)}
#add-search{display:flex;gap:8px;flex-wrap:wrap;margin:16px 0;max-width:640px}
#add-search input{flex:1;min-width:200px;background:var(--pane);color:var(--text);border:1px solid var(--cyan);padding:10px 12px;font:inherit}
#add-search button{background:var(--green);color:var(--on-green);border:0;font:inherit;font-weight:700;cursor:pointer;padding:10px 16px;min-height:44px}
#add-results{max-width:640px}
#add-results .r-sec h3{color:var(--cyan);font-size:16px;margin:24px 0 4px}
#add-results .r-list{list-style:none;margin:0;padding:0}
#add-results .r-list li{display:flex;gap:12px;align-items:center;padding:10px 0;border-bottom:1px solid var(--row);cursor:default}
#add-results .r-list li.sel{background:var(--tint2)}
#add-results img{width:96px;height:54px;object-fit:cover;flex:none;border:1px solid var(--line)}
#add-results .r-meta{flex:1;min-width:0}
#add-results .r-title{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
#add-results .r-sub{color:var(--muted);font-size:12px}
#add-results .r-list button{background:var(--pane);color:var(--cyan);border:1px solid var(--cyan);font:inherit;cursor:pointer;padding:8px 14px;min-height:44px;flex:none}
#add-results .r-list button:disabled{color:var(--dim);border-color:var(--line-strong);cursor:default}
#add-results .r-more{background:var(--pane);color:var(--cyan);border:1px solid var(--cyan);font:inherit;cursor:pointer;padding:10px 16px;min-height:44px;margin:12px 0}
#add-results .r-more:disabled{color:var(--dim);border-color:var(--line-strong);cursor:default}
#add-results .r-empty{color:var(--muted);font-size:14px;padding:8px 0}
#add-selbar{display:flex;gap:10px;align-items:center;flex-wrap:wrap;margin:12px 0;max-width:640px;padding:10px 12px;border:1px solid var(--pink);background:var(--pane)}
#add-selbar button{background:var(--pane);color:var(--cyan);border:1px solid var(--cyan);font:inherit;cursor:pointer;padding:8px 14px;min-height:44px}
#add-select-toggle{background:var(--pane);color:var(--cyan);border:1px solid var(--cyan);font:inherit;cursor:pointer;padding:8px 14px;min-height:44px;margin:12px 0}
#add-queue-list{list-style:none;margin:0;padding:0;max-width:640px}
#add-queue-list li{padding:8px 0;border-bottom:1px solid var(--row);display:flex;gap:10px;align-items:center;flex-wrap:wrap}
#add-queue-list .st{font-size:12px;padding:1px 8px;border:1px solid var(--cyan);color:var(--cyan);white-space:nowrap}
#add-queue-list .st.failed{border-color:var(--pink);color:var(--pink)}
#add-queue-list .st.done{border-color:var(--green);color:var(--green)}
#add-queue-list .st.downloading{border-color:var(--amber);color:var(--amber)}
#add-queue-list .st.tagging{border-color:var(--cyan);color:var(--cyan)}
#add-queue-list .st.cancelling{border-color:var(--amber);color:var(--amber)}
#add-queue-list button{background:var(--pane);color:var(--cyan);border:1px solid var(--cyan);font:inherit;cursor:pointer;padding:8px 14px;min-height:44px;flex:none}
#add-queue-list button:disabled{color:var(--dim);border-color:var(--line-strong);cursor:default}
ul.tracks li button.r-del{background:var(--pane);color:var(--pink);border:1px solid var(--pink);font:inherit;cursor:pointer;padding:8px 14px;min-height:44px;flex:none}
ul.tracks li button.r-del:disabled{color:var(--dim);border-color:var(--line-strong);cursor:default}
#add-clear-done{background:var(--pane);color:var(--cyan);border:1px solid var(--cyan);font:inherit;cursor:pointer;padding:8px 14px;min-height:44px;margin:12px 0}
#add-clear-done:disabled{color:var(--dim);border-color:var(--line-strong);cursor:default}
#add-history-list{list-style:none;margin:0;padding:0;max-width:640px}
#add-history-list li{padding:8px 0;border-bottom:1px solid var(--row);display:flex;gap:10px;align-items:center;flex-wrap:wrap}
#add-history-list .st{font-size:12px;padding:1px 8px;border:1px solid var(--green);color:var(--green);white-space:nowrap}
#add-skipped-deleted{max-width:640px}
#add-skipped-deleted .r-deleted-list{list-style:none;margin:0;padding:0}
#add-skipped-deleted .r-deleted-row{display:flex;gap:10px;align-items:center;flex-wrap:wrap;padding:8px 0;border-bottom:1px solid var(--row)}
#add-skipped-deleted .r-deleted-name{flex:1;min-width:0;color:var(--amber)}
#add-skipped-deleted button.r-redownload{background:var(--pane);color:var(--cyan);border:1px solid var(--cyan);font:inherit;cursor:pointer;padding:8px 14px;min-height:44px;flex:none}
#add-skipped-deleted button.r-redownload:disabled{color:var(--dim);border-color:var(--line-strong);cursor:default}
#add-pass{border:var(--mat-panel-border-width) var(--mat-panel-border-style) var(--pink);border-radius:var(--mat-panel-radius);padding:16px;margin:16px 0;max-width:640px}
#add-pass input{background:var(--pane);color:var(--text);border:1px solid var(--pink);padding:10px 12px;font:inherit;margin-right:8px}
#add-pass button{background:var(--pink);color:var(--on-pink);border:0;font:inherit;font-weight:700;cursor:pointer;padding:10px 16px;min-height:44px}
/* context menu + toast + multi-select bar */
#ctx{position:fixed;z-index:90;background:var(--pane);border:1px solid var(--green);padding:8px;min-width:240px;max-width:90vw}
#ctx h3{margin:0 0 8px;color:var(--green);font-size:14px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
#ctx button{display:block;width:100%;background:none;border:0;color:var(--text);font:inherit;cursor:pointer;padding:10px 8px;text-align:left}
#ctx button:hover{background:var(--tint);color:var(--green)}
#ctx button:disabled{color:var(--dim);cursor:default}
#toast{position:fixed;left:50%;bottom:88px;transform:translateX(-50%);background:var(--pane);border:1px solid var(--cyan);color:var(--text);padding:10px 16px;z-index:95;max-width:90vw}
#selbar{position:fixed;left:0;right:0;bottom:0;background:var(--pane);border-top:1px solid var(--pink);padding:10px 16px calc(10px + env(safe-area-inset-bottom));display:flex;gap:10px;align-items:center;z-index:65;flex-wrap:wrap}
#selbar button{background:var(--pane);color:var(--cyan);border:1px solid var(--cyan);font:inherit;cursor:pointer;padding:8px 14px;min-height:44px}
#selbar button:hover{border-color:var(--green);color:var(--green)}
#selbar .sel-count{flex:1;color:var(--text)}
/* offline downloads + local files (stage 3, Dec 11, 2026): saved
   badge on rows, list meta/remove, drop zone. theme tokens only,
   so hub/playa/bbs/terminal all reskin these for free. */
.dl-badge{flex:none;color:var(--green);border:1px solid var(--green);padding:0 6px;font-size:12px;white-space:nowrap}
.dl-badge.cached{color:var(--cyan);border-color:var(--cyan);font-style:italic}
.dl-meta{flex:none;color:var(--muted);font-size:12px;white-space:nowrap}
.dl-remove{background:var(--pane);color:var(--cyan);border:1px solid var(--cyan);font:inherit;cursor:pointer;padding:6px 12px;min-height:44px;flex:none}
.dl-remove:hover{border-color:var(--green);color:var(--green)}
ul.tracks li.dl-missing a.t{color:var(--muted)}
ul.tracks li.dl-missing .dl-meta{color:var(--amber)}
.offline-actions{display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin:16px 0}
.offline-actions button{background:var(--pane);color:var(--cyan);border:1px solid var(--cyan);font:inherit;cursor:pointer;padding:8px 14px;min-height:44px}
.offline-actions button:hover{border-color:var(--green);color:var(--green)}
.offline-actions button.danger{color:var(--pink);border-color:var(--pink)}
#local-drop{border:2px var(--mat-panel-border-style) var(--line-strong);border-radius:var(--mat-panel-radius);padding:28px 16px;margin:16px 0;text-align:center;color:var(--muted)}
#local-drop.dragging{border-color:var(--green);color:var(--green);background:var(--tint)}
#local-drop label{color:var(--cyan);cursor:pointer;text-decoration:underline;min-height:44px;display:inline-flex;align-items:center}
#local-input{max-width:100%;color:var(--text);font:inherit;margin-top:10px}
#fs-download{background:var(--pane);color:var(--cyan);border:1px solid var(--cyan);font:inherit;cursor:pointer;padding:6px 12px;min-height:44px}
#fs-download:hover{border-color:var(--green);color:var(--green)}
.sort-bar{display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin:12px 0}
.sort-bar label{color:var(--muted)}
.sort-bar select,.sort-bar button{background:var(--pane);color:var(--cyan);border:1px solid var(--cyan);font:inherit;cursor:pointer;padding:8px 12px;min-height:44px}
.sort-bar button:hover{border-color:var(--green);color:var(--green)}
.group-download{background:var(--pane);color:var(--cyan);border:1px solid var(--cyan);font:inherit;cursor:pointer;padding:8px 14px;min-height:44px;margin:12px 0}
.group-download:hover{border-color:var(--green);color:var(--green)}
body.selecting #nowbar{bottom:64px}
/* while selecting, the 64px selection bar sits under the now-playing
   bar, so the padding has to clear both. */
body.selecting{padding-bottom:calc(252px + env(safe-area-inset-bottom))}
body.selecting #toast{bottom:152px}
.artist-list{list-style:none;margin:0;padding:0}
.artist-list li{padding:8px 0;border-bottom:1px solid var(--row);display:flex;gap:10px;align-items:baseline}
.artist-list li .count{color:var(--cyan);font-size:14px}
/* artist rows on the index: the name is the link to the artist page;
   the chevron (added by index-player.js) expands the artist's tracks
   inline under the row, without leaving the page. */
ul.artist-rows{list-style:none;margin:0;padding:0}
ul.artist-rows li{padding:0;border-bottom:1px solid var(--row)}
ul.artist-rows li a{display:flex;gap:10px;align-items:baseline;padding:8px 4px;color:var(--text)}
ul.artist-rows li a:hover{color:var(--green);text-decoration:none}
ul.artist-rows li a .count{color:var(--cyan);font-size:14px}
.artist-row-head{display:flex;gap:2px;align-items:flex-start}
.artist-row-head a{flex:1;min-width:0}
.artist-expand{flex:none;width:32px;height:32px;margin-top:1px;background:none;border:1px solid var(--line);border-radius:8px;color:var(--cyan);font-size:17px;line-height:1;cursor:pointer;padding:0}
.artist-expand:hover{border-color:var(--green);color:var(--green)}
.artist-expand[aria-expanded="true"]{color:var(--green);border-color:var(--cyan)}
ul.artist-rows li ul.artist-tracks{margin:0 0 4px;padding-left:34px}
/* lyrics: track pages + the full-screen player panel. plain text,
   pre-wrapped, readable — never a placeholder when there are none. */
.lyrics{margin:24px 0;max-width:640px}
.lyrics h2{margin:0 0 8px}
.lyrics pre{white-space:pre-wrap;word-wrap:break-word;margin:0;color:var(--text);font:inherit;font-size:14px;line-height:1.6}
#fs-lyrics{margin:16px 0 24px;border-top:1px solid var(--line);padding-top:12px}
#fs-lyrics h2{border:0;margin:0 0 8px;font-size:16px}
#fs-lyrics pre{white-space:pre-wrap;word-wrap:break-word;margin:0;color:var(--text);font:inherit;font-size:14px;line-height:1.6;max-height:40vh;overflow-y:auto}
/* desktop layout: at >=1024px the player stops being a narrow phone
   column and uses the screen. below 1024px NOTHING in this block
   applies — the mobile layout is exactly as-is. 1024px is the
   laptop/tablet-landscape boundary: phones and portrait tablets
   (ipad portrait is 820px) stay mobile; laptops and landscape tablets
   get the wide layout. a second step at 1440px widens further and
   adds a third track column. */
@media (min-width:1024px){
body{max-width:1200px}
#filter{max-width:720px}
/* library: rows flow into two independent columns instead of one long
   strip. css columns, not grid: grid rows are shared, so expanding
   one artist stretched its row and left huge gaps in the other
   columns (oz, dec 13 2026). columns expand only their own stack.
   nested lists stay single-column: the inline artist expansion sits
   inside a row and is too narrow to split. */
ul.tracks{columns:2;column-gap:32px}
ul.tracks>li{break-inside:avoid}
ul.artist-rows ul.tracks{columns:1}
ul.artist-rows{columns:2;column-gap:32px}
ul.artist-rows>li{break-inside:avoid}
.album-list{columns:2;column-gap:32px}
.album-list>li{break-inside:avoid}
/* full-screen player: wider, art and info side by side. the art takes
   the left column and spans all rows; title, artist, buttons and
   lyrics stack in the right one. controls stay anchored at the bottom. */
#fs .fs-top,#fs .fs-mid,#fs .fs-bottom,#fs .fs-viz-ctl{max-width:1100px}
#fs .fs-seek{max-width:none}
#fs .fs-mid{display:grid;grid-template-columns:minmax(0,5fr) minmax(0,7fr);column-gap:32px;align-items:center;align-content:safe center}
/* art panel: clamp to its grid track — aspect-ratio:1/1 from
   min-height:56vh otherwise outgrows the 5fr column on wide screens,
   and the viz iframe (which fills the panel's border box) then
   reaches into the lyrics column. max-width bends the ratio a
   little; the 32px column gap stays intact. */
#fs .fs-mid .fs-art{grid-row:1 / span 4;grid-column:1;margin:8px 0;aspect-ratio:1/1;min-height:56vh;max-width:100%;display:flex;flex-direction:column;align-items:center;justify-content:center}
#fs .fs-mid .fs-art span{min-width:0;max-width:100%}
.fs-art img{max-height:56vh}
#fs-lyrics pre{max-height:56vh}
/* queue: a right side panel instead of a bottom sheet. when it is open
   the player and the now-playing bar narrow to the space beside it
   (html.qs-open, set by openSheet/closeSheet) so no control slides
   under the panel. the panel width expression must match in both
   places. */
#qsheet{left:auto;right:0;top:0;bottom:0;width:min(420px,36vw);max-height:none;border-top:0;border-left:1px solid var(--green);transform:translateX(102%);padding-bottom:0}
#qsheet.open{transform:translateX(0)}
#qsheet .qs-head,#qs-list{max-width:none}
html.qs-open #fs{right:min(420px,36vw)}
html.qs-open #nowbar{right:min(420px,36vw)}
}
@media (min-width:1440px){
body{max-width:1440px}
ul.tracks{columns:3}
ul.artist-rows{columns:3}
.album-list{columns:3}
#fs .fs-top,#fs .fs-mid,#fs .fs-bottom,#fs .fs-viz-ctl{max-width:1280px}
}
/* fullscreen visualizer: not full-bleed (the viz behind everything) —
   the art panel itself goes fixed over the whole viewport, covering
   every other control, while the audio keeps playing. a css overlay,
   not the fullscreen api: ios safari only offers fullscreen for
   <video>, so the api would do nothing on oz's phone. the selector
   matches the desktop art rule's specificity and sits after every
   media query, so it beats the desktop margin/min-height/ratio.
   stacking-context trap (caught dec 10, 2026, live browser): .fs-mid
   is position:relative + z-index:1, so it IS a stacking context, and
   the panel's z-index:10 only competes inside it. .fs-bottom is also
   z-index:1 but later in the dom, so it painted above the whole
   .fs-mid subtree — the panel was full-viewport all along, the
   transport just painted over it. the fix is to lift .fs-mid itself
   above .fs-bottom while viz-fs is on; the panel then covers
   everything, since it is opaque and fills the viewport. */
#fs.viz-fs .fs-mid .fs-art{position:fixed;inset:0;z-index:10;margin:0;padding:0;min-height:0;max-width:none;aspect-ratio:auto;background:#000}
#fs.viz-fs .fs-mid{z-index:20}
/* radio bar (dec 16 2026): stream (default) / direct mode surface,
   injected after .topbar by initRadioBar. theme vars only, wraps on
   narrow screens, in-flow so it can never cover the library. */
#radio-bar{display:flex;flex-wrap:wrap;align-items:center;gap:8px;margin:10px 0 4px;padding:8px 10px;border:1px solid var(--line);background:var(--pane);font-size:14px}
#radio-bar .radio-label{color:var(--pink)}
#radio-bar .radio-modes{display:inline-flex;border:1px solid var(--line-strong)}
#radio-bar button{background:none;border:0;color:var(--text);font:inherit;cursor:pointer;padding:4px 10px}
#radio-bar button:hover{color:var(--green);background:var(--tint)}
#radio-bar .radio-modes button[aria-pressed="true"]{background:var(--tint2);color:var(--green)}
#radio-bar #radio-play{border:1px solid var(--green);color:var(--green)}
#radio-bar #radio-prev,#radio-bar #radio-next{color:var(--cyan)}
#radio-bar button:disabled{opacity:.45;cursor:default}
#radio-bar button:disabled:hover{color:inherit;background:none}
#radio-bar[data-phase="announcing"] .radio-now,#radio-bar[data-phase="crossfading"] .radio-now{color:var(--green)}
#radio-bar .radio-now{color:var(--muted);flex:1 1 160px;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
#radio-bar #radio-pls{color:var(--cyan)}
"""
os.makedirs(os.path.join(SRC, "assets"), exist_ok=True)
with open(os.path.join(SRC, "assets/style.css"), "w") as f:
    f.write(CSS)

# ---- shared head -------------------------------------------------------
# theme state pre-paint, two scripts, both local and synchronous:
# 1. the shared boot snippet (assets/theme-boot.js, vendored verbatim
#    from themes.casuconsulto.click/boot-snippet.txt — regenerate by
#    re-fetching that url when definitions change) reads the
#    casu-theme cookie and sets data-theme/data-palette/data-font on
#    <html>. config rides on the script tag: host la.playa, the full
#    16-theme catalogue (dec 13, 2026 parity + lsdj/nanoloop from
#    trackist), all 21 vendored font slugs, hub default. a cookie
#    pick outside the catalogue falls back to hub, cookie preserved.
# 2. the legacy/columns script: with no casu-theme cookie yet, the
#    pre-adoption player:* keys paint the stored pick (the adoption
#    shim in assets/appearance.js transcribes them into the cookie
#    on first load; bbs navy paints as ansi, its central name).
#    track-row column visibility (player:columns) rides along the
#    same way: a hidden column becomes data-col-<name>="off" before
#    first paint, and the row css zeroes that track (--trk-* vars).
with open(os.path.join(SRC, "assets/theme-boot.js")) as _f:
    _BOOT_BODY = _f.read().strip()
BOOT_SCRIPT = ('<script data-host="la.playa" data-default-theme="hub" '
               'data-themes="hub,phosphor,terminal,bbs,classic,gameboy,c64,vhs,paper,midnight,synthwave,studio,helm,playa,lsdj,nanoloop" '
               'data-fonts="gohu,hack,3270,bigblueterm,daddytimemono,'
               'departuremono,fantasquesansm,heavydata,hurmit,'
               'iosevkatermslab,lekton,monofur,monoid,mononoki,mplus,'
               'opendyslexic,profont,proggyclean,shuretechmono,'
               'terminess,system">\n' + _BOOT_BODY + '\n</script>')
LEGACY_SCRIPT = """<script>try{var d=document.documentElement;if(document.cookie.indexOf('casu-theme=')<0){var f=localStorage.getItem('player:font');if(f)d.dataset.font=f;var t=localStorage.getItem('player:theme');if(t)d.dataset.theme=t;var p=localStorage.getItem('player:palettes');var pal='';if(p){try{var m=JSON.parse(p);if(m&&m[t||'hub'])pal=m[t||'hub'];}catch(e){}}if(!pal){var s=localStorage.getItem('player:scheme');if(s&&(t==='terminal'||!t))pal=s;}if(pal==='navy')pal='ansi';if(pal)d.dataset.palette=pal;}var c=localStorage.getItem('player:columns');if(c){try{var cm=JSON.parse(c);if(cm){if(cm.artist===false)d.dataset.colArtist='off';if(cm.src===false)d.dataset.colSrc='off';if(cm.dur===false)d.dataset.colDur='off';}}catch(e){}}}catch(e){}</script>"""

def head(title, desc, url, og_img):
    return f"""<!doctype html>
<html lang="en" data-font="gohu" data-theme="hub">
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
{BOOT_SCRIPT}
{LEGACY_SCRIPT}
<link rel="stylesheet" href="/assets/style.css?v={ASSET_V}" />
<link rel="stylesheet" href="/assets/fonts.css?v={ASSET_V}" />
<link rel="stylesheet" href="/assets/themes.css?v={ASSET_V}" />
<link rel="stylesheet" href="/assets/themes-playa.css?v={ASSET_V}" />
<link rel="stylesheet" href="/assets/themes-central.css?v={ASSET_V}" />
<link rel="stylesheet" href="/assets/material.css?v={ASSET_V}" />
<link rel="stylesheet" href="/assets/themes-language.css?v={ASSET_V}" />
<link rel="stylesheet" href="/assets/living-background.css?v={ASSET_V}" />
<link rel="stylesheet" href="https://themes.casuconsulto.click/selector.css" />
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
    # data-added marks a downloaded track (from /add): only those live in
    # the service library, so only those are deletable from the library
    # ui — seed tracks are never in library.json and the service would
    # 404 them anyway. the marker is the build-time "added" flag, not
    # the source: soundcloud/suno downloads share their source with
    # seed tracks, so source alone cannot tell them apart.
    added_attr = ' data-added="1"' if t.get("added") else ""
    # data-short carries the opaque short id (8-char base62 of the
    # semantic id): the registry needs it to copy the compact
    # /listen/<short>/ link, and the short id must travel with the
    # row, not be re-derived client-side (the client has no sha-256
    # of the semantic id handy, and must never guess the scheme).
    short_attr = f' data-short="{esc(t["short_id"])}"' if t.get("short_id") else ""
    album_attr = f' data-album="{esc(t.get("album") or "")}"' if t.get("album") else ""
    # data-year / data-track feed the tag editor's prefill (dec 11,
    # 2026); absent when the library entry doesn't carry them.
    year_attr = f' data-year="{esc(str(t["year"]))}"' if t.get("year") else ""
    track_attr = f' data-track="{esc(str(t["track_number"]))}"' if t.get("track_number") else ""
    cover_attr = f' data-cover="{esc(t["cover_url"])}"' if t.get("cover_url") else ""
    created_attr = f' data-created="{esc(str(t["created_at"]))}"' if t.get("created_at") else ""
    on_suno = '<span class="on-suno" title="also on suno">on suno</span>' if t.get("suno_clip_id") else ""
    artist = f'<span class="t-artist">{esc(t["artist"])}</span>' if show_artist else ""
    cls = "t has-artist" if show_artist else "t"
    alias = search_alias(t["artist"], t.get("account"))
    return (
        f'<li data-title="{esc(t["title"].lower())} {esc(search_extra.lower())}{alias}">'
        f'<a class="{cls}" href="/track/{t["slug"]}/" data-id="{esc(t["id"])}" '
        f'data-url="{esc(t["audio_url"])}" data-dur="{t["duration_ms"]}" data-artist="{esc(t["artist"])}" '
        f'data-source="{src}"{suno_attr}{added_attr}{short_attr}{album_attr}{year_attr}{track_attr}{cover_attr}{created_attr}>'
        f'<span class="t-title">{esc(t["title"])}</span>{artist}'
        f'<span class="src">{src}</span>{on_suno}'
        f'<span class="dur">[{dur(t["duration_ms"])}]</span></a></li>'
    )


# artists: one page per artist — soundcloud accounts, soundcloud /
# youtube / suno uploaders from /add, plus ożmøs as one artist for the
# seed suno tracks. keyed by artist name across ALL
# tracks: the old filter (source != "suno") dropped added suno tracks
# entirely, so a real artist who only arrives via a suno download got
# no page at all. slugs must be unique.
artist_names = sorted({t["artist"] for t in tracks})
artist_slug = {}
_taken_slugs = set()
for _a in artist_names:
    # soundcloud display names keep their account slug as the page
    # url (/artist/an-kal-x-bad/, not /artist/a-n-k-a-l-b-a-d/) —
    # urls oz already has keep working. hgc is the exception: its
    # page moved to /artist/hgc/ with the dec 17 rename. ożmøs
    # keeps /artist/ozmos/ (slugify would drop the ø -> "ozms").
    _accounts = {t["account"] for t in tracks
                 if t["artist"] == _a and t.get("account")}
    if _a == "ożmøs":
        _s = "ozmos"
    elif len(_accounts) == 1:
        _acct = next(iter(_accounts))
        _s = "hgc" if _acct == "888hgc" else _acct
    else:
        _s = slugify(_a) or "artist"
    _base, _n = _s, 2
    while _s in _taken_slugs:
        _s = f"{_base}-{_n}"
        _n += 1
    _taken_slugs.add(_s)
    artist_slug[_a] = _s

# every artist's tracks, in data.json order — for ożmøs that is the
# seed groups in order (v45 originals, then published), since the
# combined list is ordered that way.
artist_tracks = {}
for a in artist_names:
    artist_tracks[a] = [t for t in tracks if t["artist"] == a]

# soundcloud section on the index: seeded accounts + /add uploaders.
sc_artists = sorted({t["artist"] for t in tracks if t["source"] == "soundcloud"})

# youtube section on the index: /add uploaders, grouped by artist like
# the soundcloud section — the flat list hid the artists.
yt_artists = sorted({t["artist"] for t in tracks if t["source"] == "youtube"})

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
    # ożmøs albums keep their ozmos-… slugs (see artist slug above)
    base = slugify(("ozmos" if a == "ożmøs" else a) + " - " + alb)
    slug = base
    n = 2
    while slug in album_slug.values():
        slug = f"{base}-{n}"
        n += 1
    album_slug[(a, alb)] = slug


# ---- shared header -----------------------------------------------------
# hamburger side drawer (all music-browsing nav: library, files,
# artists, albums, queue, recaps, add, playlists) + la.playa wordmark
# + optional filter button and 3-dot menu (select all, settings). the drawer is
# a checkbox-driven side panel with plain links, so it works with no
# javascript; the queue item points at /#queue: on pages with the
# player it opens the queue sheet in place (index-player.js intercepts
# it); anywhere else it takes you to the library, which opens the sheet
# from the hash on load. on the index the wordmark is the h1; elsewhere
# it is a plain link and the page has its own h1 below.
def site_header(with_more=False, wordmark_h1=False):
    wm = '<h1 class="wordmark"><a href="/">la.playa</a></h1>' if wordmark_h1 else '<a class="wordmark" href="/">la.playa</a>'
    more = ('<button id="filter-btn" class="menu-btn" type="button" aria-label="filter"><svg class="ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><circle cx="11" cy="11" r="7"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg></button>'
            '<button id="sel-toggle" class="menu-btn" type="button" aria-label="select multiple" aria-pressed="false"><svg class="ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><rect x="5" y="5" width="14" height="14" rx="2"/></svg></button>'
            '<details class="menu dots" id="more-menu"><summary aria-label="more options">&#8942;</summary>'
            '<div class="drawer">'
            '<button id="more-select" type="button">select multiple</button>'
            '<a href="/settings/">settings</a></div></details>') if with_more else ''
    return (f'<header class="topbar">'
            f'<input type="checkbox" id="nav-toggle" class="nav-toggle" />'
            f'<label for="nav-toggle" class="menu-btn" aria-label="menu">&#9776;</label>'
            f'<nav class="drawer" aria-label="browse"><span class="drawer-head">la.playa</span>'
            f'<label for="nav-toggle" class="drawer-close" aria-label="close menu">&times;</label>'
            f'<a href="/">library</a><a href="/files/">files</a><a href="/artists/">artists</a>'
            f'<a href="/albums/">albums</a><a href="/#queue" id="nav-queue">queue</a>'
            f'<a href="/recaps/">recaps</a><a href="/add/">add</a><a href="/playlists/">playlists</a>'
            f'<a href="/offline/">saved for offline</a><a href="/local/">local files</a>'
            f'<a href="/now/">now playing</a>'
            f'</nav><label for="nav-toggle" class="drawer-backdrop" aria-hidden="true"></label>'
            f'{wm}{more}</header>'
            f'<div id="oz-prompt" hidden><span>this browser has logged in as oz before — log in so your plays count as yours?</span><button id="oz-prompt-go" type="button">log in</button><button id="oz-prompt-x" type="button" aria-label="dismiss">&times;</button></div>')


def filter_input():
    # hidden until the header filter button reveals it (index-player.js).
    return ('<div id="filter-wrap" hidden><input id="filter" type="search" '
            'placeholder="filter tracks / artists &hellip;" aria-label="filter tracks" /></div>')


# ---- settings markup (lives on /settings/ now, not on the index) ------
def settings_markup():
    return """<section id="oz-login">
<h2>this device is oz</h2>
<p class="sub" id="oz-status">not logged in as oz — plays from this browser count as a visitor, not as yours.</p>
<form id="oz-login-form" class="login-form" method="post" action="/api/player/auth"><input type="text" name="username" autocomplete="username" value="oz" class="visually-hidden" aria-hidden="true" tabindex="-1" /><label for="oz-passcode">passcode</label><input id="oz-passcode" name="password" type="password" placeholder="passcode" autocomplete="current-password" aria-label="oz passcode" /> <button id="oz-login-btn" type="submit">log in as oz</button> <span class="sub" id="oz-msg"></span></form>
<p><button id="oz-passkey-login" type="button">log in with passkey</button> <button id="oz-passkey-enroll" type="button">enroll a passkey</button> <span class="sub" id="oz-passkey-msg"></span></p>
<p><button id="oz-logout" type="button" hidden>log out</button></p>
<p class="sub">the passcode is never stored on this device — only the login token is. a new browser isn't oz until the passcode is entered there, or a passkey enrolled here logs it in. enrolling a passkey needs the passcode above, or an already logged-in device. enroll once in a synced authenticator (or on the phone) and it logs in across devices, qr included — a desktop platform-bound passkey (e.g. windows hello) may not be detected on the phone and can need that one phone/synced enrollment. this passkey only logs into la.playa; it signs nothing.</p>
</section>
<section id="device-session">
<h2>this device + sessions</h2>
<p class="sub">each logged-in browser is a device session. remotes can target one class (the desktop remote controls only the desktop session) instead of whichever instance polls first.</p>
<div class="set-row"><label for="device-label">this device label</label><input id="device-label" type="text" maxlength="48" aria-label="device label" /></div>
<div class="set-row"><label for="device-class">this device class</label>
<select id="device-class" aria-label="device class">
<option value="desktop">desktop</option><option value="mobile">mobile</option><option value="web">web</option>
</select></div>
<div id="session-list" class="sub">sessions loading…</div>
</section>
<section id="settings">
<h2>settings</h2>
<div class="set-row"><span>tap a track:</span>
<label><input type="radio" name="tap-action" value="replace" checked /> replace queue</label>
<label><input type="radio" name="tap-action" value="add" /> add to queue</label>
</div>
<div class="set-row"><label><input type="checkbox" id="set-open-player" /> open the full-screen player when a song starts</label></div>
<div class="set-row"><span>track row columns:</span>
<label><input type="checkbox" id="set-col-artist" checked /> artist</label>
<label><input type="checkbox" id="set-col-src" checked /> source</label>
<label><input type="checkbox" id="set-col-dur" checked /> duration</label>
</div>
<p class="sub">hide a column to give track titles more room — applies to the library, files, artist, album and playlist lists and the queue.</p>
</section>
<section id="shortcuts">
<h2>keyboard shortcuts</h2>
<p class="sub">space or k — play / pause<br>j — previous track<br>l — next track<br>ctrl+alt+f — filter tracks / artists</p>
<p class="sub">numpad: 5 — play / pause · 4 — previous · 6 — next<br>numpad 0 — stop · * — shuffle · + — repeat</p>
<p class="sub">← / → — seek 5 seconds · ↑ / ↓ — volume<br>m — mute · q — queue · f — full-screen player</p>
<p class="sub">shortcuts don't fire while you're typing in a text field.</p>
</section>
<section id="keybinds">
<h2>custom keybinds</h2>
<p class="sub">click a key to change it — press any key, esc cancels. + adds another key for the same thing. the list above shows the defaults; these are the keys in use right now. escape always closes things and can't be rebound.</p>
<div id="keybind-list"></div>
</section>
<section id="library-tags" hidden>
<h2>library tags</h2>
<p class="sub">downloaded tracks can be re-tagged against musicbrainz/acoustid, or fixed by hand from a track's long-press menu (edit tags). manual edits are kept — automation never overwrites them unless you force it in the confirm.</p>
<div class="set-row"><button id="retag-library" type="button">re-run tagging on the whole library…</button></div>
<p class="sub">the library pass is long and rate-limited; progress shows as toasts while it runs.</p>
</section>
<section id="storage">
<h2>offline storage</h2>
<p class="sub" id="set-storage-note">downloaded tracks and local files live on this device only.</p>
<div class="set-row"><label for="set-storage-cap">storage cap:</label>
<select id="set-storage-cap" aria-label="offline storage cap">
<option value="1">1 gb</option>
<option value="2" selected>2 gb</option>
<option value="4">4 gb</option>
<option value="8">8 gb</option>
<option value="16">16 gb</option>
</select>
<a href="/offline/">saved for offline</a> &middot; <a href="/local/">local files</a>
</div>
<div class="set-row"><label for="set-autocache-cap">cache played tracks:</label>
<select id="set-autocache-cap" aria-label="automatic cache cap">
<option value="0">off</option>
<option value="262144000">250 mb</option>
<option value="524288000" selected>500 mb</option>
<option value="1073741824">1 gb</option>
<option value="2147483648">2 gb</option>
</select>
</div>
<p class="sub">tracks you listen to at least halfway are kept on this device up to the cap, so replays play offline and download nothing. oldest-played clear out first; saved downloads are never cleared.</p>
<p class="sub">the cap is a guard against filling the device, not a promise the browser grants the space — it may evict under storage pressure, and the offline page shows what is actually there.</p>
</section>
<section id="audio">
<h2>audio — eq + crossfade</h2>
<p class="sub">eq and crossfade run through webaudio (graphic or parametric eq) with the audio session claimed as playback — proven on ios dec 12, context stays running through lock/background. off = untouched playback, hard cuts exactly as before. once captured, toggling off only flattens the graph — reload the page to fully detach. on browsers without the audio session api (older ios) the graph works in the foreground but background playback may stop. the visualizer keeps its own shadow path either way.</p>
<div class="set-row"><label><input type="checkbox" id="set-audio-eq" /> eq</label>
<label><input type="radio" name="eq-mode" value="graphic" checked /> graphic</label>
<label><input type="radio" name="eq-mode" value="parametric" /> parametric</label></div>
<div class="set-row"><label for="audio-eq-gain">gain</label><input id="audio-eq-gain" type="range" min="-12" max="12" step="0.5" value="0" aria-label="gain db" /><span id="audio-eq-gain-val">0 db</span></div>
<div id="eq-graphic">
<div class="set-row"><span>bands:</span>
<button type="button" data-eq-bands="3">3</button><button type="button" data-eq-bands="5">5</button><button type="button" data-eq-bands="10">10</button><button type="button" data-eq-bands="15">15</button><button type="button" data-eq-bands="31">31</button>
<label for="eq-band-count">or</label><input id="eq-band-count" type="number" min="1" max="64" step="1" value="10" aria-label="band count" />
<button type="button" id="eq-flat">flat</button></div>
<div class="set-row"><span>presets:</span>
<button type="button" data-eq-preset="flat">flat</button><button type="button" data-eq-preset="bass boost">bass boost</button><button type="button" data-eq-preset="vocal">vocal</button><button type="button" data-eq-preset="lofi">lofi</button></div>
<div id="eq-bands" aria-label="graphic eq bands"></div>
<p class="sub">bands are log-spaced across hearing; more bands, wider span (31 nearly reaches 20hz-20khz). changing the count keeps your curve shape.</p>
</div>
<div id="eq-parametric" hidden>
<canvas id="eq-canvas" width="640" height="220" aria-label="parametric eq curve — drag nodes, double-click to add"></canvas>
<div class="set-row"><button type="button" id="eq-f-add">add filter</button>
<span id="eq-f-readout" class="sub">no filter selected</span></div>
<div id="eq-filter-list" class="set-row"></div>
<div class="set-row"><label for="eq-f-type">type</label>
<select id="eq-f-type" aria-label="filter type">
<option value="peaking">peaking</option><option value="lowshelf">low shelf</option><option value="highshelf">high shelf</option><option value="lowpass">lowpass</option><option value="highpass">highpass</option><option value="bandpass">bandpass</option><option value="notch">notch</option>
</select>
<button type="button" id="eq-f-delete">delete filter</button></div>
<div class="set-row"><label for="eq-f-freq">freq</label><input id="eq-f-freq" type="range" min="3" max="9.91" step="0.01" aria-label="filter frequency log" /></div>
<div class="set-row"><label for="eq-f-q">q</label><input id="eq-f-q" type="range" min="0.1" max="18" step="0.05" aria-label="filter q" /></div>
<div class="set-row"><label for="eq-f-gain">gain</label><input id="eq-f-gain" type="range" min="-18" max="18" step="0.5" aria-label="filter gain db" /></div>
<p class="sub">drag nodes on the curve (x = freq, y = gain), scroll over a node for q, double-click empty curve to add a peaking filter there. the chip list + sliders are the precise/phone path.</p>
</div>
<div class="set-row"><label><input type="checkbox" id="set-crossfade" /> crossfade between songs</label></div>
<div class="set-row"><label for="set-crossfade-secs">fade length</label><input id="set-crossfade-secs" type="range" min="0" max="12" step="0.5" value="4" aria-label="crossfade seconds" /><span id="set-crossfade-secs-val">4s</span></div>
<p class="sub">crossfade applies at natural track end, on next/previous, and when you tap another track mid-song. equal-power curve. 0s or off = hard cut.</p>
<details id="audio-diagnostics">
<summary>diagnostics</summary>
<p class="sub" id="audio-readout">audioSession: ?</p>
<pre id="audio-log" class="sub" style="white-space:pre-wrap;max-height:240px;overflow:auto">(no audio events yet)</pre>
<div class="set-row"><button id="audio-log-clear" type="button">clear audio log</button></div>
</details>
</section>
<section id="appearance">
<h2>font + theme</h2>
<p class="sub">the shared casuconsulto.click selector — your pick is remembered across the whole site. picking a theme switches to that theme's preferred font; picking a font yourself after that sticks until the next theme change, or lock it to keep it across themes. themes with palettes get a palette picker — the palette is remembered per theme. fonts are self-hosted — no external loads. the symbols font sits behind every other font, so nerd glyphs render in any of them.</p>
<div id="theme-selector"><p class="sub">theme selector loading…</p></div>
<div class="set-row" id="livingBgRow"><label for="bgToggle">living background</label>
<button id="bgToggle" type="button" aria-pressed="true">Living background · on</button></div>
</section>
"""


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
# only when engaged — tap the nav queue item, or the queue button in
# the full-screen player. tapping the mini player opens the
# full-screen player instead; the queue lives there only. it is never
# on screen uninvited: no inline queue list in the full-screen player,
# no queue section on browsing pages. a separate page would stop
# playback and lose the in-memory queue, so the sheet is an overlay
# like the player.
def player_chrome():
    return f"""<!-- living background layers (hub theme only — the scripts
     gate themselves on data-theme="hub"; the divs are empty and the
     canvas blank on any other theme). ported from the hub's shared
     files, see assets/living-background.css. -->
<canvas id="glyphField" aria-hidden="true"></canvas>
<div class="edge-noise" aria-hidden="true"></div>
<div class="pulse" aria-hidden="true"></div>
<div class="scanlines" aria-hidden="true"></div>
<div class="tracking" aria-hidden="true"></div>
<div id="scanSweep" aria-hidden="true"></div>
<div id="matrixLayer" aria-hidden="true"></div>
<div id="pockets" aria-hidden="true"></div>
<div id="fx" aria-hidden="true"></div>
<canvas id="vhsStatic" aria-hidden="true"></canvas>
<div id="nowbar" hidden>
<span class="np-art" id="nb-art"><img id="nb-art-img" alt="" hidden><svg class="np-art-ph" id="nb-art-ph" viewBox="0 0 64 64" aria-hidden="true"><rect x="1.5" y="1.5" width="61" height="61" rx="12" fill="#222" stroke="#3a3a3a"/><circle cx="27" cy="31" r="14" fill="#5a5a5a"/><circle cx="27" cy="31" r="5" fill="#222"/><rect x="43" y="16" width="3" height="24" fill="#9a9a9a"/><path d="M46 16l9 4-9 4z" fill="#9a9a9a"/><ellipse cx="40" cy="42" rx="5.5" ry="4.5" fill="#9a9a9a"/></svg></span>
<span class="np-info" id="nb-info"><span class="np-title" id="nb-title">nothing playing</span><span class="np-sub"><span class="np-artist" id="nb-artist"></span><span class="np-qpos" id="nb-qpos" hidden></span></span></span>
<button id="nb-prev" type="button" aria-label="previous"><svg class="ic" viewBox="0 0 24 24" fill="currentColor" stroke="none" aria-hidden="true"><polygon points="19 20 9 12 19 4 19 20"/><rect x="5" y="5" width="2.5" height="14"/></svg></button>
<button id="nb-play" type="button" aria-label="play"><svg class="ic ic-play" viewBox="0 0 24 24" fill="currentColor" stroke="none" aria-hidden="true"><polygon points="7 4 20 12 7 20 7 4"/></svg><svg class="ic ic-pause" viewBox="0 0 24 24" fill="currentColor" stroke="none" aria-hidden="true" hidden><rect x="6" y="4" width="4" height="16"/><rect x="14" y="4" width="4" height="16"/></svg></button>
<button id="nb-next" type="button" aria-label="next"><svg class="ic" viewBox="0 0 24 24" fill="currentColor" stroke="none" aria-hidden="true"><polygon points="5 20 15 12 5 4 5 20"/><rect x="16.5" y="5" width="2.5" height="14"/></svg></button>
</div>
<audio id="player" preload="metadata" crossorigin="anonymous"></audio>
<div id="fs" hidden role="dialog" aria-label="now playing">
<div class="fs-top"><button id="fs-close" type="button">&larr; back</button><span class="fs-top-btns"><button id="fs-viz-btn" type="button" aria-label="toggle visualizer" aria-pressed="false"><svg class="ic" viewBox="0 0 24 24" fill="currentColor" stroke="none" aria-hidden="true"><rect x="4" y="10" width="3" height="10"/><rect x="10.5" y="4" width="3" height="16"/><rect x="17" y="8" width="3" height="12"/></svg></button><button id="fs-queue-btn" type="button" aria-label="show queue"><svg class="ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><circle cx="5" cy="6" r="1.5" fill="currentColor" stroke="none"/><line x1="10" y1="6" x2="20" y2="6"/><circle cx="5" cy="12" r="1.5" fill="currentColor" stroke="none"/><line x1="10" y1="12" x2="20" y2="12"/><circle cx="5" cy="18" r="1.5" fill="currentColor" stroke="none"/><line x1="10" y1="18" x2="20" y2="18"/></svg></button></span></div>
<div class="fs-viz-ctl"><label for="fs-viz-mode">reactivity</label><select id="fs-viz-mode" aria-label="visualizer reactivity mode"></select><label for="fs-viz-sens">sensitivity</label><input id="fs-viz-sens" type="range" min="0.05" max="2.5" step="0.05" value="0.6" aria-label="visualizer sensitivity" /><span class="fs-viz-sens-val" id="fs-viz-sens-val">0.6&times;</span><button id="fs-viz-fs-btn" type="button" aria-label="fullscreen visualizer" aria-pressed="false" title="fullscreen visualizer"><svg class="ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5"/></svg></button></div>
<div class="fs-mid">
<div class="fs-art" aria-hidden="true"><iframe id="fs-viz" title="visualizer" aria-hidden="true" tabindex="-1" hidden></iframe><img id="fs-art-img" alt="" hidden /><span id="fs-art-title">la.playa</span><button id="fs-viz-fs-exit" type="button" aria-label="exit fullscreen visualizer" title="exit fullscreen (esc)">✕</button></div>
<h2 id="fs-title">nothing playing</h2>
<p class="sub" id="fs-artist"></p>
<p><button id="fs-remix" type="button" hidden>remix…</button> <button id="fs-share" type="button">share to tacitus &middot; remix on suno</button> <button id="fs-copy" type="button">share&hellip;</button> <button id="fs-download" type="button">download for offline</button></p>
<section id="fs-lyrics" hidden><h2>lyrics</h2><pre id="fs-lyrics-text"></pre></section>
</div>
<div class="fs-bottom">
<p class="jp-time"><span id="fs-elapsed">0:00</span> / <span id="fs-total">0:00</span></p>
<input id="fs-seek" class="jp-seek fs-seek" type="range" min="0" max="0" step="1" value="0" aria-label="seek" />
<div class="fs-controls">
<button id="fs-shuffle" type="button" aria-label="shuffle off"><svg class="ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="16 3 21 3 21 8"/><line x1="4" y1="20" x2="21" y2="3"/><polyline points="21 16 21 21 16 21"/><line x1="15" y1="15" x2="21" y2="21"/><line x1="4" y1="4" x2="9" y2="9"/></svg></button>
<button id="fs-prev" type="button" aria-label="previous"><svg class="ic" viewBox="0 0 24 24" fill="currentColor" stroke="none" aria-hidden="true"><polygon points="19 20 9 12 19 4 19 20"/><rect x="5" y="5" width="2.5" height="14"/></svg></button>
<button id="fs-play" type="button" aria-label="play"><svg class="ic ic-play" viewBox="0 0 24 24" fill="currentColor" stroke="none" aria-hidden="true"><polygon points="7 4 20 12 7 20 7 4"/></svg><svg class="ic ic-pause" viewBox="0 0 24 24" fill="currentColor" stroke="none" aria-hidden="true" hidden><rect x="6" y="4" width="4" height="16"/><rect x="14" y="4" width="4" height="16"/></svg></button>
<button id="fs-next" type="button" aria-label="next"><svg class="ic" viewBox="0 0 24 24" fill="currentColor" stroke="none" aria-hidden="true"><polygon points="5 20 15 12 5 4 5 20"/><rect x="16.5" y="5" width="2.5" height="14"/></svg></button>
<button id="fs-repeat" type="button" aria-label="repeat off"><svg class="ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="17 1 21 5 17 9"/><path d="M3 11V9a4 4 0 0 1 4-4h14"/><polyline points="7 23 3 19 7 15"/><path d="M21 13v2a4 4 0 0 1-4 4H3"/></svg><span class="rep-one" hidden>1</span></button>
</div>
</div>
</div>
<div id="qs-backdrop" hidden></div>
<div id="qsheet" hidden role="dialog" aria-label="queue">
<div class="qs-handle"><button id="qs-close" type="button" aria-label="close queue"><svg class="ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="6 9 12 15 18 9"/></svg></button></div>
<div class="qs-head"><h2>queue</h2><p class="sub" id="qs-now">nothing playing — tap a track to start.</p><button id="qs-open-player" type="button">open player</button> <button id="qs-clear" type="button">clear upcoming</button><div id="qs-sort"></div></div>
<ul class="queue" id="qs-list"></ul>
</div>
<div id="ctx" hidden role="menu"></div>
<div id="toast" hidden></div>
<div id="selbar" hidden>
<span class="sel-count" id="sel-count">0 selected</span>
<button id="sel-all" type="button">select all</button>
<button id="sel-play" type="button">play</button>
<button id="sel-queue" type="button">add to queue</button>
<button id="sel-playlist" type="button">add to playlist</button>
<button id="sel-download" type="button">download for offline</button>
<button id="sel-tags" type="button" hidden>set artist…</button>
<button id="sel-retag" type="button" hidden>re-run tagging…</button>
<button id="sel-cancel" type="button">cancel</button>
</div>
<script>window.__addService = {json.dumps(ADD_SERVICE_URL)};</script>
<script src="/assets/api-base.js?v={ASSET_V}"></script>
<script defer src="/assets/keybinds.js?v={ASSET_V}"></script>
<script defer src="https://themes.casuconsulto.click/selector.js"></script>
<script defer src="/assets/appearance.js?v={ASSET_V}"></script>
<script>window.DIRECTION04_QUIET_SEL = ".topbar, #oz-prompt, #nowbar, ul.tracks, details.group, .artist-row, #fs, #qsheet, .drawer, #appearance, #selbar, .queue";</script>
<script defer src="/assets/glyph-field.js?v={ASSET_V}" data-quiet-sel=".topbar, #oz-prompt, #nowbar, ul.tracks, details.group, .artist-row, #fs, #qsheet, .drawer, #appearance, #selbar, .queue"></script>
<script defer src="/assets/living-background.js?v={ASSET_V}"></script>
<script defer src="/assets/event-outbox.js?v={ASSET_V}"></script>
<script defer src="/assets/offline.js?v={ASSET_V}"></script>
<script defer src="/assets/audio-engine.js?v={ASSET_V}"></script>
<script defer src="/assets/station.js?v={ASSET_V}"></script>
<script defer src="/assets/track-sort.js?v={ASSET_V}"></script>
<script defer src="/assets/list-pager.js?v={ASSET_V}"></script>
<script defer src="/assets/index-player.js?v={ASSET_V}"></script>
<script defer src="/assets/add.js?v={ASSET_V}"></script>
<script defer src="/assets/passkey.js?v={ASSET_V}"></script>
<script defer src="/assets/settings.js?v={ASSET_V}"></script>
<script defer src="/assets/recaps.js?v={ASSET_V}"></script>
<script defer src="/assets/now.js?v={ASSET_V}"></script>
<!-- offline shell (stage 2, Dec 11, 2026): register /sw.js after load,
     feature-detected, fail-soft — no SW, no offline, everything else
     works as before. registration rides the chrome, so every shell
     page (library, settings, share/listen pages) installs it; /remote/
     has no chrome and deliberately does not register (a control
     surface is useless offline, and its api polls must stay live).
     controllerchange reload (dec 22, 2026): a new SW claims the page
     silently, but an spa session opened before a deploy then ran the
     old shell indefinitely (oz's phone showed the pre-fix playlist
     layout hours after it shipped). reload once when the new worker
     takes over -- immediately if nothing is playing, deferred to
     pause/end if it is, so playback is never killed mid-track.
     update check also re-runs when the tab/app returns to foreground,
     since a long-lived mobile session may never navigate. -->
<script>if('serviceWorker' in navigator){{var hadController=!!navigator.serviceWorker.controller;window.addEventListener('load',function(){{navigator.serviceWorker.register('/sw.js',{{updateViaCache:'none'}}).then(function(r){{r.update();document.addEventListener('visibilitychange',function(){{if(document.visibilityState==='visible')r.update();}});window.addEventListener('pageshow',function(){{r.update();}});}}).catch(function(){{}});}});navigator.serviceWorker.addEventListener('controllerchange',function(){{if(!hadController)return;hadController=false;var reload=function(){{try{{if(sessionStorage.getItem('laplaya-sw-reloaded-{ASSET_V}'))return;sessionStorage.setItem('laplaya-sw-reloaded-{ASSET_V}','1');}}catch(e){{}}location.reload();}};var a=document.querySelector('audio');if(a&&!a.paused&&!a.ended){{a.addEventListener('pause',reload,{{once:true}});a.addEventListener('ended',reload,{{once:true}});}}else reload();}});}}</script>
"""


# ---- ssr pages (dec 12, 2026) -----------------------------------------
# the library pages — index, files, artists, albums, artist/<slug>,
# album/<slug>, track/<slug>, listen/<id> — are NOT written as files
# anymore. oz: "those should absolutely be ssr." baking them meant
# every library change re-uploaded ~5,960 generated pages and hit
# vercel's api-upload-free wall. api/player/_ssr.js renders them on
# demand from _tracks.js (baked seed + added snapshot, live /add
# downloads merged at runtime) + _ssr-templates.js (generated below
# from the same header/chrome functions the fixed pages use, so
# markup has one source). design: docs/ssr-migration.md.
print(f"ssr: {TOTAL_N} tracks, {len(artist_names)} artists, "
      f"{len(album_keys)} albums rendered on demand, no page trees")

# ---- settings page -----------------------------------------------------
# header carries with_more like every spa shell page: the shell (and
# its header) survives spa navigation, so a page baked without the
# filter/select/dots cluster strands every later page iconless when
# entered directly (oz, dec 13 2026). applyHeaderForPage hides
# filter+select where there is no track list.
# tap behaviour lives here now, not on the index. same localstorage keys
# (player:tapAction, player:openPlayer) as the player, wired by
# assets/settings.js — the page has no track list, so it needs its own
# small script. the section is NOT hidden: this is the page's content.
settings_html = head("settings — la.playa", "tap behaviour and full-screen player settings.", SITE + "/settings/", OG) + f"""<body>
{site_header(with_more=True)}
{filter_input()}
<div id="spa-content">
<p><a href="/">&larr; back to main</a></p>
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
{site_header(with_more=True)}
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

# ---- now-playing shell -------------------------------------------------
# /now/ shows what oz is playing right now, live from /api/player/now
# (the /np irc command reads the same api), as a compact badge: cover
# art big, title + artist, a playing/paused dot, position/duration and
# since-when, and a link to the track's share page. /now/<sid>/ shows
# one fingerprint session's now-playing instead — the shell is one
# static file, the sid comes from the pathname at runtime
# (assets/now.js), and vercel.json rewrites /now/<sid>/ to this shell,
# same shape as /playlist/<id>/. the state is also embedded in the
# page after each poll for readers that don't call the api: a
# <script type="application/json" id="now-data"> block (the api
# response shape) plus data attributes on the badge element. the json
# api stays the primary machine contract.
# no-js fallback is a note + the api link: the state is live data.
# a section page like recaps/ — never prune-touched.
now_html = head("now playing — la.playa", "what oz is playing right now.", SITE + "/now/", OG) + f"""<body>
{site_header(with_more=True)}
{filter_input()}
<div id="spa-content">
<h1>now playing<span class="accent">_</span></h1>
<div id="now-state"><p class="sub">loading&hellip;</p></div>
<script type="application/json" id="now-data"></script>
<noscript><p class="sub">now playing is live data — see <a href="/api/player/now">the api</a>.</p></noscript>
</div>
{player_chrome()}
</body>
</html>
"""
os.makedirs(os.path.join(SRC, "now"), exist_ok=True)
with open(os.path.join(SRC, "now/index.html"), "w") as f:
    f.write(now_html)
print("now: page")

# ---- remote control page ----------------------------------------------
# /remote/ lets oz control a playing session from his phone,
# cross-device. postMessage can't reach across devices, so the server
# is the middleman: this page POSTs commands to /api/player/command
# and the playing session polls for them (assets/index-player.js).
# a compact page, not the full library shell: no audio element, no
# index-player.js — this page is a remote, not a player. mobile-first,
# big touch targets. oz-only: a passcode (same /api/player/auth as
# /settings/) mints a token into localstorage player:ozToken; the
# state poll (GET /api/player/now) is public and works without one,
# only commands need the token. a section page like now/ — never
# prune-touched. not an spa target: open it directly, bookmark it.
remote_html = head("remote — la.playa", "control what's playing from your phone.", SITE + "/remote/", OG) + f"""<body>
<main class="remote">
<h1>remote<span class="accent">_</span></h1>
<p class="sub">control the playing session from your phone. <a href="/">back to the library</a></p>
<div id="remote-auth">
<p class="sub">log in as oz to send commands.</p>
<form id="remote-auth-form" class="remote-row login-form" method="post" action="/api/player/auth"><input type="text" name="username" autocomplete="username" value="oz" class="visually-hidden" aria-hidden="true" tabindex="-1" /><label for="remote-passcode">passcode</label><input id="remote-passcode" name="password" type="password" placeholder="passcode" autocomplete="current-password" /><button id="remote-login-btn" type="submit">log in</button></form>
<p><button id="remote-passkey-login" type="button">log in with passkey</button></p>
<p class="sub" id="remote-auth-msg"></p>
</div>
<div id="remote-main" hidden>
<div id="remote-state"><p class="sub">loading&hellip;</p></div>
<div class="remote-controls">
<button class="remote-btn" id="remote-seek-back" type="button" aria-label="back 10 seconds">&minus;10s</button>
<button class="remote-btn" id="remote-play" type="button">&#9654; play</button>
<button class="remote-btn" id="remote-seek-fwd" type="button" aria-label="forward 10 seconds">+10s</button>
<button class="remote-btn" id="remote-prev" type="button" aria-label="previous">&laquo; prev</button>
<button class="remote-btn" id="remote-stop" type="button" aria-label="stop">stop</button>
<button class="remote-btn" id="remote-next" type="button" aria-label="next">next &raquo;</button>
<button class="remote-btn" id="remote-shuffle" type="button" aria-pressed="false">shuffle: off</button>
<button class="remote-btn" id="remote-repeat" type="button" aria-pressed="false">repeat: off</button>
<button class="remote-btn" id="remote-mute" type="button">mute</button>
</div>
<p class="sub">volume</p>
<input id="remote-volume" type="range" min="0" max="1" step="0.01" value="1" aria-label="volume" />
<p class="sub" id="remote-status"></p>
<p class="sub"><button id="remote-logout" type="button">log out</button></p>
</div>
<noscript><p class="sub">the remote needs javascript — the controls post commands to the playing session.</p></noscript>
</main>
<script src="/assets/api-base.js?v={ASSET_V}"></script>
<script defer src="/assets/passkey.js?v={ASSET_V}"></script>
<script defer src="/assets/remote.js?v={ASSET_V}"></script>
</body>
</html>
"""
os.makedirs(os.path.join(SRC, "remote"), exist_ok=True)
with open(os.path.join(SRC, "remote/index.html"), "w") as f:
    f.write(remote_html)
print("remote: page")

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

# ---- offline downloads + local files (stage 3, Dec 11, 2026) -------
# two device-local collections, rendered by assets/offline.js from
# IndexedDB + Cache Storage: /offline/ lists explicitly downloaded
# library tracks (reconciled against the cache — evicted reads
# "missing", never silently available), /local/ imports files from
# the device (picker + drag/drop; bytes never leave it). both carry
# the shared chrome so rows play inline through the same queue.
# no-js: the explanation renders, the lists need js and say so.
# section pages like playlists/ — never prune-touched. spa targets
# (index-player.js isSpaPath + __spaOffline/__spaLocal hooks).
offline_html = head("saved for offline — la.playa", "tracks downloaded to this device for offline listening.", SITE + "/offline/", OG) + f"""<body>
{site_header(with_more=True)}
{filter_input()}
<div id="spa-content">
<h1>saved for offline<span class="accent">_</span></h1>
<p class="sub">tracks explicitly downloaded to this device — they play with no connection. saving is always your tap (long-press a track, or select several), and saved tracks are never cleared to make room.</p>
<p class="sub" id="offline-meter">checking this device&hellip;</p>
<p class="sub" id="offline-estimate"></p>
<div class="offline-actions">
<label for="offline-cap">storage cap</label>
<select id="offline-cap" aria-label="offline storage cap">
<option value="1">1 gb</option>
<option value="2" selected>2 gb</option>
<option value="4">4 gb</option>
<option value="8">8 gb</option>
<option value="16">16 gb</option>
</select>
<button id="offline-remove-all" type="button" class="danger">remove all downloads</button>
<a href="/local/">local files</a>
</div>
<p class="sub">the browser may evict saved audio under storage pressure — this list is reconciled against what is actually on the device, and anything evicted reads "missing" instead of pretending. local files share the same storage pool and cap.</p>
<p class="sub" id="offline-empty" hidden>nothing saved yet — long-press a track anywhere and pick "download for offline".</p>
<main>
<ul class="tracks" id="offline-list"></ul>
</main>
<h2>cached from listening<span class="accent">_</span></h2>
<p class="sub">tracks you listened to at least halfway, kept on this device so replays play offline and download nothing. oldest-played clear out first when space is needed.</p>
<p class="sub" id="cached-meter">checking this device&hellip;</p>
<div class="offline-actions">
<button id="cached-clear" type="button" class="danger">clear cached tracks</button>
</div>
<p class="sub" id="cached-empty" hidden>nothing cached yet — play a track most of the way through.</p>
<main>
<ul class="tracks" id="cached-list"></ul>
</main>
<noscript><p class="sub">the saved list lives on this device and needs javascript to read.</p></noscript>
</div>
{player_chrome()}
</body>
</html>
"""
os.makedirs(os.path.join(SRC, "offline"), exist_ok=True)
with open(os.path.join(SRC, "offline/index.html"), "w") as f:
    f.write(offline_html)
print("offline: page")

local_html = head("local files — la.playa", "audio files from this device, played in la.playa. nothing is uploaded.", SITE + "/local/", OG) + f"""<body>
{site_header(with_more=True)}
{filter_input()}
<div id="spa-content">
<h1>local files<span class="accent">_</span></h1>
<p class="sub">files from this device, played here. nothing is uploaded — the bytes stay in this browser, and only listen counts (title/artist/seconds) ever leave, same as library tracks.</p>
<p class="sub" id="local-meter">checking this device&hellip;</p>
<div id="local-drop">
<p>drop audio files here, or <label for="local-input">pick files</label></p>
<input id="local-input" type="file" accept="audio/*,.mp3,.m4a,.aac,.wav,.flac,.ogg,.oga,.opus,.caf,.aiff,.aif,.amr,.wma,.webm,.mp4" multiple aria-label="add local audio files" />
</div>
<p class="sub" id="local-msg"></p>
<div class="offline-actions">
<button id="local-remove-all" type="button" class="danger">remove all local files</button>
<a href="/offline/">saved for offline</a>
</div>
<p class="sub">local files share the offline storage pool and cap, and the same eviction risk — the browser may clear them under storage pressure. importing the same file again replaces it instead of duplicating.</p>
<p class="sub" id="local-empty" hidden>no local files yet — drop some above.</p>
<main>
<ul class="tracks" id="local-list"></ul>
</main>
<noscript><p class="sub">local files live on this device and need javascript to read and play.</p></noscript>
</div>
{player_chrome()}
</body>
</html>
"""
os.makedirs(os.path.join(SRC, "local"), exist_ok=True)
with open(os.path.join(SRC, "local/index.html"), "w") as f:
    f.write(local_html)
print("local: page")

# ---- shareable playlist page ---------------------------------------
# /playlist/<id>/ is the link you send someone: the playlist itself
# lives on the server (KV), so there is ONE static shell, not one page
# per playlist — the page loads the playlist by id at runtime
# (assets/index-player.js reads the id from the pathname and fetches
# /api/player/playlist). a playlist works the moment it is created, no
# rebuild; a deleted one shows "playlist not found", never a broken
# player. vercel.json rewrites /playlist/<id>/ to this shell. no-js
# fallback is an explanation + library link: the tracks themselves need
# javascript (they live on the server). no prune coverage needed: the
# shell is one static file, never per-item pages.
playlist_share_html = head("playlist — la.playa", "a shared playlist on la.playa.", SITE + "/playlist/", OG) + f"""<body>
{site_header()}
{filter_input()}
<main id="spa-content">
<p><a href="/">&larr; library</a></p>
<h1 id="pl-share-name">playlist</h1>
<p class="sub" id="pl-share-meta">loading&hellip;</p>
<p class="meta"><button id="pl-share-copy" type="button">copy link</button> &middot; <a href="/playlists/">all playlists</a></p>
<ul class="tracks" id="pl-share-list"></ul>
<noscript><p class="sub">this playlist lives on the server and needs javascript to play.</p></noscript>
</main>
{player_chrome()}
</body>
</html>
"""
os.makedirs(os.path.join(SRC, "playlist"), exist_ok=True)
with open(os.path.join(SRC, "playlist/index.html"), "w") as f:
    f.write(playlist_share_html)
print("playlist: share shell")

# ---- ssr templates + stale tree cleanup (dec 12, 2026) -----------------
# _ssr-templates.js carries the shared markup pieces from this file
# (boot/legacy scripts, header variants, filter input, player chrome)
# so _ssr.js composes pages from the same source the fixed pages use.
# _tracks.js (written with _meta.js above) is the baked library.
_ssr_templates = {
    "site": SITE,
    "addService": ADD_SERVICE_URL,
    "bootScript": BOOT_SCRIPT,
    "legacyScript": LEGACY_SCRIPT,
    "header": site_header(),
    "headerMore": site_header(with_more=True),
    "headerMoreH1": site_header(with_more=True, wordmark_h1=True),
    "filterInput": filter_input(),
    "chrome": player_chrome(),
}
with open(os.path.join(SRC, "api/player/_ssr-templates.js"), "w") as f:
    f.write("// ssr markup templates (generated by build.py — do not edit).\n")
    f.write("module.exports = " + json.dumps(_ssr_templates) + ";\n")
print("ssr: templates written")

# the generated page trees are build products of the old regime; delete
# any left on disk so preview staging / hand deploys cannot ship stale
# baked pages that would shadow the ssr rewrites (filesystem wins over
# rewrites on vercel).
for _tree in ("track", "listen", "artist", "album", "files",
              "artists", "albums"):
    _p = os.path.join(SRC, _tree)
    if os.path.isdir(_p):
        shutil.rmtree(_p)
        print(f"ssr: removed stale generated tree {_tree}/")
_index = os.path.join(SRC, "index.html")
if os.path.exists(_index):
    os.remove(_index)
    print("ssr: removed stale generated index.html")

# ---- service worker + offline fallback (stage 2, Dec 11, 2026) --------
# spec: docs/offline-pwa-local-files-DESIGN.md §2, with two deviations,
# both because the library now rebuilds every ~15 min via cron:
# 1. BUILD_ID hashes the shell CODE (css/js/manifest/offline page/sw
#    template), not data.json. a data-only rebuild must not churn the
#    SW or re-precache the shell; library freshness rides the
#    network-first pages cache + network-first data cache.
# 2. navigations are network-first with cache fallback, not
#    cache-first: online always gets the fresh shell (never a stale
#    shell against a new api), offline gets the last visited copy.
# data.json (4+ MB) is seeded into its stable cache at install
# (best-effort) and served network-first with a stale escape
# (dec 18 2026; SWR left the registry one load behind ingests) —
# it is not in the versioned shell cache, so a code deploy never
# re-downloads it. fonts total 37 MB:
# only gohufont (the default) is seeded; other families runtime-cache
# on first use, capped. stage 3 adds laplaya-audio-v1 (explicit
# downloads) — the activate cleanup already preserves that name.
OFFLINE_HTML = """<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
<title>offline — la.playa</title>
<meta name="theme-color" content="#050505" />
<style>
body{background:#050505;color:#eceade;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;margin:0;padding:48px 20px;line-height:1.6}
main{max-width:560px;margin:0 auto}
h1{font-size:28px;margin:0 0 12px}
.accent{color:#00ff66}
p{color:#a3a294}
a{color:#00ff66}
</style>
</head>
<body>
<main>
<h1>offline<span class="accent">_</span></h1>
<p>la.playa can't reach the network right now, and this page isn't in the offline cache yet.</p>
<p>pages you've already visited still work offline — the <a href="/">library</a> is cached from your last visit, tracks you <a href="/offline/">saved for offline</a> still play, and listens you rack up offline are recorded on the device and submitted when you're back.</p>
<p><a href="/">back to the library</a> &middot; <a href="/offline/">saved for offline</a></p>
</main>
</body>
</html>
"""
with open(os.path.join(SRC, "offline.html"), "w") as f:
    f.write(OFFLINE_HTML)

SW_PRECACHE = [
    "/offline.html",
    "/manifest.json",
    "/apple-touch-icon.png",
    "/assets/icon-192.png",
    "/assets/icon-512.png",
    f"/assets/style.css?v={ASSET_V}",
    f"/assets/fonts.css?v={ASSET_V}",
    f"/assets/themes.css?v={ASSET_V}",
    f"/assets/themes-playa.css?v={ASSET_V}",
    f"/assets/themes-central.css?v={ASSET_V}",
    f"/assets/material.css?v={ASSET_V}",
    f"/assets/themes-language.css?v={ASSET_V}",
    f"/assets/living-background.css?v={ASSET_V}",
    f"/assets/index-player.js?v={ASSET_V}",
    f"/assets/station.js?v={ASSET_V}",
    f"/assets/track-sort.js?v={ASSET_V}",
    f"/assets/list-pager.js?v={ASSET_V}",
    f"/assets/appearance.js?v={ASSET_V}",
    f"/assets/event-outbox.js?v={ASSET_V}",
    f"/assets/offline.js?v={ASSET_V}",
    f"/assets/audio-engine.js?v={ASSET_V}",
    f"/assets/keybinds.js?v={ASSET_V}",
    f"/assets/glyph-field.js?v={ASSET_V}",
    f"/assets/living-background.js?v={ASSET_V}",
    f"/assets/add.js?v={ASSET_V}",
    f"/assets/passkey.js?v={ASSET_V}",
    f"/assets/settings.js?v={ASSET_V}",
    f"/assets/recaps.js?v={ASSET_V}",
    f"/assets/now.js?v={ASSET_V}",
    f"/assets/player.js?v={ASSET_V}",
]
# default font only; the other 20 families (~1 MB each) runtime-cache
# into laplaya-fonts-v1 on first use.
SW_FONT_SEED = [
    "/assets/fonts/gohufont-regular-14px-square.woff2",
    "/assets/fonts/gohufont-bold-14px-square.woff2",
]
# files whose bytes define the shell version. theme-boot.js is inlined
# into every head, so it counts even though it is never fetched.
SW_HASH_FILES = [p.lstrip("/").split("?")[0] for p in SW_PRECACHE + SW_FONT_SEED] + [
    "assets/theme-boot.js",
]

SW_TEMPLATE = r"""// la.playa service worker — offline app shell (stage 2, Dec 11, 2026)
// + downloaded-audio serving (stage 3, Dec 11, 2026).
// generated by build.py (SW_TEMPLATE) into /sw.js at the site root;
// edit the template, never this file. spec:
// docs/offline-pwa-local-files-DESIGN.md §2-§3.
//
// contract:
// - /api/* is NEVER intercepted (events ingest, command polling,
//   playlists, auth all stay live network). non-GET is never touched.
// - audio: saved downloads first (laplaya-audio-v1), then the
//   automatic cache (laplaya-audio-auto-v1, dec 22 2026 — tracks
//   listened to at least halfway, background-copied by the page,
//   lru-evicted by the page; spec
//   ~/workspace/specs/player-audio-cache.md). either hit is
//   served with proper 206 range slicing (ios media is strict
//   about Content-Range; a full 200 answer to a range request
//   breaks seeking, then playback). a miss in both passes
//   through to the network untouched and stores nothing — the
//   worker never caches on its own guess; caching is a page
//   decision made with listened-time knowledge. downloaded
//   covers live in the saved cache and win over the art cache.
// - navigations + spa page fetches: network-first, last-visited copy
//   offline, /offline.html for never-visited routes. online never
//   sees a stale shell.
// - shell code (precached css/js/icons): cache-first from the
//   versioned shell cache. BUILD_ID is a hash of the shell code, so
//   library-only rebuilds (the 15-min cron) don't churn the worker.
// - /data.json: network-first with a stale escape (oz dec 18
//   2026): the network copy wins when it answers within
//   DATA_TIMEOUT_MS, a slow network serves the cached copy and
//   still refreshes it in the background, offline serves cache.
//   plain SWR left the registry one load behind every ingest —
//   html is network-first, so a just-added track showed in rows
//   but not in search/playlists/expansion until the next load
//   (the ?fresh=1 retry only fires on an expand/track miss).
//   /data.json?fresh=1 stays network-first with no timeout,
//   stored back under the canonical key.
// - cover art (audio origin, images only): cache-first, capped.
// - fonts: cache-first, capped; only gohufont is seeded (37 MB total
//   across families — the rest cache on first use).
// - theme selector (themes.casuconsulto.click): stale-while-
//   revalidate; boot never waits on it (theme-boot is inlined,
//   appearance.js handles a missing selector).
// - the 343 visualizer iframe and everything else cross-origin:
//   untouched passthrough.
// update flow: install precaches + skipWaiting, activate deletes old
// shell caches + clients.claim. no page reload is forced — playback
// survives an update; the next navigation gets the new shell.
'use strict';

var BUILD_ID = '__BUILD_ID__';
var SHELL_CACHE = 'laplaya-shell-v' + BUILD_ID;
var PAGES_CACHE = 'laplaya-pages-v3'; // v3 dec 13 2026: v2 may hold redirected responses (safari navigation poison); v2: v1 held prod shells across dev flip
var DATA_CACHE = 'laplaya-data-v1';
var ART_CACHE = 'laplaya-art-v1';
var FONTS_CACHE = 'laplaya-fonts-v1';
var THEMES_CACHE = 'laplaya-themes-v1';
var AUDIO_CACHE = 'laplaya-audio-v1'; // explicit downloads; never trimmed, never wiped by shell updates
var AUTO_CACHE = 'laplaya-audio-auto-v1'; // automatic cache; page-managed lru, shell updates preserve it
var KEEP_CACHES = [SHELL_CACHE, PAGES_CACHE, DATA_CACHE, ART_CACHE,
                   FONTS_CACHE, THEMES_CACHE, AUDIO_CACHE, AUTO_CACHE];
var PRECACHE = __PRECACHE__;
var FONT_SEED = __FONT_SEED__;
var PAGES_CAP = 200;   // visited pages; ~50-600 KB each, fifo-trimmed
var ART_CAP = 300;     // covers; tens of KB each, fifo-trimmed
var FONTS_CAP = 40;    // ~1 MB per family file worst case

function trimCache(cacheName, cap) {
  return caches.open(cacheName).then(function (cache) {
    return cache.keys().then(function (keys) {
      var excess = keys.length - cap;
      if (excess <= 0) return null;
      var deletions = [];
      for (var i = 0; i < excess; i++) deletions.push(cache.delete(keys[i]));
      return Promise.all(deletions);
    });
  }).catch(function () { return null; });
}

function cleanRedirect(response) {
  // safari refuses a navigation answered with a redirected response
  // ("Response served by service worker has redirections", dec 13
  // 2026 on oz's iphone). any navigation fetch that followed a
  // redirect — switch detour, trailing slash, auth — arrives with
  // redirected=true; rebuild a clean response from its body so the
  // flag never reaches the browser or the pages cache. encoding/
  // length headers describe the wire form fetch already decoded,
  // so they must not ride along.
  if (!response || !response.redirected) return response;
  var headers = new Headers(response.headers);
  headers.delete('content-encoding');
  headers.delete('content-length');
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers: headers,
  });
}

function cacheable(response) {
  // opaque (status 0) is fine for art/selector: stored and replayed
  // for the same no-cors loads that produced it. 206 partials and
  // errors are never stored.
  return response && !response.redirected &&
    (response.ok || response.type === 'opaque');
}

function putAndTrim(cacheName, request, response, cap) {
  if (!cacheable(response)) return Promise.resolve();
  var copy = response.clone();
  return caches.open(cacheName).then(function (cache) {
    return cache.put(request, copy);
  }).then(function () {
    return cap ? trimCache(cacheName, cap) : null;
  }).catch(function () { return null; });
}

function seed(cacheName, url) {
  // best-effort: a failed seed (offline install, huge data.json on a
  // bad connection) must not fail the whole install.
  return fetch(url, { cache: 'reload' }).then(function (response) {
    return putAndTrim(cacheName, url, cleanRedirect(response), 0);
  }).catch(function () { return null; });
}

self.addEventListener('install', function (event) {
  event.waitUntil(
    caches.open(SHELL_CACHE).then(function (cache) {
      return cache.addAll(PRECACHE.map(function (url) {
        return new Request(url, { cache: 'reload' });
      }));
    }).then(function () {
      return Promise.all([
        caches.open(FONTS_CACHE).then(function (cache) {
          return cache.addAll(FONT_SEED.map(function (url) {
            return new Request(url, { cache: 'reload' });
          }));
        }).catch(function () { return null; }),
        seed(PAGES_CACHE, '/'),
        seed(PAGES_CACHE, '/offline/'),
        seed(PAGES_CACHE, '/local/'),
        seed(DATA_CACHE, '/data.json'),
      ]);
    }).then(function () { return self.skipWaiting(); })
  );
});

self.addEventListener('activate', function (event) {
  event.waitUntil(
    caches.keys().then(function (names) {
      return Promise.all(names.map(function (name) {
        var ours = name.indexOf('laplaya-') === 0;
        if (ours && KEEP_CACHES.indexOf(name) < 0) return caches.delete(name);
        return null;
      }));
    }).then(function () { return self.clients.claim(); })
  );
});

function networkFirst(request, event) {
  var pageKey = new URL(request.url).origin + new URL(request.url).pathname;
  // dec 13 2026: fetch(request) can answer from the http cache, so a
  // hard refresh still showed the prod shell (no dev pill) after the
  // canonical switch flipped. navigations/spa pages always no-store:
  // online truly means fresh html; pages cache is offline-only.
  return fetch(request.url, { cache: 'no-store', credentials: 'same-origin' }).then(function (response) {
    response = cleanRedirect(response);
    if (response && response.ok) {
      event.waitUntil(putAndTrim(PAGES_CACHE, pageKey, response, PAGES_CAP));
    }
    return response;
  }).catch(function () {
    return caches.open(PAGES_CACHE).then(function (cache) {
      return cache.match(pageKey);
    }).then(function (cached) {
      if (cached) return cleanRedirect(cached);
      if (request.mode === 'navigate') {
        return caches.open(SHELL_CACHE).then(function (cache) {
          return cache.match('/offline.html');
        }).then(function (offline) {
          return cleanRedirect(offline) || new Response('offline', { status: 504 });
        });
      }
      // spa fetch of a never-visited page: 504 makes the player fall
      // back to a full load, which lands on /offline.html above.
      return new Response('offline', { status: 504 });
    });
  });
}

function cacheFirst(request, cacheName, cap, event) {
  return caches.open(cacheName).then(function (cache) {
    return cache.match(request);
  }).then(function (cached) {
    if (cached) return cached;
    return fetch(request).then(function (response) {
      event.waitUntil(putAndTrim(cacheName, request, response, cap));
      return response;
    });
  });
}

function staleWhileRevalidate(request, cacheName, event) {
  return caches.open(cacheName).then(function (cache) {
    return cache.match(request).then(function (cached) {
      var network = fetch(request).then(function (response) {
        return putAndTrim(cacheName, request, response, 0).then(function () {
          return response;
        });
      });
      if (cached) {
        event.waitUntil(network.catch(function () { return null; }));
        return cached;
      }
      return network;
    });
  });
}

// /data.json — see header. network-first, stale escape after
// DATA_TIMEOUT_MS; the network copy is stored under the canonical
// key either way, so a slow load still leaves the cache current
// for the next one. no cache + network failure rejects, exactly
// like a plain fetch would.
var DATA_TIMEOUT_MS = 2000;
function dataNetworkFirst(request, event) {
  var network = fetch('/data.json', { cache: 'no-store' })
    .then(function (response) {
      if (response && response.ok) {
        var copy = response.clone();
        caches.open(DATA_CACHE).then(function (cache) {
          return cache.put('/data.json', copy);
        }).catch(function () { return null; });
      }
      return response;
    });
  event.waitUntil(network.catch(function () { return null; }));
  return caches.open(DATA_CACHE).then(function (cache) {
    return cache.match('/data.json');
  }).then(function (cached) {
    if (!cached) return network;
    return new Promise(function (resolve) {
      var settled = false;
      var timer = setTimeout(function () {
        if (!settled) { settled = true; resolve(cached); }
      }, DATA_TIMEOUT_MS);
      network.then(function (response) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(response && response.ok ? response : cached);
      }, function () {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(cached);
      });
    });
  });
}

// /data.json?fresh=1 — see header. network-first, no timeout; the
// fresh copy is stored under the canonical /data.json key so later
// reads are current too. offline, the cached copy answers.
function freshData(request) {
  return fetch('/data.json', { cache: 'no-store' }).then(function (response) {
    if (response && response.ok) {
      var copy = response.clone();
      caches.open(DATA_CACHE).then(function (cache) {
        return cache.put('/data.json', copy);
      }).catch(function () { return null; });
    }
    return response;
  }).catch(function () {
    return caches.open(DATA_CACHE).then(function (cache) {
      return cache.match('/data.json');
    }).then(function (cached) {
      if (cached) return cached;
      throw new Error('data.json unavailable offline');
    });
  });
}

// downloaded + auto-cached audio: serve from laplaya-audio-v1
// (explicitly saved) or laplaya-audio-auto-v1 (cached from
// listening); slice 206 ranges from the cached blob (both stores
// are filled by cors fetches, so the stored response is readable —
// spec §2.5's hard dependency, verified live: the audio origin
// sends access-control-allow-origin for tunes). a miss in both is
// a plain network passthrough and stores nothing.
function parseRange(header, size) {
  var m = /^bytes=(\d*)-(\d*)$/.exec(header || '');
  if (!m || (m[1] === '' && m[2] === '')) return null;
  var start, end;
  if (m[1] === '') {
    // suffix range: last N bytes
    var n = parseInt(m[2], 10);
    if (!n) return 'unsatisfiable';
    start = Math.max(0, size - n);
    end = size - 1;
  } else {
    start = parseInt(m[1], 10);
    end = m[2] === '' ? size - 1 : Math.min(parseInt(m[2], 10), size - 1);
  }
  if (start >= size || end < start) return 'unsatisfiable';
  return { start: start, end: end };
}

function serveDownloaded(request) {
  return caches.open(AUDIO_CACHE).then(function (cache) {
    return cache.match(request.url);
  }).then(function (saved) {
    if (saved) return saved;
    return caches.open(AUTO_CACHE).then(function (cache) {
      return cache.match(request.url);
    });
  }).then(function (cached) {
    if (!cached) return fetch(request); // not on device: network, no store
    var range = request.headers && request.headers.get
      ? request.headers.get('range') : null;
    if (!range) return cached;
    return cached.blob().then(function (blob) {
      var part = parseRange(range, blob.size);
      var type = cached.headers.get('content-type') || 'audio/mpeg';
      if (part === 'unsatisfiable') {
        return new Response(null, {
          status: 416,
          headers: { 'Content-Range': 'bytes */' + blob.size },
        });
      }
      if (!part) return cached; // unparseable range: full body
      var slice = blob.slice(part.start, part.end + 1, type);
      return new Response(slice, {
        status: 206,
        headers: {
          'Content-Type': type,
          'Content-Length': String(slice.size),
          'Content-Range': 'bytes ' + part.start + '-' + part.end +
            '/' + blob.size,
          'Accept-Ranges': 'bytes',
        },
      });
    });
  });
}

function serveCover(request, event) {
  // a downloaded track's cover lives in the audio cache and must
  // not be fifo-trimmed out from under it; other art uses the
  // capped art cache as before.
  return caches.open(AUDIO_CACHE).then(function (cache) {
    return cache.match(request.url);
  }).then(function (saved) {
    if (saved) return saved;
    return cacheFirst(request, ART_CACHE, ART_CAP, event);
  });
}

self.addEventListener('fetch', function (event) {
  var request = event.request;
  if (request.method !== 'GET') return;
  var url;
  try { url = new URL(request.url); } catch (e) { return; }

  if (url.origin !== self.location.origin) {
    if (url.hostname === 'themes.casuconsulto.click' &&
        (url.pathname === '/selector.js' || url.pathname === '/selector.css')) {
      event.respondWith(staleWhileRevalidate(request, THEMES_CACHE, event));
      return;
    }
    if (url.hostname === 'audio.casuconsulto.click') {
      var isImage = request.destination === 'image' ||
        /\.(jpe?g|png|webp|gif|avif)$/i.test(url.pathname);
      if (isImage) {
        event.respondWith(serveCover(request, event));
      } else {
        // audio: saved/cached copy with ranges, else passthrough.
        event.respondWith(serveDownloaded(request));
      }
      return;
    }
    return; // 343 iframe, add service, everything else: passthrough
  }

  if (url.searchParams.has('env')) return; // env override: browser handles cookie/redirect, never cached
  if (url.pathname.indexOf('/api/') === 0) return;
  if (url.pathname === '/sw.js') return;
  if (url.pathname === '/data.json') {
    if (url.searchParams.get('fresh') === '1') {
      event.respondWith(freshData(request));
    } else {
      event.respondWith(dataNetworkFirst(request, event));
    }
    return;
  }
  if (url.pathname.indexOf('/assets/fonts/') === 0) {
    event.respondWith(cacheFirst(request, FONTS_CACHE, FONTS_CAP, event));
    return;
  }
  if (PRECACHE.indexOf(url.pathname) >= 0 ||
      url.pathname.indexOf('/assets/') === 0) {
    event.respondWith(cacheFirst(request, SHELL_CACHE, 0, event));
    return;
  }
  // navigations, spa page fetches, and any other same-origin GET.
  event.respondWith(networkFirst(request, event));
});
"""

_sw_hash = hashlib.sha256()
for _rel in SW_HASH_FILES:
    with open(os.path.join(SRC, _rel), "rb") as _f:
        _sw_hash.update(_rel.encode())
        _sw_hash.update(_f.read())
_sw_hash.update(SW_TEMPLATE.encode())
# the registration snippet rides player_chrome() inline in every
# page; hash it too (dec 22, 2026) or a snippet-only change ships
# with an unchanged BUILD_ID and no phone ever updates.
_sw_hash.update(player_chrome().encode())
SW_BUILD_ID = _sw_hash.hexdigest()[:12]
_sw_js = (SW_TEMPLATE
          .replace("__BUILD_ID__", SW_BUILD_ID)
          .replace("__PRECACHE__", json.dumps(SW_PRECACHE))
          .replace("__FONT_SEED__", json.dumps(SW_FONT_SEED)))
with open(os.path.join(SRC, "sw.js"), "w") as f:
    f.write(_sw_js)
print(f"sw: /sw.js build {SW_BUILD_ID}, precache {len(SW_PRECACHE)} urls")

print(f"built: {TOTAL_N} tracks ({SC_N} soundcloud, {len(su_v45)} suno v45, {len(su_pub)} suno published, {YT_N} youtube, {YIN_N} yung innanet)")
print("files:", sum(len(fs) for _, _, fs in os.walk(SRC)))
