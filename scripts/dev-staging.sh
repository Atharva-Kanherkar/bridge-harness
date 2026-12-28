#!/bin/sh
# Runs this checkout's desktop app signed in to Bridge Cloud staging. A plain
# `bun run tauri dev` has no sign-in, because only release builds carry the
# WorkOS client id. The id is public; the staging Worker's config names it.
set -eu
cd "$(dirname -- "$0")/.."

# A daemon outlives the app, and the app would attach to it and miss every
# method this checkout adds.
if pgrep -x bridged >/dev/null; then
  echo "Bridge is still running. Quit it, then run: pkill -x bridged" >&2
  exit 1
fi

BRIDGE_CLOUD_URL=https://bridge-cloud-staging.agentclash.dev
BRIDGE_WORKOS_CLIENT_ID=$(sed -n '/"staging": {/,$ s/.*"WORKOS_CLIENT_IDS": "\(client_[A-Z0-9]*\)".*/\1/p' cloud/wrangler.jsonc | head -n 1)
[ -n "$BRIDGE_WORKOS_CLIENT_ID" ] || { echo "cloud/wrangler.jsonc names no staging client id" >&2; exit 1; }
export BRIDGE_CLOUD_URL BRIDGE_WORKOS_CLIENT_ID
exec bun run tauri dev
