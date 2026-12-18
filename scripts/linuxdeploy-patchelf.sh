#!/bin/sh
set -eu

modifies=false
for arg in "$@"; do
  case "$arg" in
    --set-rpath|--add-rpath|--remove-rpath|--shrink-rpath|--force-rpath|--set-interpreter|--set-soname|--add-needed|--remove-needed|--replace-needed|--no-default-lib|--clear-symbol-version)
      modifies=true ;;
  esac
done

if [ "$modifies" = true ]; then
  for arg in "$@"; do
    case "$arg" in
      */claude-agent-sdk-*/claude) exit 0 ;;
    esac
  done
fi

exec "${BRIDGE_REAL_PATCHELF:-patchelf}" "$@"
