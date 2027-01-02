#!/bin/sh
# Written by Bridge, which rewrites it when the app moves. It opens a chat of
# another agent in Bridge.
#   bridge <agent>        a hook: the prompt arrives as JSON on stdin
#   bridge <agent> <id>   open that chat
app=@APP@
gone="Bridge isn't on this computer any more."

if [ $# -ge 2 ]; then
  [ -x "$app" ] && exec "$app" --continue-hook "$1" "$2"
  echo "$gone"
  exit 0
fi

input=$(cat)
# Codex runs this for every prompt, so the others leave before the app starts.
case "$1:$input" in
  codex:*'$bridge'*) ;;
  codex:*) exit 0 ;;
esac
if [ -x "$app" ]; then
  printf '%s' "$input" | "$app" --continue-hook "$1"
  exit 0
fi
case "$1:$input" in
  claude:* | codex:*'"prompt":"$bridge"'*) printf '{"decision":"block","reason":"%s"}\n' "$gone" ;;
esac
exit 0
