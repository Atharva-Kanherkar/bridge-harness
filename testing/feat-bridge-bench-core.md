# Test contract: Bridge Bench, runtime half

Locked before implementation. The desktop surface has its own contract on its
own branch.

## Goal

Turn chats that already ended well into benchmark tasks, replay them against a
chosen model in an isolated copy of the repository, grade the result with
labelled evidence, and report it. Everything is local; the only traffic is the
model calls the person starts.

## Functional expectations

### Mining (`bench::mining`)
- Only top-level repository chats are considered. Incognito chats, worker and
  child sessions, and internal sessions never appear, not even as excluded.
- A chat becomes a task only with a start commit, a self-contained request and
  an accepted outcome.
- Accepted outcomes, in order of preference:
  - `pull_request`: exactly one merged pull request the chat itself opened or
    worked on, whose merge is on the default branch. Start is the point the
    branch left the default branch, reference is the pull request's head.
  - `chat_snapshots`: the chat's own start and end snapshots, limited to the
    paths it touched, when a verified proof exists or a default-branch commit
    kept that content.
- Every excluded chat carries exactly one reason: `no_start_state`,
  `no_outcome`, `reverted`, `abandoned`, `non_git`, `needs_outside_context`,
  `several_changes`.
- A start or reference commit that Git no longer has excludes the chat. It
  never fails the whole call.
- A change reverted within 7 days of landing is excluded as `reverted`.
- The same chat and commits always produce the same task id.
- Request text is redacted before it is stored.
- Slow Git work never holds the database lock.

### Isolation (`bench::replay`)
- The replay runs in a new repository holding the start commit and nothing
  newer: no remote, no other branches, no tags, no reflog.
- The agent's sandbox cannot read the person's checkout, its Git directory,
  its other worktrees, provider transcripts, or SSH and GitHub credentials.
  `GH_TOKEN`, `GITHUB_TOKEN` and `SSH_AUTH_SOCK` are not in its environment.
- The person's checkout is byte-identical before and after a run (content
  stamp).
- The copy is deleted after success, failure, cancel and panic. Startup removes
  copies left by a crash and marks their runs `interrupted`.
- Harnesses that cannot run inside the sandbox are refused before any spend.

### Replay
- The request is sent as the person wrote it. When the original chat had
  follow-ups, a simulator from another model family answers, limited to the
  original turn count plus 2. Each follow-up it sends counts as corrective.
- A simulator reply that is malformed ends the conversation. It never invents
  a message.
- Cancel stops the agent process within 5 seconds.
- The run stops at `budgetCents`. The check happens after every usage report.
  Remaining tasks are not started.
- An agent or sandbox failure is `infra_error`, never `unresolved`.
- Lookups outside the sandbox's control (web fetch, web search, `gh`, `curl`,
  `git fetch`) are counted and reported on the result.

### Grading (`bench::grade`)
- `checks`: the repository's own checks for the changed paths.
- `hidden_tests`: test files from the accepted change, applied to the replay.
- `reference_review`: a judge from a different model family.
- `checks` and `hidden_tests` only count when the same commands first pass on
  the accepted change in the same sandbox. Otherwise the tier is
  `unavailable` with a reason.
- Any failed tier makes the result `unresolved`. `resolved` needs at least one
  passing tier and no failing tier. No usable tier is `infra_error`.
- An empty replay diff is `unresolved`.
- The result carries the strongest tier that ran. No wording or field says
  "proved", and the wire refuses `proved` as a tier and as a verdict.
- `proof` (experimental, `benchProof`, off by default): runs last and only when
  nothing has failed. A judge of another family writes tests from the request
  and never gets the accepted change. A test whose quote is not in the person's
  messages, or whose path is unsafe or taken, is refused. Passing on the
  accepted change and failing on the replay is `counterexample`, which overrides
  every pass. No usable test is `unavailable`, and the earlier verdict stands.
- A judge reply that is not valid JSON, or that asserts a pass without reasons,
  does not count as a pass.

### Report (`bench::report`)
- Totals equal the sum of the results. Infra errors are counted separately and
  excluded from the success rate.
- Runs are comparable only with the same task ids, start stamps, grader
  version and judge model.

### Estimate and start
- The estimate comes from each chat's own recorded tokens priced at the target
  model. A chat without recorded usage uses the median of the others.
- A model Bridge cannot price is refused unless the harness reports its own
  cost.
- `start_bench` refuses: no tasks, more than 50 tasks, unknown task ids, an
  unavailable harness, a harness that cannot run isolated, a budget of 0, a
  second run while one is in flight, and less than 5 GB of free disk space.

## Unit tests
- `bench::mining`: each outcome signal, each exclusion reason, a missing start
  commit, a merge commit versus a squash, the id is stable, redaction,
  incognito and child sessions absent.
- `bench::replay`: copy contents, checkout unchanged, cleanup on success,
  failure, cancel and panic, simulator cap, budget stop, cancel time, env scrub,
  sandbox denies the hidden paths (macOS runs the real sandbox).
- `bench::grade`: each tier alone and every combination, judge never shares a
  family with the model, malformed judge replies.
- `bench::report`: totals, percentages, comparability.
- Property tests: totals equal the sum; adding a failing tier never turns
  `unresolved` into `resolved`; a stamp of an unchanged tree is stable.
- Store: the migration applies to the previous schema, rolls back whole, and
  the rows round-trip.
- Protocol: `bench` methods round-trip, generated artifacts are current.

## Integration tests
- A scripted agent drives a whole run on a real temporary repository: mine,
  estimate, start, replay, grade, report.
- Startup recovery after a simulated crash.
- Known-answer set in `testing/fixtures/bench/`: at least 30 recorded gradings
  with planted outcomes. Agreement at least 95%, and 0 false `resolved` on a
  task planted wrong.
- Fuzz targets `bench_mining`, `bench_grade`, `bench_wire`, 300 s each, no
  crash, hang or OOM.

## Smoke and live
- `bridge bench --json` against a scratch data directory.
- One live replay on a small repository with a real model.

## Not covered here, and said so in the pull request
- How often the search blames a correct replay. That needs paid runs.
- Router label export.
- Mutation testing.
- Repeated-run flip rate and the judge and simulator eval rates, which need
  many paid runs.

## Manual check
```bash
bridge bench --json --workspace <id> --candidates
bridge bench --json --workspace <id> --harness claude --model <id> --limit 1 --budget-cents 200
```
