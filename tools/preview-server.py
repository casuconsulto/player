#!/usr/bin/env python3
"""la.playa dev preview server (cloudzy preview environment).

Stdlib-only static server for the built player dist, following the
trackist preview pattern (renoise-tracker/docs/preview-environment.md):

- root-shaped on the per-project vhost tunes.preview.casuconsulto.click
  (the player uses absolute paths everywhere, so no base-href games);
- prefixed paths (/tunes/*, /preview/tunes/*) 302 to the root path —
  on the shared preview.casuconsulto.click host, caddy redirects
  /tunes/* to the vhost instead;
- X-Robots-Tag: noindex, nofollow on every response;
- og:url in the built html already points at the production
  canonical (tunes.casuconsulto.click) and is left untouched;
- library pages are ssr (dec 12, 2026): /, /files/, /artists/,
  /albums/, /artist/<slug>/, /album/<slug>/, /track/<slug>/,
  /listen/<id>/ and /data.json render through the real node handler
  (dist/api/player/_ssr.js) — the same code production runs, live
  /add downloads merged included. renders run in ONE persistent
  node worker (dec 20 2026): subprocess-per-render cost ~3s idle
  (node startup + baked data + library sync) and >30s under
  cloudzy load, so cache misses timed out into 501s and crawlers
  hitting unique track pages amplified each other. in-process
  render is 0-600ms. the worker holds the library sse subscription
  (LIBRARY_SUBSCRIBE=1, same as prod). per-path cache is
  stale-while-revalidate: expired entries serve immediately and
  refresh in the background (singleflight); a failed render serves
  the last good page, never a 501, when one exists. the driver
  restarts this unit on preview deploy, which respawns the worker
  on the new dist.
- /api/* is NOT shimmed: the player api needs KV + secrets that do
  not live on this box, so it degrades honestly with 501 JSON
  instead of faking responses. listen ingest, command polling,
  playlists api etc. do not work here — that is what production
  is for.

Usage: preview-server.py --root /srv/preview/player/dist --port 8012
"""
import argparse
import json
import mimetypes
import os
import select
import subprocess
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import unquote, urlparse

PREFIXES = ("/tunes", "/preview/tunes")

# ssr urls (docs/ssr-migration.md): rendered by the node handler in
# the dist, never from baked page trees (there are none anymore).
SSR_EXACT = {"/", "/files/", "/files", "/artists/", "/artists",
             "/albums/", "/albums", "/data.json"}
SSR_PREFIXES = ("/artist/", "/album/", "/track/", "/listen/")
_ssr_cache = {}  # path -> (expires_at, status, ctype, body_bytes)
SSR_TTL = 60
SSR_CACHE_MAX = 1024
RENDER_TIMEOUT = 10  # worker wedged past this: kill + respawn

# persistent worker: json-lines on stdin/stdout, one request in
# flight (renders are cpu-bound on a 1-core box; concurrency would
# only contend). stdout carries ONLY protocol lines.
_NODE_WORKER = """
const readline = require('readline');
const ssr = require(process.argv[1]);
const rl = readline.createInterface({input: process.stdin});
rl.on('line', async (line) => {
  let req;
  try { req = JSON.parse(line); } catch { return; }
  try {
    const r = await ssr.renderPage(req.path);
    process.stdout.write(JSON.stringify({status: r.status,
      contentType: r.contentType, body: r.body}) + '\\n');
  } catch (e) {
    process.stdout.write(JSON.stringify({error: String(e)}) + '\\n');
  }
});
"""


class SsrWorker:
    """one long-lived node process rendering _ssr.js pages."""

    def __init__(self, handler):
        self.handler = handler
        self.proc = None
        self.lock = threading.Lock()
        self.buf = b""

    def _spawn(self):
        env = dict(os.environ, LIBRARY_SUBSCRIBE="1")
        self.proc = subprocess.Popen(
            ["node", "-e", _NODE_WORKER, self.handler],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL, env=env)
        self.buf = b""

    def _kill(self):
        if self.proc is not None:
            try:
                self.proc.kill()
            except Exception:
                pass
            self.proc = None

    def render(self, path):
        """(status, ctype, body_bytes) or None. never raises."""
        with self.lock:
            try:
                if self.proc is None or self.proc.poll() is not None:
                    self._spawn()
                self.proc.stdin.write(
                    (json.dumps({"path": path}) + "\n").encode())
                self.proc.stdin.flush()
                line = self._readline(RENDER_TIMEOUT)
                if line is None:
                    self._kill()  # wedged: next request respawns
                    return None
                meta = json.loads(line)
                if "error" in meta:
                    return None
                return (int(meta["status"]), meta["contentType"],
                        meta["body"].encode())
            except Exception:
                self._kill()
                return None

    def _readline(self, timeout):
        deadline = time.time() + timeout
        while b"\n" not in self.buf:
            remaining = deadline - time.time()
            if remaining <= 0:
                return None
            ready, _, _ = select.select(
                [self.proc.stdout], [], [], remaining)
            if not ready:
                return None
            chunk = os.read(self.proc.stdout.fileno(), 65536)
            if not chunk:
                return None  # worker exited
            self.buf += chunk
        line, _, self.buf = self.buf.partition(b"\n")
        return line


_worker = None
_worker_root = None
_cache_lock = threading.Lock()
_refreshing = set()


def _get_worker(root):
    global _worker, _worker_root
    if _worker is None or _worker_root != root:
        handler = os.path.join(root, "api", "player", "_ssr.js")
        if not os.path.isfile(handler):
            return None
        _worker = SsrWorker(handler)
        _worker_root = root
    return _worker


def _store(path, result):
    with _cache_lock:
        if len(_ssr_cache) >= SSR_CACHE_MAX:
            now = time.time()
            for p in [p for p, v in _ssr_cache.items() if v[0] <= now]:
                del _ssr_cache[p]
            if len(_ssr_cache) >= SSR_CACHE_MAX:
                _ssr_cache.clear()
        _ssr_cache[path] = (time.time() + SSR_TTL,) + result


def _refresh(root, path):
    try:
        worker = _get_worker(root)
        result = worker.render(path) if worker else None
        if result is not None:
            _store(path, result)
    finally:
        with _cache_lock:
            _refreshing.discard(path)


def render_ssr(root, path):
    """(status, ctype, body) from dist/api/player/_ssr.js, or None.

    fresh cache: serve. expired cache: serve stale, refresh in
    background (singleflight per path). cold: render synchronously
    through the persistent worker; concurrent cold misses for the
    same path coalesce on the worker lock + cache recheck.
    """
    now = time.time()
    hit = _ssr_cache.get(path)
    if hit:
        if hit[0] <= now:
            with _cache_lock:
                start = path not in _refreshing
                if start:
                    _refreshing.add(path)
            if start:
                threading.Thread(target=_refresh, args=(root, path),
                                 daemon=True).start()
        return hit[1], hit[2], hit[3]
    worker = _get_worker(root)
    if worker is None:
        return None
    result = worker.render(path)
    if result is None:
        # a concurrent request may have filled the cache meanwhile
        hit = _ssr_cache.get(path)
        return (hit[1], hit[2], hit[3]) if hit else None
    _store(path, result)
    return result


class Preview(BaseHTTPRequestHandler):
    root = "."

    def log_message(self, *a):
        pass

    def send_bytes(self, code, body, ctype):
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-cache, must-revalidate")
        self.send_header("X-Robots-Tag", "noindex, nofollow")
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def redirect(self, location):
        self.send_response(302)
        self.send_header("Location", location)
        self.send_header("X-Robots-Tag", "noindex, nofollow")
        self.send_header("Content-Length", "0")
        self.end_headers()

    def do_HEAD(self):
        self.do_GET()

    def do_POST(self):
        self.api_unavailable()

    def api_unavailable(self):
        body = json.dumps({
            "ok": False,
            "error": "api not available on preview (no kv/secrets on this box)",
        }).encode()
        self.send_bytes(501, body, "application/json")

    def do_GET(self):
        parsed = urlparse(self.path)
        path = unquote(parsed.path)
        for prefix in PREFIXES:
            if path == prefix or path.startswith(prefix + "/"):
                rest = path[len(prefix):] or "/"
                if parsed.query:
                    rest += "?" + parsed.query
                return self.redirect(rest)
        if path.startswith("/api/"):
            return self.api_unavailable()
        if path in SSR_EXACT or path.startswith(SSR_PREFIXES):
            rendered = render_ssr(self.root, path)
            if rendered is None:
                body = json.dumps({
                    "ok": False,
                    "error": "ssr handler unavailable on preview",
                }).encode()
                return self.send_bytes(501, body, "application/json")
            status, ctype, body = rendered
            return self.send_bytes(status, body, ctype)
        # share-shell rewrites (vercel.json / player-prod parity):
        # /playlist/<id>/ and /now/<id>/ serve the one static shell;
        # the id (sys:… ids arrive percent-encoded, unquoted above)
        # is read from the pathname by the page. without this the
        # preview origin 404'd every playlist name click (dec 23).
        import re
        m = re.match(r"^/(playlist|now)/[^/]+/?$", path)
        if m:
            path = "/" + m.group(1) + "/"
        # static file, directory -> index.html; no traversal
        rel = path.lstrip("/")
        full = os.path.normpath(os.path.join(self.root, rel))
        if not full.startswith(os.path.abspath(self.root)):
            return self.send_bytes(404, b"not found", "text/plain")
        if os.path.isdir(full):
            full = os.path.join(full, "index.html")
        if not os.path.isfile(full):
            return self.send_bytes(404, b"not found", "text/plain")
        ctype = mimetypes.guess_type(full)[0] or "application/octet-stream"
        if full.endswith(".js"):
            ctype = "text/javascript"
        elif full.endswith(".json"):
            ctype = "application/json"
        elif full.endswith(".webmanifest"):
            ctype = "application/manifest+json"
        with open(full, "rb") as f:
            body = f.read()
        self.send_bytes(200, body, ctype)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--root", required=True)
    ap.add_argument("--port", type=int, default=8012)
    args = ap.parse_args()
    Preview.root = os.path.abspath(args.root)
    # warm the worker + library sync off the request path, so the
    # first real hit is not the cold one.
    threading.Thread(target=render_ssr, args=(Preview.root, "/"),
                     daemon=True).start()
    server = ThreadingHTTPServer(("127.0.0.1", args.port), Preview)
    print(f"player preview on 127.0.0.1:{args.port} root={Preview.root}")
    server.serve_forever()


if __name__ == "__main__":
    main()
