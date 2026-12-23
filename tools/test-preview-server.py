#!/usr/bin/env python3
"""preview-server checks: root-shaped static, prefix 302, api 501,
noindex everywhere, traversal refused. run: python3 tools/test-preview-server.py"""
import http.client
import os
import sys
import tempfile
import threading
from http.server import ThreadingHTTPServer

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import importlib.util
spec = importlib.util.spec_from_file_location(
    "preview_server",
    os.path.join(os.path.dirname(os.path.abspath(__file__)), "preview-server.py"))
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

fails = []
def check(name, ok, extra=""):
    print(("PASS " if ok else "FAIL ") + name + (f" — {extra}" if extra else ""))
    if not ok:
        fails.append(name)

with tempfile.TemporaryDirectory() as root:
    os.makedirs(os.path.join(root, "offline"))
    # no index.html: / is ssr now. stub the node handler in the dist.
    os.makedirs(os.path.join(root, "api", "player"))
    with open(os.path.join(root, "api", "player", "_ssr.js"), "w") as f:
        f.write("module.exports.renderPage = async (p) => ({"
                "status: p === '/track/nope/' ? 404 : 200,"
                "contentType: p === '/data.json' ? 'application/json'"
                " : 'text/html; charset=utf-8',"
                "body: 'ssr:' + p});")
    with open(os.path.join(root, "offline", "index.html"), "w") as f:
        f.write("offline page")
    os.makedirs(os.path.join(root, "playlist"))
    with open(os.path.join(root, "playlist", "index.html"), "w") as f:
        f.write("playlist shell")
    # data.json is ssr-served too; no static file
    mod.Preview.root = os.path.abspath(root)
    server = ThreadingHTTPServer(("127.0.0.1", 0), mod.Preview)
    port = server.server_address[1]
    threading.Thread(target=server.serve_forever, daemon=True).start()

    def get(path, method="GET"):
        c = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
        c.request(method, path)
        r = c.getresponse()
        body = r.read().decode("utf-8", "replace")
        headers = {k.lower(): v for k, v in r.getheaders()}
        c.close()
        return r.status, headers, body

    s, h, b = get("/")
    check("root renders ssr", s == 200 and b == "ssr:/")
    check("noindex on root", h.get("x-robots-tag") == "noindex, nofollow")
    s, h, b = get("/offline/")
    check("directory index", s == 200 and "offline page" in b)
    s, h, b = get("/data.json?fresh=1")
    check("data.json renders ssr", s == 200 and b == "ssr:/data.json")
    s, h, b = get("/track/abc/")
    check("track renders ssr", s == 200 and b == "ssr:/track/abc/")
    s, h, b = get("/track/nope/")
    check("ssr 404 passes through", s == 404)
    s, h, b = get("/tunes/offline/")
    check("prefix 302 to root path", s == 302 and h.get("location") == "/offline/")
    s, h, b = get("/preview/tunes/")
    check("legacy prefix 302 to root", s == 302 and h.get("location") == "/")
    s, h, b = get("/api/player/events", method="POST")
    check("api degrades honestly 501", s == 501 and "not available on preview" in b)
    check("noindex on api 501", h.get("x-robots-tag") == "noindex, nofollow")
    s, h, b = get("/../etc/passwd")
    check("traversal refused", s == 404)
    s, h, b = get("/nope/")
    check("unknown route 404", s == 404)
    # share-shell rewrite (dec 23 2026): system playlist ids arrive
    # percent-encoded; the shell serves, the page reads the id.
    s, h, b = get("/playlist/sys%3Aall/")
    check("playlist share shell for sys id",
          s == 200 and "playlist shell" in b)
    s, h, b = get("/playlist/sys%3Aartist%3ARucka%20Rucka%20Ali/")
    check("playlist share shell for spaced artist id", s == 200)
    s, h, b = get("/playlist/pl_abc123/")
    check("playlist share shell for manual id", s == 200)
    server.shutdown()

# persistent worker + stale-while-revalidate (dec 20 2026): the
# stub counts renders in-process; a second render showing count 2
# proves one long-lived worker, not subprocess-per-render. after
# the stub starts throwing, expired cache still serves last-good.
import time
with tempfile.TemporaryDirectory() as root2:
    os.makedirs(os.path.join(root2, "api", "player"))
    with open(os.path.join(root2, "api", "player", "_ssr.js"), "w") as f:
        f.write("let n = 0;"
                "module.exports.renderPage = async (p) => { n++;"
                " if (n > 2) throw new Error('boom');"
                " return {status: 200, contentType: 'text/html',"
                " body: 'render' + n + ':' + p}; };")
    r = mod.render_ssr(root2, "/a/")
    check("worker first render", r is not None and r[2] == b"render1:/a/")
    r = mod.render_ssr(root2, "/b/")
    check("worker persists across renders",
          r is not None and r[2] == b"render2:/b/")
    # expire /a/: stale serves immediately, background refresh fails
    mod._ssr_cache["/a/"] = (0,) + mod._ssr_cache["/a/"][1:]
    r = mod.render_ssr(root2, "/a/")
    check("expired cache serves stale", r is not None
          and r[2] == b"render1:/a/")
    time.sleep(0.5)
    r = mod.render_ssr(root2, "/a/")
    check("stale stands after failed refresh", r is not None
          and r[2] == b"render1:/a/")
    time.sleep(0.5)
    r = mod.render_ssr(root2, "/c/")
    check("cold render failure is None (501 upstream)", r is None)

total = 20
print(f"{total - len(fails)}/{total} passed")
sys.exit(1 if fails else 0)
