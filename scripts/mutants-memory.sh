#!/usr/bin/env bash
set -euo pipefail

base="${1:-origin/main}"
root="$(git rev-parse --show-toplevel)"
diff="$(mktemp)"
shim="$(mktemp -d)"
trap 'rm -f "$diff"; rm -rf "$shim"' EXIT

git -C "$root" diff "$base" --relative=src-tauri -- \
  'src-tauri/bridge-core/src/memory_*.rs' \
  src-tauri/bridge-core/src/notes/tool.rs \
  src-tauri/bridge-core/src/mcp_apps/server.rs \
  src-tauri/bridge-core/src/opencode_adapter.rs >"$diff"

for entry in "$root"/* "$root"/.[!.]*; do
  name="$(basename "$entry")"
  case "$name" in src-tauri | .git | node_modules) continue ;; esac
  ln -s "$entry" "$shim/$name"
done

cd "$root/src-tauri"
TMPDIR="$shim" exec cargo mutants --package bridge-core --jobs "${MUTANTS_JOBS:-4}" \
  --in-diff "$diff" \
  --exclude-re 'memory_evals|memory_properties|start_consolidation_maintenance|one_bounded_turn' \
  -- --lib -- memory_ notes::tool mcp_apps opencode_adapter
