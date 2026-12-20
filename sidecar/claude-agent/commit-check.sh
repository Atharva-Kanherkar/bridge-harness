#!/bin/sh
# Codex `PreToolUse` hook for team rules (see commit-check.mjs). Codex runs
# it before every shell command, so it leaves at once, without starting node,
# unless this chat has team rules and the command could commit or open a pull
# request. Always exits 0: it never blocks a command by failing.
[ -s "${BRIDGE_COMMIT_RULES:-}" ] || exit 0
[ -x "${BRIDGE_COMMIT_NODE:-}" ] || exit 0
input=$(cat)
case $input in
  *commit*|*"pr create"*) ;;
  *) exit 0 ;;
esac
printf '%s' "$input" | "$BRIDGE_COMMIT_NODE" "$(dirname "$0")/commit-check.mjs"
exit 0
