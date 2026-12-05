#!/bin/sh
# Deterministic native checks for Bridge Everywhere: text rules, the key
# router, overlay geometry and the policy mirror. No Accessibility, event tap,
# network or onscreen window.
set -eu
if [ "$(uname -s)" != Darwin ]; then
  echo 'Native Everywhere checks require macOS; skipped.'
  exit 0
fi
repo_dir=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
test_dir=$(mktemp -d "${TMPDIR:-/tmp}/bridge-everywhere-tests.XXXXXX")
trap 'rm -rf "$test_dir"' EXIT HUP INT TERM
case "$(uname -m)" in arm64) target_arch=arm64 ;; *) target_arch=x86_64 ;; esac
xcrun swiftc -module-cache-path "$test_dir/module-cache" -swift-version 5 -target "${target_arch}-apple-macosx12.0" \
  "$repo_dir"/src-tauri/bridge-everywhere/swift/*.swift \
  "$repo_dir"/src-tauri/bridge-everywhere/tests/*.swift \
  -o "$test_dir/everywhere-tests"
"$test_dir/everywhere-tests" "$repo_dir/src-tauri/bridge-protocol/tests/fixtures" \
  "$repo_dir"/src-tauri/bridge-everywhere/swift/*.swift \
  "$repo_dir"/src-tauri/bridge-everywhere/src/*.rs
