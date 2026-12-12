# feat-review-any-harness: Test Contract

Plan note: `bridge://p/01a2699e-6990-75b3-925d-4666030d0a32`

## Functional Behavior

- Reviews offer every harness that can run a hidden reviewer and works right now: its adapter advertises the `reviews` capability, is `available`, and its auth state is not `signed_out`.
  - Claude, Codex and OpenCode advertise `reviews` on every platform.
  - Cursor, Grok Build and installed registry ACP agents (for example Google Antigravity) advertise `reviews` on macOS only.
  - Pi and Shell never advertise it.
- Order: Claude, Codex, OpenCode first, then every other reviewer by label.
- A harness someone already stored (default, second or fallback reviewer, or a model/effort entry) stays listed when it stops working, labelled as unavailable, so a select never silently drops a saved choice.
- Labels come from the adapter descriptor (`Google Antigravity`, `Grok Build`), not the raw id.
- Settings → Reviews:
  - The Reviewers group (model and effort) lists the reviewable harnesses, not a fixed three.
  - Default reviewer, Second reviewer, First fallback and Then offer the reviewable harnesses. Second opinion still pairs any two different harnesses.
- GitHub pane → Review menu:
  - "Run review with" lists the reviewable harnesses.
  - The Second opinion picker lists the same harnesses, and its suggested pair is the stored defaults topped up in list order.
  - Cursor Bugbot stays as it is.
- An ACP reviewer launch:
  - It runs inside the same offline read-only sandbox as the built-ins: macOS `sandbox-exec` with the worker seatbelt profile (no writes outside the sandbox output dir, no reads of Bridge's data dir except `acp-agents`, no Bridge executables). TMPDIR points at the sandbox output dir.
  - It refuses to start without a read-only sandbox, refuses a briefing, and attaches no MCP servers.
  - On Linux it is refused with a reason naming the platform (Landlock cannot reach a child the ACP crate spawns). Nothing is spawned.
- Reviewer permission policy:
  - An ACP permission request (`session/request_permission`) whose tool kind is `read` or `search` is allowed once and is not counted as denied.
  - Every other permission request (edit, delete, move, execute, fetch, other, missing kind) and every question is refused and counted, as today.
  - Non-ACP requests are unchanged: always refused.
- Ordinary read-only workers and chats on ACP adapters are unchanged: `start` still refuses a read-only start.
- Runner summaries name Cursor and Grok Build by label.

## Unit Tests

Rust (`bridge-core`):
- `worker_sandbox::tests::acp_parts_wrap_the_agent_in_sandbox_exec` (macOS): the parts are `/usr/bin/sandbox-exec -f <profile> -- <program> <args...>`.
- `worker_sandbox::tests::offline_sandbox_lets_installed_acp_agents_run` (macOS): the offline profile exempts `<data>/acp-agents` from the data-dir read deny.
- `acp_session::tests::read_only_launch_runs_inside_the_sandbox` (macOS): a fake ACP agent started through `AcpLaunch::read_only` connects and cannot create a file in its cwd, while a file in the output dir succeeds.
- `registry_acp_adapter::tests::reviewer_start_needs_the_offline_sandbox`: `start_reviewer` without a sandbox, or with a briefing, is refused and nothing spawns. With a sandbox on macOS it starts the fake agent.
- `cursor_adapter` / `grok_adapter`: `start_reviewer` without a sandbox is refused, and `start` with a sandbox is still refused.
- `reviews::session_tests::acp_read_permissions_are_allowed_and_the_rest_refused`: a scripted session gets an ACP `read` request (allowed, not counted), a `search` request (allowed), an `edit` and an `execute` request (refused and counted), and a non-ACP request (refused).
- `builtin_compatibility` contract: Claude, Codex and OpenCode list `reviews`, and Cursor and Grok list it only on macOS.
- `reviews::runner_tests`: `harness_name("grok")` is `Grok Build` and `harness_name("cursor")` is `Cursor`.

Frontend (Vitest):
- `src/components/reviews/reviewHarnesses.test.ts`:
  - Filters on capability, availability and sign-in.
  - Orders built-ins first.
  - Keeps stored ids as unavailable.
  - Uses adapter labels.
- `ReviewSettings.test.tsx`:
  - A live ACP agent shows in the Reviewers group and in the Default and Second reviewer selects.
  - A signed-out one does not.
  - Saving an ACP pair sends both ids.
- `GitHubPane.test.tsx`:
  - The Review menu lists a live ACP agent.
  - Starting a review with it sends its id.
  - The Second opinion picker can pick it with Claude.

## Integration / Functional Tests

- `bridge-core` review runner with a scripted transport: a job on `["claude", "antigravity-acp"]` runs both passes and merges, unchanged from the two-builtin path.
- Existing `reviews::*`, `worker_sandbox::*`, `acp_session::*`, `registry_acp_adapter::*`, `cursor_adapter::*`, `grok_adapter::*` suites stay green.

## Smoke Tests

- `bun run build`, `bun run lint`, `bun run test` green.
- `cargo test -p bridge-protocol` green (no wire changes expected).

## E2E Tests

- Live: start a scratch `bridged` from this branch against a throwaway data dir that has Antigravity installed. Start a review of a real PR with `harnesses: ["antigravity-acp"]`. Expect `drafted` with findings, an Antigravity pass, and no file written in the checkout.
- Live: the same with the pair `["claude", "antigravity-acp"]`. Expect two passes.

## Manual / cURL Tests

- Mock mode (`bun run dev`): Reviews → Settings shows the mock ACP agent in the Reviewers group and in the reviewer selects. The GitHub pane Review menu lists it and Second opinion can pair it.
- Screenshots: dark, light, and the Second opinion picker open with an ACP agent picked.
