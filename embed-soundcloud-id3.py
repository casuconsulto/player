#!/usr/bin/env python3
"""Embed display-name artist + cover art into soundcloud mp3 ID3.

oz dec 18, 2026: ID3 artist is the account's actual name, not the
slug, and missing track art is backfilled — all soundcloud, his
own seed accounts and other folks alike. the library side is
fetch-soundcloud-meta.py + build.py; this script fixes the files
themselves so any player reading tags (desktop la.playa included)
sees the same name/art.

Runs ON the audio host (EC2), where the mp3s live:

  python3 embed-soundcloud-id3.py --manifest soundcloud-meta.json \
      --map id3-map.json [--root /home/ubuntu/music-audio] \
      [--limit N] [--only sc_id,...]

id3-map.json: {sc_id: {"rel": "<path under root>", "title": ...}}
generated from the library audio_urls (see --make-map, run
anywhere with data.json present).

Per file: ffmpeg stream-copy (no re-encode) with the cover from
soundcloud/covers/<sc_id>.jpg as attached_pic, metadata
artist=<display name>, title=<library title>, other tags kept
(-map_metadata 0), ID3v2.3. The output is probed before it
replaces the original: duration within 1s, artist tag exact,
attached pic present. Any failure keeps the original file and is
reported by name. Idempotent: a file already carrying the right
artist + pic is skipped.
"""
import argparse
import concurrent.futures
import json
import os
import subprocess
import sys
import urllib.parse


def probe(path):
    p = subprocess.run(
        ["ffprobe", "-v", "quiet", "-print_format", "json",
         "-show_format", "-show_streams", path],
        capture_output=True, text=True)
    if p.returncode != 0:
        return None
    try:
        return json.loads(p.stdout)
    except json.JSONDecodeError:
        return None


def tags_of(info):
    if not info:
        return {}
    tags = dict(info.get("format", {}).get("tags", {}))
    return {k.lower(): v for k, v in tags.items()}


def has_pic(info):
    if not info:
        return False
    return any(s.get("codec_type") == "video"
               and s.get("disposition", {}).get("attached_pic")
               for s in info.get("streams", []))


def duration_of(info):
    try:
        return float(info["format"]["duration"])
    except (KeyError, TypeError, ValueError):
        return None


def embed_one(job):
    sc_id, rel, title, name, root = job
    src = os.path.join(root, rel)
    cover = os.path.join(root, "soundcloud", "covers", sc_id + ".jpg")
    if not os.path.exists(src):
        return sc_id, "missing", f"no file {rel}"
    if not os.path.exists(cover):
        return sc_id, "missing", f"no cover {cover}"
    before = probe(src)
    if before is None:
        return sc_id, "failed", "ffprobe failed on original"
    if tags_of(before).get("artist") == name and has_pic(before):
        return sc_id, "skipped", "already tagged"
    tmp = src + ".id3tmp.mp3"
    cmd = ["ffmpeg", "-v", "error", "-y", "-i", src, "-i", cover,
           "-map", "0:a", "-map", "1:v", "-c", "copy",
           "-map_metadata", "0",
           "-metadata", f"artist={name}",
           "-metadata", f"title={title}",
           "-id3v2_version", "3",
           "-metadata:s:v", "title=Album cover",
           "-metadata:s:v", "comment=Cover (front)",
           "-disposition:v", "attached_pic", tmp]
    p = subprocess.run(cmd, capture_output=True, text=True)
    if p.returncode != 0 or not os.path.exists(tmp):
        if os.path.exists(tmp):
            os.remove(tmp)
        return sc_id, "failed", (p.stderr or "ffmpeg failed").strip()[:200]
    after = probe(tmp)
    d0, d1 = duration_of(before), duration_of(after)
    ok = (after is not None
          and tags_of(after).get("artist") == name
          and has_pic(after)
          and d0 is not None and d1 is not None and abs(d0 - d1) <= 1.0)
    if not ok:
        os.remove(tmp)
        return sc_id, "failed", (
            f"verify failed: artist={tags_of(after).get('artist')!r} "
            f"pic={has_pic(after)} dur {d0}->{d1}")
    os.replace(tmp, src)
    return sc_id, "embedded", name


def make_map(data_json, out_path):
    tracks = json.load(open(data_json))
    mapping = {}
    for t in tracks:
        if t["source"] != "soundcloud":
            continue
        rel = urllib.parse.unquote(
            urllib.parse.urlparse(t["audio_url"]).path).lstrip("/")
        mapping[t["id"].split(":", 1)[1]] = {
            "rel": rel, "title": t["title"]}
    with open(out_path, "w") as f:
        json.dump(mapping, f, indent=1, ensure_ascii=False, sort_keys=True)
        f.write("\n")
    print(f"map: {len(mapping)} soundcloud tracks -> {out_path}")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--manifest", default="soundcloud-meta.json")
    ap.add_argument("--map", dest="map_path", default="id3-map.json")
    ap.add_argument("--root", default="/home/ubuntu/music-audio")
    ap.add_argument("--limit", type=int, default=0)
    ap.add_argument("--only", default="")
    ap.add_argument("--make-map", metavar="DATA_JSON",
                    help="write --map from a library data.json and exit")
    args = ap.parse_args()

    if args.make_map:
        make_map(args.make_map, args.map_path)
        return 0

    manifest = json.load(open(args.manifest))
    mapping = json.load(open(args.map_path))
    only = {s for s in args.only.split(",") if s}
    jobs = []
    for sc_id, entry in sorted(manifest["tracks"].items()):
        if only and sc_id not in only:
            continue
        m = mapping.get(sc_id)
        if not m:
            print(f"warn: {sc_id} in manifest, not in map", file=sys.stderr)
            continue
        jobs.append((sc_id, m["rel"], m["title"], entry["name"], args.root))
    if args.limit:
        jobs = jobs[:args.limit]
    print(f"id3 embed: {len(jobs)} files under {args.root}")

    counts = {}
    failures = []
    with concurrent.futures.ThreadPoolExecutor(max_workers=4) as ex:
        for sc_id, status, detail in ex.map(embed_one, jobs):
            counts[status] = counts.get(status, 0) + 1
            if status in ("failed", "missing"):
                failures.append((sc_id, status, detail))
    print(" ".join(f"{k}={v}" for k, v in sorted(counts.items())))
    for sc_id, status, detail in failures:
        print(f"  {status} {sc_id}: {detail}", file=sys.stderr)
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())
