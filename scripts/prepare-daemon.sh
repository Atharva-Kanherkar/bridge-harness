#!/bin/sh
set -eu

project_root=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
profile=${1:-release}
target=$(rustc -vV | sed -n 's/^host: //p')
output_dir="$project_root/src-tauri/binaries"
sidecar="$output_dir/bridged-$target"
cli="$output_dir/bridge-cli-$target"
target_dir=${CARGO_TARGET_DIR:-"$project_root/src-tauri/target"}

mkdir -p "$output_dir"
for staged in "$sidecar" "$cli"; do
  if [ ! -e "$staged" ]; then
    : > "$staged"
    chmod 700 "$staged"
  fi
done

if [ "$profile" = "release" ]; then
  cargo build --manifest-path "$project_root/src-tauri/Cargo.toml" --release -p bridged -p bridge-client --bin bridged --bin bridge
  built_dir="$target_dir/release"
else
  cargo build --manifest-path "$project_root/src-tauri/Cargo.toml" -p bridged -p bridge-client --bin bridged --bin bridge
  built_dir="$target_dir/debug"
fi

cp "$built_dir/bridged" "$sidecar"
chmod 700 "$sidecar"
cp "$built_dir/bridge" "$cli"
chmod 755 "$cli"
echo "Prepared bridged daemon at $sidecar and the bridge CLI at $cli"
