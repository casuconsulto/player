# la.playa offline / PWA / local files — design spec

status: stage 1 built Dec 11, 2026 (event-sourced listen tracking);
stage 2 built Dec 11, 2026 (service worker app shell, below);
stage 3 built Dec 11, 2026 (downloads + local files, below) —
oz's sequence complete. oz's sequence (Dec 11, 2026): (1) tracking
outbox + batch ingest, (2) service worker shell, (3) downloads +
local files. stage 1 supersedes this spec's listen-counting
assumptions (§5): events are event-sourced, not delta posts with a
queue — client writes every play/listen event to an IndexedDB
outbox (assets/event-outbox.js, cap 5000), syncs batches to
POST /api/player/events, server dedupes by event_id (90-day marks)
and stores ts = client_ts so offline listens attribute to the day
they happened. /api/player/play + /listen remain live for legacy
clients; the player no longer posts to them.

stage 2 as built (§2, with deviations): SW_TEMPLATE in build.py →
/sw.js at root, registration in the chrome (every shell page incl.
share/listen; /remote/ deliberately excluded), skipWaiting +
clients.claim, no forced reload (playback survives updates).
deviations from §2, both because the library rebuilds every ~15 min
via cron: (a) BUILD_ID hashes the shell code, not data.json — a
data-only rebuild must not churn the worker or re-precache ~420 KB
of shell; (b) navigations are network-first with last-visited
fallback, not cache-first — online never sees a stale shell against
a new api. data.json (3.3 MB) is seeded best-effort into a stable
cache at install and served network-first with a 2s stale escape
(dec 18 2026 — SWR left the registry one load behind ingests;
slow/offline still serves the cached copy), not
precached into the versioned shell. fonts total 37 MB: only
gohufont seeded, other families runtime-cache capped at 40. cover
art cache-first capped at 300, visited pages capped at 200, theme
selector stale-while-revalidate. /api/*, audio, and the 343 iframe
are never intercepted; viz toggle offline (embed never loaded)
keeps the art and toasts. manifest gained explicit id + scope "/"
(ios web-app identity). laplaya-audio-v1 is already preserved by
the activate cleanup for stage 3.

stage 3 as built (§3-§5): assets/offline.js owns both collections.
downloads: sequential batch fetch with real byte progress into
laplaya-audio-v1 (audio + cover), idb records reconciled against
cache keys on load (evicted = "missing — re-download"); the worker
serves saved audio with 206 range slicing (open/suffix/416) and
passes unsaved audio through storing nothing. actions: context
menu, select bar, playlist button, artist/album download-all
(confirm past 25), full-screen toggle; saved badge on rows;
offline queue skips unsaved tracks with a toast. local files:
picker + drag/drop on /local/, accept-by-extension (ios files app
empty type) with a duration probe as decode validation, minimal
id3v2 reader + filename fallback (no dependency), idb blobs,
local:<sha256(name+size)> ids, same-file reimport replaces.
listens + now-playing carry local: ids with sanitized
title/artist; stats count them in personal totals, source 'local'.
shared pool, 2 gb soft cap (settings + /offline/), persist()
requested on first save and reported honestly. deviations: none
from §3-§5 substance; §6's assets/local.js folded into
assets/offline.js (one manager, two pages), and group download
covers artist/album/playlist/select rather than index groups
(whole collections — select mode is the deliberate path there).

## 0. what this is, and what it is not

oz wants la.playa usable as an offline app: the player keeps working with no
connection, tracks can be downloaded for offline listening, and files from
the device can be added and played — without anything ever being uploaded
to a server. "upload" was a misnomer and is out: no file ever leaves the
device in this feature.

three separable parts:

1. **service worker + app shell offline** — the PWA part. the player loads
   and browses with no connection.
2. **per-track offline downloads** — a track is explicitly saved for
   offline, and lives in its own offline list.
3. **local files** — files picked from the device (picker + drag and
   drop) play in the player, in their own local-files section.

each part can land without the others (§7).

## 1. current state (grounding)

- player source: `~/workspace/vercel-apps/player`. `build.py` generates the
  whole static site into that dir (markup, `assets/style.css` from the `CSS`
  template, `data.json`, track/artist/album pages). edit templates, never
  generated files. deploy is the Vercel CLI from a clean temp dir named
  exactly `player`, established copy set, `--archive=tgz`.
- PWA today: `manifest.json` at the root (`display: standalone`,
  `theme_color: #050505`, 180/192/512 icons), linked from `head()` in
  `build.py`, plus `apple-mobile-web-app-capable` and the touch icon. there
  is **no service worker** and nothing works offline.
- playback: one `<audio id="player" preload="metadata">` in the persistent
  SPA shell (`player_chrome()` in `build.py`). `loadTrack()` in
  `assets/index-player.js` sets `audio.src = t.audioUrl` and plays. the
  track registry is built from the DOM rows (`__playerRegisterRows`), no
  extra fetch. the queue is **in-memory only** — a refresh resets playback
  and the queue. Media Session is wired (`play`/`pause`/`previoustrack`/
  `nexttrack`/`seekto`). listen deltas post to `POST /api/player/listen`
  via `sendBeacon`, with no offline queueing today.
- library: `data.json`, 1,232 tracks (626 SoundCloud, 606 Suno), fields
  `id, slug, title, artist, album, cover_url, duration_ms, audio_url,
  source, suno_group, lyrics, synced_lyrics, ...`. `fetchLyrics()` in the
  player fetches `/data.json` at runtime for full-screen lyrics.
- audio is cross-origin: `https://audio.casuconsulto.click`, Caddy on EC2
  `54.204.96.124`, files under `/home/ubuntu/music-audio/`. total audio on
  disk ≈ 6.7 GB for 1,232 tracks, ≈ 5.4 MB per track on average. cover art
  is a `cover_url` on some tracks (Suno + /add downloads).
- navigation: the drawer holds library, files, artists, albums, queue,
  recaps, add, playlists. `/settings/` is its own page with its own small
  script (`assets/settings.js`, `window.__spaSettings`).
- standing rules that bind this design: no Google Fonts (system stacks
  only); no-JS rule (content browsable by dumb clients via real path URLs
  where server-side content exists); mobile interface early (phone-first);
  anything accepting files supports drag and drop; lowercase copy; 24-hour
  times.

## 2. part A — service worker + app shell offline

### 2.1 the file

- source: a `SW` string template in `build.py` (same convention as the
  `CSS` template), written to `SRC/sw.js` at build time. the build injects
  one constant: `BUILD_ID` — the sha-256 of `data.json` (or the build
  timestamp if the hash is unavailable), so a new deploy gets a new shell
  cache and old caches are dropped on activation.
- the SW **must be served from the site root** (`/sw.js`): a worker under
  `/assets/` can only control `/assets/*`. add `sw.js` to the Vercel
  deploy copy set — it is not in the set today.
- registration: in `index-player.js` init (or a small inline script in
  `player_chrome()`), `if ('serviceWorker' in navigator)` then
  `register('/sw.js')` after load. registration is JS-only and fails soft:
  no SW, no offline, everything else works exactly as today.

### 2.2 caches (three, separate on purpose)

| cache | contents | lifetime |
|---|---|---|
| `laplaya-shell-v<BUILD_ID>` | precached app shell (below) | versioned — a new deploy activates a new SW, which deletes old shell caches |
| `laplaya-pages-v1` | pages visited while online (runtime cache) | stable across deploys; entries expire by LRU, cap ~200 pages |
| `laplaya-audio-v1` | explicitly downloaded audio + covers (part B only) | **stable across deploys — never wiped by a new shell version** |

the audio cache is separate because the shell cache is wiped on every
deploy; wiping it would delete every offline download on every rebuild,
and the player rebuilds often (the /add cron rebuilds on every library
change).

### 2.3 precache list (shell)

`/`, `/manifest.json`, `/assets/style.css`, `/assets/index-player.js`,
`/assets/settings.js`, `/assets/add.js`, `/assets/recaps.js`,
`/assets/icon-192.png`, `/assets/icon-512.png`, `/apple-touch-icon.png`,
`/data.json`. install precaches these and only these. track/artist/album
pages are **not** precached (1,232+ pages) — they enter `laplaya-pages-v1`
on visit, cache-first with a network fallback, so the library you actually
browse offline is the library you already visited.

### 2.4 fetch strategy

- same-origin navigation + shell assets: cache-first, network fallback;
  if both fail, the SW serves a minimal offline fallback page (static,
  built by `build.py`, explaining the player is offline and linking
  `/offline/`).
- `/data.json`: network-first while online, stale escape after 2s
  (dec 18 2026; stale-while-revalidate left the registry one load
  behind every ingest), last-known data offline. a stale library
  offline is acceptable — it is the last-known library, and the
  page says so.
- `audio.casuconsulto.click` audio: **only** serve from `laplaya-audio-v1`
  when the request URL is in the cache; otherwise pass through to the
  network untouched. never opportunistically cache played audio (§3).
- `/api/*` (listen posts, playlist writes): never intercepted, never
  cached. the listen beacon goes to the network or fails; §5 covers the
  offline queue for it.
- cover art (`cover_url`, same audio origin): cached alongside its track
  on explicit download (§3), same cache, same rules.

### 2.5 the one hard dependency: range requests + CORS

the `<audio>` element plays progressively with byte-range requests, and
seeking is a range request. a SW that answers a range request with a full
200 (or with a sliced body and no `Content-Range`) breaks seeking — on
iOS it breaks playback outright. so the SW's audio handler **must**
answer `Range` with a proper `206` + `Content-Range`, slicing the cached
response body.

slicing a cached response requires reading its bytes, which requires a
**non-opaque** response, which requires CORS:

1. Caddy on the audio origin gains `Access-Control-Allow-Origin: *` (or
   the tunes origin) for `GET` on the audio paths.
2. the `<audio>` element gains `crossorigin="anonymous"` in
   `player_chrome()`.

without those two changes, cached audio is opaque: it can be stored and
played start-to-finish, but it cannot be sliced, so seeking breaks.
this is a hard dependency for part B, not an optimisation. if the CORS
change is refused, part B ships degraded (full-file playback, broken
seek) and the spec says so on the offline page instead of pretending
otherwise.

## 3. part B — per-track offline downloads

### 3.1 what "downloaded for offline" means

an explicit per-track action, never automatic. the source of truth is an
IndexedDB record, **not** the cache contents: store `laplaya-offline`,
one record per track — `{id, slug, title, artist, audio_url, cover_url,
bytes, cached_at}`. the bytes live in `laplaya-audio-v1`; the record is
what the offline list renders. on page load the list is verified against
the cache (`cache.match` per entry); an entry whose bytes are gone (OS
eviction, §5) is shown as "missing — re-download", never silently
dropped and never shown as available.

### 3.2 UI

- control: a download-for-offline button on track rows (long-press menu
  + full-screen player, alongside "add to queue" / "add to playlist").
  while downloading it shows progress; when done it becomes a "saved
  offline" state with a remove action.
- download flow: `fetch(audio_url)` with a streaming reader for progress
  (assemble into a Blob, then a single `cache.put`), then cache the cover
  the same way, then write the IDB record. progress is real bytes, not a
  spinner. failure mid-download removes the partial entry and reports
  the error verbatim.
- list: a real route `/offline/` (static page from `build.py`, list
  rendered by JS from the IDB store), with a drawer entry "offline".
  rows play inline exactly like library rows. each row has remove; the
  page has "remove all" and a storage meter (`navigator.storage.estimate()`,
  used vs quota, plus the soft cap from §5).
- removal: deletes the cache entry (audio + cover) and the IDB record.
  removing a track that is in the queue does not disturb the queue — it
  simply will not play offline afterwards (§4).

### 3.3 playback when offline

- the SW answers audio requests from `laplaya-audio-v1` with range
  support (§2.5). the player code does not change: `loadTrack` sets the
  same `audio.src`, the SW serves it. Media Session is unchanged.
- queue: when `navigator.onLine === false`, advancing skips any track
  not in the offline store (toast: "not available offline") instead of
  stalling on a failed load. rows for uncached tracks are visibly marked
  while offline (a "saved" badge on cached ones; uncached rows tap to a
  toast, not a hang).
- the /add downloads and the offline downloads are the same files: an
  offline download fetches the already-downloaded mp3 from
  `audio.casuconsulto.click` — it never re-downloads from YouTube /
  SoundCloud / Suno.

## 4. part C — local files

### 4.1 what it is

files picked from the device play in la.playa. nothing is sent anywhere:
no server call, no upload, no retention-pond involvement. the files live
in the browser only.

### 4.2 entry points + section

- route `/local/` (static page from `build.py`, drawer entry "local
  files"). entry points: a file input (`<input type="file"
  accept="audio/*" multiple>`) and a drop zone on the same page — the
  drag-and-drop rule applies here, and it works on desktop and iPad; on
  iPhone the picker is the path (iOS has no file drag into Safari).
- the section is separate from the library: local files never enter
  `data.json`, never mix into the library counts, never appear in
  `/files/`, `/artists/`, or recaps' library totals. they are their own
  list, with their own rows, in the same row style.
- playback: each file gets a registry entry `local:<sha-256 of name+size>`
  with `audioUrl` = `URL.createObjectURL(file)` for the session. it plays
  through the same `<audio>` element, the same queue, the same Media
  Session, the same full-screen player. a local file can be queued
  alongside library tracks.

### 4.3 persistence

- bytes are copied into IndexedDB, store `laplaya-local`: `{id, name,
  size, type, duration_ms, added_at, blob}`. metadata: duration from a
  throwaway `Audio` element's `loadedmetadata` at import; artist/title
  from the filename (`artist - title.mp3` split, else title = filename);
  ID3 parsing in-browser is **not** in v1 — no new dependency for it
  (a vendored parser is a later option, listed in §8).
- the IDB copy **is** the persistence story on every platform, iOS
  included — there is no File System Access API on Safari, so there are
  no persistent file handles to store instead. one code path everywhere.
- across restarts the list is rehydrated from IDB and new object URLs
  are minted per session. removal is per-file plus "remove all" on the
  page. the storage meter on `/offline/` shows combined usage
  (offline audio + local files) against the soft cap (§5).
- limits, stated up front on the page: local files share the same
  storage pool and the same eviction risk as offline audio (§5). a file
  bigger than the remaining soft cap is refused at import with the
  reason shown, not half-imported.

## 5. cross-cutting: storage, eviction, iOS — stated honestly

- **pool + soft cap.** offline audio and local files share one pool.
  default soft cap 2 GB combined, changeable in settings. the cap is
  enforced at import/download time; the OS quota
  (`navigator.storage.estimate()`) is shown next to it. the cap is a
  guard against filling the device, not a promise the OS will grant the
  space.
- **eviction.** the browser/OS may evict Cache API and IndexedDB data
  under storage pressure. the design never assumes an entry survives:
  the offline list re-verifies against the cache on load (§3.1) and
  local files are checked against IDB the same way. nothing is
  auto-evicted by the player; if the OS evicts, the page says so per
  entry instead of failing silently at play time.
- **persistence request.** on the first offline download or first local
  file, call `navigator.storage.persist()` and show the result. on iOS,
  a home-screen-installed web app is treated more favourably for
  persistent storage than a plain Safari tab — which is one more reason
  the install prompt matters — but no exact byte figure is promised
  anywhere, because Safari does not publish one and it varies by device
  and free space. the iPhone check in §9 is how this gets verified
  instead of asserted.
- **iOS specifics.**
  - service workers and the Cache API work in Safari (iOS 11.3+); the
    SW in §2 is supported.
  - `showOpenFilePicker` (File System Access) does **not** exist in
    Safari — the picker is `<input type="file">`, and drag-and-drop
    into Safari on iPhone is effectively absent (picker only; iPad
    drag from Files works).
  - range requests are the sharp edge: iOS's media element is strict
    about `206` + `Content-Range`, which is why §2.5 is a hard
    dependency and not a nice-to-have.
  - the app is already a home-screen web app (manifest + touch icon);
    offline is the feature that makes installing it worth doing.
- **listen counting offline.** deltas that cannot be posted are queued
  in IndexedDB (same store shape as the KV event, capped at 500
  entries, oldest dropped past the cap) and flushed on the next online
  load. the 30-seconds-of-actual-play rule still applies; nothing is
  counted twice — a flushed event is deleted from the queue only after
  the POST succeeds. local-file listens are counted the same way (see
  §8, question 2).
- **no-JS rule, honestly.** the static library stays browsable with JS
  off — that does not change. offline playback, the offline list, and
  local files are inherently JS features (SW, IDB, file picker) and are
  progressive enhancement on top of the static site. `/offline/` and
  `/local/` still render a static explanation with JS off; the lists
  themselves need JS, and the pages say so instead of rendering empty.

## 6. build + deploy changes (all three parts)

- `build.py`: the `SW` template + writing `SRC/sw.js` with `BUILD_ID`;
  two new static routes (`/offline/`, `/local/`) with drawer entries;
  the `crossorigin="anonymous"` attribute on `#player` in
  `player_chrome()`; download/remove controls on rows and in the
  full-screen player; storage meter + remove-all on `/offline/`.
- new client code: `assets/offline.js` (SW registration, download /
  remove, IDB stores, storage meter, offline list rendering) and
  `assets/local.js` (picker, drop zone, IDB local store, local list
  rendering). both load `defer` from `player_chrome()` like the other
  per-page scripts, and re-init through `window.__spa*` hooks after a
  content swap.
- Caddy (audio origin): `Access-Control-Allow-Origin` for `GET` on the
  audio paths (§2.5). one config change, validate the Caddyfile before
  reload — the same box hosts the gigglebitch API, do not touch its
  block.
- Vercel deploy copy set gains `sw.js` at the root. the rebuild cron
  (`tunes-add-rebuild`, 15 min, hash-gated) is unaffected — a rebuild
  bumps `BUILD_ID`, the SW activates the new shell cache, and the audio
  cache survives because it is a separate, stable cache name.
- sequencing against in-flight work: v1.1.0 (delete/cancel/play-from-queue
  + the build.py prune step, in progress as of Dec 9) and the `player-icons`
  branch (full-screen player icons, preview only) both touch `build.py`
  and the player chrome. this work branches from `add-queue` after those
  land, or on its own branch with a rebase — do not stack parallel edits
  to `build.py`.

## 7. sequencing (recommended)

1. **local files first.** no SW, no Caddy change, no new infra. it proves
   the IDB storage patterns, the new-section UI, and the storage meter —
   all of which parts A and B reuse — and it works everywhere immediately,
   including iOS. smallest blast radius, fastest value.
2. **service worker + app shell offline (+ the Caddy CORS change).**
   this is the headline PWA piece and the riskiest platform bit (SW
   lifecycle, range handling, iOS behaviour), so it lands after the
   storage patterns are proven, with the iPhone check from §9 as its
   gate.
3. **offline downloads last.** it is a small step once (2) exists: the
   download button, the IDB record, the `/offline/` list, the queue
   skip. it reuses everything from (1) and (2).

if oz wants the PWA headline first, (2) and (3) can swap order with (1)
— (1) needs neither of them — but (3) always needs (2).

## 8. open questions for oz

1. **soft storage cap default: 2 GB?** recommendation: yes, 2 GB
   combined, changeable in settings. a cap stops one feature filling
   the phone; 2 GB is ~350 tracks at the current average.
2. **count local-file listens in recaps?** recommendation: yes — a
   listen is a listen, and the stats should reflect what he actually
   played. local files would carry `local:<hash>` ids in the event log.
3. **should playing a track auto-save it for offline?** recommendation:
   no — explicit download only. silent caching fills storage without
   consent and makes the offline list meaningless.
4. **offline list: separate `/offline/` route, or a section on the
   library page?** recommendation: separate route + drawer entry,
   matching files/artists/albums — it is a collection, not a filter.
5. **iPhone verification: will you run the persistence check?** the
   storage promises in §5 cannot be verified from the VM — install the
   PWA, download a few tracks, add a local file, and check a week
   later whether they are still there. recommendation: yes, and treat
   whatever it shows as the real answer for iOS.

## 9. verification checklist (for the build, not the spec)

- desktop Chrome: install, go offline, shell loads, browse visited
  pages, play a downloaded track, seek mid-track, queue advances past
  an uncached track with the toast.
- iPhone (oz): install to home screen, download tracks, add a local
  file, kill Safari, reopen a day later and a week later — still there?
  seek inside a cached track — works? storage meter matches reality?
- local files: picker + drag-and-drop on desktop, picker on iPhone;
  restart, list rehydrates; remove one, remove all.
- storage: fill past the soft cap — import refused with the reason
  shown; evict a cache entry by hand — offline page marks it missing.
- listen counting: play offline past 30 seconds, reconnect, event
  flushes exactly once.
- no-JS: library still browsable with JS off; `/offline/` and `/local/`
  render their explanations.
- deploy: `sw.js` in the live deploy, new `BUILD_ID` per rebuild, audio
  cache survives a rebuild.
