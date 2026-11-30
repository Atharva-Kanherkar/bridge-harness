# fix/agent-discovery-login-shell-path: Test Contract

Locked before implementation.

## Why

An app started from Finder gets a minimal `PATH`. Binary lookup falls back to a fixed list of directories that has no Node version manager in it, and the person's login-shell `PATH` is never read. An agent installed with `npm -g` under nvm reads as not installed, and the Claude sidecar cannot start because `node` is not found.

## Decisions

| # | Decision | Why |
| --- | --- | --- |
| D1 | The known directories gain every `versions/node/*/bin` under `$NVM_DIR` (or `~/.nvm` when it is unset), newest version first, compared as numbers. | `v22` must beat `v9`; an agent installed under an older Node is still found. |
| D2 | The known directories gain the fnm install directory and its `aliases/default/bin` for `$FNM_DIR`, `~/.fnm`, `~/Library/Application Support/fnm` and `~/.local/share/fnm`, and `~/.nodenv/shims`. | These are where the fnm installer and nodenv put `node`. |
| D3 | On macOS, the person's `$SHELL` runs once per process as an interactive login shell (`-ilc`) with standard input closed, in its own session, and prints `PATH` between two markers. Only zsh, bash and fish listed in `/etc/shells` run. The command is a constant. | nvm is usually initialised in the interactive rc file; a constant command interpolates nothing. |
| D4 | The run is killed, with its whole process group, after three seconds. Output outside the markers is ignored, and only absolute directories are kept. | A slow or noisy rc file cannot hang start or corrupt the value. |
| D5 | Any failure or skip leaves one diagnostics line and lookup continues with the known directories. Nothing is shown to the person. | A missing login-shell `PATH` is not an error the person can act on. |
| D6 | Lookup and child `PATH` order: process `PATH`, login-shell `PATH`, known directories, without duplicates. | The process environment still wins when it is complete, as under a terminal launch. |
| D7 | The unit-test build never runs the real login shell; tests inject the shell, `/etc/shells` contents, home and timeout, and use their own cache. | Tests run in parallel in one process; the process-wide cache and environment are shared. |

What "available" means for any agent does not change here.

## Tests

- Unit: nvm versions are listed newest first, numerically (`v22.1.0` before `v9.11.2`, `v18.20.4` before `v18.3.0`), and `$NVM_DIR` replaces `~/.nvm` when set.
- Unit: fnm install and default-alias directories, and the nodenv shims, are in the known directories.
- Unit: marker parsing keeps only the text between the markers, with rc noise before and after them.
- Unit: a fake zsh that prints noise returns the `PATH` it was given, keeping only absolute entries.
- Unit: a fake shell that sleeps is killed after the timeout, together with its children, and the call returns an error within the timeout plus a margin.
- Unit: an unset `$SHELL`, an unknown shell (`dash`) and a shell missing from `/etc/shells` are skipped without running anything.
- Unit: the cache runs the probe once across two reads.
- Unit: `hydrated_path_from` orders process `PATH`, login-shell `PATH`, known directories, without duplicates.
- Unit: `resolve_in` finds a binary that is only in the login-shell `PATH`, and one only in an nvm version directory.
- The existing `binary.rs` tests keep passing.

## Manual

Launch Bridge from Finder on a Mac where `codex` or `claude` is installed with `npm -g` under nvm. The agent reads as available and a Claude chat starts.
