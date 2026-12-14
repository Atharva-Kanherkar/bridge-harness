#!/usr/bin/env bash
# Mutation testing for Orca's sidebar import (testing/fix-orca-import-mirror.md).
#
# Mutates only the lines this branch changed in the Orca reader and tree
# (orca_import.rs, store.rs, tree.rs), the layout writer (layout.rs), opening
# folders as projects (import_worktrees.rs), placement (import_placement.rs)
# and the folder listings of Claude Code and Codex sessions, against the
# tests that own them. A surviving mutant is a
# line no test notices changing: kill it with a test, or say in the PR why it
# is equivalent.
#
#   scripts/mutants-orca-import.sh [base-ref]          # default origin/main
#   MUTANTS_LIST=1 scripts/mutants-orca-import.sh       # list the mutants, run nothing
#   MUTANTS_OUT=<dir> scripts/mutants-orca-import.sh    # where mutants.out goes (default: $TMPDIR)
#   MUTANTS_JOBS=4 scripts/mutants-orca-import.sh       # parallel copies (default 1)
#   MUTANTS_SHARD=0/2 scripts/mutants-orca-import.sh    # one shard
#
# Not mutated: the Orca job's wiring (import_job.rs) and the workspace
# helpers it shares with opening a folder (workspaces.rs), which the end-to-end
# tests in import_job/tests.rs cover. The fuzzers other than the sidebar's
# are not run per mutant: they own the chat reader, which this branch does not
# change.
set -euo pipefail

base="${1:-origin/main}"
root="$(git rev-parse --show-toplevel)"
shim="$(mktemp -d)"
diffs="$(mktemp -d)"
trap 'rm -rf "$shim" "$diffs"' EXIT

# cargo-mutants copies src-tauri; bridge-core reads fixtures above it.
for entry in "$root"/* "$root"/.[!.]*; do
  name="$(basename "$entry")"
  case "$name" in src-tauri | .git | node_modules) continue ;; esac
  ln -s "$entry" "$shim/$name"
done

cd "$root/src-tauri"
export CARGO_PROFILE_DEV_DEBUG=0 CARGO_PROFILE_TEST_DEBUG=0
# A terminal inside Orca names its data folder; the tests must not read it.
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
  import_job::tests::conductor::sessions_are_listed
