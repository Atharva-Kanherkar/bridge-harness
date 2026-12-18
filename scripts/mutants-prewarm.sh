#!/usr/bin/env bash
set -euo pipefail

root="$(git rev-parse --show-toplevel)"
base="${1:-$(git -C "$root" merge-base origin/main HEAD)}"
diff="$(mktemp)"
shim="$(mktemp -d)"
trap 'rm -f "$diff"; rm -rf "$shim"' EXIT

git -C "$root" diff "$base" --relative=src-tauri -- \
  src-tauri/bridge-core/src/chat_prewarm.rs \
  src-tauri/bridge-core/src/adapters.rs \
  src-tauri/bridge-core/src/claude_adapter.rs \
  src-tauri/bridge-core/src/live_turn.rs \
  src-tauri/bridge-core/src/chat_defaults.rs \
  src-tauri/bridge-core/src/notes/tool.rs >"$diff"

for entry in "$root"/* "$root"/.[!.]*; do
  name="$(basename "$entry")"
  case "$name" in src-tauri | .git | node_modules) continue ;; esac
  ln -s "$entry" "$shim/$name"
done

cd "$root/src-tauri"
if [ -n "${MUTANTS_TARGET_DIR:-}" ]; then
  export CARGO_TARGET_DIR="$MUTANTS_TARGET_DIR"
else
  export CARGO_PROFILE_DEV_DEBUG=0 CARGO_PROFILE_TEST_DEBUG=0
fi
list=()
if [ -n "${MUTANTS_LIST:-}" ]; then list=(--list); fi
out="${MUTANTS_OUT:-${TMPDIR:-/tmp}/mutants-prewarm}"
scope='chat_prewarm\.rs|adapters\.rs.*LaunchFingerprint|claude_adapter\.rs.*(launch_fingerprint|settings_stamp)|live_turn\.rs.*(adopt_warm_launch|start_chat_claimed|prewarm_chat_launch|add_core_components)|chat_defaults\.rs.*(create_reserved|ReservationClaim)|notes/tool\.rs.*(chat_tools_listing|session_access|serve)'
mkdir -p "$out"
TMPDIR="$shim" exec cargo mutants --package bridge-core --jobs "${MUTANTS_JOBS:-2}" --output "$out" ${list[@]+"${list[@]}"} \
  --in-diff "$diff" \
  --re "${MUTANTS_RE:-$scope}" \
  --exclude-re 'chat_prewarm\.rs.*( in worker$|replace worker with|Pump::(start|forward)|Shared::lock|frame_kind|ledger_root|set_thread_owner|thread_owner|dropped_kinds|warm_pid|wait_idle|counters|warm_id|count_fingerprint|PrewarmReport::to_json|Candidate::report)' \
  --timeout 300 \
  -- --lib -- chat_prewarm:: live_turn::tests::prewarm chat_defaults::tests notes::tool::tests \
  claude_adapter::tests::fingerprint claude_adapter::tests::warm adapters::tests::launch_fingerprint
