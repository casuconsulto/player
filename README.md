# la.playa (player)

a web media player for oz's own music catalog — the beach where his
music goes to be counted. it plays the catalog, keeps receipts (every
play and every listened second tracked), and renders year-end recaps
like a tiny awards show nobody else was invited to.

live at https://tunes.casuconsulto.click (preview build at
https://tunes.preview.casuconsulto.click). the desktop client that
plays this catalog locally is
[casu-deck](https://github.com/casuconsulto/casu-deck); new tracks
enter the catalog through
[retention-pond](https://github.com/casuconsulto/retention-pond).

## what it does

- a static library of the catalog — SoundCloud tracks and published
  Suno tracks, with real cover art and artist display names — that
  works with javascript off. track pages are permalinks and the no-js
  fallback; everything below is progressive enhancement.
- inline playback: tap a track row to play it in place. tap behavior
  is configurable (replace the queue with the current view, or append
  just that track), with long-press/right-click context menus,
  multi-select, artist pages, and server-side playlists. long lists
  page instead of scrolling forever — sections, artists, albums, all
  tracks, playlists and the playlist viewer share one pager (40 rows
  a page on mobile, 100 on desktop; search pages its matches and
  lands on the first one).
- a full-screen player overlay: big art, seek bar, shuffle/repeat,
  queue, share button, media-session integration (lock screen /
  control center), 3-band eq and equal-power crossfade through a
  WebAudio graph, and a desktop layout that uses the wider screen.
- play counting with rules: a play counts once you've actually
  listened for 30 seconds (or the whole track, if shorter) — seeking
  past 30 seconds does not count, and listened time is reported as
  deltas so it is never double-counted. recaps show play counts and
  total minutes listened, split between the owner and visitors who
  arrived via share links.
- offline support (installable as a progressive web app): an event
  outbox so offline listens sync on reconnect and attribute to the
  day they happened, a service-worker
  app shell, explicit per-track/playlist/artist downloads for offline
  playback, an automatic cache that keeps tracks listened to at
  least halfway on the device (capped, least-recently-played
  eviction; saved downloads are never evicted) so replays download
  nothing, and a local-files page that imports device audio into the
  browser — files never upload.
- share pages per track (`/listen/<short-id>/`) and per playlist
  (including the derived `sys:` playlists below), now-playing
  heartbeats per device session, and passkey + passcode login for the
  owner's devices.
- radio mode: a stream (`/player/radio.mp3`, playlist at
  `/player/radio.pls`) that follows the owner's now-playing position
  and track changes like a station, with a server-side announcer
  between tracks.

## how it works

`build.py` generates the whole static site — `data.json`,
`index.html`, track/artist/recap/share pages, the service worker —
from the catalog source indexes plus committed metadata manifests
(`soundcloud-meta.json`, `suno-covers.json`). the build reads
manifests only; fetching cover art and metadata is separate scripts
(`fetch-suno-covers.py`, `fetch-soundcloud-meta.py`), so a build never
calls the network for art. audio files themselves live on a separate
audio host; the site bakes in their urls.

the api (`api/player/`, with the server-side form in `service/`) is a
small set of endpoints over a key-value store: play/listen logging,
stats, playlists, now-playing, auth, radio, and remote control. see
the api summary below.

## structure

- `build.py` — generates the site (see above); generated files such
  as `data.json`, `index.html`, `sw.js`, and the per-track pages are
  build products, not hand-edited
- `assets/` — player javascript and css (inline player, full-screen
  player, audio engine, offline, settings, themes)
- `api/player/` — api handlers; `service/` — the same api as a
  standalone service
- `docs/` — design notes (offline pwa, crossfade/eq, radio, session
  targeting, preview, migrations)
- `fetch-*.py`, `embed-soundcloud-id3.py` — metadata/art backfill tools
- `tests/` — node test suite
- `tools/` — preview server and theme/font generators
- `tunes-add/` — a copy of the download service's app (the maintained
  version is the retention-pond repo)

## build and run

prerequisites: python 3 for the build. the generated site is static;
serve the repo root with any static server after building.

```sh
python3 build.py
python3 -m http.server 8000
```

configuration (environment, all optional):

- `PLAYER_AUDIO_HOST` — audio host baked into Suno track urls
  (default `https://audio.casuconsulto.click`). note: SoundCloud
  track urls pass through verbatim from the catalog source data, so a
  fork needs its own source data or those tracks keep pointing at the
  author's audio host.
- `PLAYER_SITE_URL` — this site's own url, for og urls and generated
  page urls (default `https://tunes.casuconsulto.click`).
- `PLAYER_OZ_PASSCODE_HASH` — sha256 of the owner's passcode, needed
  by the auth endpoint; set at deploy time, never in the repo.

deploys go through the deployment driver in the
[deploy-budget](https://github.com/casuconsulto/deploy-budget) repo,
preview-first, and count as successful only when the driver's
per-deploy token is observed live at `/.deploy-token`.

## api summary

- `POST /api/player/play` / `POST /api/player/listen` — log a play /
  a listen-time delta
- `GET /api/player/stats?year=2026|all` — totals, top tracks/artists,
  by day
- `POST /api/player/auth` — passcode login (30-day token);
  `/auth/validate` checks a token; `/auth/passkey…` is the passkey
  (webauthn) login/enrollment flow, passcode stays as fallback
- `POST/GET /api/player/now` — now-playing heartbeat / read
- `GET/POST/DELETE /api/player/playlists`, `/api/player/playlist` —
  server-side playlists. downloaded playlists appear automatically:
  retention-pond records source-playlist facts (name/position/total)
  on each track it downloads from a playlist, and la.playa derives
  a `sys:dl:<key>` playlist from them in source order — partial
  downloads list as present/total and fill in as tracks land. derived
  playlists list once they hold 5+ tracks, and their share pages
  accept the `sys:` ids.
- `POST /api/player/events` — batched offline listen events, deduped
  by event id
- `GET /api/player/radio`, `/api/player/station` — radio stream and
  station/announcer state
- `POST /api/player/command` — cross-device remote control (the
  server-side counterpart of the postMessage channel below)
- `POST /api/player/remix` — the remix button: files a job to oz's
  agent wake system (bidipoqo) with the song as context
- `POST /api/player/handoff` — one-time auto-login handoff for the
  owner's desktop remote window

an external page can also drive the player with `window.postMessage`
(`{type:'laplaya', cmd, ...}`; origins restricted to this site and
the author's subdomains — never `*`). commands include play, pause,
next, prev, seek, volume, shuffle, repeat, and queue/fullscreen
toggles; the player posts state events back.

## status / notes

live and in daily use. known gap, stated plainly: the play-log and
playlist write endpoints are unauthenticated for now. detailed feature
history, data-pipeline notes, and the full api/kv reference that used
to live in this readme: [docs/history.md](docs/history.md).
