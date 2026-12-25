#!/bin/sh
# Release the Linux server, once per protocol version.
# Usage: server-release.sh plan | publish <directory with the built archives>
set -eu

tag=server
# GitHub allows 1000 files in a release, and a version has four.
keep=100

names() { gh release view "$tag" --repo "$GITHUB_REPOSITORY" --json assets --jq '.assets[].name' 2>/dev/null || true; }

case "$1" in
  plan)
    version=$(sed -n 's/^export const PROTOCOL_VERSION = { major: \([0-9]*\), minor: \([0-9]*\) } as const;$/\1.\2/p' src/protocol/generated/protocol.ts)
    [ -n "$version" ] || { echo "The protocol version could not be read." >&2; exit 1; }
    publish=false
    # A release is only ever made from main. Asked for by hand, it is made again.
    if [ "$GITHUB_REF" = refs/heads/main ]; then
      publish=true
      released=$(names | grep -c "^bridge-server-$version-linux-" || true)
      if [ "$released" -eq 4 ] && [ "$GITHUB_EVENT_NAME" != workflow_dispatch ]; then publish=false; fi
    fi
    build=$publish
    if [ "$GITHUB_REF" != refs/heads/main ]; then build=true; fi
    printf 'version=%s\npublish=%s\nbuild=%s\n' "$version" "$publish" "$build" | tee -a "$GITHUB_OUTPUT"
    ;;
  publish)
    case "$SERVER_VERSION" in
      '' | *[!0-9.]*) echo "Refusing the server version: $SERVER_VERSION" >&2; exit 1 ;;
    esac
    cd "$2"
    for arch in x64 arm64; do
      built="bridge-server-linux-$arch.tar.gz"
      name="bridge-server-$SERVER_VERSION-linux-$arch.tar.gz"
      sha256sum -c "$built.sha256"
      mv "$built" "$name"
      rm "$built.sha256"
      sha256sum "$name" >"$name.sha256"
    done
    if ! gh release view "$tag" --repo "$GITHUB_REPOSITORY" --json tagName >/dev/null 2>&1; then
      gh release create "$tag" --repo "$GITHUB_REPOSITORY" --target "$GITHUB_SHA" --prerelease --latest=false \
        --title "Bridge server for Linux" --notes "Bridge installs these on the Linux machines you connect to. You do not need to download them."
    fi
    gh release upload "$tag" "bridge-server-$SERVER_VERSION-linux-"* --clobber --repo "$GITHUB_REPOSITORY"
    names | sed -n 's/^bridge-server-\([0-9.]*\)-linux-.*/\1/p' | sort -t . -k 1,1nr -k 2,2nr -u | tail -n "+$((keep + 1))" | while read -r old; do
      names | grep "^bridge-server-$old-linux-" | while read -r name; do
        gh release delete-asset "$tag" "$name" --yes --repo "$GITHUB_REPOSITORY"
      done
    done
    ;;
  *) echo "Unknown action: $1" >&2; exit 1 ;;
esac
