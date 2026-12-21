#!/usr/bin/env python3
"""Fetch SoundCloud display names + track art for every SC track.

oz dec 18, 2026: all soundcloud (his own seed accounts and other
folks alike) shows the account's actual display name, not the url
slug, and missing track art is backfilled. seed tracks (627) had
cover_url None hardcoded in build.py and artist = account slug;
pond-added tracks (280) had sibling jpgs but still slug artists
(morbid, 0xdade, eraser_pp4l...).

Source: SoundCloud oEmbed (no auth, no client_id scraping).
Per track: author_name is the account display name (Morbid,
A N . K A L × B A D, dade, êrãsêr), thumbnail_url is the track
art at t500x500, or fb_placeholder.png when the track has none —
then the account avatar (oEmbed on the account url) stands in,
marked art_kind="avatar" so the substitution is never silent.

What it does:
  1. reads seed tracks (vercel-apps/music/data.json) + pond-added
     soundcloud entries (added.json cache);
  2. oEmbeds every track + every account (concurrency 8, retries);
  3. downloads art missing from soundcloud-meta.json into
     ~/workspace/soundcloud-covers-staging/<sc_id>.jpg;
  4. rsyncs staging to the audio host
     (/home/ubuntu/music-audio/soundcloud/covers/, served as
     https://audio.casuconsulto.click/soundcloud/covers/<id>.jpg);
  5. verifies the files landed on EC2, then writes
     soundcloud-meta.json (accounts + tracks) next to this script.

build.py reads the manifest only — a rebuild never fetches.
Re-run when new soundcloud tracks land: only missing art and
unseen tracks are fetched (names refresh every run).
A track whose oEmbed/art genuinely fails is reported by name and
left out of the manifest (build falls back to slug + placeholder);
never substitute another track's art.
"""
import concurrent.futures
import hashlib
import json
import os
import subprocess
import sys
import urllib.parse
from collections import Counter

HOME = os.path.expanduser("~")
REPO = os.path.dirname(os.path.abspath(__file__))
MUSIC_DATA = os.path.join(HOME, "workspace/vercel-apps/music/data.json")
ADDED_CACHE = os.path.join(REPO, "added.json")
MANIFEST = os.path.join(REPO, "soundcloud-meta.json")
STAGING = os.path.join(HOME, "workspace/soundcloud-covers-staging")
EC2 = "ubuntu@54.204.96.124"
EC2_DIR = "/home/ubuntu/music-audio/soundcloud/covers"
SSH = ["ssh", "-i", os.path.join(HOME, ".ssh/id_ed25519"),
       "-o", "IdentitiesOnly=yes", "-o", "StrictHostKeyChecking=accept-new"]
JPEG_MAGIC = b"\xff\xd8\xff"
PLACEHOLDER = "fb_placeholder"


def curl(url, binary=False):
    cmd = ["curl", "-sS", "--fail", "--max-time", "30",
           "-A", "la.playa soundcloud meta fetch", url]
    p = subprocess.run(cmd, capture_output=True)
    if p.returncode != 0:
        raise RuntimeError(p.stderr.decode("utf-8", "replace").strip()[:200])
    return p.stdout if binary else p.stdout.decode("utf-8", "replace")


def oembed(url):
    q = urllib.parse.urlencode({"url": url, "format": "json"})
    last = None
    for _ in range(3):
        try:
            return json.loads(curl("https://soundcloud.com/oembed?" + q))
        except Exception as e:  # noqa: BLE001 - retry, report at end
            last = e
    raise last


def account_slug(url):
    parts = [p for p in urllib.parse.urlparse(url).path.split("/") if p]
    return parts[0] if parts else ""


def load_tracks():
    """sc_id (str) -> {account, title, permalink} for seed + added."""
    out = {}
    for t in json.load(open(MUSIC_DATA)):
        out[str(t["sc_id"])] = {
            "account": t["account"], "title": t["title"],
            "permalink": t["permalink_url"],
        }
    if os.path.exists(ADDED_CACHE):
        for e in json.load(open(ADDED_CACHE)):
            if e["source"] != "soundcloud":
                continue
            sc_id = str(e["id"]).split(":", 1)[1]
            out[sc_id] = {
                "account": account_slug(e["origin_url"]),
                "title": e["title"], "permalink": e["origin_url"],
            }
    return out


def fetch_track(item):
    sc_id, t = item
    try:
        oe = oembed(t["permalink"])
    except Exception as e:  # noqa: BLE001
        return sc_id, None, str(e)
    thumb = oe.get("thumbnail_url") or ""
    return sc_id, {
        "name": (oe.get("author_name") or "").strip(),
        "thumb": thumb if PLACEHOLDER not in thumb else "",
    }, None


def fetch_account(slug):
    try:
        oe = oembed("https://soundcloud.com/" + slug)
    except Exception as e:  # noqa: BLE001
        return slug, None, str(e)
    thumb = oe.get("thumbnail_url") or ""
    return slug, {
        "name": (oe.get("author_name") or oe.get("title") or "").strip(),
        "avatar": thumb if PLACEHOLDER not in thumb else "",
    }, None


def fetch_art(item):
    sc_id, url = item
    path = os.path.join(STAGING, sc_id + ".jpg")
    if os.path.exists(path):
        data = open(path, "rb").read()
        if data[:3] == JPEG_MAGIC:
            return sc_id, hashlib.sha256(data).hexdigest(), len(data), None
    last = None
    for _ in range(3):
        try:
            data = curl(url, binary=True)
            if data[:3] != JPEG_MAGIC:
                return sc_id, None, None, "not a jpeg"
            with open(path, "wb") as f:
                f.write(data)
            return sc_id, hashlib.sha256(data).hexdigest(), len(data), None
        except Exception as e:  # noqa: BLE001
            last = str(e)
    return sc_id, None, None, last


def main():
    tracks = load_tracks()
    accounts = sorted({t["account"] for t in tracks.values()})
    print(f"soundcloud tracks: {len(tracks)} across {len(accounts)} accounts")

    manifest = {"accounts": {}, "tracks": {}}
    if os.path.exists(MANIFEST):
        manifest = json.load(open(MANIFEST))
    print(f"manifest cached: {len(manifest.get('tracks', {}))} tracks")

    failed = []
    with concurrent.futures.ThreadPoolExecutor(max_workers=8) as ex:
        acct_meta = {}
        for slug, meta, err in ex.map(fetch_account, accounts):
            if err:
                failed.append((f"account {slug}", err))
            else:
                acct_meta[slug] = meta
        track_meta = {}
        for sc_id, meta, err in ex.map(fetch_track, sorted(tracks.items())):
            if err:
                failed.append((f"{tracks[sc_id]['account']} — "
                               f"{tracks[sc_id]['title']} ({sc_id})", err))
            else:
                track_meta[sc_id] = meta

    # account display name: consensus of its tracks' author_name,
    # falling back to the account oEmbed title.
    names = {}
    for slug in accounts:
        votes = Counter(track_meta[s]["name"] for s, t in tracks.items()
                        if t["account"] == slug and s in track_meta
                        and track_meta[s]["name"])
        names[slug] = (votes.most_common(1)[0][0] if votes
                       else acct_meta.get(slug, {}).get("name", ""))
        if not names[slug]:
            failed.append((f"account {slug}", "no display name from oembed"))
    for slug in accounts:
        print(f"  {slug} -> {names[slug]!r} "
              f"({sum(1 for t in tracks.values() if t['account'] == slug)} tracks)")

    # art source per track: own thumbnail, else account avatar.
    art_jobs = {}
    entries = {}
    for sc_id, t in sorted(tracks.items()):
        if sc_id not in track_meta or not names[t["account"]]:
            continue
        thumb = track_meta[sc_id]["thumb"]
        avatar = acct_meta.get(t["account"], {}).get("avatar", "")
        src, kind = (thumb, "track") if thumb else (avatar, "avatar")
        if not src:
            failed.append((f"{t['account']} — {t['title']} ({sc_id})",
                           "no track art and no avatar"))
            continue
        entries[sc_id] = {
            "account": t["account"], "name": names[t["account"]],
            "art_kind": kind, "art_source": src,
            "file": f"soundcloud/covers/{sc_id}.jpg",
        }
        cached = manifest.get("tracks", {}).get(sc_id)
        if not cached or cached.get("art_source") != src \
                or not os.path.exists(os.path.join(STAGING, sc_id + ".jpg")):
            art_jobs[sc_id] = src
        else:
            entries[sc_id]["sha256"] = cached["sha256"]
            entries[sc_id]["bytes"] = cached["bytes"]

    os.makedirs(STAGING, exist_ok=True)
    print(f"art to fetch: {len(art_jobs)} "
          f"({sum(1 for e in entries.values() if e['art_kind'] == 'avatar')} "
          f"avatar fallbacks of {len(entries)})")
    if art_jobs:
        # avatar fallbacks repeat one source url across an account's
        # tracks: fetch each distinct url once, copy to siblings.
        by_src = {}
        for sc_id, src in art_jobs.items():
            by_src.setdefault(src, []).append(sc_id)
        uniq_jobs = {ids[0]: src for src, ids in by_src.items()}
        print(f"distinct art urls: {len(uniq_jobs)}")
        with concurrent.futures.ThreadPoolExecutor(max_workers=8) as ex:
            for sc_id, sha, n, err in ex.map(fetch_art,
                                             sorted(uniq_jobs.items())):
                siblings = by_src[uniq_jobs[sc_id]]
                if err:
                    for sib in siblings:
                        # a prior manifest entry means art is
                        # already staged + hosted (e.g. sibling
                        # cover): keep it, don't lose the track
                        # to a transient thumbnail 403.
                        cached = manifest.get("tracks", {}).get(sib)
                        if cached and os.path.exists(
                                os.path.join(STAGING, sib + ".jpg")):
                            entries[sib] = cached
                            print(f"art {sib} fetch failed ({err}); "
                                  "keeping cached manifest entry")
                        else:
                            failed.append((f"art {sib} "
                                           f"({tracks[sib]['title']})", err))
                            entries.pop(sib, None)
                else:
                    import shutil
                    for sib in siblings:
                        if sib != sc_id:
                            shutil.copyfile(
                                os.path.join(STAGING, sc_id + ".jpg"),
                                os.path.join(STAGING, sib + ".jpg"))
                        entries[sib]["sha256"] = sha
                        entries[sib]["bytes"] = n

    # stage on the audio host, verify, then write the manifest.
    subprocess.run(SSH + [EC2, f"mkdir -p {EC2_DIR} && chmod 755 {EC2_DIR}"], check=True)
    subprocess.run(["rsync", "-az", "-e", " ".join(SSH),
                    STAGING + "/", f"{EC2}:{EC2_DIR}/"], check=True)
    subprocess.run(SSH + [EC2, f"chmod 644 {EC2_DIR}/*.jpg"], check=True)
    remote = subprocess.run(
        SSH + [EC2, f"ls {EC2_DIR} | wc -l"],
        capture_output=True, text=True, check=True).stdout.strip()
    print(f"ec2 {EC2_DIR}: {remote} files")
    assert int(remote) >= len(entries), "covers missing on ec2 after rsync"

    out = {
        "accounts": {slug: {"name": names[slug],
                            "avatar_source":
                                acct_meta.get(slug, {}).get("avatar", "")}
                     for slug in accounts if names[slug]},
        "tracks": entries,
    }
    with open(MANIFEST, "w") as f:
        json.dump(out, f, indent=1, ensure_ascii=False, sort_keys=True)
        f.write("\n")
    print(f"manifest: {len(entries)}/{len(tracks)} tracks, "
          f"{len(out['accounts'])}/{len(accounts)} accounts -> {MANIFEST}")
    if failed:
        print(f"FAILED {len(failed)}:", file=sys.stderr)
        for what, err in failed:
            print(f"  {what}: {err}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
