# la.playa — history / design notes

detailed notes relocated from the readme in the newcomer readme pass:
the catalog pipeline, feature chronology, offline stages, the full
api/kv reference, and the remote-control protocol. the readme
summarizes the current shape.

## catalog pipeline

- library seed: 626 SoundCloud tracks (on the ec2 server at
  audio.casuconsulto.click) + 605 published Suno tracks (also on ec2,
  split suno/v45-originals + suno/published). no videos, no
  unpublished Suno, no drive files, no gemini descriptions.
- Suno cover art: every public Suno track shows its real cover, served
  from the audio host (`suno/covers/<clip>.jpg`, 1024px, from the Suno
  cdn's image_large_ variant). urls come from the author's Suno
  database (`cover_image_url`); `fetch-suno-covers.py` downloads what's
  missing from the committed `suno-covers.json` cache and uploads it to
  the audio host — the build reads the manifest only, never fetches
  art itself. a track with no art keeps the placeholder.
- SoundCloud names + art (dec 18, 2026): every SoundCloud track shows
  the account's actual display name (Morbid, dade, êrãsêr), not the url
  slug, and track art is backfilled (account avatar where a track has
  none, marked in the manifest). `fetch-soundcloud-meta.py` oEmbeds
  every track/account into the committed `soundcloud-meta.json` +
  `soundcloud/covers/<sc_id>.jpg` on the audio host; `build.py` reads
  the manifest only. the slug rides along as `account` (playlist ids,
  mine/other-folks, search alias, artist page url).
  `embed-soundcloud-id3.py` writes the same name + art into the mp3s'
  ID3 tags on the server, so tag-reading players agree with the
  library.
- Suno match (build-time only, no live Suno calls at runtime): each
  SoundCloud track is joined to the Suno database on equal normalized
  titles (lowercase, alphanumeric only, unicode-aware) and durations
  within 3 seconds; closest duration wins, ties match nothing. matched
  tracks get a `suno_clip_id` in data.json, an "on suno" marker, and a
  Suno link on their track page — this powers the "share to tacitus ·
  remix on suno" action, whose text includes the Suno song url for
  matched tracks and "(not on Suno yet)" for unmatched ones. at one
  recorded build: 64 of 626 SoundCloud tracks matched, 9 ambiguous
  skipped; the database lags the newest uploads, so a rebuild after it
  syncs is needed for very new clips to be flagged.

## playback and counting details

- a play counts once you've listened for 30 seconds (or heard the
  whole track, for tracks under 30s) — seeking past 30 seconds does
  not count. the play event sends only the seconds not already
  reported as listen deltas, so listen time is never double-counted.
  listened time is raw seconds actually played — pause-aware, replays
  count again — sent as deltas to `/api/player/listen` on pause, ended
  and pagehide (sendbeacon).
- inline player: rows are full-width table rows (title, source,
  duration), the whole row is the tap target, and taps during playback
  never navigate away. tap settings (saved in localstorage): tap
  action — replace queue (tap clears the queue and plays the view the
  track sits in, from the tapped track on) or add to queue (append
  just that track); ctrl/cmd-click always does the other action; plus
  a toggle to open the full-screen player whenever a song starts.
- eq + crossfade (settings → audio, dec 12, 2026): 3-band eq and
  equal-power crossfade (0–12s) through a WebAudio graph with the
  audio session claimed as playback — a probe proved ios keeps that
  context running through lock/background. both default off; off is
  untouched hard-cut playback. design note: `docs/crossfade-eq.md`.
- desktop layout: at >=1024px library rows flow into 2 columns (3 at
  >=1440px), the full-screen player puts art and info side by side,
  and the queue becomes a right side panel. below 1024px the mobile
  layout is exactly as-is.
- full-screen player: an overlay, not a page. shuffle keeps the
  current track first and shuffles the rest; repeat cycles
  off → all → one. media session is wired up for ios control center /
  lock screen.
- long-press a row (~500ms, or right-click) for a context menu: play
  now, play next, add to queue, add to playlist, share/remix, copy
  track link, select. multi-select has its own bottom bar.
- lazy reveal: opening a group renders the first 50 rows and loads
  more as you scroll. progressive enhancement only — the static html
  still ships every row.
- artist pages: `/artists/` lists all artists; `/artist/<slug>/` has
  that artist's tracks with the same rows and tap behavior.
- playlists are named, stored server-side in the same kv store, on
  their own page (`/playlists/`).

## build products

`python3 build.py` regenerates `data.json`, `index.html`,
`recaps/index.html`, all `track/<slug>/` pages, all `listen/<id>/`
share pages (semantic id plus an 8-character short id per track; the
earlier 36-char uuid form redirects to it), all `artist/<slug>/`
pages and `artists/index.html`, from the two source indexes plus the
Suno db match. `api/player/_meta.js` and `api/player/_ids.js` are
generated too — do not hand-edit them. `sw.js` + `offline.html` are
build products as well; a deploy copy without them silently drops the
offline shell.

historical deploy shape (pre-driver): real vercel cli from a clean
temp dir with the full copy set (index.html + data.json + sw.js +
offline.html + assets/ + api/ + track/ + listen/ + recaps/ + artist/ +
artists/ + settings/ + files/ + manifest.json + apple-touch-icon.png +
add/ + albums/ + album/ + playlists/ + playlist/ + now/ + remote/ +
offline/ + local/ + vercel.json), always with `--archive=tgz` (the
plain multi-file upload hit vercel's free-tier api-upload rate limit
in dec 2026). `vercel.json` holds the `/playlist/<id>/` and
`/now/<sid>/` rewrites plus the `/sw.js` no-store header. deploys now
go through the deploy-budget driver; `VERCEL_SCOPE` (default `ozmos`)
is a fossil of the old deploy line.

## offline stages

spec: `docs/offline-pwa-local-files-DESIGN.md`.

- stage 1 (dec 11, 2026): event-sourced listen tracking — IndexedDB
  outbox (`assets/event-outbox.js`) syncing batches to
  `POST /api/player/events`, deduped by event id, so offline listens
  submit on reconnect and attribute to the day they happened.
- stage 2 (dec 11, 2026): service worker app shell — `/sw.js`
  precaches the shell code (cache-first, versioned by a hash of the
  code, so library-only rebuilds don't churn it), navigations are
  network-first with last-visited fallback + `/offline.html` for
  unvisited routes, data.json is network-first with a 2s stale escape,
  cover art and fonts cache-first capped. `/api/*` and the visualizer
  iframe are never intercepted.
- stage 3 (dec 11, 2026): explicit per-track/playlist/artist/album
  downloads into Cache Storage + IndexedDB records, served back by the
  worker with 206 range slicing; unsaved audio passes through and is
  never cached by playing. `/offline/` lists saved tracks reconciled
  against the cache, with storage meter and cap (2 gb default).
  `/local/` imports device files (picker + drag/drop, id3v2 + filename
  metadata) into IndexedDB blobs — files never upload; listens count
  as `local:<hash>` events. offline, the queue skips unsaved tracks
  with a toast instead of stalling.

## api reference (full)

- `POST /api/player/play { track_id, listened_seconds }` — log a play
- `POST /api/player/listen { track_id, listened_seconds }` — log a
  listen-time delta
- `GET /api/player/stats?year=2026|all` — totals, top tracks/artists,
  by day
- `POST /api/player/auth { passcode }` — log a device in as the owner
  (returns a 30-day token)
- `POST /api/player/auth/validate { oztoken }` — 200 { ok } if the
  token is a live owner session, else 401; sibling services trade a
  passkey-minted token for their own session through this
- `POST /api/player/auth/passkey/options` — webauthn login options
  { challenge, rp_id, allow_credentials, timeout } (b64url)
- `POST /api/player/auth/passkey { credential_id, client_data_json,
  authenticator_data, signature }` — passkey login, returns the same
  30-day token as the passcode (which stays as the fallback)
- `POST /api/player/auth/passkey/enroll/options` + `/enroll` — enroll
  a passkey, gated by { passcode } or a logged-in device's { oztoken }.
  new enrollments use the apex rp_id casuconsulto.click, residentKey
  required, transports [internal, hybrid] unioned with
  authenticator-reported ones (dec 20 cross-device shape; localhost
  dev keeps rp_id localhost, `PLAYER_PASSKEY_ORIGINS` overrides the
  origin allowlist). earlier tunes-rp credentials keep logging in
  dual-rp. resident is not synced: a platform-bound desktop passkey
  may need one phone/synced enrollment. ES256/EdDSA/RS256, attestation
  none + packed self, UP+UV required. on the api server the same
  routes live under `/player/auth/passkey/…`.
- `POST /api/player/now { track_id, is_playing, position, duration,
  started_at, cover_url, listen_url }` — now-playing heartbeat
- `GET /api/player/now` — owner's now-playing; `?session=<sid>` for
  one fingerprint session's
- `GET /api/player/playlists` — list playlists (id, name, track count)
- `POST /api/player/playlists { name }` — create a playlist
- `GET /api/player/playlist?id=` — full playlist (track ids in order)
- `POST /api/player/playlist { id, action: 'add'|'remove', track_id }`
- `DELETE /api/player/playlist?id=` — delete a playlist

kv keys (shared hardchats-kv store, `player:` prefix): `player:plays`
(play + listen events, newest first), `player:playlist_ids`,
`player:playlist:<id>`, `player:sessions:<token>` (login token, ex
30 days), `player:passkey:credentials` +
`player:passkey:challenge:<sha256>` (single-use challenges, ex 300s),
`player:now:oz`, `player:now:<sid>`. identity: every browser sends a
fingerprint `sid` with every play/listen/heartbeat event; a device
logged in as the owner also sends its token. personal = owner-token
events + legacy no-identity events, excluding via:'share'; the visitor
segment is under `shared` in /stats.

## remote control (postMessage)

an external page (e.g. a phone remote) can drive the player with
`window.postMessage`. the player listens for
`{type:'laplaya', cmd, ...args}` and posts
`{type:'laplaya', event:'state', ...}` back to the last controller on
play, pause, track change, and after every accepted command (200ms
settle).

- origin: this origin, `*.casuconsulto.click`, `*.vercel.app`.
  anything else is ignored. never `*`.
- commands: `play` [{id}], `pause`, `toggle`, `stop` (pause + rewind
  to 0), `next`, `prev`, `seek` {seconds} (relative) or {position}
  (absolute), `volume` {level} 0–1, `mute` [{muted}], `shuffle`
  [{on}], `repeat` [{mode}] or cycle, `queue` [{open}], `fullscreen`
  [{open}], `filter`, `getState` (reply only). unknown commands are
  ignored, never throw.
- state event: `{type:'laplaya', event:'state', track:{track_id,
  title, artist, source, cover_url, listen_url, short_url} | null,
  is_playing, position, duration, queue:{position,total}, shuffle,
  repeat}` — ids are never derived client-side.
- note: `audio.play()` needs a user gesture somewhere on the
  controller page first (browser autoplay rules).
- history: this replaced the old `demo-command` channel, deleted
  dec 10, 2026. don't go looking for it.

## known gaps

- the play-log and playlist POST endpoints are unauthenticated for
  now. a passcode gate can come later.
- live at tunes.casuconsulto.click since dec 7, 2026.
