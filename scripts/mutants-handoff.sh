#!/usr/bin/env bash
set -euo pipefail

base="${1:-origin/main}"
root="$(git rev-parse --show-toplevel)"
diff="$(mktemp)"
shim="$(mktemp -d)"
trap 'rm -f "$diff"; rm -rf "$shim"' EXIT

git -C "$root" diff "$base" --relative=src-tauri -- \
  src-tauri/bridge-core/src/tool_facts.rs \
  src-tauri/bridge-core/src/handoff_facts.rs \
  src-tauri/bridge-core/src/restoration.rs \
  src-tauri/bridge-core/src/provider_threads.rs \
  src-tauri/bridge-core/src/history_tools.rs \
  src-tauri/bridge-core/src/thread_carry.rs \
  src-tauri/bridge-core/src/sessions.rs >"$diff"

for entry in "$root"/* "$root"/.[!.]*; do
  name="$(basename "$entry")"
  case "$name" in src-tauri | .git | node_modules) continue ;; esac
  ln -s "$entry" "$shim/$name"
done

cd "$root/src-tauri"
export CARGO_PROFILE_DEV_DEBUG=0 CARGO_PROFILE_TEST_DEBUG=0
list=()
if [ -n "${MUTANTS_LIST:-}" ]; then list=(--list); fi
out="${MUTANTS_OUT:-${TMPDIR:-/tmp}/mutants-handoff}"
mkdir -p "$out"
TMPDIR="$shim" exec cargo mutants --package bridge-core --jobs "${MUTANTS_JOBS:-4}" --output "$out" ${list[@]+"${list[@]}"} \
  --in-diff "$diff" \
  --exclude-re 'handoff_eval|handoff_properties' \
  -- --lib -- tool_facts handoff_facts handoff_eval handoff_properties restoration:: provider_threads \
  history_tools thread_carry mcp_apps::server::tests::history mcp_apps::notes_tools::tests::history \
  sessions::tests::an_account_change sessions::tests::a_codex_account sessions::tests::a_carry \
  sessions::tests::a_commit_with sessions::tests::opencode_account sessions::tests::a_missing_transcript \
  sessions::tests::the_notice_says sessions::tests::account_ sessions::tests::absent_account
