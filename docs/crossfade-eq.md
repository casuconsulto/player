# crossfade + eq — design note (dec 12, 2026)

oz's spec (dec 9, ~23:34 cst): fade-out/fade-in between songs,
configurable durations, triggerable at any given point — not only
when a song naturally ends. eq after that, lower priority. both
landed dec 12 behind settings toggles, preview first.

## why webaudio at all

ios ignores `HTMLMediaElement.volume`, so fades cannot be
element-volume ramps. they are GainNode ramps in a webaudio graph,
and eq is the same graph. the dec 10 constraint — capturing the
main element killed background playback — was the *ambient* audio
session type, not capture itself. the dec 12 probe proved the
lever on oz's iphone: claim `navigator.audioSession.type =
'playback'` (safari 16.4+) **before** creating the context, capture
main element → gain → 3-band biquad → destination, and the context
stayed `running` through hidden (log: hidden 20:22:33 utc, visible
20:22:55 utc, no suspension).

limits of that evidence: ~22s hidden window, browser surface. a
longer lock from the installed home-screen icon is still owed
before prod default-on. where `audioSession` is unsupported (older
ios, desktop) the graph works in the foreground; background may
stop, and settings copy says so. nothing blocks.

## architecture

`assets/audio-engine.js` (promoted from the probe,
`assets/webaudio-probe.js`) owns the graph:

- each deck element captured exactly once ever
  (`createMediaElementSource` is once-per-element) into its own
  deck gain; deck gains sum into master gain → lowshelf 200hz /
  peaking 1khz / highshelf 4khz → destination.
- crossfade ramps deck gains on equal-power curves (cos out /
  sin in, `setValueCurveAtTime`) so perceived loudness holds
  through the overlap.
- settings: eq toggle, gain + 3 sliders (±12db, persisted — probe
  values migrate, probe-on becomes eq-on), crossfade toggle,
  fade length 0–12s (default 4s). diagnostics readout + persisted
  transition log survive from the probe, collapsed.
- defaults: eq off, crossfade off. off means untouched — no
  context, no capture, hard-cut playback exactly as before.
  toggling off after capture flattens eq/master; full detach
  needs a reload (settings copy says so).

`assets/index-player.js` owns the decks:

- two decks swap roles. `audio` always names the **active** deck,
  so now-bar, full-screen player, queue, media session, listen
  accounting and the viz shadow all follow the incoming track
  from fade start. deck b (`#player-b`) is created lazily on first
  fade; events are wired per deck with an `el !== audio` guard, so
  the outgoing deck's pause/ended during a fade are ignored.
- triggers: natural end (timeupdate sees remaining ≤ fade length,
  once per queue position, repeat-one exempt, tracks not
  comfortably longer than the fade hard-cut), next/prev, and
  tap-to-play another track mid-song — all land in `loadTrack`.
- accounting: `finishTrack()` flushes the outgoing track before
  the swap; counters reset for the incoming. a track faded out
  early counts exactly per the existing 30s rule; no double count
  on swap. media-session metadata updates at fade start.
- pause/stop mid-fade cancels the fade (outgoing pauses, incoming
  level restored). a new track during a fade reuses the outgoing
  deck as the next incoming.
- offline/local tracks crossfade the same way (blob urls are just
  srcs). the viz shadow mirrors the active deck, as before.
- any graph failure falls through to the hard cut. crossfade off
  or 0s is the old behavior byte-for-byte.

## tests

- `~/workspace/jsdom-test/test-crossfade-eq.js` 20/20: migration,
  session-claim ordering, capture-once, eq apply/flatten,
  equal-power curves, manual-next swap, outgoing ignored/paused
  after fade, natural-end advance, accounting single-count,
  bypass hard-cut with no context.
- repo suites 70/70; viz-fullscreen 30/30, theme-selector 32/32,
  offline-local 28/28, event-outbox 12/12, remote-commands 9/9.

## owed

- oz phone: enable on preview, natural transition, manual skip
  mid-song, lock during a fade, eq sliders audible, longer lock
  from installed icon.
- prod deploy is a separate batched release; preview first.
