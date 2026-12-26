# Runs on the other machine, fed to `sh -s` over SSH. It installs the Bridge
# server for this user, starts it, and answers in lines that begin "@bridge".
# Running it again is safe: a server that is up is reused, never stopped,
# unless $1 is "restart", which also installs its files anew. A newer server
# than $2 is kept: it works with an older app, and an older one could not read
# its data.
set -eu
umask 077
action=$1
version=$2
base_url=$3

say() { printf '@bridge %s\n' "$*"; }
fail() { say "error $*"; exit 0; }

[ "$(uname -s)" = Linux ] || fail "Bridge can set up Linux machines only for now. This one runs $(uname -s)."
case "$(uname -m)" in
  x86_64 | amd64) arch=x64 ;;
  aarch64 | arm64) arch=arm64 ;;
  *) fail "Bridge has no server build for $(uname -m) machines." ;;
esac
case "$version" in
  '' | .* | *[!A-Za-z0-9._-]*) fail "The server version is not valid." ;;
esac
for tool in git tar gzip sha256sum setsid flock; do
  command -v "$tool" >/dev/null 2>&1 || fail "This machine needs $tool. Install it, then connect again."
done

mkdir -p "$HOME/.bridge-server"
root=$(cd "$HOME/.bridge-server" && pwd -P)
mkdir -p "$root/versions" "$root/incoming" "$root/data"
socket="$root/data/bridged.sock"
token="$root/data/daemon.token"
log="$root/server.log"

exec 9>"$root/lock"
flock -w 600 9 || fail "Another Bridge setup on this machine is still running. Try again in a few minutes."

# Prints the version of the running server. The pid file alone proves nothing
# after a reboot, so the process must also be running our binary.
running_version() {
  [ -s "$root/pid" ] || return 1
  pid=$(cat "$root/pid")
  case "$pid" in '' | *[!0-9]*) return 1 ;; esac
  exe=$(readlink "/proc/$pid/exe" 2>/dev/null) || return 1
  case "$exe" in "$root"/versions/*/bin/bridged*) ;; *) return 1 ;; esac
  exe=${exe#"$root"/versions/}
  printf '%s' "${exe%%/*}"
}

# Whether release $1 is newer than release $2. Local builds have no order.
later() {
  for release in "$1" "$2"; do
    case "$release" in *[!0-9.]* | .* | *. | *.*.*) return 1 ;; *.*) ;; *) return 1 ;; esac
  done
  [ "${1%%.*}" -gt "${2%%.*}" ] || { [ "${1%%.*}" -eq "${2%%.*}" ] && [ "${1#*.}" -gt "${2#*.}" ]; }
}

wait_ready() {
  tries=0
  while [ "$tries" -lt 300 ]; do
    if [ -S "$socket" ] && [ -s "$token" ]; then return 0; fi
    kill -0 "$(cat "$root/pid")" 2>/dev/null || return 1
    tries=$((tries + 1))
    sleep 0.1
  done
  return 1
}

ready() {
  wait_ready || fail "The Bridge server did not start. Its last words: $(tail -n 5 "$log" 2>/dev/null | tr '\n' ' ')"
  say "socket $socket"
  say "token $(cat "$token")"
  say "ready $1 $2"
  exit 0
}

if current=$(running_version) && [ "$action" != restart ]; then
  ready "$current" reused
fi

for installed in "$root"/versions/*; do
  if later "${installed##*/}" "$version"; then version=${installed##*/}; fi
done
target="$root/versions/$version"
partial="$root/versions/.partial"
rm -rf "$partial"
if [ "$action" = restart ] || [ ! -x "$target/bin/bridged" ]; then
  archive="$root/incoming/$version.tar.gz"
  if [ ! -s "$archive" ]; then
    if [ "$base_url" = upload ]; then
      say "upload $arch"
      exit 0
    fi
    name="bridge-server-$version-linux-$arch.tar.gz"
    say "progress Downloading the Bridge server"
    if command -v curl >/dev/null 2>&1; then
      fetch() { curl -fsSL --retry 2 --connect-timeout 15 --max-time 600 -o "$2" "$1"; }
    elif command -v wget >/dev/null 2>&1; then
      fetch() { wget -q --tries=2 --timeout=60 -O "$2" "$1"; }
    else
      fail "This machine needs curl or wget. Install one, then connect again."
    fi
    if ! fetch "$base_url/$name.sha256" "$archive.sha256" || ! fetch "$base_url/$name" "$archive.part"; then
      rm -f "$archive.part" "$archive.sha256"
      fail "This machine could not download the Bridge server from $base_url."
    fi
    wanted=$(cut -d ' ' -f 1 "$archive.sha256")
    found=$(sha256sum "$archive.part" | cut -d ' ' -f 1)
    rm -f "$archive.sha256"
    if [ -z "$wanted" ] || [ "$wanted" != "$found" ]; then
      rm -f "$archive.part"
      fail "The downloaded Bridge server is damaged. Connect again to retry."
    fi
    mv "$archive.part" "$archive"
  fi
  say "progress Installing the Bridge server"
  mkdir "$partial"
  if ! tar -xzf "$archive" -C "$partial" --no-same-owner; then
    rm -rf "$partial" "$archive"
    fail "The Bridge server could not be unpacked. Check the free disk space, then connect again."
  fi
  rm -f "$archive"
  [ -x "$partial/bin/bridged" ] || fail "The Bridge server download is incomplete."
  if command -v ldd >/dev/null 2>&1 && missing=$(ldd "$partial/bin/bridged" 2>&1 | grep 'not found' | head -n 1) && [ -n "$missing" ]; then
    rm -rf "$partial"
    fail "This Linux is too old for the Bridge server ($missing)."
  fi
fi

if running_version >/dev/null; then
  say "progress Stopping the old Bridge server"
  pid=$(cat "$root/pid")
  kill "$pid" 2>/dev/null || true
  tries=0
  while kill -0 "$pid" 2>/dev/null; do
    [ "$tries" -lt 200 ] || fail "The old Bridge server is still busy stopping. Try again in a minute."
    tries=$((tries + 1))
    sleep 0.1
  done
fi

if [ -d "$partial" ]; then
  rm -rf "$target"
  mv "$partial" "$target"
fi

say "progress Starting the Bridge server"
rm -f "$socket"
if [ -f "$log" ] && [ "$(wc -c <"$log")" -gt 4194304 ]; then : >"$log"; fi
cd "$HOME"
# setsid keeps it running after this connection ends; 9>&- gives up the lock.
PATH="$target/node/bin:$PATH" setsid "$target/bin/bridged" --data-dir "$root/data" --health-addr none \
  --topology remote-runner >>"$log" 2>&1 </dev/null 9>&- &
printf '%s' "$!" >"$root/pid"
for old in "$root"/versions/*; do
  [ "$old" = "$target" ] || rm -rf "$old"
done
ready "$version" started
