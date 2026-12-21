#!/usr/bin/env bash
# deploy la.playa to the cloudzy preview environment (dec 11, 2026).
# preview-first deployment (oz): iterate at tunes.preview, production
# deploys are deliberate batched releases via the budget driver.
# recipe: renoise-tracker/docs/preview-environment.md
#   vhost:  https://tunes.preview.casuconsulto.click/  (root-shaped)
#   prefix: https://preview.casuconsulto.click/tunes/  (302 -> vhost)
#   box:    /srv/preview/player/{dist,preview-server.py}, port 8012,
#           systemd preview-player.service (user tacitus, loopback)
# idempotent: build, rsync --delete the prod file set, restart, verify.
set -euo pipefail
cd "$(dirname "$0")/.."

SSH=(ssh -i /home/hatch/.ssh/id_ed25519 -o IdentitiesOnly=yes
     -o StrictHostKeyChecking=accept-new -o ProxyCommand=none -p 22
     tacitus@cloud.casuconsulto.click)
RSYNC_SSH="ssh -i /home/hatch/.ssh/id_ed25519 -o IdentitiesOnly=yes -o StrictHostKeyChecking=accept-new -o ProxyCommand=none -p 22"

python3 build.py

# same file set as the production deploy copy
rsync -az --delete -e "$RSYNC_SSH" \
  --exclude .git --exclude build.py --exclude tools \
  --exclude yung-innanet.json --exclude suno-covers.json \
  --exclude .env.local --exclude __pycache__ --exclude '*.pyc' \
  --exclude docs --exclude fetch-suno-covers.py --exclude make_icons.py \
  ./ tacitus@cloud.casuconsulto.click:/srv/preview/player/dist/
rsync -az -e "$RSYNC_SSH" tools/preview-server.py \
  tacitus@cloud.casuconsulto.click:/srv/preview/player/preview-server.py

"${SSH[@]}" 'sudo systemctl restart preview-player.service && systemctl is-active preview-player.service'

sleep 2
echo "--- verify vhost"
curl -sfI https://tunes.preview.casuconsulto.click/ | grep -iE "^HTTP|x-robots-tag"
curl -sf https://tunes.preview.casuconsulto.click/sw.js | grep -o "BUILD_ID = '[^']*'" | head -1
curl -sf https://tunes.preview.casuconsulto.click/assets/index-player.js | grep -c "refreshFullRegistry" >/dev/null && echo "index-player.js ok"
echo "--- verify prefix redirect"
curl -sfI https://preview.casuconsulto.click/tunes/ | grep -iE "^HTTP|^location"
echo "preview: https://tunes.preview.casuconsulto.click/"
