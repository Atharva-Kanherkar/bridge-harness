#!/bin/sh
# Build the server Bridge installs on a Linux machine it connects to:
# bin/bridged, the agent helpers it runs, and the Node and npm that run and
# install agents.
# Usage: build-server-archive.sh <output-directory>   (run on Linux)
set -eu

node_version=22.21.1
project_root=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
mkdir -p "$1"
output=$(CDPATH= cd -- "$1" && pwd)
[ "$(uname -s)" = Linux ] || { echo "The server archive must be built on Linux." >&2; exit 1; }
case "$(uname -m)" in
  x86_64) arch=x64 ;;
  aarch64) arch=arm64 ;;
  *) echo "No server archive for $(uname -m)." >&2; exit 1 ;;
esac

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
stage="$work/stage"
resources="$project_root/src-tauri/resources/sidecar"
target_dir=${CARGO_TARGET_DIR:-"$project_root/src-tauri/target"}

cargo build --manifest-path "$project_root/src-tauri/Cargo.toml" --release --locked -p bridged --bin bridged &
build=$!
sh "$project_root/scripts/prepare-claude-sidecar.sh"
sh "$project_root/scripts/prepare-terminal-state.sh"
node_name="node-v$node_version-linux-$arch"
curl -fsSL --retry 3 -o "$work/$node_name.tar.xz" "https://nodejs.org/dist/v$node_version/$node_name.tar.xz"
curl -fsSL --retry 3 -o "$work/SHASUMS256.txt" "https://nodejs.org/dist/v$node_version/SHASUMS256.txt"
(cd "$work" && grep " $node_name.tar.xz\$" SHASUMS256.txt | sha256sum -c -)
wait "$build"

mkdir -p "$stage/bin" "$stage/lib/Bridge/sidecar" "$stage/node/bin" "$stage/node/lib/node_modules"
cp "$target_dir/release/bridged" "$stage/bin/bridged"
strip "$stage/bin/bridged"
cp -R "$resources/claude-agent" "$resources/terminal-state" "$stage/lib/Bridge/sidecar/"
tar -xJf "$work/$node_name.tar.xz" -C "$work"
cp -P "$work/$node_name/bin/node" "$work/$node_name/bin/npm" "$work/$node_name/bin/npx" "$stage/node/bin/"
cp -R "$work/$node_name/lib/node_modules/npm" "$stage/node/lib/node_modules/"
cp "$work/$node_name/LICENSE" "$stage/node/LICENSE"
cp "$project_root/LICENSE" "$project_root/THIRD_PARTY_NOTICES.md" "$stage/"

name="bridge-server-linux-$arch.tar.gz"
tar -czf "$output/$name" -C "$stage" .
(cd "$output" && sha256sum "$name" >"$name.sha256" && ls -l "$name" && cat "$name.sha256")
