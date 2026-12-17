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
  - **desktop daemon contract note**: the daemon receives the same
    entry shape `{ cmd: 'play-playlist' | 'playlist', args:
    { playlist_id, title?, name?, shuffle? }, origin }` on its normal command poll and
    must implement it (resolve via `GET /player/playlist?id=`,
    replace queue, play; `shuffle: true` = shuffled order) —
    until it does, playlist start only lands on web sessions, and
    the daemon should ignore-and-log rather than error. tcpbot
    should target accordingly (`target` field) or accept web-only.
- everything else `:music` needs already existed: `play-track`,
  `queue`, `play/pause/toggle/next/prev/seek/volume/shuffle/repeat`
  commands, `GET /player/now`, `GET /player/library`,
  `GET /player/playlists` + `/player/playlist?id=`.

## dj announce layer — SPEC ONLY, not built

oz addendum dec 16 2026 23:53 cst: station ducking + tts announce of
the upcoming track over the crossfade, server-side mic injection.
**nothing in this section is built.** it's specced so the splice
chain above doesn't paint it into a corner. oz's call to build later.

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
