# ssr migration — generated page trees out of the deploy set

oz directive, dec 12 2026 ~14:35 cst: "it shouldn't be including those.
those should absolutely be ssr" — re tunes-add-rebuild stuck on vercel
api-upload-free. programmatic-first: content rendered on demand from
data, static endpoints in presentation; hand-baked per-item files are
the exception under suspicion.

## audit (dec 12 2026, before)

deploy copy `~/workspace/player`: 6,054 files, 141mb.

| tree | files | size | kind |
|---|---|---|---|
| listen/ | 4,389 | 75mb | per-item ×3 forms (semantic id, short id, legacy uuid redirect) |
| track/ | 1,463 | 21mb | per-item |
| album/ | 68 | 2.4mb | per-item |
| artist/ | 40 | 1.7mb | per-item |
| index.html | 1 | 592kb | library-derived (all groups) |
| files/ | 1 | 864kb | library-derived (flat list) |
| artists/ albums/ | 2 | 56kb | library-derived indexes |
| assets/ | 56 | 37mb | code + fonts (37mb is fonts) |
| api/ | 13 | 400kb | one router function + handlers + generated _meta/_ids |
| fixed pages | ~11 | ~250kb | settings/recaps/now/remote/add/playlists/playlist/offline/local/offline.html |
| data.json | 1 | 3.66mb | 1,716 tracks, client registry + swr cache |

every library change re-uploaded ~5,960 generated pages. that is the
api-upload-free wall; `--archive=tgz` was an interim unblock, not a fix.

## design

one ssr route inside the existing single router function
(`api/player/router.js`, route `ssr`, handler `_ssr.js`) — no new
vercel function, consolidation direction preserved. vercel.json
rewrites map the public urls to it:

- `/` `/files/` `/artists/` `/albums/` (library-derived indexes)
- `/artist/:slug/` `/album/:slug/` `/track/:slug/` `/listen/:id/`
  (per-item; listen resolves semantic id, short id, and the legacy
  uuid alias → redirect page, exactly as the static trees did)

urls byte-identical. og/twitter meta per page identical (same head()
inputs). lowercase typography untouched — markup is the same markup.

### templates generated, not duplicated

build.py stays the single source of markup truth. instead of writing
page trees, it writes `api/player/_ssr-templates.js`: the boot/legacy
scripts, site_header variants, filter input, player chrome, site
constants. `_ssr.js` composes pages from those templates + track data
with the same composition build.py used. a chrome change in build.py
flows to ssr on the next build; there is no second copy to drift.

### data source — and killing the watcher

oz, dec 12 ~14:37 cst: auto-deploy crons morning only (tunes-add-rebuild
moved 15m → daily ~07:27); daytime deploys need his approval. design
target: the watcher deploy becomes unnecessary entirely — new downloads
appear with no redeploy.

so the ssr handler merges two sources at runtime:

- **seed** (soundcloud seed, suno published/v45, yung innanet): baked
  by build.py into `api/player/_tracks.js`. changes only when oz
  publishes new seed material — a code/content change, deploy-worthy.
- **added** (/add downloads): fetched live from the pond service
  (`{ADD_SERVICE_URL}/api/library.json`, the same source build.py
  used), transformed with the same rules build.py applied (slug,
  duration, lyrics, short id derived deterministically), cached 60s
  in module scope. fetch failure falls back to the baked added
  snapshot — stale, never broken, never empty.

`/data.json` is served by the same handler from the same merged
library, so the client registry, offline swr cache, and
fresh-registry skew fix see new downloads too. a download lands in
the pond, and within ~a minute it is in the library, its artist/album
pages, its track/listen pages, and data.json. no build, no deploy.

what still forces a deploy after this: code changes (player, chrome,
templates), seed library changes (new suno publications, seed
soundcloud/yung-innanet changes), theme/font vendoring, fixed-page
content. what the morning cron still does: refreshes the baked seed +
added snapshot and ships any accumulated code — a daily catch-up, not
a freshness mechanism. it can retire entirely once seed data also
moves to a runtime source (ingest channel); until then it is the
seed-refresh path, and missing a day costs nothing user-visible.

kv was considered and rejected for now: the pond service already is
the added-library source of truth with a public read endpoint; kv
would add a second writer and a consistency question. cold start
parses ~3.5mb baked json — tens of ms, once per instance; indexes
built lazily, cached in module scope, rebuilt when the live added
set changes.

### spa contract

unchanged. ssr returns the full page; in-app navigation fetches it,
swaps `#spa-content`, pushStates — shell, audio element, and queue
survive exactly as with static pages. no fragment mode: one markup
path for direct load, refresh, no-js, and spa swap. `/track/<slug>/`
keeps its current shape (own minimal player, not an spa target — the
known shell hole; fixing it is a separate change, not smuggled in).

### caching

`cache-control: public, s-maxage=60, stale-while-revalidate=3600`.
data is baked per deployment, so pages only change on deploy; short
s-maxage bounds staleness if edge cache survives a deploy, swr keeps
repeat views fast. unknown slug/id → 404, same as static.

### what stays baked, and why

fixed pages (settings, recaps, now, remote, add, playlists, playlist
shell, offline, local, offline.html): single small files, no per-item
fan-out, several must work offline from the sw precache or with no
api at all. add/ carries build-time recent rows as its no-js fallback
(refreshed live by add.js) — one file, justified. assets/fonts stay
(37mb, 56 files — count is not the problem, and fonts are blobs).
sw.js/offline.html stay precached shell.

### preview

preview-server.py learns to render ssr routes by invoking the node
handler (node exists on the box) instead of 501-ing or serving stale
trees; /api/player/* non-ssr routes keep the honest 501 (no kv/secrets
on the box).

### deploy set after

code + data + fixed pages: ~95 files. generated trees and index.html
leave the manifest deploy_set (driver-chat coordination — see report).
build.py deletes the stale generated trees locally so preview staging
and any hand deploy can't ship them by accident.
