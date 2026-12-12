#!/usr/bin/env bash
# Mutation testing for the Claude chat prewarm
# (testing/perf-prewarm-claude-launch.md, "Mutation-test scope").
#
# Mutates only the lines this branch changed in the warm slot
# (chat_prewarm.rs: reservations, the slot machine, TTL, pin and cleanup
# decisions, the kill switch), the fingerprint diff (adapters.rs) and its
# construction (claude_adapter.rs), the adoption gate in live_turn.rs, the reserved-id claim in chat_defaults.rs and
# the reservation fallback in notes/tool.rs, and runs the tests that own them.
# A surviving mutant is a line no test notices changing: kill it with a test,
# or say in the PR why it is equivalent.
#
#   scripts/mutants-prewarm.sh [base-ref]        # default: where the branch left origin/main
#   MUTANTS_JOBS=2 scripts/mutants-prewarm.sh    # parallel copies (default 2)
#   MUTANTS_LIST=1 scripts/mutants-prewarm.sh    # list the mutants, run nothing
#   MUTANTS_OUT=<dir> scripts/mutants-prewarm.sh # where mutants.out goes (default: outside the repo, in $TMPDIR)
#   MUTANTS_RE=<regex> scripts/mutants-prewarm.sh # replace the scope regex, to rerun named survivors
#   MUTANTS_JOBS=1 MUTANTS_TARGET_DIR="$PWD/src-tauri/target" scripts/mutants-prewarm.sh  # short on disk: share a target
#
# cargo-mutants copies src-tauri into $TMPDIR, but bridge-core include_str!s
# files above src-tauri (testing/, runtimes/, sidecar/, ...). The copies are
# made inside a shim directory that links every other top-level entry of the
# repo, so those paths resolve in each copy exactly as they do in the checkout.
#
# Excluded, as the contract says: the pump thread's I/O loop, the worker
# thread's wiring, process spawn and kill. Also excluded: the test-only
# wait_idle, and the counters and report fields that only feed telemetry.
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
# Each mutant rebuilds bridge-core's test binary; without debug info it links
# in a fraction of the time. On a short disk, MUTANTS_TARGET_DIR=<checkout's
# target> builds every copy there instead and reuses its dependencies (with
# debug info, so their fingerprints match); keep one job then.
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
# In live_turn.rs only the adoption gate and the warm launch are in scope; the
# rest of the branch's live_turn diff is the LaunchRow refactor, which the
# characterization tests pin.
TMPDIR="$shim" exec cargo mutants --package bridge-core --jobs "${MUTANTS_JOBS:-2}" --output "$out" ${list[@]+"${list[@]}"} \
  --in-diff "$diff" \
  --re "${MUTANTS_RE:-$scope}" \
  --exclude-re 'chat_prewarm\.rs.*( in worker$|replace worker with|Pump::(start|forward)|Shared::lock|frame_kind|ledger_root|set_thread_owner|thread_owner|dropped_kinds|warm_pid|wait_idle|counters|warm_id|count_fingerprint|PrewarmReport::to_json|Candidate::report)' \
  --timeout 300 \
  -- --lib -- chat_prewarm:: live_turn::tests::prewarm chat_defaults::tests notes::tool::tests \
  claude_adapter::tests::fingerprint claude_adapter::tests::warm adapters::tests::launch_fingerprint
