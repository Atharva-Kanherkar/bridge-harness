#!/usr/bin/env bash
# Mutation testing for agents that install and update themselves
# (testing/feat-agents-auto-update.md).
#
# Mutates only the lines this branch changed in the keeper (agent_updates.rs),
# the agents API it installs through (managed_agents.rs), the uncached version
# probe (binary.rs) and Codex's handshake probe (codex_adapter.rs), against the
# tests that own them. A surviving
# mutant is a line no test notices changing: kill it with a test, or say in
# the PR why it is equivalent.
#
#   scripts/mutants-agent-updates.sh [base-ref]         # default origin/main
#   MUTANTS_LIST=1 scripts/mutants-agent-updates.sh      # list the mutants, run nothing
#   MUTANTS_OUT=<dir> scripts/mutants-agent-updates.sh   # where mutants.out goes (default: $TMPDIR)
#   MUTANTS_SHARD=0/2 scripts/mutants-agent-updates.sh   # one shard
#   MUTANTS_IN_PLACE=1 scripts/mutants-agent-updates.sh  # mutate this checkout, one job, its own target
#
# Not mutated: the code that only does I/O against the network, npm or a
# running core, which the live tests in tests/managed_agents_live.rs cover
# (`keeper_*`): `fetch_latest`, `generate_lockfile`, the loop (`tick`,
# `start_agent_update_maintenance`) and what it reads from a running core
# (`observe`, `launch_copy_version`, `update_catalog_agents`), and Codex's
# runtime lookup, which reads PATH and /Applications. Every decision they act on is in a small function
# that is mutated.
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
