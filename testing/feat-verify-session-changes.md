# Verify these changes

A person can ask Bridge to check a chat's own changes. One additive method,
`completion/verify_session_changes`, opens a completion gate over what the
chat's checkout shows against its base branch, or refuses with a typed reason
and a message. Locked before implementation.

## Criteria the gate records

The full gate records exactly these acceptance criteria:

1. `The changes build.`
2. `The tests for the changed code pass.`
3. `A reviewer from a different model family than the one that made the changes reads the diff and finds nothing that blocks it.`

The checks-only gate records the first two and nothing else.

## Behavior

- Params: `sessionId`, `checksOnly` (default false). The client sends no paths.
- Paths come from Git. When the chat's branch has commits its base lacks, the
  range is the merge base with the base ref plus the working tree; otherwise
  the working tree alone. The base ref is resolved the same way as the Work
  pane's ahead/behind count. No base commit is recorded anywhere new.
- Refusal reasons, checked in this order, and nothing is written for any of them:
  `not_top_level` (a worker, or a session at depth above zero),
  `no_project` (no workspace, no checkout or no commit),
  `turn_running` (this chat or any running session on the same checkout),
  `nothing_changed` (no commits past the base and a clean tree),
  `no_eligible_verifier` (full gate only: the router, with the chat's
  implementer excluded as the same family, has no routable verifier).
- The implementer is the latest implementation worker's harness, else the
  chat's own harness. Eligibility uses the router's own decision with that
  implementer, so it is the same rule `record_check` enforces.
- A second request on the same stamp returns the open gate; nothing new is
  created and no verifier is launched again.
- A full gate plans the deterministic checks for the changed paths and one
  required `scrutiny-review` that needs a different model family. A
  checks-only gate plans the deterministic checks only.
- After a new full gate opens, the built-in verification agent starts through
  `launch_worker_outcome`. Depth, concurrency, approvals and write scope are the
  ordinary ones.
- `CompletionSummary.reviewed` is true when a non-shell, non-system check in the
  attempt passed with a recorded verifier family. Derived on read.
- `create_completion_plan` and `create_flow` are unchanged.

## UI

- One helper words the verdict. `verified` with `reviewed` false reads
  "Checks passed, not reviewed", with the line "No agent from another model
  family was signed in, so no review ran." Every place in `src/` that would say
  "Verified" goes through it.
- Changes pane: an action row under the diff-basis line with "Verify these
  changes". Work pane overview: a "Verify" action on the Checks row.
- A refusal's message shows inline. For `no_eligible_verifier` a second button,
  "Run checks only", is offered. Buttons are disabled while a request runs.
- Mock mode returns a fresh `verifying` summary. `?mockVerifyNoReviewer`
  makes the first call refuse with `no_eligible_verifier` and a checks-only call
  return `verified` with `reviewed` false.

## Tests

Rust:

- uncommitted edits open a gate
- commits with a clean tree open a gate against the merge base
- a clean, merged checkout refuses `nothing_changed`
- a second request returns the open gate
- with one model family available the full request refuses and a checks-only one opens
- a checks-only gate that passes never reports `reviewed`
- a running turn refuses
- a worker session refuses
- a refusal creates nothing (no contract, plan, attempt or status change)
- a hand-started verifier is routed after its gate exists (implementer excluded)
- existing completion gate tests stay green
- protocol round trips and the drift test

Vitest:

- the verdict title helper
- Changes pane and overview actions: call, inline refusal, "Run checks only",
  disabled while in flight
- `ChangesPanel.test.tsx` still finds exactly one `button[aria-expanded]`

## Verification

- `cargo test -p bridge-protocol` after regenerating the artifacts.
- Focused Rust and Vitest runs, then the full workspace and Vitest suites.
- `bunx tsc -b`, `bun run lint`, the clippy ratchet and `bun run build`.
