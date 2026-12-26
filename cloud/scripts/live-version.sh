#!/usr/bin/env bash
# Prints the version of a Worker that is live now, or nothing when the Worker
# does not exist yet. Any other failure exits non-zero.
#
#   bash scripts/live-version.sh viewer/wrangler.jsonc staging
set -euo pipefail
out=$(mktemp)
err=$(mktemp)
trap 'rm -f "$out" "$err"' EXIT
if npx wrangler deployments status --config "$1" --env "$2" --json > "$out" 2> "$err"; then
  jq -er '.versions | max_by(.percentage) | .version_id' "$out"
elif ! grep -q 'code: 10007' "$out" "$err"; then
  cat "$out" "$err" >&2
  exit 1
fi
