# Work on another machine

Bridge can show any Linux machine you reach with SSH, instead of this Mac. Agents run there, with the projects, chats and sign-ins of that machine.

## Add one

1. Make sure `ssh user@host` works in a terminal without asking for a password.
2. In Bridge, open **Settings**, then **Machines**, then **Add a machine**.
3. Type the address, or pick a host from your SSH config. Bridge installs its server there and shows that machine.
4. Sign in to Claude Code, Codex or another agent, as on a new Mac.
5. **Add project** takes a folder on that machine, or a GitHub repository to clone there.

The machine needs `git`, `tar`, `gzip`, `sha256sum`, `setsid`, `flock` and `curl` or `wget`, about 1 GB of free disk, and Ubuntu 22.04 or anything newer. Intel and ARM both work.

## What keeps running

- Close Bridge or lose the network, and agents on the machine go on working. Bridge reconnects by itself, and the chats are there.
- While another machine is shown, chats on this Mac keep working too.
- After the machine itself restarts, its server starts again when Bridge next connects.
- **Forget** removes the machine from the list only. Its server and files stay. To remove those, delete `~/.bridge-server` there.

## What an agent can reach

An agent on that machine can use the internet and anything your user there can, like an agent on your Mac. For work you will not watch, use a machine that holds nothing else you care about.

Bridge opens no port on the machine. Its server listens on a private socket file that only your user can open, and Bridge reaches it through SSH.

## How it works

- `src-tauri/src/machines/setup.sh` is sent over SSH. It installs the server in `~/.bridge-server`, or reuses the one that runs.
- The server is `bridged`, the same one the Mac app uses. The app forwards its socket with `ssh -L` and talks to it as if it were local.
- `.github/workflows/server-archive.yml` releases one server per protocol version, under the `server` release. A newer server also works with an older app and is never replaced by an older one. When the app is ahead, connecting offers an update. **Reinstall its server** in the menu of the machine in use installs the same version again. Both ask first, because agents working there stop.

For working on the server itself: put `bridge-server-linux-<arch>.tar.gz`, made by `scripts/build-server-archive.sh` on Linux, in a folder and start Bridge with `BRIDGE_SERVER_ARCHIVES=<folder>`. Bridge then uploads it instead of downloading a release.
