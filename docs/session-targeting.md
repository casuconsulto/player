# session targeting — spec

oz, dec 13 2026 ~15:07 cst: "yeah spec and build". problem: one
effective oz session. the desktop remote (laplaya-remote: keybinds +
sleek bar + embedded app-mode player) could control the phone
instance, or the phone could eat commands meant for the desktop
daemon. oz wants desktop vs mobile sessions discernible, and desktop
control to control only the desktop session.

## model

a *device session* is one browser instance logged in as oz:

```
{ session_id, label, device_class, last_seen, poll_seen, now_playing }
```

- `session_id`: the existing fingerprint sid (localstorage
  `player:session`, uuid). already minted, already sent with events
  and heartbeats. no new identity.
- `label`: human name, default = device class ("desktop", "phone"
  is oz's to rename in settings).
- `device_class`: `desktop | mobile | web`.
  - explicit tag wins: launch url `?device=desktop&label=desktop-remote`
    persists to localstorage `player:device` and the params are
    stripped from the url (history.replaceState). the embedded
    desktop instance launches tagged.
  - settings editor can change label/class any time (persisted same key).
  - untagged: user-agent heuristic — mobile ua -> `mobile`, else
    `web`. existing sessions keep working with zero action.
- `last_seen`: last now-playing heartbeat (activity).
- `poll_seen`: last command poll (presence, incl. idle daemon).
- `now_playing`: `{track_id, is_playing}` snapshot from heartbeat.

registry lives in kv `player:device-sessions` (one json object,
oz-token heartbeats/polls only — visitors never register). entries
pruned after 7 days unseen. per-session now state also stored at
`player:now:session:<sid>`; legacy `player:now:oz` keeps being
written (back-compat readers: /np, remote readout fallback).

## command targeting

`POST /api/player/command` gains optional `target`:

- `desktop | mobile | web` — most recently active session of that
  class (heartbeat recency, then poll recency).
- a session_id — that exact session.
- `broadcast` — every oz session polling.
- absent — back-compat default: most recently active oz session
  overall. (today: whoever polls first. with one session, identical.)
  activity means heartbeat recency, poll recency only as tiebreak
  (oz dec 17 2026): `poll_seen` is presence, not activity — the
  desktop daemon polls every ~2s forever, so counting poll
  freshness as activity made desktop permanently "most recent"
  and untargeted play landed there while oz played on web. a
  session that has never heartbeated sorts below any that has.

resolution happens at POST time against the registry and is stamped
on the queue entry (`target_sid`, or `broadcast: true`); the response
echoes the resolved target. unresolvable class/session target: entry
is queued with the unresolved target and delivered to the first
matching poller within the 60s staleness window (a desktop daemon
starting up still gets its pause), else expires as today.

delivery: `GET /api/player/command?oztoken=…&sid=…&label=…&class=…`
registers presence, then takes only entries addressed to this
session (or broadcast, or unresolved-matching); the rest stay queued.
take-once per entry is preserved by rewriting the queue without the
taken entries (same acceptable race as today's read-modify-write).

## now endpoint

`GET /api/player/now` response gains, additively:

- `sessions`: registry array (label, class, last_seen, stale,
  now_playing summary), most recent first.
- `primary_session_id`: most recently active session.
- top-level track/state = primary session when known, else legacy
  `player:now:oz` exactly as today. `?target=desktop|mobile|web|<sid>`
  reads that session's state instead.

## clients

- player: heartbeat + poll carry sid/label/class. settings shows
  this-device label/class editor + live session list.
- laplaya-remote: embedded player launches
  `?device=desktop&label=desktop-remote`; its commands send
  `target: "desktop"`; now readout reads `?target=desktop`.
- casu-mcp player_control/player_now: optional `target` passthrough
  (deploy is a separate step, reported not assumed).
- /remote/ page: untargeted today = default session; a target picker
  is future work, not this slice.

## non-goals

no multi-user, no visitor targeting, no command history, no
presence websockets. poll cadence and 60s staleness unchanged.
