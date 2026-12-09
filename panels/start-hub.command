#!/bin/sh
# Starts the CreativeLink hub in the background. Used by the Photoshop UXP panel's "Start CreativeLink" button (UXP plugins
# can't start processes themselves, only open files), and handy as a double-click launcher.
ROOT=$(cd "$(dirname "$0")/.." && pwd -P)
PORT="${CREATIVELINK_PORT:-61813}"
LOG="$HOME/Library/Logs/creativelink-hub.log"
if curl -s -m 1 "http://127.0.0.1:$PORT/api/apps" | grep -q figma; then
  echo "The CreativeLink hub is already running at http://127.0.0.1:$PORT/"
  exit 0
fi
NODE=$(command -v node 2>/dev/null)
if [ -z "$NODE" ]; then
  for n in /opt/homebrew/bin/node /usr/local/bin/node "$HOME/.volta/bin/node" $(ls -d "$HOME"/.nvm/versions/node/v*/bin/node 2>/dev/null | sort -rV); do
    [ -x "$n" ] && { NODE="$n"; break; }
  done
fi
[ -n "$NODE" ] || { echo "Node.js wasn't found. Install Node.js 18 or newer."; exit 1; }
mkdir -p "$(dirname "$LOG")"
nohup "$NODE" "$ROOT/bin/creativelink.mjs" hub >> "$LOG" 2>&1 &
echo "Started the CreativeLink hub (log: $LOG). You can close this window."
