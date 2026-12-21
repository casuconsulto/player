#!/usr/bin/env python3
"""Fetch Suno seed album art from the Suno CDN and stage it on the audio host.

Source of truth for the URLs: ~/workspace/suno/ozmos.db (cover_image_url
on suno_songs — the same table load_suno_lyrics reads). Every public clip
has one (606/606 as of Dec 10, 2026); no Suno API scraping is needed.

The db URL is the 360px variant (image_<clip>.jpeg); the script fetches
the 1024px variant instead (image_large_<clip>.jpeg, same CDN host) —
the player renders art up to full-screen width, and 360px would soften
there. Verified Dec 10, 2026: the large variant is 1024x1024 for the
probed clip, and the clip API's own image_large_url matches this
derivation.

What it does:
  1. reads the public clip ids + cover urls from ozmos.db;
  2. downloads only the covers missing from suno-covers.json (the
     committed cache manifest) into ~/workspace/suno-covers-staging/;
  3. rsyncs the staging dir to the audio host
     (/home/ubuntu/music-audio/suno/covers/, served as
     https://audio.casuconsulto.click/suno/covers/<clip>.jpg);
  4. verifies the files landed on EC2, then writes suno-covers.json
     (clip -> {source_url, file, sha256, bytes}) next to this script.

build.py reads the manifest and sets cover_url on the seed Suno tracks
from it — a rebuild never re-fetches anything. Re-run this script when
a new public Suno track lands: it fetches only what's missing.

A clip whose cover genuinely 404s on the CDN is reported by name and
left out of the manifest (the track keeps its placeholder); never
substitute another track's art.
"""
import concurrent.futures
import hashlib
import json
import os
import sqlite3
import subprocess
import sys
import urllib.request

HOME = os.path.expanduser("~")
REPO = os.path.dirname(os.path.abspath(__file__))
SUNO_DB = os.path.join(HOME, "workspace/suno/ozmos.db")
MANIFEST = os.path.join(REPO, "suno-covers.json")
STAGING = os.path.join(HOME, "workspace/suno-covers-staging")
EC2 = "ubuntu@54.204.96.124"
EC2_DIR = "/home/ubuntu/music-audio/suno/covers"
SSH = ["ssh", "-i", os.path.join(HOME, ".ssh/id_ed25519"),
       "-o", "IdentitiesOnly=yes", "-o", "StrictHostKeyChecking=accept-new"]

JPEG_MAGIC = b"\xff\xd8\xff"


def public_clips():
    con = sqlite3.connect(f"file:{SUNO_DB}?mode=ro", uri=True)
    rows = con.execute(
        "SELECT id, title, cover_image_url FROM suno_songs "
        "WHERE visibility = 'public'").fetchall()
    con.close()
    return {clip: (title, url) for clip, title, url in rows}


def large_url(url):
    """360px db url -> 1024px variant (same CDN host)."""
    out = url.replace("/image_", "/image_large_")
    assert out != url, f"no /image_ in cover url: {url}"
    return out


def fetch_one(args):
    clip, url = args
    url = large_url(url)
    path = os.path.join(STAGING, clip + ".jpg")
    if os.path.exists(path):
        with open(path, "rb") as f:
            data = f.read()
        if data[:3] == JPEG_MAGIC:
            return clip, path, hashlib.sha256(data).hexdigest(), len(data), None
    last_err = None
    for _ in range(3):
        try:
            req = urllib.request.Request(url, headers={"User-Agent": "la.playa cover fetch"})
            with urllib.request.urlopen(req, timeout=20) as r:
                data = r.read()
            if data[:3] != JPEG_MAGIC:
                return clip, None, None, None, "not a jpeg"
            with open(path, "wb") as f:
                f.write(data)
            return clip, path, hashlib.sha256(data).hexdigest(), len(data), None
        except Exception as e:  # noqa: BLE001 - retry, report at the end
            last_err = str(e)
    return clip, None, None, None, last_err


def main():
    clips = public_clips()
    print(f"public clips: {len(clips)}")
    manifest = {}
    if os.path.exists(MANIFEST):
        manifest = json.load(open(MANIFEST))
    print(f"manifest: {len(manifest)} cached")
    missing = {c: u for c, (t, u) in clips.items() if c not in manifest}
    print(f"to fetch: {len(missing)}")
    os.makedirs(STAGING, exist_ok=True)

    failed = []
    fetched = {}
    if missing:
        with concurrent.futures.ThreadPoolExecutor(max_workers=8) as ex:
            for clip, path, sha, n, err in ex.map(
                    fetch_one, [(c, clips[c][1]) for c in sorted(missing)]):
                if err:
                    failed.append((clip, clips[clip][0], err))
                else:
                    fetched[clip] = {
                        "source_url": large_url(clips[clip][1]),
                        "file": f"suno/covers/{clip}.jpg",
                        "sha256": sha,
                        "bytes": n,
                    }
        print(f"fetched: {len(fetched)}, failed: {len(failed)}")
        for clip, title, err in failed:
            print(f"  FAILED {clip} ({title}): {err}", file=sys.stderr)

    # upload everything staged (rsync is idempotent — only new/changed
    # files transfer; no --delete, so a cleaned staging dir can never
    # wipe art the manifest still references), then verify the count
    # on the box before the manifest gains entries it cannot back.
    subprocess.run(SSH + [EC2, "mkdir", "-p", EC2_DIR], check=True)
    subprocess.run(["rsync", "-az", STAGING + "/",
                    f"{EC2}:{EC2_DIR}/"],
                   env={**os.environ,
                        "RSYNC_RSH": " ".join(SSH)}, check=True)
    # caddy runs as user caddy, not ubuntu: rsync lands files 660 and
    # the dir 2770 (no other read), which 403s. the youtube covers are
    # 644/755 — match that (same fix as the Dec 7 suno 660-mode fix).
    subprocess.run(SSH + [EC2, "chmod", "-R", "o+rX", EC2_DIR], check=True)
    out = subprocess.run(SSH + [EC2, "ls", EC2_DIR, "|", "wc", "-l"],
                         capture_output=True, text=True, check=True)
    on_box = int(out.stdout.strip())
    print(f"on EC2: {on_box} files in {EC2_DIR}")
    expected = len(manifest) + len(fetched)
    assert on_box >= expected, f"EC2 has {on_box} covers, expected >= {expected}"
    manifest.update(fetched)
    with open(MANIFEST, "w") as f:
        json.dump(manifest, f, indent=1, sort_keys=True)
        f.write("\n")
    print(f"manifest: {len(manifest)} of {len(clips)} public clips have art")
    if failed:
        print(f"{len(failed)} clip(s) without art (see FAILED lines above); "
              "they keep the placeholder", file=sys.stderr)


if __name__ == "__main__":
    main()
