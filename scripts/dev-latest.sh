#!/bin/sh
set -eu

case "${1:-}" in
  -h|--help)
    cat <<'EOF'
Usage: bun run dev:app   (or: sh scripts/dev-latest.sh)

On a clean main checkout: fast-forwards main, runs `bun install` when bun.lock
changed, then runs `bun run tauri dev`. Exits without pulling on any other
branch or when the working tree has uncommitted changes.

Daily-driver guidance:
  Do not use dev builds day to day; debug workspace crates spend ~20x longer
  encoding state responses than release builds (see docs/latency.md).
  - macOS release bundle: bun run release:dmg:adhoc
  - Linux release bundle: bun run tauri build --config src-tauri/tauri.linux.conf.json --ci
EOF
    exit 0
    ;;
esac

project_root=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
cd "$project_root"

branch=$(git rev-parse --abbrev-ref HEAD)
if [ "$branch" != "main" ]; then
  printf 'Refusing to auto-pull: current branch is "%s", not "main".\n' "$branch" >&2
  printf 'Switch to main first, or run `bun run tauri dev` directly on this branch.\n' >&2
  exit 1
fi

if [ -n "$(git status --porcelain)" ]; then
  printf 'Refusing to auto-pull: working tree has uncommitted changes.\n' >&2
  printf 'Commit, stash, or discard them, then re-run.\n' >&2
  exit 1
fi

lockfile_before=$(git rev-parse HEAD:bun.lock 2>/dev/null || true)
git pull --ff-only
lockfile_after=$(git rev-parse HEAD:bun.lock 2>/dev/null || true)

if [ "$lockfile_before" != "$lockfile_after" ]; then
  echo "bun.lock changed, running bun install"
  bun install
fi

exec bun run tauri dev
