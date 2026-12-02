#!/usr/bin/env bash
# Mutation testing for damaged-database recovery
# (testing/fix-damaged-database-recovery.md).
#
# Mutates only the lines this branch changed in the recovery code: the core
# module and its boot wiring, the daemon's flag, exit code and recovery start,
# and the desktop launcher, prompt and host selection. Each crate's mutants
# run against the tests that own them. A surviving mutant is a line no test
# notices changing: kill it with a test, or say in the PR why it is
# equivalent.
#
#   scripts/mutants-database-recovery.sh [base-ref]          # default origin/main
#   MUTANTS_PACKAGES="bridged" scripts/mutants-database-recovery.sh   # some crates only
#   MUTANTS_JOBS=2 scripts/mutants-database-recovery.sh       # parallel copies (default 2)
#   MUTANTS_LIST=1 scripts/mutants-database-recovery.sh       # list the mutants, run nothing
#   MUTANTS_OUT=<dir> scripts/mutants-database-recovery.sh    # where mutants.out goes (default: $TMPDIR)
#   MUTANTS_SHARD=0/2 scripts/mutants-database-recovery.sh    # one shard of each crate's mutants
#   MUTANTS_IN_PLACE=1 scripts/mutants-database-recovery.sh   # mutate this checkout, one job, its own target
#
# MUTANTS_IN_PLACE saves a full build per job on a crowded disk: run it in a
# scratch worktree (`git worktree add --detach`), one shard per worktree, and
# leave the worktree alone until it finishes. Run `sh scripts/prepare-daemon.sh
# debug` there first, so the desktop tests never spawn a placeholder daemon.
#
# Each job builds in its own copy of src-tauri, so keep MUTANTS_JOBS low on a
# full disk. cargo-mutants copies src-tauri into $TMPDIR, but the crates
# include_str! files above src-tauri (testing/, runtimes/, src/, ...). The
# copies are made inside a shim directory that links every other top-level
# entry of the repo, so those paths resolve in each copy exactly as they do in
# the checkout.
#
# Not mutated: the code that needs a running desktop app, which the contract
# lists as hand tests: the dialog and the restart in recovery_prompt.rs
# (`show`, `ask`, `spawn_recovery`, `recover_and_start`) and the Tauri setup
# in lib.rs (`select_host`, `start_host`, `start_daemon_host`,
# `setup_embedded`, `start_embedded`, `show_startup_failure`, `run`). The
# decisions they make are in small functions that are mutated.
#
# Reported missed but not a gap: on macOS the `#[cfg(not(target_os = "macos"))]`
# `swap_names` stub is not compiled, so no test can see its mutant there; on
# Linux every restore test runs through it.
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
# Each mutant rebuilds its crate's test binary; without debug info it links
# in a fraction of the time.
export CARGO_PROFILE_DEV_DEBUG=0 CARGO_PROFILE_TEST_DEBUG=0
list=()
if [ -n "${MUTANTS_LIST:-}" ]; then list=(--list); fi
options=(--jobs "${MUTANTS_JOBS:-2}")
if [ -n "${MUTANTS_IN_PLACE:-}" ]; then options=(--in-place); fi
if [ -n "${MUTANTS_SHARD:-}" ]; then options+=(--shard "$MUTANTS_SHARD"); fi
out="${MUTANTS_OUT:-${TMPDIR:-/tmp}/mutants-database-recovery}"

run() {
  local package="$1" diff="$diffs/$1.diff"
  shift
  git -C "$root" diff "$base" --relative=src-tauri -- "${files[@]}" >"$diff"
  mkdir -p "$out/$package"
  # Copies need the shim; an in-place run keeps the usual temporary directory.
  local tmp="$shim"
  if [ -n "${MUTANTS_IN_PLACE:-}" ]; then tmp="${TMPDIR:-/tmp}"; fi
  TMPDIR="$tmp" cargo mutants --package "$package" "${options[@]}" --timeout 600 \
    --output "$out/$package" ${list[@]+"${list[@]}"} --in-diff "$diff" "$@"
}

status=0
for package in ${MUTANTS_PACKAGES:-bridge-core bridged bridge-deck}; do
  case "$package" in
    bridge-core)
      files=(src-tauri/bridge-core/src/database_recovery.rs src-tauri/bridge-core/src/runtime.rs
        src-tauri/bridge-core/src/lib.rs)
      run bridge-core -- --lib -- database_recovery:: || status=$?
      ;;
    bridged)
      files=(src-tauri/bridged/src/lib.rs src-tauri/bridged/src/main.rs)
      run bridged -- --lib --bins --test daemon || status=$?
      ;;
    bridge-deck)
      files=(src-tauri/src/daemon_host.rs src-tauri/src/recovery_prompt.rs src-tauri/src/lib.rs)
      run bridge-deck \
        --exclude-re 'recovery_prompt\.rs.*\b(show|ask|spawn_recovery|recover_and_start)\b' \
        --exclude-re 'src/lib\.rs.*\b(select_host|start_host|start_daemon_host|setup_embedded|start_embedded|show_startup_failure|run)\b' \
        -- --lib -- daemon_host:: recovery_prompt:: tests::host_ || status=$?
      ;;
    *)
      echo "unknown package $package" >&2
      exit 2
      ;;
  esac
done
exit "$status"
