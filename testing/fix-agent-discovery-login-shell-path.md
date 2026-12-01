# fix/agent-discovery-login-shell-path: Test Contract

Locked before implementation; revised after review.

## Why

An app started from Finder gets a minimal `PATH`. Binary lookup falls back to a fixed list of directories that has no Node version manager in it, and the person's login-shell `PATH` is never read. An agent installed with `npm -g` under nvm reads as not installed, and the Claude sidecar cannot start because `node` is not found.

## Decisions

| # | Decision | Why |
| --- | --- | --- |
| D1 | The known directories gain every `versions/node/*/bin` under `$NVM_DIR` (or `~/.nvm` when it is unset), newest version first, compared as numbers; a prerelease sorts below its release, prerelease parts that are both numbers compare as numbers (`rc.9` below `rc.10`), and a non-version name sorts last. | `v22` must beat `v9`; an agent installed under an older Node is still found. |
| D2 | The known directories gain nodenv's `shims` under `$NODENV_ROOT` (absolute only) or `~/.nodenv`, and the fnm install directory and its `aliases/default/bin` for `$FNM_DIR`, `~/.fnm`, `~/Library/Application Support/fnm` and `~/.local/share/fnm`. | These are where nodenv and the fnm installer put `node`. |
| D3 | The version-manager directories come after `/opt/homebrew/bin`, `/usr/local/bin` and `/usr/bin`. | Nobody who was found before resolves differently: a Homebrew `node` keeps winning over an old nvm install when the login shell gives nothing. |
| D4 | On macOS, the login shell is read only when every process `PATH` entry is a system directory (`/bin`, `/sbin`, or under `/usr/`, `/System/`, `/Library/`, `/var/run/`), or `PATH` is empty or unset. Any other entry means a shell built the `PATH` already, and nothing runs or is logged. | A terminal start, `tauri dev`, `bridge exec` and test harnesses must not run the person's rc files. |
| D5 | The shell is `$SHELL`, or the account's shell from the user database when `$SHELL` is unset or empty. Only zsh, bash and fish listed in `/etc/shells` run, as an interactive login shell (`-ilc`) with standard input closed, in its own session, from the home directory. A spawn that hits `ETXTBSY` is tried once more after 100 ms. The command is a constant that calls `builtin printf` (and fish's builtin `string`) to print `PATH` between two markers. | nvm is usually initialised in the interactive rc file; a constant command interpolates nothing; an alias named `printf` cannot hide the markers. |
| D6 | The run is ended after three seconds. Its whole process group gets SIGHUP, 200 ms, then SIGKILL, also after a success. Output outside the markers is ignored, at most 1 MiB is read, and only absolute directories are kept. | A slow, noisy or chatty rc file cannot hang start or corrupt the value, and a background job it started is not cut mid-write. |
| D7 | A success is kept for the life of the process, and so is a skip. A failure (spawn error, timeout, no markers, output cap) is tried again on a later lookup at least 60 seconds later, at most three attempts per process. Every failure, and every skip with a reason, leaves one diagnostics line. Nothing is shown to the person. | A transient failure should not cost the whole session; a hopeless one should not cost three seconds forever. |
| D8 | Lookup and child `PATH` order: process `PATH`, login-shell `PATH`, known directories, without duplicates. | The process environment still wins when it is complete. |
| D9 | The unit-test build never reads the real login shell; tests inject the shell, `/etc/shells` contents, home, timeout, clock and environment, and use their own cache. | Tests run in parallel in one process; the process-wide cache and environment are shared. |

What "available" means for any agent does not change here.

## Known limits

- Within nvm, the newest installed version is searched first. nvm's `default` alias is not read.
- The login-shell read is not wired to any refresh; it runs on the first lookup that needs it.
- A daemon an rc file starts that calls `setsid` itself leaves the shell's process group, so the group kill does not reach it.

## Tests

- Unit: nvm versions are listed newest first, numerically (`v22.1.0` before `v9.11.2`, `v18.20.4` before `v18.3.0`), with `v22.0.0-rc.1` below `v22.0.0` and `system` last, and `$NVM_DIR` replaces `~/.nvm` when set.
- Unit: fnm install and default-alias directories, and the nodenv shims, are in the known directories; an absolute `$NODENV_ROOT` replaces `~/.nodenv`, a relative one is ignored.
- Unit: `v22.0.0-rc.9` sorts below `v22.0.0-rc.10`, and both below `v22.0.0`.
- Unit: with a Homebrew `node` and an nvm `node` both present and no login-shell `PATH`, the Homebrew one resolves.
- Unit: the system-only `PATH` rule, as a table (launchd default probes; a home or Homebrew entry does not; empty, unset or only-empty-entries probes; entries are compared as written, so `/bin/` and `//usr/bin` do not count as system).
- Unit: the probe plan: a system-only `PATH` with a listed shell gives a run; a personal `PATH` is skipped without reading the account shell; an unset or empty `$SHELL` falls back to the account shell; an unlisted shell is skipped.
- Unit: the real account-shell lookup returns nothing or an absolute path.
- Unit: the account's shell stands in for an unset or empty `$SHELL`, and passes the same allow-list.
- Unit: the marker scanner finds markers split across pieces, ignores noise before and after, and stops at the output cap.
- Unit: a fake zsh that prints noise and defines a `printf` function returns the `PATH` it was given, keeping only absolute entries.
- Unit: a fake shell that prints more than the cap before the markers fails, bounded.
- Unit: a fake shell that sleeps is ended after a 5-second test timeout, together with its children (polled for up to 10 seconds).
- Unit: a background job an rc file left behind is gone after a successful read, and a job that ignores SIGHUP is gone after a timeout.
- Unit: an unset `$SHELL`, an unknown shell (`dash`) and a shell missing from `/etc/shells` are skipped without running anything.
- Unit: real zsh and bash, with a cleared environment and an empty home, report an absolute `PATH`; real fish when installed.
- Unit: the cache keeps a success; retries a failure only after the floor; the third failure is final; a skip is never retried.
- Unit: `hydrated_path_from` orders process `PATH`, login-shell `PATH`, known directories, without duplicates.
- Unit: `resolve_in` finds a binary that is only in the login-shell `PATH`, and one only in an nvm version directory.
- The existing `binary.rs` tests keep passing.

## Manual

Launch Bridge from Finder on a Mac where `codex` or `claude` is installed with `npm -g` under nvm. The agent reads as available and a Claude chat starts.
