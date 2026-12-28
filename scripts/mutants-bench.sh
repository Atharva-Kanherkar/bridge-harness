#!/usr/bin/env bash
# Mutation testing for Bridge Bench (testing/feat-bridge-bench-results.md).
#
# Mutates the lines of src-tauri/bridge-core/src/bench/ this branch changed
# and runs the bench tests. A surviving mutant is a line no test notices
# changing: kill it with a test, or record in the results file why it is
# equivalent.
#
#   scripts/mutants-bench.sh [base-ref]        # default: where the branch left origin/main
#   scripts/mutants-bench.sh 455e905363ab^     # the whole module: the commit before Bench landed
#   MUTANTS_JOBS=2 scripts/mutants-bench.sh    # parallel copies (default 2)
#   MUTANTS_LIST=1 scripts/mutants-bench.sh    # list the mutants, run nothing
#   MUTANTS_OUT=<dir> scripts/mutants-bench.sh # where mutants.out goes (default: outside the repo, in $TMPDIR)
#   MUTANTS_RE=<regex> scripts/mutants-bench.sh # only the mutants that match, to rerun named survivors
#   MUTANTS_JOBS=1 MUTANTS_TARGET_DIR="$PWD/src-tauri/target" scripts/mutants-bench.sh  # short on disk: share a target, with one job
#
# cargo-mutants copies src-tauri into $TMPDIR, but bridge-core include_str!s
# files above src-tauri (testing/, runtimes/, sidecar/, ...). The copies are
# made inside a shim directory that links every other top-level entry of the
# repo, so those paths resolve in each copy exactly as they do in the checkout.
#
# The source is a copy too: there, the unit tests of the other modules are
# switched off. The filter never runs them, and compiling them for each mutant
# takes longer than everything else. completion/ keeps its tests, because its
# code calls into them.
#
# Excluded:
#   *_tests.rs, fixtures.rs   test code; nothing tests the tests.
#   RegistryHarnesses         starts the real agent CLIs, which need a sign-in.
#   Copy::install             runs the repository's package manager, which needs the network.
set -euo pipefail

root="$(git rev-parse --show-toplevel)"
base="${1:-$(git -C "$root" merge-base origin/main HEAD)}"
diff="$(mktemp)"
shim="$(mktemp -d)"
# A mutant of remove_tree leaves read-only folders behind, which rm cannot empty.
trap 'rm -f "$diff"; find "$shim" -type d -exec chmod u+w {} +; rm -rf "$shim"' EXIT

git -C "$root" diff "$base" --relative=src-tauri -- \
  'src-tauri/bridge-core/src/bench/*.rs' \
  ':(exclude)src-tauri/bridge-core/src/bench/*_tests.rs' \
  ':(exclude)src-tauri/bridge-core/src/bench/fixtures.rs' >"$diff"

for entry in "$root"/* "$root"/.[!.]*; do
  name="$(basename "$entry")"
  case "$name" in src-tauri | .git | node_modules) continue ;; esac
  ln -s "$entry" "$shim/$name"
done

rsync -a --exclude target --exclude corpus "$root/src-tauri" "$shim/"
cd "$shim/src-tauri"
find bridge-core/src -name '*.rs' -not -path '*/src/bench/*' -not -path '*/src/completion*' -print0 |
  xargs -0 perl -0pi -e 's/#\[cfg\(test\)\](?=\n(?:#\[[^\n]*\]\n)*mod tests\b)/#[cfg(any())]/g'

# Without the sandbox most replay and grading tests return early, and every
# mutant they own would look like a survivor.
export BRIDGE_REQUIRE_SANDBOX=1
# The workspace turns incremental builds off to save disk; here they halve the
# time of each rebuild.
export CARGO_INCREMENTAL=1
if [ -n "${MUTANTS_TARGET_DIR:-}" ]; then export CARGO_TARGET_DIR="$MUTANTS_TARGET_DIR"; fi
list=()
if [ -n "${MUTANTS_LIST:-}" ]; then list=(--list); fi
out="${MUTANTS_OUT:-${TMPDIR:-/tmp}/mutants-bench}"
mkdir -p "$out"
TMPDIR="$shim" cargo mutants --package bridge-core --jobs "${MUTANTS_JOBS:-2}" --output "$out" ${list[@]+"${list[@]}"} \
  --in-diff "$diff" \
  --re "${MUTANTS_RE:-.}" \
  --exclude-re 'RegistryHarnesses|Copy::install' \
  --timeout 300 \
  -- --lib -- bench::
