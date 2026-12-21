# la.playa

the beach where oz's own music goes to be counted. a web media player
for his catalog, and it keeps receipts: every play tracked, year-end
recaps rendered like a tiny awards show nobody else was invited to.

- library seed: 626 soundcloud tracks (on ec2 at audio.casuconsulto.click)
  + 605 published suno tracks (also on ec2, split suno/v45-originals + suno/published)
- suno seed album art: every public suno track shows its real cover,
  served from the audio host (suno/covers/&lt;clip&gt;.jpg, 1024px, fetched
  from the suno cdn's image_large_ variant). the urls come from
  ~/workspace/suno/ozmos.db (cover_image_url); fetch-suno-covers.py
  downloads what's missing from the committed suno-covers.json cache
  and uploads it to ec2 — the build reads the manifest only, never
  fetches art itself. a track with no art keeps the placeholder.
- soundcloud names + art (dec 18, 2026): every soundcloud track —
  oz's own seed accounts and other folks alike — shows the
  account's actual display name (Morbid, dade, êrãsêr), not the
  url slug, and track art is backfilled (account avatar where a
  track has none, marked in the manifest). fetch-soundcloud-meta.py
  oEmbeds every track/account into the committed
  soundcloud-meta.json + soundcloud/covers/&lt;sc_id&gt;.jpg on the
  audio host; build.py reads the manifest only. the slug rides
  along as `account` (playlist ids, mine/other-folks, search
  alias, artist page url). embed-soundcloud-id3.py writes the
  same name + art into the mp3s' ID3 on ec2, so tag-reading
  players agree with the library.
- no videos, no unpublished suno, no drive files, no gemini descriptions
- a play counts once you've listened for 30 seconds (or heard the whole
  track, for tracks under 30s) — seeking past 30 seconds does not count.
  the play event sends only the seconds not already reported as listen
  deltas, so listen time is never double-counted.
- inline player on the index: tap a track row to play it right there, no
  new page. rows are full-width table rows (title, source, duration) and
  the whole row is the tap target; track pages stay as permalinks and the
  no-js fallback, and taps during playback never navigate away.
- tap settings (on the index, saved in localstorage on the device):
  tap action — replace queue (tap clears the queue and plays the view
  the track sits in, from the tapped track on) or add to queue (tap
  appends just that track, nothing playing is interrupted); ctrl/cmd-
  click on desktop always does the other action; plus a toggle to open
  the full-screen player whenever a song starts.
- eq + crossfade (settings → audio, dec 12, 2026): 3-band eq and
  equal-power crossfade (0–12s) through a webaudio graph with the
  audio session claimed as playback — the dec 12 probe proved ios
  keeps that context running through lock/background. both default
  off; off is untouched hard-cut playback. design note:
  docs/crossfade-eq.md.
- desktop layout: at >=1024px the player uses the screen instead of a
  narrow phone column — library rows flow into 2 columns (3 at
  >=1440px), the full-screen player puts art and info side by side
  with bigger art, and the queue becomes a right side panel instead of
  a bottom sheet. below 1024px the mobile layout is exactly as-is.
- full-screen player: an overlay, not a page — big title and glitch art
  panel, big seek bar, prev/play/next plus shuffle and repeat, the queue
  listed below (tap to jump), share button. opens by tapping the
  now-playing bar or automatically when the toggle above is on; close
  returns to the list, music keeps playing. media session is wired up, so
  the track shows in ios control center / lock screen. shuffle keeps the
  current track first and shuffles the rest; repeat cycles off → all → one.
- long-press a row (~500ms, or right-click on desktop) for a context
  menu: play now, play next, add to queue, add to playlist, share to
  tacitus · remix on suno, copy track link, select. when the tap
  setting is add to queue, the menu also offers replace queue with
  this view.
- multi-select: the select button enters it; tap rows to pick several; a
  bottom bar offers play (queue = selection in order), add to queue
  (append the selection), add to playlist (all at once), cancel.
- lazy reveal: opening a group renders the first 50 rows and loads more
  as you scroll. progressive enhancement only — the static html still
  ships every row (no-js rule), so the win is scroll smoothness for the
  534-track group, not download size.
- artist pages: /artists/ lists all 29 artists; /artist/&lt;slug&gt;/ has
  that artist's tracks with the same rows, tap behavior and inline play.
- share to tacitus · remix on suno (long-press menu + full-screen
  player): opens the native share sheet with pre-populated text, or
  copies it to the clipboard with a toast when sharing is unavailable.
  text is `remix this track on Suno: &lt;title&gt; — &lt;track url&gt;`,
  plus `(on Suno: https://suno.com/song/&lt;clip&gt;)` for soundcloud
  tracks matched to a suno clip, or `(not on Suno yet)` for unmatched
  ones. whether a track is "on suno" comes from a build-time match
  (below), not from the source field alone.
- suno match (build-time only, no live suno calls at runtime): each
  soundcloud track is joined to ~/workspace/suno/ozmos.db (table
  suno_songs) on equal normalized titles (lowercase, alphanumeric only,
  unicode-aware) and durations within 3 seconds; closest duration wins,
  ties match nothing. matched tracks get a `suno_clip_id` in data.json,
  an "on suno" marker on their row, and a suno link on their track page.
  last build: 64 of 626 soundcloud tracks matched (all 64 are
  upload/upload clips in the db), 9 ambiguous skipped; the db held 2,898
  songs (429 uploads), newest 2026-12-08T19:23:34Z. note: the db lags the
  very newest uploads — the "my song 41" clip (865697f0-...) was not in
  it at build time, so a rebuild after the db syncs is needed for it to
  be flagged.
- playlists: named, stored server-side in the same kv store. they live
  on their own page (/playlists/); create one there, tap + on any track
  to add it, play loads the playlist as the queue in order.
- custom js player on track pages: the audio element streams, js owns
  the controls (play/pause, seek bar, elapsed/total) and the tracking.
  listened time is raw seconds actually played — pause-aware, replays
  count again — sent as deltas to /api/player/listen on pause, ended and
  pagehide (sendbeacon). recaps show total minutes listened next to the
  play counts. the direct mp3 link stays on the page as the fallback.
- play log lives in the shared hardchats-kv store under the `player:` prefix
- the library is static and works with js off; the player chrome, play
  logging and recaps are progressive enhancement

## build

```
python3 build.py
```

regenerates `data.json`, `index.html`, `recaps/index.html`, all
`track/<slug>/` pages, all `listen/<id>/` share pages (semantic id
plus an 8-character short id per track, `/listen/<short>/` — the
36-char uuid form that shipped Dec 10 00:08 redirects to it),
all `artist/<slug>/` pages and `artists/index.html`
from the two source indexes, plus the suno db match (see above).
api/player/_meta.js and api/player/_ids.js are generated too — do not
hand-edit them.

## config

- `PLAYER_AUDIO_HOST` — the audio host `build.py` bakes into the suno
  `audio_url` values. default `https://audio.casuconsulto.click`.
  note: the 626 soundcloud `audio_url` values pass through verbatim
  from the music source data (`vercel-apps/music/data.json`) and do not
  follow this var — a fork needs its own music source data, or the
  soundcloud tracks keep pointing at oz's audio host.
- `PLAYER_SITE_URL` — this site's own url: og urls and every
  track/artist page url `build.py` generates. default
  `https://tunes.casuconsulto.click`.
- `VERCEL_SCOPE` — the vercel scope in the deploy line above
  (default `ozmos`).

## deploy

real vercel cli from a clean temp dir (index.html + data.json + sw.js +
offline.html + assets/ +
api/ + track/ + listen/ + recaps/ + artist/ + artists/ + settings/ + files/ +
manifest.json + apple-touch-icon.png + add/ + albums/ + album/ +
playlists/ + playlist/ + now/ + remote/ + offline/ + local/ +
vercel.json + .vercel/),
always with --archive=tgz (the plain multi-file upload hit vercel's
free-tier api-upload-free rate limit in Dec 2026). vercel.json holds the
/playlist/<id>/ and /now/<sid>/ rewrites — without it the share urls 404 —
plus the /sw.js no-store header. sw.js + offline.html are build products
(build.py SW_TEMPLATE); a deploy copy without them silently drops the
offline shell, so the cron copy set in tunes-add-rebuild.sh carries them.

## offline (stages 1-3 live)

spec: docs/offline-pwa-local-files-DESIGN.md. stage 1 (Dec 11, 2026):
event-sourced listen tracking — IndexedDB outbox (assets/event-outbox.js)
syncing batches to POST /api/player/events, deduped by event id, so
offline listens submit on reconnect and attribute to the day they
happened. stage 2 (Dec 11, 2026): service worker app shell — /sw.js
precaches the shell code (cache-first, versioned by a hash of the code,
so library-only cron rebuilds don't churn it), navigations are
network-first with last-visited fallback + /offline.html for unvisited
routes, data.json is network-first with a 2s stale escape (dec 18
2026; SWR left the registry one load behind ingests), cover art and fonts
cache-first capped, theme selector stale-while-revalidate. /api/* and
the 343 iframe are never intercepted. stage 3 (Dec 11, 2026):
explicit per-track/playlist/artist/album downloads (context menu,
select bar, playlist + group buttons, full-screen player) into Cache
Storage `laplaya-audio-v1` + IndexedDB records, served back by the
worker with 206 range slicing; unsaved audio passes through and is
never cached by playing. /offline/ lists saved tracks reconciled
against the cache (evicted reads "missing"), with storage meter, cap
(2 gb default, settings), and remove-all. /local/ imports device
files (picker + drag/drop, accept-by-extension for the ios files
app, id3v2 + filename metadata) into IndexedDB blobs — files never
upload; listens count as `local:<hash>` events. offline, the queue
skips unsaved tracks with a toast instead of stalling.

```
~/workspace/vercel-cli/node_modules/.bin/vercel deploy --prod --yes --scope ozmos --archive=tgz
```

## api

- POST /api/player/play { track_id, listened_seconds } — log a play
- POST /api/player/listen { track_id, listened_seconds } — log a listen-time delta
- GET /api/player/stats?year=2026|all — totals, top tracks/artists, by day
- POST /api/player/auth { passcode } — log a device in as oz (returns a 30-day token)
- POST /api/player/auth/validate { oztoken } — 200 { ok } if the token is a
  live oz session, else 401; sibling services (pond /add login) trade a
  passkey-minted token for their own session through this
- POST /api/player/auth/passkey/options — webauthn login options
  { challenge, rp_id, allow_credentials, timeout } (b64url)
- POST /api/player/auth/passkey { credential_id, client_data_json,
  authenticator_data, signature } — passkey login, returns the same
  30-day token as the passcode (which stays as the fallback)
- POST /api/player/auth/passkey/enroll/options + /enroll — enroll a
  passkey, gated by { passcode } or a logged-in device's { oztoken };
  /settings/ has both buttons, /remote/ has passkey login. new
  enrollments use apex rp_id casuconsulto.click, residentKey
  required, descriptors with transports [internal, hybrid]
  unioned with authenticator-reported ones (dec 20 cross-device
  shape; localhost dev keeps rp_id localhost,
  PLAYER_PASSKEY_ORIGINS overrides the origin allowlist).
  pre-dec-20 tunes-rp credentials keep logging in dual-rp (login
  options carry a legacy ceremony). resident is not synced: a
  platform-bound desktop passkey may need one phone/synced
  enrollment — settings copy says so. ES256/EdDSA/RS256, attestation
  none + packed self, UP+UV required. on the api box the same routes
  live under /player/auth/passkey/… (assets/api-base.js rewrites).
- POST /api/player/now { track_id, is_playing, position, duration, started_at, cover_url, listen_url } — now-playing heartbeat
- GET /api/player/now — oz's now-playing (track incl. cover_url + listen_url, is_playing, started_at, position, duration, last_seen, stale)
- GET /api/player/now?session=<sid> — one fingerprint session's now-playing, same shape
- GET /api/player/playlists — list playlists (id, name, track count)
- POST /api/player/playlists { name } — create a playlist
- GET /api/player/playlist?id= — full playlist (track ids in order)
- POST /api/player/playlist { id, action: 'add'|'remove', track_id }
- DELETE /api/player/playlist?id= — delete a playlist

kv keys (shared hardchats-kv store, `player:` prefix): `player:plays`
(play + listen events, newest first), `player:playlist_ids` (playlist
ids, newest first), `player:playlist:<id>` (json playlist),
`player:sessions:<token>` (oz login token, ex 30 days),
`player:passkey:credentials` (passkey registry json) +
`player:passkey:challenge:<sha256>` (single-use challenges, ex 300s),
`player:now:oz`
(oz's now-playing state), `player:now:<sid>` (one fingerprint
session's now-playing state). identity: every browser sends a
fingerprint `sid` (localstorage player:session) with every
play/listen/heartbeat event; a device logged in as oz also sends its
token (`oztoken`, localstorage player:ozToken). personal = oz-token
events + legacy no-identity events, excluding via:'share'; the visitor
segment (via:'share' + fingerprint-only events) is under `shared` in
/stats. env: PLAYER_OZ_PASSCODE_HASH (sha256 of the /add passcode) is
needed for /api/player/auth — set at deploy time, never in the repo.

## remote control (postMessage)

an external page (e.g. a phone remote) can drive the player with
`window.postMessage`. the player listens for `{type:'laplaya', cmd, ...args}`
and posts `{type:'laplaya', event:'state', ...}` back to the last
controller on play, pause, track change, and after every accepted
command (200ms settle).

- origin: this origin, `*.casuconsulto.click`, `*.vercel.app` — same
  policy as the 343 embed. anything else is ignored. never `*`.
- commands: `play` [{id}] (resume, or play a track id from the
  library), `pause`, `toggle`, `stop` (pause + rewind to 0), `next`,
  `prev`, `seek` {seconds} (relative) or {position} (absolute),
  `volume` {level} 0–1, `mute` [{muted}] (toggle when omitted),
  `shuffle` [{on}], `repeat` [{mode}] or cycle, `queue` [{open}],
  `fullscreen` [{open}], `filter`, `getState` (reply only).
  unknown commands are ignored, never throw.
- state event: `{type:'laplaya', event:'state', track:{track_id,
  title, artist, source, cover_url, listen_url, short_url} | null,
  is_playing, position, duration, queue:{position,total}, shuffle,
  repeat}` — built from the track registry, same shape as the
  now-playing heartbeat; ids are never derived client-side.
- note: `audio.play()` needs a user gesture somewhere on the
  controller page first (browser autoplay rules) — a remote play
  before anyone has interacted with the player may be blocked.
- history: this replaced the old `demo-command` channel (phone ->
  projector -> this demo), which was never used and was deleted
  Dec 10, 2026, from both `assets/index-player.js` and the track-page
  `assets/player.js`. don't go looking for it.

## known gaps

- the play-log and playlist POST endpoints are unauthenticated for now,
  same standing as the music explorer's notes api. a passcode gate can
  come later.
- live at tunes.casuconsulto.click (oz's call, Dec 7 2026).
