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
unset ORCA_USER_DATA_PATH
list=()
if [ -n "${MUTANTS_LIST:-}" ]; then list=(--list); fi
options=(--jobs "${MUTANTS_JOBS:-1}")
if [ -n "${MUTANTS_SHARD:-}" ]; then options+=(--shard "$MUTANTS_SHARD"); fi
out="${MUTANTS_OUT:-${TMPDIR:-/tmp}/mutants-orca-import}"

src=src-tauri/bridge-core/src
files=("$src/orca_import.rs" "$src/orca_import/store.rs" "$src/orca_import/tree.rs" "$src/orca_import/layout.rs"
  "$src/import_worktrees.rs" "$src/import_placement.rs" "$src/claude_import.rs" "$src/codex_import.rs")
diff="$diffs/bridge-core.diff"
git -C "$root" diff "$base" --relative=src-tauri -- "${files[@]}" >"$diff"
mkdir -p "$out"
TMPDIR="$shim" cargo mutants --package bridge-core "${options[@]}" --timeout 600 \
  --output "$out" ${list[@]+"${list[@]}"} --in-diff "$diff" \
  -- --lib -- orca_import::tests orca_import::fuzz::random_sidebars import_worktrees::tests::open \
  import_worktrees::tests::worktrees_adopted_after import_placement::tests import_job::tests::orca:: \
  import_job::tests::t3code::sessions_are_listed
