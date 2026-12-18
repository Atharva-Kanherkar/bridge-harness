# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

Read [`AGENTS.md`](AGENTS.md) too — it carries the styling rules, UI conventions, and code hygiene rules in full. Two non-negotiables:
- **No code comments and no sneaky workarounds.** Prose comments are blocked repo-wide by `bun run lint` (`scripts/check-comments.mjs`); only comments with an `http://`/`https://` URL (external dependency/spec), mandatory tool directives, shebangs, and Rust doc comments (`///`, `//!`) are allowed. Never add silent workarounds or band-aid hacks to mask bugs — fix root causes or surface the blocker explicitly.
- **Tailwind CSS v4 only** (CSS-first config in `src/index.css`, no `tailwind.config.js`, no CSS-in-JS, no extra `.css` files, no inline `style` for anything a utility can express). The parts every screen is built from, and the button standard CI enforces (`bridge/button-standard`), are in [`docs/design/design-system.md`](docs/design/design-system.md).

## Commands

```bash
bun install                # deps for the root app and the sidecar workspace
bun run dev                # Vite only, http://127.0.0.1:1420 (frontend runs on mock data)
bun run tauri dev          # full desktop app: Rust shell, SQLite, adapters, PTY
bun run check              # tsc -b + cargo check --workspace
bun run lint               # oxlint against lint-baseline.json; a file may never gain a violation
bun run test               # sidecar node:test + vitest run + cargo test --workspace
bun run build              # tsc -b && vite build
```

`bun run build`, `bun run lint` and `bun run test` must all be green before a PR.

UI work: compose the primitives in `src/components/ui/` and pass them layout classes only. Read [`docs/design/ui-rules.md`](docs/design/ui-rules.md) before building or changing any screen; the `bridge-ui` skill carries the same rules.

Narrower runs:

```bash
bunx vitest run src/components/WorkView.test.tsx        # one frontend file
bunx vitest run -t "name of the case"                   # one frontend case
cargo test --manifest-path src-tauri/Cargo.toml -p bridge-core policy::   # one Rust module
cargo test --manifest-path src-tauri/Cargo.toml -p bridge-core --lib some_test -- --exact
node --test sidecar/claude-agent/test/briefing.mjs      # one sidecar file
```

Protocol artifacts are generated, and drift is test-enforced:

```bash
cargo run --manifest-path src-tauri/Cargo.toml -p bridge-protocol --bin generate-protocol-artifacts
cargo test --manifest-path src-tauri/Cargo.toml -p bridge-protocol
```

## Architecture

Bridge is a macOS Tauri 2 desktop app: a React 18 + TypeScript + Vite frontend over a Rust runtime that supervises Codex, Claude Code, and OpenCode sessions against isolated Git worktrees.

**Cargo workspace (`src-tauri/`), four crates plus the shell:**

- `bridge-core/` — the Tauri-free runtime and where nearly all behavior lives: adapters (`codex_adapter`, `claude_adapter`, `opencode_adapter`), process supervision, SQLite stores, `session_forest`, `policy`/`policy_coordinator`, orchestration and workers, `git`/`worktree_coordinator`, PTY, health. `bridge_core::api` holds the host-agnostic body of every protocol method.
- `bridge-protocol/` — the single source of truth for the RPC contract. `docs/protocol/schemas/` and `src/protocol/generated/protocol.ts` are generated from it and must never be hand-edited.
- `bridged/` — the daemon that owns a data directory: newline-delimited JSON-RPC 2.0 over a Unix socket, token handshake, event fan-out, `/healthz` and `/readyz` on 4318.
- `bridge-client/` — shared Rust client (handshake, gap-free `SessionEventStream`); ships the `bridge exec --json` CI one-shot.
- `src-tauri/src/` — the Tauri shell: thin `#[tauri::command]` wrappers that decode arguments and hand anything touching Git, processes, PTYs, or the network to `spawn_blocking`, then call `bridge_core::api`.

By default the desktop app runs as a *daemon client* and proxies every invoke to `bridged`; `BRIDGE_DESKTOP_HOST` selects `auto`, `daemon`, or the in-process `embedded` host. Exactly one owner per data directory, enforced by a file lease (`bridge_core::ownership`). See [`docs/protocol/README.md`](docs/protocol/README.md).

**Frontend (`src/`).** `App.tsx` owns app state and composes `BridgeSidebar`, `ComposerPill`, `AgentConversation`, `WorkView`, and dialogs. `src/api.ts` is the only Tauri round-trip: `call()`/`subscribe()` key off the generated method registry, so renaming a wire field breaks `bun run check` rather than a user session. Outside Tauri, `api.ts` talks to `bridged` over WebSocket when the tab was opened with a daemon link (`bun run web:link`, see [`docs/web-client.md`](docs/web-client.md)), and serves mock data otherwise; mock mode is what `bun run dev` and most component tests exercise. Inside `api.ts`, `hasBackend()` means "a real backend answers" and `isTauri()` guards only the desktop shell's own channels. `src/types.ts` renames and refines generated types; it never restates them.

**Sidecar (`sidecar/claude-agent/`).** Claude runs through the Claude Agent SDK in a Node process, not `claude -p`. Keep Node 18+ on PATH. The Rust adapter resolves it via `BRIDGE_CLAUDE_SIDECAR`, then next to the executable, then the in-repo path.

**Three separate hierarchies** — conflating them is the recurring design bug: the workspace tree (repo → task worktree → worker worktree), the agent tree (orchestrator → policy-authorized workers), and the conversation tree (immutable forest entries → active branch). Forking a conversation does not undo filesystem changes; ending a session does not discard a worktree.

**The session forest** is append-only local history. Entries are immutable with a parent, an event kind, and visibility rules for context projection; compaction adds a verified checkpoint boundary rather than rewriting events. **The policy engine** owns every safety gate — capability tier, write scope, worktree isolation, concurrency, depth, retries, budgets, approvals. Learning and routing may rank eligible candidates; they can never grant a permission, widen a scope, or skip an approval.

**Bridge Cloud sync** (`bridge_core::cloud_sync`) is off until a signed-in person turns a collection on. It syncs four collections, `settings`, `taste_rule`, `memory` (approved account-wide "About me" memories), and `workflow` (portable workflow definitions that arrive disabled), from a change log that triggers keep. A new setting in `app_preferences`, the chat defaults or any `*_settings` table must be put on the synced or the stays-local list in `cloud_sync/settings.rs`; a test fails until it is. A taste rule's evidence, rationale, chat and score, a memory's proposals, rejections, evidence, rationale, source session and usage stamps, and a workflow's runs, effects, events, ingress items, local paths, projects, credentials and connector account ids never leave the Mac.

Design references worth reading before touching those areas: [`docs/session-forest.md`](docs/session-forest.md), [`docs/observability.md`](docs/observability.md), [`docs/delegation-policy.md`](docs/delegation-policy.md), [`docs/compaction-and-resume.md`](docs/compaction-and-resume.md), [`docs/managed-agent-runtimes.md`](docs/managed-agent-runtimes.md), [`docs/adaptive-learning.md`](docs/adaptive-learning.md), [`docs/worktree-lifecycle.md`](docs/worktree-lifecycle.md).

## Testing conventions

- **Pre-PR testing:** Every PR needs tests for the change plus green `bun run build`, `bun run lint` and `bun run test`; E2E alone is not enough. Mutation testing and fuzzing are not required on every PR. Fuzz new or changed parsers of untrusted or model-written input, wire or file decoders, and policy or security gates. Mutation-test core decision logic (state machines, policy merges, permission gates, schedulers), scoped to the changed files. Skip both for UI, copy, docs, config and plain wiring, and say why in `## Tests I ran` when you skip them on code in those areas. See [`AGENTS.md`](AGENTS.md) for the full rule.
- Frontend: colocated `*.test.ts(x)` under Vitest. The default environment is node; component tests opt in per file with a `// @vitest-environment jsdom` docblock and mount through `react-dom/client` + `act` rather than Testing Library. Vitest excludes `.worktrees/**` — Bridge creates task worktrees inside the repo and their tests belong to other branches.
- Rust: inline `#[cfg(test)] mod tests` next to the code; integration tests in `bridge-client/tests/`, `bridged/tests/`, `src-tauri/tests/`. Replay fixtures live in `testing/fixtures/`.
- `testing/*.md` are per-feature test contracts, locked before implementation and named after the branch (`feat-work-facts-ui.md`). When starting a sizeable feature, write or read the matching contract first.
- Commits follow Conventional Commits and describe the change without citing issue or PR numbers.

## Pull requests

Every PR gets a plan note before any code (a Bridge note: What, Why with a Mermaid diagram, How) and PR notes in its body (What I did, Codebase affected, Users affected, Tests I ran with unedited output, Tradeoffs and risks). Save the PR notes as a Bridge note under the plan note too. The `PR notes` CI check enforces the body; validate with `node scripts/pr-format.mjs body.md` before `gh pr create`. Full rule in [`docs/pr-format.md`](docs/pr-format.md) and AGENTS.md.

## Environment

`BRIDGE_DATA_DIR`, `BRIDGE_DESKTOP_HOST`, `BRIDGE_DAEMON_BIN`, `BRIDGE_CLAUDE_SIDECAR`, `BRIDGE_BROWSER_EXTENSION`, `BRIDGE_WORKER_OUTPUT_DIR`, `BRIDGE_WORKOS_CLIENT_ID` (the public client id for Bridge sign-in: baked in at build time, or set at run time for a staging environment; never a WorkOS API key), `BRIDGE_CLOUD_URL` (the Bridge Cloud address for sync: baked in at build time or set at run time; https only, or `http://127.0.0.1` for tests; debug builds default to staging), `BRIDGE_READ_POOL` (`off` sends every pooled read back through the writer lock; an escape hatch for one release, see [`docs/latency.md`](docs/latency.md)), `BRIDGE_PREWARM` (`off` stops Bridge from starting the Claude harness while a new chat is typed; every first Send launches cold, see [`docs/latency.md`](docs/latency.md)). Provider CLIs (`codex`, `claude`, `opencode`) are optional — a missing binary shows its adapter as unavailable instead of blocking startup, so check `command -v` when debugging discovery. Vendor runtimes under `runtimes/` are pinned npm closures installed with `npm ci --ignore-scripts` and verified by receipt.

## PR review reply attribution

When replying to an inline PR review comment as an automated fix, sign off with `_Created by [Claude](https://claude.com/claude-code)_` — not "Addressed by Claude Code".
