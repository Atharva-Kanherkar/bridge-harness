#!/usr/bin/env bash
# Mutation testing for the theme checks and storage (testing/feat-themes-foundation.md).
#
#   scripts/mutants-themes.sh rust    # themes.rs and themes/check.rs
#   scripts/mutants-themes.sh ts      # src/themes
#   MUTANTS_JOBS=2 scripts/mutants-themes.sh rust
#
# A surviving mutant is a line no test notices changing: kill it with a test,
# or say in the PR why it is equivalent. The gate is 85% caught.
#
# Rebuilding bridge-core for each mutant takes minutes. The theme modules use
# only its store, preferences and error type, so the Rust run copies them into a
# small crate of their own and rebuilds that. The tests read testing/ two
# directories above the crate, which is where the links below put it.
set -euo pipefail

root="$(git rev-parse --show-toplevel)"
cd "$root"

case "${1:-}" in
  # Fewer random palettes and edits per mutant than the test suite draws.
  ts) THEME_PALETTES=60 THEME_PAIRS=60 THEME_SEQUENCES=20 NODE_OPTIONS=--no-experimental-webstorage exec bunx stryker run scripts/stryker-themes.json ;;
  rust) ;;
  *) echo "usage: scripts/mutants-themes.sh rust|ts" >&2; exit 2 ;;
esac

shim="$(cd "$(mktemp -d)" && pwd -P)"
trap 'rm -rf "$shim"' EXIT
mkdir -p "$shim/tmp" "$shim/crates/themes/src"
ln -s "$root/testing" "$shim/testing"
crate="$shim/crates/themes"
cp -R src-tauri/bridge-core/src/themes.rs src-tauri/bridge-core/src/themes "$crate/src/"
cp src-tauri/Cargo.lock "$crate/"
cat >"$crate/src/lib.rs" <<'RUST'
pub use bridge_core::{app_preferences, store, BridgeError};
pub mod themes;
RUST
cat >"$crate/Cargo.toml" <<TOML
[package]
name = "themes"
version = "0.0.0"
edition = "2021"
[workspace]
[dependencies]
bridge-core = { path = "$root/src-tauri/bridge-core" }
bridge-protocol = { path = "$root/src-tauri/bridge-protocol" }
chrono = "0.4"
$(grep -E '^(reqwest|plist|zip|tiny_http) = ' src-tauri/bridge-core/Cargo.toml)
rusqlite = { version = "$(sed -n 's/^rusqlite = .*version = "\([^"]*\)".*/\1/p' src-tauri/Cargo.toml | head -1)", features = ["bundled"] }
serde = { version = "1", features = ["derive"] }
serde_json = "1"
sha2 = "0.10"
tempfile = "3"
uuid = { version = "1", features = ["v7"] }
[profile.dev.package."*"]
opt-level = 1
TOML

unset CARGO_TARGET_DIR
cd "$crate"
TMPDIR="$shim/tmp" cargo mutants --jobs "${MUTANTS_JOBS:-2}" --timeout 120 --output "$root/src-tauri/target"
