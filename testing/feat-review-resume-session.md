# feat/review-resume-session: Test Contract

A re-review of a pull request continues with the reviewer that looked at it before, and
remembering earlier reviews is the default. Builds on incremental re-review
(`feat-review-auto-incremental.md`) and changes two of its decisions: `incremental` is on by
default, and a re-review may resume a kept transcript.

## Scope decisions

- **One kept session per PR and harness.** After a finished pass on Claude or Codex, Bridge keeps
  that session's one transcript file in `<data dir>/review-sessions/`, replacing the one before.
  Nothing else of the sandbox is kept: no credentials, no config.
- **A re-review resumes it; a full review never does.** The transcript is copied into the pass's
  own read-only sandbox, so authority is the same as a fresh reviewer's.
- **Resuming is best effort.** When the session cannot be continued, the same pass runs fresh with
  the stored findings. A usage limit, a sign-in problem, a busy provider, the wall clock and the
  tool cap are not retried fresh: a fresh session would meet the same.
- **Only this pass is billed to this pass.** What the resumed session spent before is not counted
  again.
- **The same head can be re-reviewed with memory** (a second look): the whole change, the earlier
  findings, no patch of new commits.
- **`fresh` wins over the setting.** `true` is a full review with no memory, `false` a re-review;
  absent follows the setting.
- **Out of scope.** OpenCode and ACP agents start fresh, with the stored findings. A draft never
  posted is still not a baseline.

## Unit tests

- `reviews::kept`: a Claude and a Codex transcript round-trip into a new home, Claude's under the
  new checkout's folder; a newer save replaces the older; a linked, missing or oversized
  transcript is refused and leaves nothing; an expired one is not offered and is swept; PRs and
  harnesses never share one; other harnesses keep none.
- `reviews::session`: a re-review resumes the kept session and says what changed; a full review
  does not; a session that will not continue runs fresh in the same pass and both attempts are
  metered; a usage limit is not run twice; a session of a newer head is not resumed; usage a
  resumed session replays before its turn is not counted.
- `reviews`: the default, the setting and `fresh` decide the baseline; the same head is a second
  look.
- `reviews::prepare`: a second look writes prior findings and no patch.
- `store`: migration 148 turns the setting on in a stored record once, and adds the pass column.
- `bridge-protocol`: 1.127 is additive over 1.126.

## Frontend tests

- The PR shows when it was last reviewed and how many commits came since; Re-review and Fresh
  review start with the last review's harnesses and the right `fresh`; the line hides while a
  review is under way.
- A pass that continued says from which commit.
- The setting shows on by default and turns off.
