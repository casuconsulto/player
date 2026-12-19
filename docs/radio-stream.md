# la.playa radio — stream mode + direct mode

oz, dec 16 2026 ~23:46–23:51 cst: tcpbot `#tcpdirect` `:music`
commands (sibling layer), a pls radio stream, and the la.playa
player interface controls the stream. **stream mode is the default
way to listen; direct mode is songs on demand.** this doc specs both
layers; the player/api side is built (this repo), the tcpbot side
consumes the contract at the bottom.

## the two modes

### stream mode (default)

the listener hears **what oz is playing, at oz's position, following
oz's track changes** — a radio station whose dj is oz's player. no
seek, no skip, no queue of your own: you tune in, you're where oz
is. joining late joins mid-song at oz's position, like radio.

- source of truth: `GET /player/now` state (`player:now:oz`
  heartbeat) — track, `is_playing`, `position`, `duration`,
  `started_at`, `last_seen`, `stale`.
- the audio is the library mp3 (`audio_url` on
  audio.casuconsulto.click, public) spliced server-side, see below.
- a radio listener is **not a session**: no heartbeat, no play
  events, no command poll. `/now` stays oz's. (the web player's
  stream plays on its own audio element for exactly this reason.)

### direct mode

the existing player, unchanged: pick a song, it plays from the top,
your queue/shuffle/repeat, your position. every track row, playlist,
share link behaves as before.

### mode state (web player)

- first visit: **stream**. choice persists in
  `localStorage player:mode` (`stream` | `direct`).
- switching to direct stops the stream. starting direct playback
  (tapping a track) stops the stream and flips the mode to direct —
  the mode follows the sound, one thing at a time. starting the
  stream pauses direct playback.
- nothing autoplays in either mode; stream play is a tap (browser
  autoplay rules, and a station shouldn't shout on page load).

## endpoints

all on the api box (`api.casuconsulto.click`), public, no auth —
oz's library and `/now` are already public, and the stream is the
same material at the position `/now` already advertises.
concurrency is capped (64 listeners, 8 per ip; over cap =
`503 radio full — too many listeners`).

### `GET /player/radio.pls`

PLS v2, `Content-Type: audio/x-scpls`, exactly:

```
[playlist]
NumberOfEntries=1
File1=https://api.casuconsulto.click/player/radio.mp3
Title1=la.playa radio
Length1=-1
Version=2
```

`Length1=-1` = live stream, unknown length. the preview mount
(`/player-preview/radio.pls`) points `File1` at the preview stream
so preview actually previews; the prod file is never host-header
derived (a spoofed `Host` must not poison a pls someone saves).
vercel same-origin (`/api/player/radio.pls`) serves the same file.

### `GET /player/radio.mp3`

the splice stream. `Content-Type: audio/mpeg`, `Cache-Control:
no-store`, `icy-name: la.playa radio`. long-lived response from the
api-box node service (`service/player-api.js` →
`api/player/_radio.js`). **vercel answers an honest 501** with the
api-box urls in the body: a serverless function cannot hold a radio
stream open, and a stream that dies at the function timeout is
worse than a refusal that says where radio lives.

how splicing works, per listener:

1. read oz's heartbeat state; effective position = heartbeat
   `position` + wall-clock elapsed since `last_seen` while playing
   (capped at `duration`).
2. resolve the track's `audio_url` (baked `_meta`, else the merged
   library for live-ingested tracks), `HEAD` for size, byte offset
   ≈ `size × position / duration`, `Range` fetch from there, align
   forward to the next mp3 frame sync, strip id3v2 at file start.
3. pace bytes at the track's average bitrate (`size / duration`,
   clamped 8–64 KB/s) — without pacing the client would buffer the
   whole song and "live" would be a lie; with it, track boundaries
   land when oz's do. schedule-based pacing, no burst catch-up
   after a stall.
4. poll the heartbeat every 2s while streaming. splice (abort
   upstream, start the new track at its effective position) on:
   track change, seek >12s from where our bytes say we are,
   repeat-one restart (`started_at` changed + position reset).
   small drift is heartbeat noise and is ridden, not chased.
5. natural eof → re-decide: next track if oz moved on, silence if
   not (gap between tracks is silence, not a disconnect).

sync honesty: position is **approximate** — average-bitrate offset
on vbr files lands near oz's position, not sample-exact, and
heartbeat cadence adds up to a poll interval. radio-grade, not
lyrics-grade (see the announce section for what that would take).

### pause / stale / nothing playing

**silence, connection held** — in all three cases. generated
128 kbps mp3 silence frames at pace, so players' clocks stay honest
and the dial stays tuned; music resumes into the same connection.

- oz **pauses** the track you're hearing: hold — silence, upstream
  left unread (backpressure), resume continues where it left off.
  a seek or track change during the pause splices instead.
- oz paused on a *different* track, **stale** heartbeat (>90s, the
  `/now` rule), **nothing** ever played, or a track with no
  resolvable audio (local files never left oz's device): silence
  until oz plays something streamable.
- why not 503: radio clients (vlc, winamp, car stereos, ffmpeg)
  treat an error as a dead station and mostly don't retry. silence
  is what a real station does between programmes, and it makes
  `:music.pls` a link that always works.

### metadata

- **icy**: clients sending `Icy-MetaData: 1` get `icy-metaint: 8192`
  and interleaved `StreamTitle='artist — title';` blocks, updated on
  track change / pause (`(paused)` suffix) / off air
  (`la.playa radio — off air`). vlc/winamp/ffmpeg show it.
- everyone else: plain mp3; titles come from `GET /player/now`
  (the web player's readout polls it every 5s in stream mode) and
  the pls `Title1` names the station.

### disconnects

client close aborts the upstream fetch and frees the listener slot
immediately. upstream death mid-track re-decides against the live
heartbeat (restart near oz's current position, or silence) — the
listener connection survives upstream failures.

## web player interface

a radio bar injected under the topbar (`initRadioBar` in
`assets/index-player.js`, styles in `assets/style.css`, theme vars
only, in-flow so it can't cover the library):

- **stream | direct** mode toggle (stream pressed by default),
- **play/pause stream** button (stream mode only),
- **now-playing readout**: `live — title — artist` /
  `paused — …` / `off air — oz is not playing`, from `/now`,
- **copy pls link** button (`…/player/radio.pls`).

direct mode collapses the bar to the toggle; the library below is
the direct interface, untouched. the bar follows the configured api
base (`player:apiBase`, default the api box), so a preview shell
pointed at the preview api streams the preview radio.

## tcpbot contract (`:music`, sibling layer)

- **`:music.pls`** hands out `https://api.casuconsulto.click/player/radio.pls`
  (and/or the raw `…/player/radio.mp3`). that's the whole contract
  for listening: no auth, no session, works in any player that
  takes a pls.
- **`:music playlist start`** needed a playlist-load command, which
  did not exist — added dec 16 2026 end-to-end on the player side:
  `POST /player/command { cmd: 'play-playlist', playlist_id,
  title?, shuffle? }` — tcpbot's shape `cmd: 'playlist'` with
  `name` instead of `title` is accepted as an alias and normalized
  (both `title` and `name` ride the delivered args) — (oz token or
  command key, same as
  `play-track`; `playlist_id` is `pl_…` or a system id `sys:…`).
  the web client loads it as the queue and plays (shuffle shuffles
  the whole queue, base order kept for unshuffle); unknown/empty
  ids toast and no-op.
  - **desktop daemon**: implemented dec 17 2026 — same entry
    shape on its command poll, `sys:` ids resolved locally, else
    `GET /player/playlist?id=`, replace queue, play
    (`shuffle: true` = shuffled order). in stream mode the daemon
    refuses with a message (the station's queue is the server's
    to load); direct mode loads locally.
- everything else `:music` needs already existed: `play-track`,
  `queue`, `play/pause/toggle/next/prev/seek/volume/shuffle/repeat`
  commands, `GET /player/now`, `GET /player/library`,
  `GET /player/playlists` + `/player/playlist?id=`.

## station announcer contract — controller side (oz dec 17 2026 00:51 cst)

oz: "skipping in local player should send queue message to server,
server crossfades+announces+switches, when switch complete server
advertises back so local display updates; skip never realtime in
stream mode."

the station is a server-side player. in **stream mode** every local
player (desktop daemon+wpf, web player) is a **controller + display**
for it, never a second realtime source:

- next / prev / play-track (desktop also queue-play) do **not** skip
  locally. they POST a queue **intent** (below) and the display keeps
  showing the station's current track.
- the server crossfades + announces + switches in `radio.mp3`, then
  advertises the completed switch in `radio.json`. only then does the
  local now-playing display change. a skip is never realtime in
  stream mode — including when the intent POST fails: no local
  fallback skip, ever. failure is surfaced ("station queue not live
  yet / refused"), the music keeps following the station.
- **direct mode is unchanged**: instant local skip, own queue.
- desktop stream mode additionally: local decks stop, the daemon
  stops heartbeating `/now` and counting plays (the station owns
  now-playing; a stale local heartbeat would fight it), auto-advance
  is off, seek/play/pause are refused with a message (the station
  controls playback; skip goes through intent). mode persists in
  `laplaya-remote.ini` `[player] mode=stream|direct` (default
  direct on desktop — it's oz's dj deck until he flips it; web
  default stays stream). verb: `station-mode {mode}`.
- web stream mode: the radio bar gains prev/next buttons that send
  intent; tapping a track still flips to direct (existing rule).
- **local queue mirror** (oz dec 17): stream mode maintains the
  same local queue state direct mode would. on every `radio.json`
  poll the local queue index syncs to the station's now-playing
  track — added to the local queue if absent (full library
  file/track when known, synthesized from station metadata when
  not) — and the station queue (`queue[]`, or advertised `next`
  when empty) becomes the tail after it. history before current
  is preserved, so prev and the queue display behave like direct.
  no `queue[]` in the payload (`/now` fallback) = index sync only,
  tail untouched; off-air leaves local state alone. mirror is
  state/display only: it never starts local playback, heartbeats,
  or counts plays. desktop: `mirrorStationQueue` (station.go);
  web: `Station.mirrorQueue` (assets/station.js).

### `GET /player/radio.json` — station state (public, no auth)

the advertisement channel. controllers poll it in stream mode
(desktop ~1s, web ~2s while a switch is pending, else 5s).

```json
{
  "ok": true,
  "phase": "playing",
  "current": { "track_id": "suno:…", "title": "…", "artist": "…",
               "position": 42.0, "duration": 180.0,
               "is_playing": true, "started_at": "…iso…" },
  "next":    { "track_id": "suno:…", "title": "…", "artist": "…" },
  "pending": { "intent_id": "…", "action": "next",
               "track_id": null, "requested_at": "…iso…" },
  "switch_id": 17,
  "updated_at": "…iso…"
}
```

- `phase`: `off-air` | `idle` | `playing` | `paused` |
  `announcing` | `crossfading`. `announcing`/`crossfading` mean a
  switch is in flight: display shows that phase + `next` ("announcing
  — up next: …" / "crossfading to …") and keeps `current` as
  now-playing. controllers render unknown phases verbatim-ish rather
  than guessing (defensive parse, below).
- `current` / `next` / `pending`: object or `null`. `position` is
  the station's effective position at `updated_at`.
- `switch_id`: monotonic (number or string); it changes exactly when
  a switch completes. **switch-complete event** for a controller =
  phase leaves `announcing`/`crossfading`, or `switch_id` /
  `current.track_id` changes. that event — not the intent ack — is
  what updates the local display.
- defensive parse (controllers, until the server shape is proven
  live): aliases `current_track`/`next_track`, flat `/now` shape
  (`track` + `is_playing` + `stale`), `state` for `phase`, and
  `id` for `track_id` are all accepted. a 404/501 from `radio.json`
  (server side not landed yet) degrades the readout to `/now` and
  phase `unknown` — display only, skip still intent-only.

### `POST /player/radio/queue` — queue intent (oz auth)

```json
{ "action": "next" | "prev" | "play-track",
  "track_id": "suno:…",        // play-track target
  "next_track_id": "suno:…",   // explicit target, wins over
  "next_title": "…",           //   server-side resolution
  "next_artist": "…",
  "current_track_id": "suno:…",// stale-intent guard, optional
  "title": "…",                // display only, optional
  "origin": "desktop" | "web",
  "token": "<oz session token>" }
```

- auth is the command channel's: oz session `token` in the body
  (desktop daemon token / web `player:ozToken`), or the scoped
  command key (`Authorization: Bearer` / `command_key`) for machine
  senders. no token → controllers still send (server answers 401)
  and surface "log in as oz to skip the station" — never a local
  skip instead.
- bare `next` resolves from the heartbeat's `next_track_id`
  (source sessions advertise it: web + desktop direct mode,
  repeat-one/shuffle omit it), bare `prev` from station history;
  an explicit `next_track_id` (desktop queue next/prev, web queue
  when known) wins over both.
- response `200`/`202 { "ok": true, "intent_id": "…", "phase":
  "announcing", "next": {…} }` — the ack means *queued*, not
  switched. display phase comes from `radio.json` polling either
  way.
- `400` unknown action / missing track_id; `401` bad/no auth;
  `404`/`501` station queue not live yet; `409` transition already
  running / next-or-previous unknown / stale intent; `503`
  announcer unavailable. the server may offer `fallback: "local"`
  on 503 — controllers **refuse it**: stream mode never skips
  realtime, so the skip is not sent and the station keeps playing
  (oz's rule outranks the garnish fallback).
- the server must not echo an intent back as a `/player/command`
  next/prev to the originating controller — that would re-enter as a
  realtime skip. if the server ever commands a controller directly
  it tags `origin: "station"`, which controllers execute locally
  (that *is* the switch-complete instruction).

### status

controller side built dec 17 2026: desktop daemon
(`go/internal/daemon/station.go`, status gains `mode` + `station{…}`,
stream-mode status title/artist/position mirror the station) + wpf
(stream chip, phase subtitle) in laplaya-remote; web radio bar
prev/next + phase readout in this repo. server side (the station
player itself: intent queue, announce+crossfade mix, `radio.json`)
is the sibling build in this repo (`api/player/_station.js`). owed: oz device check (desktop
chip + skip feel, web bar on phone).

## dj announce layer — server mix spec

oz addendum dec 16 2026 23:53 cst: station ducking + tts announce of
the upcoming track over the crossfade, server-side mic injection.
the controller contract above is built; the mix itself is the server
sibling's build, specced here so the splice chain doesn't paint it
into a corner.

### shape

when oz's player is about to crossfade into the next track, the
radio stream — and only the radio stream — ducks the music, a tts
voice announces the upcoming track ("up next, …"), and the next
track crossfades in under/after the announce. every listener hears
the same announce at the same moment, because it's **mixed into
`radio.mp3` server-side**, not synthesized per client. oz's own
playback is untouched: no duck, no voice in his ears (unless he
later wants a monitor feed — separate call).

### why server-side, and where it injects

- per-client announce would need every client (vlc! car stereo!)
  to know the queue, run tts, and mix — impossible for pls
  listeners, who are the point of radio. server-side is the only
  shape that reaches them.
- injection point: the splice chain in `api/player/_radio.js`,
  between upstream fetch and paced write. today that path is
  byte-passthrough (no decode). announce requires a **decode → mix
  → re-encode** stage: decode outgoing mp3 to pcm, apply the duck
  gain envelope, sum the tts pcm, encode back to mp3 at a fixed
  bitrate. that's a real pipeline change (ffmpeg or equivalent on
  the api box, one encoder per listener or one shared mixed feed
  fanned out — shared feed is the sane shape: mix once, all
  listeners read the same ring buffer, which also makes every
  listener sample-synchronous).
- consequence to decide at build time: re-encoding everything
  (even when no announce is happening) costs cpu + a generation of
  quality; bypass-until-announce complicates frame alignment.
  shared-feed re-encode is the honest radio-station shape; passthrough
  is the honest cheap shape. oz picks.
- sample-rate normalization (dec 17 2026, oz: irc-requested song
  "slowed pitched down"): library mixes 48000hz (suno/youtube) and
  44100hz (soundcloud) mp3s; silence + announce segments are
  44100. raw passthrough spliced mixed rates into one stream and
  format-locking clients played 48k frames at 44.1k. wire rate is
  now always 44100: 44.1k tracks passthrough, others transcode
  per-listener via ffmpeg (192k, paced), fallback to passthrough
  on ffmpeg failure, `PLAYER_RADIO_NORMALIZE=0` kill switch.

### knowing the upcoming track

- the queue is known to oz's playing session; `/now` carries
  `queue_position`/`queue_total` but **not the next track id**.
  build needs one of: heartbeat grows `next_track_id` (+ title/
  artist), or the radio reads a queue snapshot the session
  publishes. heartbeat field is smaller; it must be the track the
  crossfade will actually take (shuffle/repeat-one aware — repeat
  one announces nothing, or "again", oz's call).
- announce text from title/artist metadata; sanitized for speech
  (brackets, feat. credits, all-caps). template + voice are config.

### timing

- announce rides the **outro/intro seam**: start ducking ~2–4s
  before the crossfade point (or over a long outro), voice over
  the ducked tail, music crossfades to the next track as the voice
  finishes, gain restores over ~1s. exact offsets are config, tuned
  by ear.
- tts is generated **ahead** (when the next track becomes known,
  not at the seam) and cached by track id; a late/failed tts simply
  doesn't announce (fallback below).
- duck envelope: music to ~25–35% gain with short fades, voice at
  full; sidechain-style, no pumping. numbers are starting points
  for oz's ear, not spec law.

### latency / position accounting

- decode+mix+encode adds fixed latency (encoder delay + buffer,
  likely 0.5–2s) between oz's position and the listener's. the
  stream must **account it, not hide it**: `/now` position vs
  stream position diverge by that constant, and anything syncing
  to the stream (lyrics display, `:np` readouts) needs the offset
  published — e.g. `icy` title change timing and/or a
  `radio_latency_ms` field on `/now` or a `/player/radio.json`
  status. lyrics sync against radio is only honest with that
  number; without announce, today's offset is the pacing/heartbeat
  approximation already documented above.
- crossfade itself: oz's player crossfades locally
  (`docs/crossfade-eq.md`); the radio splice today is a hard cut at
  the track change. announce build should splice with the same
  crossfade window the session reports (or a fixed radio-side
  crossfade) so the voice sits on a blend, not a guillotine.

### opt-in / config

- **off by default**, oz opt-in: station config (env or a settings
  surface) for enable, voice, template, duck depth, timing offsets,
  announce frequency (every track / every n / only playlist
  changes), and quiet hours if wanted. listeners can't opt out
  individually — it's broadcast; the opt-in is oz's, as the dj.
- a kill switch that returns the stream to plain passthrough
  without a deploy.

### failure fallback

- **any** failure — no next-track known, tts down/late, mixer
  error, encoder death — degrades to exactly today's stream:
  music untouched, hard splice, no gap, no silence where music
  should be. announce is garnish; it must never be able to take
  the station off air. mixer failure mid-announce restores gain
  and continues the track.

### server build status (dec 17 2026, oz "do it" 00:51 cst)

built server-side in `api/player/_station.js` (+ splice hook in
`_radio.js`); the controller contract above is the client half.

- **state machine**: `playing -> announcing -> crossfading ->
  playing` (plus `off-air`/`paused` readouts). `GET
  /player/radio.json` (alias `station.json`) publishes
  `phase/current/next/pending/switch_id/seq/switch_complete_at/
  next_position_s/radio_latency_ms/last_switch/announce{enabled,
  ffmpeg,flite,voice,duck_gain,crossfade_ms}`. `current` flips only
  when the switch completes — that advertisement is what updates
  controller displays. `next_position_s` is where the next track
  sits at completion (it faded in over the crossfade).
- **intents**: `POST /player/radio/queue` `{action:
  next|prev|play-track, track_id?, title?, origin, token}` (ack
  `200 {ok,intent_id,phase,next}` = queued, not switched) and
  `POST /player/radio/queue-next` / command `queue-next`
  `{next_track_id,next_title,next_artist,current_track_id,
  position_s,reason}` for a dj client that knows its queue. auth =
  command channel (oz token or `PLAYER_COMMAND_KEY`). mid-transition
  intents get `409`; unknown next (heartbeat without
  `next_track_id`) gets an honest `409`; incapable station gets
  `503 {fallback:'local'}` on queue-next. `next` resolves from the
  heartbeat's `next_track_id` (new heartbeat field, repeat-one sends
  none), `prev` from station history.
- **mix**: one shared transition segment per switch, built once:
  ffmpeg decode current tail + next head, duck envelope to
  `PLAYER_RADIO_DUCK` (default 0.3) with 0.3s ramp, flite tts voice
  (`PLAYER_RADIO_VOICE`, default `slt`; template
  `PLAYER_RADIO_TEMPLATE`, default "up next, {title} by {artist}")
  over the duck, next afade-in over `PLAYER_RADIO_CROSSFADE_MS`
  (default 2500), amix + limiter, libmp3lame 128k. listeners splice
  the segment at the elapsed offset; the rest of the stream stays
  byte passthrough. tts generates ahead when `next_track_id` is
  known and caches by track id (flite is ~realtime, ahead-gen is
  what makes a skip feel station-paced instead of stuck).
- **boundary**: when remaining time fits lead-in + tts + crossfade
  + build allowance, the station starts the same transition itself
  (reason `boundary`); repeat-one never announces.
- **capability/fallback**: ffmpeg+flite detected at runtime (both
  present on the api box, ffmpeg 6.1.1); `PLAYER_RADIO_ANNOUNCE=0`
  is the kill switch back to passthrough. any failure (no ffmpeg,
  tts down, unresolvable next audio, build error) leaves the stream
  untouched and records `last_switch.status:'failed'`.
- **latency**: `radio_latency_ms` = measured segment build +
  500ms pacing allowance, with `latency_breakdown`. controllers
  sync off `switch_complete_at`/`switch_id`, not this estimate.
- tests: `tests/station-server.test.js` (state machine, fallback,
  boundary, streamer splice, real flite tts capability-gated).
