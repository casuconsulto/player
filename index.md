# player + player-api + player-api-preview + player-prod — index

what it is (player): tunes — la.playa, the music player: ssr library pages over oz's catalog.
what it is (player-api): la.playa api on the ec2 box: file store and track data behind tunes.
what it is (player-prod): player's canonical prod origin on cloudzy: ssr library service.

agents: read this first. generated 2026-12-20 from deploy-budget registry + directory listing (casu doctor debt batch); edit freely, facts over prose.

readme heading: la.playa

registry projects served from this directory:

- player: type service (casu inference), tier personal-canonical, channels preview, preview_mode service, canonical https://tunes.casuconsulto.click/, preview https://tunes.preview.casuconsulto.click/.
- player-api: type service (casu inference), tier personal-canonical, channels service, preview_mode manual, canonical https://api.casuconsulto.click/, preview https://player.preview.casuconsulto.click/.
- player-api-preview: type service (casu inference), tier personal-canonical, channels service, preview_mode manual, canonical https://api.casuconsulto.click/, preview https://api.casuconsulto.click/.
- player-prod: type service (casu inference), tier personal-canonical, channels service, preview_mode manual, canonical https://tunes.casuconsulto.click/, preview https://tunes-prod.preview.casuconsulto.click/.

top level:

- .add-last-hash: file.
- .add-rebuild.log: file.
- .backfill-lyrics.log: file.
- .gitignore: file.
- add/: directory.
- added.json: file.
- api/: api handlers.
- apple-touch-icon.png: file.
- assets/: static assets.
- build.py: file.
- casu-plugin.js: vendored casu plug-in declaration.
- data.json: file.
- docs/: documentation.
- embed-soundcloud-id3.py: file.
- fetch-soundcloud-meta.py: file.
- fetch-suno-covers.py: file.
- index.md: this index.
- local/: directory.
- make_icons.py: file.
- manifest.json: file.
- middleware.js: file.
- now/: directory.
- offline/: directory.
- offline.html: file.
- playlist/: directory.
- playlists/: directory.
- README.md: project readme: form/function/rationale.
- recaps/: directory.
- remote/: directory.
- service/: directory.
- settings/: directory.
- soundcloud-meta.json: file.
- suno-covers.json: file.
- sw.js: file.
- tests/: tests.
- tools/: directory.
- tunes-add/: directory.
- tunes-add-rebuild.sh: file.
- vercel.json: shell rewrite/header config consumed by the box shim (legacy filename, current routing; casu kb vercel-exit).
- yung-innanet.json: file.

deploy/doctor: casu front gate (casu explain deploy, casu explain manifest); no vercel deploys, driver channels only.
