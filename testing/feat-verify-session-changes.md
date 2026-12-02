# Verify these changes

A person can ask Bridge to check a chat's own changes. One additive method,
`completion/verify_session_changes`, opens a completion gate over what the
chat's checkout shows against its base branch, or refuses with a typed reason
and a message. Locked before implementation; amended after review.

## Criteria the gate records

A gate records only the criteria it can prove:

1. `The changes build.`, when a build command was planned for the changed paths.
2. `The tests for the changed code pass.`, when a test command was planned.
3. `A reviewer from a different model family than the one that made the changes reads the diff and finds nothing that blocks it.`, on a full gate.

A checks-only gate never records the third.

## Behavior

- Params: `sessionId`, `checksOnly` (default false). The client sends no paths.
- The base is the default branch, not the upstream. The resolver takes an
  upstream unless it is the branch's own remote copy (`<remote>/<branch>`),
  then each remote's advertised `refs/remotes/<remote>/HEAD` (`origin` first,
  then the others by name), then `<remote>/<name>` for every remote and every
  name in `init.defaultBranch`, `main`, `master`, and only then the local
  branch of that name. A remote-tracking ref wins over a local branch.
  When nothing resolves, the request refuses `no_base_branch`: without a base
  the commits the branch adds cannot be told from its history, so "nothing
  changed" would be a guess. This holds even when the working tree is dirty,
  so the gate never covers only part of what the branch changed. When the branch has commits that base lacks, the range is the merge
  base with it plus the working tree; otherwise the working tree alone. A
  pushed feature branch level with its upstream still covers every commit since
  main. `BaseBranchDivergence.defaultBaseAhead` carries the same count, and the
  overview and Changes pane read it to decide whether Verify shows. No base
  commit is recorded anywhere new.
- "Family" means the harness id (`codex`, `claude`, `opencode`), compared
  without case. OpenCode running an Anthropic model is a different family from
  Claude.
- The checkout's authors are counted from history, not from each session's
  current harness. Candidates: the chat itself, every descendant worker at any
  depth (through `worker_runtime` or `sessions.parent_session_id`), and every
  other session whose directory is the checkout or inside it. Archived and
  ended sessions are candidates too.
- A candidate is left out only when it is known not to write: a lease with
  role `verification` or write mode `readOnly`. A worker with no lease row, or
  no role, counts.
- A candidate other than the chat counts only when it ran a turn or recorded
  usage at or after the cutoff, or is running now. The cutoff is the committer
  time of the merge base when the branch is ahead, else of HEAD. A timestamp
  that does not parse counts. The chat itself always counts.
- A counted session's families are its current harness, the harness on each
  usage row since the cutoff (or the provider named by a `provider.<id>`
  source), and both sides of each `session.model_changed` entry since the
  cutoff. A chat that switched harness after the base counts as both.
- Not knowable: deleted sessions, edits made by a session idle since before
  the cutoff that are still uncommitted, a restart that changed harness with
  neither an entry nor a usage row, and clocks out of step with the commit
  times. The rule errs toward more families when it can.
- Refusal reasons, checked in this order, and nothing is written for any of
  them (no contract, plan, attempt, router decision, event or status change):
  `not_top_level` (a worker, or a session at depth above zero),
  `no_project` (no workspace, no checkout or no commit),
  `turn_running` (this chat, or any session on the same checkout, with a
  running status or an active turn id),
  `no_base_branch` (no remote default branch and no local `main`, `master`
  or `init.defaultBranch`),
  `nothing_changed` (no commits past the base and a clean tree),
  `no_checks_available` (checks only: no build or test command was found),
  `mixed_authors` (full gate only: more than one family changed the checkout;
  the message names them),
  `no_eligible_verifier` (full gate only: the router, with the implementer
  excluded as the same family, has no routable verifier).
  An open gate that answers the request is returned before the last two.
- The verification agent is resolved only after every refusal check.
- Reuse: a request on the same tree returns the latest gate when it still runs
  (or was verified) and answers the request. A checks-only request is answered
  by any such gate; a full request only by one that plans a cross-family
  review. Otherwise the live gate is superseded and a new one opens. Nothing
  else is created and no verifier launches again.
- A full gate plans the deterministic checks for the changed paths and one
  required `scrutiny-review` that needs a different model family. A
  checks-only gate plans the deterministic checks only.
- After a new full gate opens, the built-in verification agent starts through
  `launch_worker_outcome`. Depth, concurrency, approvals and write scope are the
  ordinary ones.
- A verifier that fails to launch on a newly created gate (or a step that
  fails after a gate was self-recorded) closes that gate: `scrutiny-review` is
  recorded `blocked` by the system with the launch reason, the attempt fails
  with the launch-failure escalation, and the chat is released. The next
  request opens a fresh gate. The reason travels in
  `WorkerLaunchOutcome::Failed(reason)`, so it is always this launch's own.
- The same close runs, on a gate a person started whose review is still
  pending, when a verification worker fails to start on any later path (a
  queued verifier dispatched later, a quota failover), and when a verifier
  bound to that gate settles without completing. It does nothing while another
  verifier bound to that attempt is live or queued. Legacy queued verifiers
  with no recorded attempt ID are refused rather than attached to the newest
  gate. Their original gate cannot be identified safely and may remain waiting
  until its normal deadline; no unrelated gate is closed by guessing.
  A failed result leaves the review pending while a replacement is available.
  An attempt-bound queued reviewer can dispatch while its own verification
  gate holds the parent in `waiting`. Human requests and waiting ancestors
  still pause its queue.
- When the orchestrator records its own gate, the router excludes the
  orchestrator's family only when the plan has a cross-family check.
- `CompletionSummary.reviewed` is true when a non-shell, non-system check
  passed with a recorded verifier family, and that family differs from the
  implementer's (or the check was planned to need another family). Derived on
  read. `CompletionSummary.implementerFamily` carries the recorded implementer.
- `create_completion_plan` and `create_flow` are unchanged.

## UI

- One helper words the verdict. `verified` with `reviewed` false reads
  "Checks passed, not reviewed". A gate closed because its reviewer never
  started reads "Review could not start" with the reason as its note, never
  "Verification failed". The line "No agent from another model family
  was signed in, so no review ran." shows only in the status after a review was
  asked for and could not be planned, never on an older gate. A gate with no
  shell check says "No build or test command was found for these files."
- Changes pane: an action row under the diff-basis line with "Verify these
  changes" and the caption "Checks every commit on this branch and every
  uncommitted edit against the base branch, whichever view is shown." It shows
  for uncommitted edits or for commits the base lacks, on both the "This chat"
  and "All uncommitted" views. Its tooltip opens below the button, so it never
  covers the heading or the branch line. While
  the chat's gate is verifying the button is disabled and the status reads
  "These changes are being verified."
- Work pane overview: a "Verify" action on the Checks row, named "Verify these
  changes" for assistive tech, with a tooltip true of checks-only gates.
- After a click, a status line says what happened (started, already running,
  already checked, could not start) with "Show the card", which scrolls to and
  focuses the chat's verification card.
- A refusal's message shows inline. For `no_eligible_verifier` and
  `mixed_authors` a second button, "Run checks only", is offered. Buttons are
  disabled while a request runs.
- Worker chats get no Verify in either place. Their Checks row stays, reading
  "Not verified" with "Verified from the chat that started this worker".
- Mock mode: a worker chat refuses `not_top_level`; a request the latest mock
  gate answers returns it; otherwise a fresh `verifying` gate opens.
  `?mockVerifyNoReviewer` makes every full request refuse with
  `no_eligible_verifier`, and a checks-only call return `verified` with
  `reviewed` false. The mock cannot show `nothing_changed`, `turn_running`,
  `no_project`, `no_checks_available`, `mixed_authors` or `no_base_branch`.

## Tests

Rust (`completion::tests::session_gate`, `live_turn::tests`):

- uncommitted edits open a full gate with the planned build and test commands
- commits on a clean tree open a gate against the merge base
- a pushed branch level with `origin/<branch>` is not refused, and covers every
  commit since main
- a clean, merged checkout refuses `nothing_changed`
- a second request returns the open gate
- a full request supersedes an open checks-only gate
- a verified gate is reused for the same tree
- with one family only, a checks-only request opens
- a change with no build or test command records neither criterion, and a
  checks-only request refuses `no_checks_available`
- a passing checks-only gate never reports `reviewed`
- a review from another family marks the gate reviewed; a same-family pass on
  an older gate does not
- a running turn on the checkout refuses (status, active turn id, a session in
  a subdirectory); a verification worker does not block
- changes from two families refuse `mixed_authors`, and never route a reviewer
- another family on the same checkout counts as an author only after a turn
  since the base; an archived session with such a turn still counts
- a chat that switched harness counts every family it ran on (a runtime-change
  entry, a usage row's harness, a `provider.<id>` source); a switch before the
  base does not count
- a worker of a worker with no lease row counts; a read-only verification
  lease leaves it out
- a checkout with no base branch refuses `no_base_branch`, dirty or clean
- a verifier bound to the gate that settles failed closes it, once, and only
  when no other verifier is live
- a queued verifier that fails when dispatched closes its gate
- seeded attempt-binding property: 128 combinations of expected, failed,
  live and queued verifier associations (seed 91)
- the base resolver reads a remote not named origin, `init.defaultBranch`, and
  the local default branch with no remote
- a worker cannot ask; a chat without a project refuses, before `turn_running`
- a failed launch closes the gate, and the next request starts over
- a hand-started verifier is routed after its gate exists (implementer excluded)
- a low-risk self-recorded gate still routes to the only harness
- a launch that fails after self-recording closes its gate
- `api::verify_session_changes` launches one verifier and reuses its gate, and
  closes a gate whose verifier did not start
- a refusal writes no router decision or event
- existing completion gate tests stay green
- protocol round trips and the drift test

Vitest:

- the verdict title helper and the reviewed rule; "Review could not start"
- Verify stays on the All uncommitted view; a worker's Checks row says where it
  is verified
- the status wording and when the not-reviewed line shows
- Changes pane and overview actions: call, inline refusal, "Run checks only"
  for both reasons, status line, disabled while in flight and while verifying,
  committed-only divergence, worker chats get none
- the mock: reuse, worker refusal, `?mockVerifyNoReviewer`
- `ChangesPanel.test.tsx` still finds exactly one `button[aria-expanded]`

## Verification

- `cargo test -p bridge-protocol` after regenerating the artifacts.
- Focused Rust and Vitest runs.
- `bunx tsc -b`, `bun run lint`, the clippy ratchet and `bun run build`.
