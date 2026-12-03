# feat/workflows-p2-e2e: Test Contract

Slice P2.6 of Workflows (#969), closing Phase 2 of #845. The Phase 2 contracts
(`testing/feat-workflows-phase-2-core.md`, `testing/feat-workflows-more-triggers.md`,
`testing/feat-workflows-multi-step.md`, `testing/feat-workflows-repo-file.md`) are
the authorities; this file names what this branch proves end to end across all
Phase 2 slices together, plus the cross-slice UI defects uncovered while walking
the journey.

## Scope note (2026-11-24 epic update)

- Phase 2 closes after Phase 2a (#963) and Phase 2b (#965 multi-step, #966 repo-file export).
- Native scheduler hand-off (#968) moved to Phase 3 (`Workflows P3.0`) and is out of scope here.
- Repo-file support in Phase 2b is one-way export (SQLite → `.bridge/workflows/<slug>.toml`) with strict lossless round-trip parsing.

## Phase 2 gate

- **Event triggers deduplicate under replay across daemon restarts:** an event delivered before a daemon crash/restart (Slack ingress and GitHub polling) never starts a second run when replayed after restart, while a genuinely new event after restart fires once.

## How the journeys run

- **Daemon E2E (`src-tauri/bridged/tests/workflows.rs`):** a real `bridged` (in-process for E11, real child binary killed with `SIGKILL` and restarted for E12) on a temporary data directory, driven over its Unix socket by JSON-RPC.
- Only the models and external CLIs are fake:
  - `BRIDGE_CLAUDE_SIDECAR` points at `testing/fixtures/workflow-e2e/sidecar.mjs` against `fake-sdk.mjs` (real sidecar gate, ask relay, control frames).
  - `testing/fixtures/workflow-e2e/bin/claude` reports connected connectors (`claude.ai Slack`, `claude.ai Linear`).
  - `testing/fixtures/workflow-e2e/codex-bin/codex` stands in for `codex app-server --listen stdio://`, exercising Bridge's real two-process connector-isolation launch (`config/read` inventory → `-c` overrides → `config/read` verification → `thread/start` → `mcpServerStatus/list` → `turn/start`).
  - `testing/fixtures/workflow-e2e/gh-bin/gh` stands in for `gh`.
- **Browser UI E2E (`scripts/e2e-workflows-p2.mjs`):** real `bridged --listen` linked to the built Vite frontend driven via Playwright in both light and dark color schemes, walking from a fresh install through Templates → Customize → project & multi-step editor → Save & Repo file card → Approve → event fires → Inbox pending write approval → finished result in Inbox → multi-step Run view → Detail view.

## Functional Behavior

- **E11 Integrated Phase 2 journey** (template → project + multi-step different agents → repo file export → event trigger → worktree isolation → approval-gated write → inbox):
  - From a fresh data dir, `workflows/list_workflow_templates` returns `slack-mention-triage` (`ready: true`).
  - Customizing it into a project-bound 3-step workflow (`claude` Slack read → `codex` worktree edit → `claude` Linear write-ask) and saving exports `.bridge/workflows/<slug>.toml` in the main checkout, which parses losslessly back to the exact `WorkflowDefinition` and `definition_digest`.
  - After approval, a Slack mention arriving through production ingress (`connectors/connector_refresh`) fires one `event` run.
  - Step 1 (`claude`) reads the event and Slack; Step 2 (`codex`) passes connector-off isolation and writes `CODEX_FIX.md` in its own worktree while leaving the main checkout untouched (and `.bridge/workflows/<slug>.toml` intact); Step 3 (`claude`) cannot reach Slack and pauses in `waiting_approval` for `mcp__claude_ai_Linear__save_issue`.
  - Approving via `approvals/resolve_approval` executes the write once, completes the run (`succeeded`, 3 ordered step rows across `claude` and `codex`, handoff preserved), leaves the result unread in the inbox (`list_workflow_runs` with `unreadOnly: true`), openable/forkable, and clearable via `mark_workflow_runs_read`.
- **E12 Event replay across daemon restart (Phase 2 gate):**
  - A real `bridged` child process runs an approved Slack-mention workflow and an approved GitHub PR workflow.
  - One Slack mention (via production ingress) and one new GitHub PR (after baseline) each trigger exactly one run and succeed.
  - The daemon process is killed with `SIGKILL` and a new daemon starts on the same data directory.
  - Replaying the same Slack mention and re-polling the same GitHub PR produces zero new runs.
  - Delivering a new Slack mention after restart produces exactly one new run.
- **Cross-slice UI fixes (`src/components/workflows/WorkflowDetail.tsx`):**
  - Event runs in `Last runs` display the event title (or `"N events"` / `"event"`), not `"schedule"`.
  - Multi-step workflows display step count and agent chain in the heading, and render all steps (agent, model, scope, instructions) in a `Steps` section instead of only step 1.

## Tests

- Rust daemon E2E: `src-tauri/bridged/tests/workflows.rs` (`e11_*`, `e12_*`, plus existing `e1`–`e10`).
- Frontend unit tests: `src/components/workflows/WorkflowDetail.test.tsx` covering event run labels and multi-step detail rendering.
- Browser UI E2E: `scripts/e2e-workflows-p2.mjs` run in light and dark schemes with screenshots inspected.
- Workspace gates: `bun run build`, `bun run lint`, `bun run check`, `bun run test`, `bun run check:visual`.
