#!/bin/bash
# tunes-add-rebuild.sh — poll the tunes-add service's completed-downloads
# list; when it changed since the last successful deploy, rebuild the
# player and redeploy it. run by the tunes-add-rebuild cron every 15 min.
# quiet unless something deploys. state: .add-last-hash in this dir,
# updated ONLY after a successful deploy, so a failed build/deploy
# retries on the next run instead of being forgotten.
set -euo pipefail
HOME=/home/hatch
SRC="$HOME/workspace/vercel-apps/player"
SERVICE="https://add.casuconsulto.click"
STATE="$SRC/.add-last-hash"
LOG="$SRC/.add-rebuild.log"
VERCEL="$HOME/workspace/vercel-cli/node_modules/.bin/vercel"

log() { echo "$(date -u '+%Y-%m-%dT%H:%M:%SZ') $*" >> "$LOG"; }

TMP="$(mktemp)"
trap 'rm -f "$TMP"' EXIT
if ! curl -s --max-time 20 "$SERVICE/api/library.json" -o "$TMP"; then
  log "fetch failed, retry next run"
  exit 0
fi
HASH="$(sha256sum "$TMP" | cut -d' ' -f1)"
if [ ! -f "$STATE" ]; then
  echo "$HASH" > "$STATE"
  log "baseline recorded ($HASH), no deploy"
  exit 0
fi
if [ "$(cat "$STATE")" = "$HASH" ]; then
  exit 0
fi
log "library changed, rebuilding"
cd "$SRC"
python3 build.py >> "$LOG" 2>&1
rm -rf /tmp/player
mkdir -p /tmp/player
cp -r index.html data.json sw.js offline.html assets api track listen recaps artist artists settings files manifest.json apple-touch-icon.png add albums album playlists playlist now remote offline local vercel.json .vercel /tmp/player/
cd /tmp/player
DEPLOY_URL="$("$VERCEL" deploy --prod --yes --scope ozmos --archive=tgz 2>> "$LOG" | grep -o "https://player-[a-z0-9-]*\.vercel\.app" | head -1)"
log "deployed $DEPLOY_URL"
echo "$HASH" > "$STATE"
