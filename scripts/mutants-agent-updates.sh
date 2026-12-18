#!/usr/bin/env bash
set -euo pipefail

base="${1:-origin/main}"
root="$(git rev-parse --show-toplevel)"
shim="$(mktemp -d)"
diffs="$(mktemp -d)"
trap 'rm -rf "$shim" "$diffs"' EXIT

for entry in "$root"/* "$root"/.[!.]*; do
  name="$(basename "$entry")"
  case "$name" in src-tauri | .git | node_modules) continue ;; esac
  ln -s "$entry" "$shim/$name"
done

cd "$root/src-tauri"
export CARGO_PROFILE_DEV_DEBUG=0 CARGO_PROFILE_TEST_DEBUG=0
list=()
if [ -n "${MUTANTS_LIST:-}" ]; then list=(--list); fi
options=(--jobs "${MUTANTS_JOBS:-1}")
if [ -n "${MUTANTS_IN_PLACE:-}" ]; then options=(--in-place); fi
if [ -n "${MUTANTS_SHARD:-}" ]; then options+=(--shard "$MUTANTS_SHARD"); fi
out="${MUTANTS_OUT:-${TMPDIR:-/tmp}/mutants-agent-updates}"

files=(src-tauri/bridge-core/src/agent_updates.rs src-tauri/bridge-core/src/managed_agents.rs
  src-tauri/bridge-core/src/binary.rs src-tauri/bridge-core/src/codex_adapter.rs)
diff="$diffs/bridge-core.diff"
git -C "$root" diff "$base" --relative=src-tauri -- "${files[@]}" >"$diff"
mkdir -p "$out"
tmp="$shim"
if [ -n "${MUTANTS_IN_PLACE:-}" ]; then tmp="${TMPDIR:-/tmp}"; fi
TMPDIR="$tmp" cargo mutants --package bridge-core "${options[@]}" --timeout 600 \
  --output "$out" ${list[@]+"${list[@]}"} --in-diff "$diff" \
  --exclude-re 'agent_updates\.rs.*\b(fetch_latest|generate_lockfile|tick|start_agent_update_maintenance|observe|launch_copy_version|update_catalog_agents|promotion_gate)\b' \
  --exclude-re 'codex_adapter\.rs.*\b(unmanaged_runtime|resolve_runtime)\b' \
  -- --lib -- agent_updates:: managed_agents:: binary::
