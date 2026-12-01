# fix/agent-discovery-login-shell-path: Test Contract

Locked before implementation; revised after review.

## Why

An app started from Finder gets a minimal `PATH`. Binary lookup falls back to a fixed list of directories that has no Node version manager in it, and the person's login-shell `PATH` is never read. An agent installed with `npm -g` under nvm reads as not installed, and the Claude sidecar cannot start because `node` is not found.

## Decisions

| # | Decision | Why |
| --- | --- | --- |
| D1 | The known directories gain every `versions/node/*/bin` under `$NVM_DIR` (or `~/.nvm` when it is unset or relative), newest version first, compared as numbers; a prerelease sorts below its release, prerelease parts that are both numbers compare as numbers (`rc.9` below `rc.10`), and a non-version name sorts last. | `v22` must beat `v9`; an agent installed under an older Node is still found. |
| D2 | The known directories gain the fnm install directory and its `aliases/default/bin` for `$FNM_DIR`, `~/.fnm`, `~/Library/Application Support/fnm` and `~/.local/share/fnm`, and then nodenv's `shims` under `$NODENV_ROOT` or `~/.nodenv`. Order inside the version managers: nvm, fnm, nodenv. `$NVM_DIR`, `$FNM_DIR` and `$NODENV_ROOT` count only when absolute; a relative value is treated as unset. | These are where nvm, fnm and nodenv put `node`. nvm and fnm directories hold real executables; a nodenv shim exists for every executable of every installed version and fails at run time when the selected version lacks it, so it must not shadow a copy that runs. A relative root would resolve against whatever directory a lookup runs in. |
| D3 | Inside the known-directory list, the version-manager directories come after `/opt/homebrew/bin`, `/usr/local/bin` and `/usr/bin`. The login-shell `PATH`, when it is read, comes before the whole known-directory list (D8). | Within the known directories, nothing found before resolves differently: a Homebrew `node` keeps winning over an nvm install when the login shell gives nothing. When the login shell answers, a Finder launch can pick a different copy than before, for example the nvm copy the person's shell puts first where earlier builds picked the Homebrew copy. That is the intent: it matches a terminal launch. |
| D4 | On macOS, the login shell is read only when every process `PATH` entry is a system directory (`/bin`, `/sbin`, or under `/usr/`, `/System/`, `/Library/`, `/var/run/`), or `PATH` is empty or unset. Any other entry means a shell built the `PATH` already, and nothing runs or is logged. | A terminal start, `tauri dev`, `bridge exec` and test harnesses must not run the person's rc files. |
| D5 | The shell is `$SHELL`, or the account's shell from the user database when `$SHELL` is unset or empty. Only zsh, bash and fish listed in `/etc/shells` run, as an interactive login shell (`-ilc`) with standard input closed, in its own session (so it has no controlling terminal), from the home directory. A spawn that hits `ETXTBSY` is tried once more after 100 ms. The command is a constant that calls `builtin printf` (and fish's builtin `string`) to print `PATH` between two markers. | nvm is usually initialised in the interactive rc file; a constant command interpolates nothing; an alias named `printf` cannot hide the markers. |
| D6 | The run is ended after three seconds. After the end marker, the shell gets up to 500 ms (or what is left of the three seconds, if less) to finish its own exit, observed as its output closing and without reaping it. Then its whole process group gets SIGHUP, 200 ms, then SIGKILL, also after a success, and only then is the shell reaped. Output is no longer read once the group is being ended. Output outside the markers is ignored, at most 1 MiB is read, and only absolute directories are kept, as bytes, so a directory whose name is not UTF-8 stays intact. | A slow, noisy or chatty rc file cannot hang start or corrupt the value; logout files, exit traps and history saves finish; a background job is not cut mid-write; signalling before reaping keeps the group id from being reused. |
| D7 | A success is kept for the life of the process, and so is a skip. A failure (spawn error, timeout, no markers, output cap) is tried again on a later lookup at least 60 seconds later, at most three attempts per process. Every failure, and every skip with a reason, leaves one diagnostics line. Nothing is shown to the person. | A transient failure should not cost the whole session; a hopeless one should not cost three seconds forever. |
| D8 | Lookup and child `PATH` order: process `PATH`, login-shell `PATH`, known directories, without duplicates. In `resolve`, a binary present both in a login-shell directory and in a known directory resolves to the login-shell one. | The process environment still wins when it is complete, and the person's own shell order wins over Bridge's guesses. |
| D9 | The unit-test build never reads the real login shell; tests inject the shell, `/etc/shells` contents, home, timeout, clock and environment, and use their own cache. | Tests run in parallel in one process; the process-wide cache and environment are shared. |

What "available" means for any agent does not change here.

## Known limits

- Within nvm, the newest installed version is searched first. nvm's `default` alias is not read.
- The login-shell read is not wired to any refresh; it runs on the first lookup that needs it.
- A daemon an rc file starts that calls `setsid` itself leaves the shell's process group, so the group kill does not reach it.
- Not tested: that the shell has no controlling terminal (a test cannot fail on a machine where there is no terminal anyway), and the retry after `ETXTBSY` (it cannot be produced on demand).

## Tests

- Unit: nvm versions are listed newest first, numerically (`v22.1.0` before `v9.11.2`, `v18.20.4` before `v18.3.0`), with `v22.0.0-rc.1` below `v22.0.0` and `system` last, and `$NVM_DIR` replaces `~/.nvm` when set.
- Unit: fnm install and default-alias directories, and the nodenv shims, are in the known directories; an absolute `$NODENV_ROOT` replaces `~/.nodenv`, a relative one is ignored.
- Unit: relative `$NVM_DIR`, `$FNM_DIR` and `$NODENV_ROOT` add no relative directory, and the defaults under the home directory are used.
- Unit: the version managers are searched nvm, then fnm, then nodenv's shims last.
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
- Unit: a shell that needs about 100 ms after the end marker to finish writing a file finishes it; a shell that never exits after the end marker still yields its `PATH` well before the timeout and is gone afterwards.
- Unit: a `PATH` holding a directory whose name is not UTF-8 comes back with that entry intact.
- Unit: standard input is closed (a fake shell that reads it gets end of file and the read does not wait for the timeout), and the shell runs from the home directory.
- Unit: an unset `$SHELL`, an unknown shell (`dash`) and a shell missing from `/etc/shells` are skipped without running anything.
- Unit: real zsh and bash, with a cleared environment and an empty home, report an absolute `PATH`; real fish when installed.
- Unit: the cache keeps a success; retries a failure only after the floor; the third failure is final; a skip is never retried.
- Unit: `hydrated_path_from` orders process `PATH`, login-shell `PATH`, known directories, without duplicates.
- Unit: `resolve_in` finds a binary that is only in the login-shell `PATH`, and one only in an nvm version directory, and prefers the login-shell copy when both a login-shell and a known directory hold one.
- The existing `binary.rs` tests keep passing.

## Manual

Launch Bridge from Finder on a Mac where `codex` or `claude` is installed with `npm -g` under nvm. The agent reads as available and a Claude chat starts.
