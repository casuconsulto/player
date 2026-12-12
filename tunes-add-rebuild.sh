#!/bin/bash
# tunes-add-rebuild.sh — poll the tunes-add service's completed-downloads
# list; when it changed since the last successful deploy, rebuild the
# player and redeploy it. run by the tunes-add-rebuild cron every 15 min.
# quiet unless something deploys. state: .add-last-hash in this dir,
# updated ONLY after a successful deploy, so a failed build/deploy
# retries on the next run instead of being forgotten.
#
# deploy path (oz, dec 11-12 2026): through the deployment driver
# (~/workspace/deploy-budget/driver/deploy.py player), never the vercel
# cli directly. the driver stages the registry manifest deploy_set,
# records the request in the budget ledger (shadow mode: over-allotment
# library deploys are charged visibly, not blocked), and exits 0 only
# when its minted token is observed live at
# https://tunes.casuconsulto.click/.deploy-token (exit 7 = unverified).
# content-ingest note: player data.json still ships inside the vercel
# artifact (ingest canonical cutover not done), so this rides the
# driver's prod channel, not driver/ingest.py.
#
# failure visibility: consecutive failures are counted in
# .add-rebuild-failures; the cron body reports to the main chat once the
# count reaches 4 (~1h), so a stuck deploy is never silent forever
# (dec 11-12 2026 it failed silently for hours at the vercel step).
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
if ! python3 "$DRIVER" player \
      --what "la.playa library rebuild: pond downloads changed library.json (hash ${HASH:0:12})" \
      --why-prod "scheduled content ingest; library freshness depends on this cron" \
      --verified "build.py succeeded in tunes-add-rebuild.sh; driver token verification decides success" \
      --requester "tunes-add-rebuild-cron" >> "$LOG" 2>&1; then
  note_failure "driver deploy failed (see log tail)"
  exit 1
fi
log "driver deploy ok, token verified live"
echo "$HASH" > "$STATE"
rm -f "$FAILURES"
