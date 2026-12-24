#!/bin/sh
# Drive the setup script Bridge sends over SSH against a freshly built
# archive, on this machine and in a throwaway home folder.
# Usage: test-server-setup.sh <directory with bridge-server-linux-*.tar.gz>
set -eu

project_root=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
archives=$(CDPATH= cd -- "$1" && pwd)
HOME=$(mktemp -d)
export HOME
server="$HOME/.bridge-server"
pid() { cat "$server/pid"; }
finish() {
  status=$?
  if [ -s "$server/pid" ]; then kill "$(pid)" 2>/dev/null || true; fi
  [ "$status" -eq 0 ] || cat "$server/server.log" 2>/dev/null || true
  rm -rf "$HOME" 2>/dev/null || true
  exit "$status"
}
trap finish EXIT
run() { sh -s -- "$@" <"$project_root/src-tauri/src/machines/setup.sh"; }
expect() {
  case "$2" in *"$1"*) echo "ok: $3" ;; *) echo "FAILED: $3"; echo "wanted: $1"; echo "got: $2" | sed 's/token .*/token (hidden)/'; exit 1 ;; esac
}

expect "@bridge upload " "$(run setup v1 upload)" "asks for the archive when it has none"
expect "@bridge error This machine could not download" "$(run setup v1 http://127.0.0.1:9)" "says when a download fails"
expect "@bridge error The server version is not valid" "$(run setup ../v1 upload)" "refuses a version that is a path"
printf 'not an archive' >"$server/incoming/v1.tar.gz"
expect "could not be unpacked" "$(run setup v1 upload)" "says when the archive is broken"

# Releases name the version in the file.
mkdir "$HOME/release"
for file in "$archives"/bridge-server-linux-*; do
  name=$(basename "$file")
  ln -s "$file" "$HOME/release/bridge-server-v1-${name#bridge-server-}"
done
(cd "$HOME/release" && exec python3 -m http.server 8931 --bind 127.0.0.1) >/dev/null 2>&1 &
web=$!
sleep 1
expect "@bridge ready v1 started" "$(run setup v1 http://127.0.0.1:8931)" "downloads, checks, installs and starts"
kill "$web"
first=$(pid)
expect "@bridge ready v1 reused" "$(run setup v2 upload)" "a running server is reused, not replaced"
[ "$(pid)" = "$first" ] || { echo "FAILED: the running server changed"; exit 1; }

cp "$archives"/bridge-server-linux-*.tar.gz "$server/incoming/v2.tar.gz"
expect "@bridge ready v2 started" "$(run restart v2 upload)" "an update replaces it when asked"
[ "$(pid)" != "$first" ] || { echo "FAILED: the update kept the old server"; exit 1; }
[ ! -e "$server/versions/v1" ] || { echo "FAILED: the old version was left behind"; exit 1; }

# A bare machine has no Node of its own, and installing an agent needs npm.
expect "10." "$(PATH="$server/versions/v2/node/bin:/usr/bin:/bin" npm --version)" "npm comes with the server"

kill -9 "$(pid)"
sleep 1
expect "@bridge ready v2 started" "$(run setup v2 upload)" "a crashed server starts again"
[ "$(stat -c %a "$server/data/daemon.token")" = 600 ] || { echo "FAILED: the token is readable by others"; exit 1; }
echo "ok: the token is private"

offer() { cp "$archives"/bridge-server-linux-*.tar.gz "$server/incoming/$1.tar.gz"; }
offer 1.10
expect "@bridge ready 1.10 started" "$(run restart 1.10 upload)" "a release replaces a local build"
rm "$server/versions/1.10/node/bin/npm"
offer 1.10
expect "@bridge ready 1.10 started" "$(run restart 1.10 upload)" "the same version can be installed again"
[ -e "$server/versions/1.10/node/bin/npm" ] || { echo "FAILED: the damaged files were kept"; exit 1; }
offer 1.10
expect "@bridge ready 1.10 started" "$(run restart 1.9 upload)" "an older app never puts an older server in place"
kill "$(pid)"
while kill -0 "$(pid)" 2>/dev/null; do sleep 0.1; done
expect "@bridge ready 1.10 started" "$(run setup 1.9 upload)" "a stopped newer server starts again for an older app"

mkdir "$HOME/tools"
find /usr/bin /bin -maxdepth 1 ! -type d ! -name ldd -exec ln -sf {} "$HOME/tools/" ';'
offer 1.11
expect "@bridge ready 1.11 started" "$(PATH="$HOME/tools"; run restart 1.11 upload)" "a machine without ldd is not called too old"
