#!/bin/bash
# Removes the local whisper.cpp service installed by install.sh.
# Annotate keeps working: the patch falls back to the bundled WASM model.
#
#   ./uninstall.sh                 # remove service, keep the model file
#   ./uninstall.sh --purge         # also delete the downloaded model
set -euo pipefail

SERVICE=local.annotate-whisper
PURGE=0
while [ $# -gt 0 ]; do
  case "$1" in
    --service) SERVICE="$2"; shift 2 ;;
    --purge)   PURGE=1;      shift ;;
    -h|--help) sed -n '2,9p' "$0"; exit 0 ;;
    *) echo "unknown option: $1" >&2; exit 2 ;;
  esac
done

PLIST="$HOME/Library/LaunchAgents/$SERVICE.plist"
DATA="$HOME/Library/Application Support/annotate-whisper"

launchctl unload "$PLIST" 2>/dev/null && echo "✓ service stopped" || echo "· service was not loaded"
[ -f "$PLIST" ] && rm "$PLIST" && echo "✓ removed $PLIST"

if [ "$PURGE" = "1" ]; then
  [ -d "$DATA" ] && rm -rf "$DATA" && echo "✓ removed $DATA"
else
  [ -d "$DATA" ] && echo "· model kept in $DATA ($(du -sh "$DATA" | cut -f1)) — pass --purge to delete it"
fi

echo
echo "Annotate now transcribes with the bundled WASM model."
echo "To remove the app patch too:  node ../patch-asr.mjs --restore"
