# player data layer — caps instance one

spec v0, dec 13 2026 ~03:11 cst. oz's design, from the
preview-switch phase 2 conversation; tacitus wrote it down.
status: approved direction, implementation not started.
player currently: ssr pages over a baked seed
(`api/player/_tracks.js`, build.py-generated) + live /add
downloads merged from the pond service. this spec retires
the seed.

## the idea

the api serves a listing of files and their locations.
that's literally all. tracks are discerned programmatically
from the listing; nothing about the library is baked into
the player deployment.

each track in the listing advertises the operations
supported on it — capability advertisement, per oz's caps
architecture (dec 12 2026). a track that supports deletion
carries a delete endpoint in its listing entry. a track
that doesn't, doesn't. there is no `protected` flag and no
client-side deletability rule: if the capability is not
advertised, the operation does not exist for that track.

advertisement is session-scoped. logged out, the listing
contains no delete endpoints at all. in oz's logged-in
session, delete endpoints appear on the tracks that support
them. the ui renders exactly what was advertised.

## deletion + canon protection

suno, soundcloud, and yung innanet tracks are canon:
basically baked in, not deletable (oz, dec 13 2026).
protection is structural, twice:

1. deletion is only possible inside the retention pond
   library. canon audio does not live in that directory,
   so no delete path can reach it.
2. no delete capability is ever advertised for canon
   tracks, in any session.

the api owns deletion logic and enforcement server-side
regardless of what any client renders. advertisement is
the ui contract; enforcement is the api's job. a forged
delete request against a canon track fails because the
file is not in the pond library, full stop.

## what retires

- `api/player/_tracks.js` baked seed + added snapshot.
- build.py in the deploy path (templates become source, or
  generated only when markup changes, never when data does).
- tunes-add-rebuild morning cron: nothing to rebuild.
  library changes appear on next listing fetch.
- deploy set shrinks to code + chrome + assets.

## listing contract (v0 sketch)

```
GET /api/library.json        (session cookie optional)
{
  "tracks": [
    {
      "id": "...", "title": "...", "artist": "...",
      "album": "...", "audio_url": "...", "cover_url": "...",
      "duration_ms": 0, "source": "suno|soundcloud|yung-innanet|pond|...",
      "lyrics": "...", "synced_lyrics": "...",
      "caps": {
        "delete": {"method": "DELETE", "href": "/api/tracks/<id>"}
        // present only when supported AND session is oz's
      }
    }
  ]
}
```

exact field set = whatever _ssr.js rendering consumes
today; the migration is data-source swap, not a redesign.
cache: short ttl module cache like the current 60s live
merge; stale-on-error acceptable, broken is not.

## open questions

- where the listing is served from: add service grows the
  full listing (canon read-only entries + pond entries),
  or a registry api serves it. either way one listing,
  one deletion authority.
- canon metadata source of truth once seed retires: the
  repo data files (yung-innanet.json, suno covers) become
  inputs to the listing service, not to the player build.
- session detection: existing player auth cookie.
- lyrics/synced lyrics ride the listing or fetch per track.

## acceptance

- canonical tunes renders identically (hash/title/data
  count) with seed removed from the deployment.
- new pond download appears with no redeploy (already true
  for /add; must stay true).
- delete advertised only logged-in, only on pond tracks;
  forged canon delete refused server-side, tested.
- no build.py run in deploy path; morning cron removed.
