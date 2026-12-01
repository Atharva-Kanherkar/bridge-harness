# Test contract: server-issued approval for `github/act`

Locked before implementation. Replaces the caller-supplied `confirmed` boolean
from `feat-343-github-surface-actions.md`.

## Problem

`github/act` took `confirmed: bool` and `github_policy::authorize` passed it
straight through. Any caller that sent `true` changed GitHub. The gate was the
client's word, not the server's decision.

## Contract

### Wire (protocol 1.68)

- `github/github_prepare_act { workspaceId, action }` →
  `{ approvalId, expiresAt, statement }`.
  - `statement` is `github_policy::describe(action, "<owner>/<name>")`.
  - Resolves the workspace and its repository (read-only). Spawns no write.
- `github/github_act { workspaceId, approvalId }` → `{ executed, message }`.
  - The action that runs is the one stored with the approval. The client
    cannot send or change it.
  - `GithubActParams` denies unknown fields: a body carrying `confirmed` or
    `action` is refused at decode.
- `PROTOCOL_VERSION` is 1.68. A 1.68 daemon still pairs with an older client:
  its `github_act` body is refused at decode, so its GitHub writes fail closed
  and the rest of its session keeps working. A 1.67 daemon refuses a 1.68
  client (it lacks `github_prepare_act`).

### Approval store (`github_policy`)

- `issue` returns a fresh UUID and an expiry 120 s out; expired entries are
  swept on insert, and the store holds at most 64 approvals (the one closest
  to expiry is dropped first).
- `consume` removes the entry under the lock before checking it, so a token
  is single-use even when the check fails.
- Refused: unknown id, already used, expired, issued for another workspace.

### `api::github_act`

- Consumes the approval **before** resolving the workspace or repository. A
  refused approval returns `{ executed: false, message: "Declined: …" }` and
  spawns zero subprocesses.
- After consuming, re-resolves the repository; a repository that differs from
  the approved one is refused without running the action.
- A re-run still re-arms check polling.

### `GithubSurface::post_outgoing`

- No longer takes a `confirmed` flag. Outgoing's own approval record (in
  `outgoing::send`) is its gate.

## Tests

Rust, `github_policy`:
- `an_issued_approval_is_consumed_once`
- `an_expired_approval_is_refused`
- `an_approval_from_another_workspace_is_refused_and_spent`
- `an_unknown_approval_is_refused`
- `the_store_is_bounded_and_drops_the_oldest_approval`

Rust, `api`:
- `github_act_policy_replay_covers_approve_and_deny_per_action_kind`: for each
  action kind in `testing/fixtures/github-act-policy.json`, a live approval
  passes the gate (then errors on the missing workspace); a missing, reused,
  or expired approval declines with `executed: false`.
- `github_act_runs_a_prepared_merge_once`: fake `gh` on PATH; prepare a merge,
  act, the merge argv is logged once; act again with the same id → declined,
  nothing new logged.
- `github_act_refuses_when_the_repository_changed_after_prepare`.

Protocol:
- Round-trip for `GithubPrepareActParams`/`GithubPrepareActResult` and the new
  `GithubActParams`; `{ confirmed: true }` and `{ action }` on
  `GithubActParams` are refused.
- Handshake: a 1.68 daemon accepts a 1.67 client; a 1.67 daemon refuses a 1.68 client.

Frontend:
- `GitHubPane.test.tsx` spies expect `githubAct(workspaceId, action)`.
- `api.test.ts`: in mock mode a spent approval declines.
