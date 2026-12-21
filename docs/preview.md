# la.playa preview environment

set up dec 11, 2026, following renoise-tracker/docs/preview-environment.md
"adding a project". preview-first: iterate here, production deploys are
deliberate batched releases through the budget driver.

- **vhost:** https://tunes.preview.casuconsulto.click/ — root-shaped
  (label matches the root subdomain `tunes`, per oz dec 11 2026).
- **prefix:** https://preview.casuconsulto.click/tunes/ → 302 to vhost.
- **box:** cloudzy, `/srv/preview/player/{dist,preview-server.py}`,
  loopback **port 8012** (trackist 8010, docs 8011),
  systemd `preview-player.service` (user tacitus, restart on failure).
- **deploy:** `tools/deploy-preview.sh` — build, rsync --delete the
  prod file set, restart unit, curl-verify. idempotent.
- **server:** `tools/preview-server.py` (stdlib only, tests
  `tools/test-preview-server.py`). noindex on every response; og:url
  stays production-canonical; prefixed paths 302 to root.
- **api:** not shimmed — no KV/secrets on the box, `/api/*` returns
  honest 501 JSON. static surfaces work; ingest/command/playlists
  api do not. production is the api test.
