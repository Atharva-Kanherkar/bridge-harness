# fix/agent-discovery-login-shell-path: Test Contract

Locked before implementation; revised after review, and again after the maintainer's review moved the login-shell read off the start-up path.

## Why

An app started from Finder gets a minimal `PATH`. Binary lookup falls back to a fixed list of directories that has no Node version manager in it, and the person's login-shell `PATH` is never read. An agent installed with `npm -g` under nvm reads as not installed, and the Claude sidecar cannot start because `node` is not found.

## Decisions

| # | Decision | Why |
| --- | --- | --- |
| D1 | The known directories gain every `versions/node/*/bin` under `~/.nvm`, newest version first. Only a plain numeric version (`v22.1.0`) counts as a version and compares as numbers; anything else (`system`, a prerelease) sorts after every version, in text order. | `v22` must beat `v9`; an agent installed under an older Node is still found. |
| D2 | The known directories gain fnm's install directory and its `aliases/default/bin` under `~/.fnm`, `~/Library/Application Support/fnm` and `~/.local/share/fnm`, then nodenv's `~/.nodenv/shims`. Order inside the version managers: nvm, fnm, nodenv. Only these default locations are searched; `NVM_DIR`, `FNM_DIR` and `NODENV_ROOT` are not read. | These are where nvm, fnm and nodenv put `node` by default. A nodenv shim exists for every executable of every installed version and fails at run time when the selected version lacks it, so it must not shadow a copy that runs. A custom location is covered by the login-shell read. |
| D3 | `resolve` order: the process `PATH`, then the known directories (user package managers, `/opt/homebrew/bin`, `/usr/local/bin`, `/usr/bin`, then the version managers), and only when none of them has the tool, the login-shell `PATH`. | A tool the known directories hold (`gh` from Homebrew, read while the daemon starts) never waits on a shell. Within the known directories, nothing found before resolves differently: a Homebrew `node` keeps winning over an nvm install. |
| D4 | On macOS, the login shell is read only when every process `PATH` entry is a system directory (`/bin`, `/sbin`, or under `/usr/`, `/System/`, `/Library/`, `/var/run/`), or `PATH` is empty or unset. Any other entry means a shell built the `PATH` already, and nothing runs or is logged. | A terminal start, `tauri dev`, `bridge exec` and test harnesses must not run the person's rc files. |
| D5 | The shell is `$SHELL`. An unset or empty `$SHELL` is a skip with a diagnostics line. Only zsh, bash and fish listed in `/etc/shells` run; the check happens once, when the read is planned. The shell runs as an interactive login shell (`-ilc`) with standard input closed, in its own session (so it has no controlling terminal), from the home directory. The command is a constant that calls `builtin printf` (and fish's builtin `string`) to print `PATH` between two markers. | nvm is usually initialised in the interactive rc file; a constant command interpolates nothing; an alias named `printf` cannot hide the markers. |
| D6 | The run is ended after ten seconds. After the end marker, the shell gets up to 500 ms (or what is left of the ten seconds, if less) to finish its own exit, observed as its output closing and without reaping it. Then its whole process group gets SIGHUP, 200 ms, then SIGKILL, also after a success, and only then is the shell reaped. Output is no longer read once the group is being ended. Output outside the markers is ignored, at most 1 MiB is read, and only absolute directories are kept, as bytes, so a directory whose name is not UTF-8 stays intact. | The read is off the start-up path and happens once per process, so a slow rc file gets room; logout files, exit traps and history saves finish; a background job is not cut mid-write; signalling before reaping keeps the group id from being reused. |
| D7 | The login shell is read at most once per process, by the first lookup that misses every known directory. Whatever that read comes to (found, skipped, failed) is the answer until the process ends; there is no retry. Lookups that arrive during that first read wait for it; after it nothing waits. A failure, and a skip with a reason, leaves one diagnostics line. Relaunching Bridge reads again; the Refresh buttons in Coding agents do not. | One shell per launch at most, and no lock or timer for later lookups to wait behind. |
| D8 | A child's `PATH` (adapter spawns, `version_at`, PTYs): the process `PATH`, then the directory of the program being run when it is an absolute path, then the login-shell directories only if a read has already finished, then the user package manager, Homebrew and system directories that were there before this change. Building a child's `PATH` never starts a read, and no other version-manager directory is added. | A launcher's `#!/usr/bin/env node` finds the `node` installed next to it, without every installed Node version leaking into every child. |
| D9 | The unit-test build never reads the real login shell; tests pass the shell, `/etc/shells` contents, home and timeout, use their own once-only cell, and start shells with a cleared environment. | Tests run in parallel in one process; the process-wide cell and environment are shared. |

What "available" means for any agent does not change here.

## Known limits

- Within nvm, the newest installed version is searched first. nvm's `default` alias is not read.
- A version manager installed somewhere other than its default location is found only through the login-shell read.
- The login-shell read happens once per launch; a tool installed after it is found on the next launch, or sooner if it lands in a known directory.
- `-i` runs the interactive rc file. An rc file that prompts (1Password `op`, Keychain `security`, gpg pinentry) can show that prompt once per Bridge launch when a tool is missing from the known directories, with nothing tying it to Bridge.
- A daemon an rc file starts that calls `setsid` itself leaves the shell's process group, so the group kill does not reach it.
- Not tested: that the shell has no controlling terminal (a test cannot fail on a machine where there is no terminal anyway).

## Tests

- Unit: nvm versions are listed newest first, numerically (`v22.1.0` before `v9.11.2`, `v18.20.4` before `v18.3.0`), with a prerelease and `system` after every plain version.
- Unit: fnm install and default-alias directories, and the nodenv shims, are in the known directories at their default locations.
- Unit: the version managers are searched nvm, then fnm, then nodenv's shims last.
- Unit: with `gh` and `node` in a Homebrew-style known directory, and `node` also under nvm and in a login-shell directory, both resolve to the Homebrew copy and the login-shell read is never started.
- Unit: a tool only in a login-shell directory is found, and the read runs once across two misses.
- Unit: the read is once per process whatever it came to (found, failed, skipped with and without a reason): a second call gets the first answer and runs nothing.
- Unit: eight lookups racing the first read share one run.
- Unit: building a child's `PATH` before a read leaves the read unstarted and adds no login directory; after a read finished, its directories follow the process `PATH`.
- Unit: a child's `PATH` for a binary under one nvm version gets that version's `bin` right after the process `PATH` and no other version-manager directory; without a binary it gets none. Only an absolute program adds its directory.
- Unit: the system-only `PATH` rule, as a table (launchd default probes; a home or Homebrew entry does not; empty, unset or only-empty-entries probes; entries are compared as written, so `/bin/` and `//usr/bin` do not count as system).
- Unit: the probe plan returns the shell and its kind (zsh and bash as POSIX, fish as fish); a personal `PATH` is skipped without a reason; an unset or empty `$SHELL`, an unknown shell (`dash`) and a shell missing from `/etc/shells` are skipped with a reason.
- Unit: the marker scanner finds markers split across pieces, ignores noise before and after, and stops at the output cap.
- Unit: a fake zsh that prints noise and defines a `printf` function returns the `PATH` it was given, keeping only absolute entries.
- Unit: a shell that cannot start, and one that exits without markers, are failures; a fake shell that prints more than the cap before the markers fails, bounded.
- Unit: a fake shell that sleeps is ended after a 5-second test timeout, together with its children (polled for up to 10 seconds).
- Unit: a background job an rc file left behind is gone after a successful read, and a job that ignores SIGHUP is gone after a timeout.
- Unit: a shell that needs about 100 ms after the end marker to finish writing a file finishes it; a shell that never exits after the end marker still yields its `PATH` well before the timeout and is gone afterwards.
- Unit: a `PATH` holding a directory whose name is not UTF-8 comes back with that entry intact.
- Unit: standard input is closed (a fake shell that reads it gets end of file and the read does not wait for the timeout), and the shell runs from the home directory.
- Unit: real zsh and bash, with a cleared environment and an empty home, report an absolute `PATH`; real fish when installed.
- The existing `binary.rs` tests keep passing.

## Manual

Launch Bridge from Finder on a Mac where `codex` or `claude` is installed with `npm -g` under nvm. The agent reads as available and a Claude chat starts.
