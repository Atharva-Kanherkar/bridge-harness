# The first program of a machine Bridge makes on Fly.io, run as root at every
# start. The system disk is kept between starts, and /home is a disk of its
# own that Fly also backs up, so only a new system disk installs anything.
set -eu
export DEBIAN_FRONTEND=noninteractive
if ! command -v sshd >/dev/null || ! command -v sudo >/dev/null || ! command -v flock >/dev/null; then
  apt-get update -qq
  apt-get install -y -qq --no-install-recommends \
    openssh-server sudo git ca-certificates curl procps util-linux build-essential python3 unzip ripgrep >/dev/null
fi
id bridge >/dev/null 2>&1 || useradd -M -s /bin/bash -d /home/bridge bridge
[ -d /home/bridge ] || cp -a /etc/skel /home/bridge
# The whole machine is for this person's agents, which need to install tools.
printf 'bridge ALL=(ALL) NOPASSWD:ALL\n' >/etc/sudoers.d/bridge
chmod 440 /etc/sudoers.d/bridge
install -d -m 700 /home/.bridge-ssh /home/bridge/.ssh
[ -s /home/.bridge-ssh/host ] || ssh-keygen -q -t ed25519 -N '' -C '' -f /home/.bridge-ssh/host
[ -s /home/bridge/.ssh/authorized_keys ] || cp /etc/bridge-key.pub /home/bridge/.ssh/authorized_keys
chmod 600 /home/bridge/.ssh/authorized_keys
chown bridge:bridge /home/bridge /home/bridge/.ssh /home/bridge/.ssh/authorized_keys
mkdir -p /run/sshd
exec /usr/sbin/sshd -D -e -h /home/.bridge-ssh/host -o PasswordAuthentication=no \
  -o KbdInteractiveAuthentication=no -o PermitRootLogin=no -o AllowUsers=bridge
