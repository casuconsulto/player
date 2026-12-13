# la.playa api on the api box — spec + migration

oz, dec 13 2026 ~16:27 cst: "it should have an api. the files are all
stored in the cloud anyway. so the api should be on the api box. and
that should be the api for finding files, performing operations on
them, and maybe a proxy relay to the add api."

## justification, plainly

the audio files live in cloud storage (pond downloads + suno/soundcloud/
youtube urls in the library records), not on vercel. nothing about the
player api needs vercel: it is json in, json out, over a key-value
store. keeping it as same-origin serverless functions was an accident
of where the web shell lives. the api belongs on the api box
(api.casuconsulto.click, ec2) next to tasks/cads/budget/ssr, where it
is a real service other clients (daemon, mcp, tui, self-hosters) can
point at with one config var: `api_base_url`.

## inventory (dec 13 2026)

one vercel function `api/player/router.js` dispatching `?route=` to
underscore handlers (vercel.json rewrites keep public urls):

| route | methods | auth | state |
|---|---|---|---|
| auth | POST | passcode (sha256 vs PLAYER_OZ_PASSCODE_HASH) | mints oz token -> `player:sessions:<token>` EX 30d |
| handoff | POST/GET | oz token mint, code exchange | `player:handoff:<sha256>` EX 60, GETDEL |
| now | GET public, POST heartbeat | oz token marks oz; fingerprint sid visitors | `player:now:oz`, `player:now:<sid>`, device sessions registry |
| command | POST send, GET take | oz token or PLAYER_COMMAND_KEY send; oz token take; target desktop/mobile/web/sid/broadcast | `player:cmd:oz` queue cap 20, 60s staleness |
| play | POST | none by design (visitor plays count) | LPUSH `player:plays` |
| events | POST batch | identity fields, dedupe | `player:event-id:<id>` NX EX 90d, LPUSH plays |
| stats | GET | public aggregate | LRANGE plays cap 20000 |
| playlists / playlist | GET/POST | oz token writes | `player:playlist_ids`, `player:playlist:<id>` |
| remix | POST | oz token | `player:remix:<track>` NX EX 300, bidipoqo submit upstream |
| listen | GET | public | short-id resolve from baked ids |
| ssr | GET | public | pages + data.json; live library merge from pond `ADD_SERVICE_URL/api/library.json` 60s cache |

state store: upstash kv (shared hardchats-kv, `player:` prefix) via
rest, `_lib.js` kv()/kvPipeline(). commands used: GET SET(+EX/NX)
DEL GETDEL LPUSH LRANGE MGET. that small surface is the migration seam.

env: PLAYER_OZ_PASSCODE_HASH, PLAYER_COMMAND_KEY, BIDIPOQO_SUBMIT_TOKEN,
ADD_SERVICE_URL, KV_REST_API_URL/TOKEN.

clients: web app same-origin fetches (assets/*.js), /remote/ page,
casu-mcp player tools (helper script), laplaya daemon/driver
(api_base_url config), preview box shim (501s api honestly today).

## target

`https://api.casuconsulto.click/player/*` — node zero-dependency
service on ec2 (node 22 present), systemd unit, caddy handle
`/player*` -> 127.0.0.1:8019. preview instance
`player.preview.casuconsulto.click` -> :8020, separate store, per
standing preview-switchability rule. driver service-channel manifests
`player-api` + `player-api-preview` in deploy-budget registry; deploy
success = driver token observed at `/player/.deploy-token`.

parity by construction: the service requires the same handler modules
(`api/player/_*.js`) behind a thin http adapter (req.query/body,
res.setHeader/status/json, cors). no handler rewrites, so route
behavior cannot drift between vercel and box during transition.

new routes only on the box:
- `GET /player/health`
- `GET /player/library/search?q=&limit=` — file discovery over the
  merged library (seed + pond live), the daemon search service.
- `GET /player/library` — merged library json (data.json equivalent).
- `/player/add/*` — auth-scoped proxy relay to pond add api
  (oz token required; forwards method/body, strips hop headers).

## state migration kv -> box store

`_lib.js` gains a file-store backend: when `PLAYER_STORE_FILE` is set,
kv()/kvPipeline() execute against a local json store implementing
exactly the command surface above (expiry, NX, lists), atomic
write-rename, single-process. vercel keeps upstash; box uses file.
cutover: export upstash `player:*` keys (plays list, playlists,
sessions, now, cmd) into store file via one-shot script
(`service/migrate-kv.js`, reads kv rest creds from env, writes store
json; secrets never printed), flip clients, keep vercel routes as
fallback until oz calls removal. dual-write is rejected: command queue
+ now are ephemeral, plays/playlists migrate in one window; a missed
play event during cutover is acceptable, split-brain queues are not.

## clients

- web: `assets/api-base.js` fetch interceptor rewrites `/api/player/*`
  to configured base (localStorage `player:apiBase`, build default
  same-origin). dev/preview shell sets api box first; prod shell
  default flips only on oz ship call. cors allowlist tunes +
  tunes.preview + localhost.
- daemon: `api_base_url` default `https://api.casuconsulto.click/player`
  (laplaya-remote; web-url derivation kept for self-hosters).
- casu-mcp: player helper base url env, default api box.
- /remote/: same interceptor, no special case.

## phases

1. spec (this doc) + service + store backend + parity tests. [build]
2. deploy preview instance, token-verify, parity route-by-route vs
   vercel (auth wrong-passcode, now, command queue/take, play/stats,
   playlists, search, add proxy auth gate). [build]
3. deploy prod instance (api box), token-verify; web prod surface
   pushed current, canonical switch stays dev — flip is oz's decision.
4. state export/import + client flip (web default, daemon default,
   mcp) — oz go, cutover window.
5. retire vercel api routes after soak; ssr stays vercel (shell) or
   follows later, separate call.
