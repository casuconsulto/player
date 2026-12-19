#!/bin/bash
# tunes-add-rebuild.sh — daily baked-snapshot refresh for la.playa.
# run by the tunes-add-rebuild cron daily (not every 15 min: added
# downloads already merge live into ssr pages + /data.json within
# ~60s via _ssr.js pond fetch, dec 12 2026; this watcher only
# refreshes the baked snapshot — _tracks/_meta/_ids fallback +
# static data.json — so daily is the right cadence and a stuck
# watcher degrades fallback freshness, never library freshness).
# quiet unless something deploys. state: .add-last-hash in this
# dir, updated ONLY after both deploys succeed, so a failed
# build/deploy retries on the next run instead of being forgotten.
#
# deploy path (dec 18 2026 vercel exit): through the deployment
# driver, BOTH surfaces, never vercel, never switch-dependent:
#   player --channel preview        (preview origin :8012)
#   player-prod --channel service   (prod origin :8094 cloudzy)
# canonical routing is tunes-shell; the switch (preview) is not
# this script's business and no deploy here flips it. each driver
# deploy exits 0 only when its minted token is observed live
# (preview vhost / tunes-prod origin).
#
# failure visibility: consecutive failures counted in
# .add-rebuild-failures; the cron body reports to the main chat
# at 2+ (~2 days stuck), and keeps reporting until a success
# clears the counter.
set -uo pipefail
HOME=/home/hatch
SRC="$HOME/workspace/vercel-apps/player"
SERVICE="https://add.casuconsulto.click"
STATE="$SRC/.add-last-hash"
LOG="$SRC/.add-rebuild.log"
FAILURES="$SRC/.add-rebuild-failures"
DRIVER="$HOME/workspace/deploy-budget/driver/deploy.py"

log() { echo "$(date -u '+%Y-%m-%dT%H:%M:%SZ') $*" >> "$LOG"; }

note_failure() {
  local n=0
  [ -f "$FAILURES" ] && n="$(cat "$FAILURES" 2>/dev/null || echo 0)"
  n=$((n + 1))
  echo "$n" > "$FAILURES"
  log "FAILURE $1 (consecutive failures: $n)"
  echo "tunes-add-rebuild failed: $1 (consecutive failures: $n; log: $LOG)" >&2
}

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
cd "$SRC" || { note_failure "cannot cd to $SRC"; exit 1; }
if ! python3 build.py >> "$LOG" 2>&1; then
  note_failure "build.py failed"
  exit 1
fi
for target in "player preview" "player-prod service"; do
  set -- $target
  log "deploying $1 via $2 channel"
  if ! python3 "$DRIVER" "$1" --channel "$2" \
        --what "la.playa baked snapshot refresh: pond downloads changed library.json (hash ${HASH:0:12})" \
        --why-prod "daily snapshot refresh; live ssr merge already serves new downloads, this keeps _tracks/_meta/_ids fallback current on both origins" \
        --verified "build.py succeeded in tunes-add-rebuild.sh; driver token verification decides success" \
        --requester "tunes-add-rebuild-cron" >> "$LOG" 2>&1; then
    note_failure "driver deploy $1 ($2) failed (see log tail)"
    exit 1
  fi
done
log "driver deploys ok, tokens verified live (preview + prod origin)"
echo "$HASH" > "$STATE"
rm -f "$FAILURES"
