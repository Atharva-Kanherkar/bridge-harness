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
options=(--jobs "${MUTANTS_JOBS:-2}")
if [ -n "${MUTANTS_IN_PLACE:-}" ]; then options=(--in-place); fi
if [ -n "${MUTANTS_SHARD:-}" ]; then options+=(--shard "$MUTANTS_SHARD"); fi
out="${MUTANTS_OUT:-${TMPDIR:-/tmp}/mutants-database-recovery}"

run() {
  local package="$1" diff="$diffs/$1.diff"
  shift
  git -C "$root" diff "$base" --relative=src-tauri -- "${files[@]}" >"$diff"
  mkdir -p "$out/$package"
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
