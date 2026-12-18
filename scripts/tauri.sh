#!/bin/sh
set -eu

project_root=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
cd "$project_root"

if [ "${1:-}" = "dev" ]; then
  bun run prepare:browser-host:dev
  bun run prepare:daemon:dev
  bun run prepare:voice-helper
fi

if [ "${1:-}" = "build" ] && [ "$(uname -s)" = "Linux" ]; then
  BRIDGE_REAL_PATCHELF=${PATCHELF:-patchelf}
  PATCHELF="$project_root/scripts/linuxdeploy-patchelf.sh"
  export BRIDGE_REAL_PATCHELF PATCHELF
fi

exec "$project_root/node_modules/.bin/tauri" "$@"
