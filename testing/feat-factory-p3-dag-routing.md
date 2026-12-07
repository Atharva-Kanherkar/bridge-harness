# feat-factory-p3-dag-routing — Test Contract

Bridge Factory P3: parallel DAG, stacking and stage routing. Issue #1361,
3 of 8 under epic #1351, after #1359 (#1368) and #1360 (#1369).

A run's tasks stop waiting on each other one by one. Independent tasks run
at the same time in lanes. A task whose parent has a verified head starts on
a branch stacked on the parent instead of waiting for a person to merge it.
When the parent merges or its base moves, Bridge rebases the child in a
fresh sandbox and asks for it to be verified again. Every model turn passes
a budget gate first and runs on the model profile its stage calls for.
Models propose; Rust decides what runs, where, and whether it may spend.

## Design decisions locked before code

- **The builder is a seam.** Nothing in Bridge writes a task's code inside a
  sandbox yet. The scheduler hands each dispatched task to a `TaskBuilder`
  and records what it reports (turns, log lines, head, base). This PR ships
  the scheduler, the integrator, the gate and the routing with a simulated
  builder in tests, as the issue's test plan asks. `bridged` does not start
  the scheduler until a real builder exists, so no run is moved by a builder
  that cannot build.
- **"Verified head" means verification passed.** A task that moves from
  `verifying` to `prOpen` records its `head_sha` as `verified_sha`. A child
  may stack on a parent only while the parent is `prOpen` and its head still
  equals its verified head. P4 (#1362) replaces how verification is decided,
  not this rule.
- **Stacking needs exactly one open parent.** A task is ready when every
  dependency merged, or when all but one merged and that one has a verified
  head in the same repository. Two open parents cannot share one branch, so
  a diamond's join waits until one side merges. A cross-repository
  dependency always waits for the merge.
- **A cancelled dependency cancels its dependents** (cascading), since they
  can never start.
- **Lanes are held by `running` and `verifying` tasks.** A task in `prOpen`
  waits on people and holds no lane. Caps: the run's effective policy
  `maxParallelTasks`, plus optional caps across runs for an organization and
  a project.
- **Re-verification is a new task edge `prOpen -> verifying`.** It does not
  use an attempt. The integrator takes it after it pushes a rebased head.
- **The integrator rebases with `git rebase --onto <target> <old base>`.** It
  replays only the task's own commits, so a squash-merged parent does not
  conflict with itself. It pushes with `--force-with-lease` so a push that
  raced it fails instead of clobbering. It retargets the pull request after
  the push, through the outbox.
- **Budgets are observe-only for now (checked before a turn, spent after it).**
  Scopes: run and initiative (lifetime), and team, organization and project
  limits (calendar month, UTC). Dimensions: USD, tokens (input plus output),
  wall-clock runtime. Reaching a limit or routing an unpriced model under a
  USD limit logs a `budget_exceeded` / `budget_unpriced` audit event
  (`enforced: false`) and a system task log line without blocking the turn,
  pausing the run, or opening a decision card. Billing-aware hard gating
  (separating subscriptions, local models, and metered API keys) is deferred
  to a dedicated follow-up.
- **Team, organization and project limits are rows in
  `factory_scope_limits`.** Syncing them from Bridge Cloud belongs to #1364
  and #1365. This PR reads them and has a store call to set them; no RPC
  writes them.
- **Stage routing uses the person's saved model profiles.** Shaping,
  Blueprint, security review and architecture review use the `planner`
  profile (strong tier). Build, lint fixes and rebase conflicts use
  `implementer`. Verification uses `verifier`. `routing_policy.rs` replays
  learned policies and is not consulted. `runtime_budget.rs` bounds idle
  provider processes, not spend, so wall-clock budgets live in
  `factory/budget.rs`.

## Functional Behavior

### DAG readiness and dispatch (`factory/dag.rs`, pure)

- `readiness(task, tasks)`:
  - every dependency `merged` -> `Ready { stacked_on: None }`;
  - every dependency but one `merged`, and that one in the same repository,
    `prOpen`, with `head_sha == verified_sha` and a branch -> `Ready {
    stacked_on: parent }`;
  - any dependency `cancelled` -> `Cancel`;
  - otherwise `Wait { open: [keys] }`.
- `plan(run, tasks, caps, active_elsewhere)` returns, in Blueprint order:
  - `promote`: pending tasks that became ready;
  - `cancel`: pending tasks whose dependency was cancelled;
  - `dispatch`: ready tasks to start, at most `cap - active` where `cap` is
    the smallest of the run, organization and project caps and `active`
    counts lanes held in that scope.
- Each dispatch carries a lane (`lane-N`, the smallest number no active task
  of the run holds), the branch `factory/<runId>/<key>`, the branch to start
  from (the parent's branch when stacked, else the run's base branch) and
  the pull request base (the same).
- The plan is deterministic and never dispatches a task whose dependencies
  are unmet, never exceeds a cap, and never gives two active tasks one lane.

### Store (`factory/store.rs`, migration 128)

- New task columns: `stacked_on`, `pr_base_branch`, `base_sha`,
  `verified_sha`, `integration_state` (`none | pending | conflict`),
  `integration_attempts`, `spent_microusd`, `spent_input_tokens`,
  `spent_output_tokens`. New run columns: `base_branch` (default `main`),
  `budget_runtime_seconds`, `spent_microusd`, `spent_input_tokens`,
  `spent_output_tokens`, `spent_runtime_ms`. Initiative: `spent_microusd`.
- New tables: `factory_spend` (one row per turn, unique `turn_id`),
  `factory_scope_limits` (`team | org | project`), `factory_task_log`
  (bounded per task).
- `schedule(run)` applies a plan in one transaction under the caller's
  lease: promotions, cascading cancels and dispatches (`ready -> running`
  with lane, branch and bases), each audited, one `run_changed`.
- The pending-to-ready gate uses `dag::readiness`, so a stacked child can be
  promoted and a task with an unverified parent cannot.
- `record_head(task, head, base)` stores the pushed head and the base it sits
  on. A new head on a `prOpen` task leaves it unverified.
- `verifying -> prOpen` stores `verified_sha = head_sha`; with no head it is
  refused (`head_missing`).
- `record_pull_request(task, number, url)`.
- Spend counters only grow; `spent_usd_cents` shown on runs and initiatives
  is `ceil(spent_microusd / 10_000)`.

### Stage routing (`factory/routing.rs`)

- `FactoryWorkStage`: `shaping`, `blueprint`, `securityReview`,
  `architectureReview`, `build`, `lintFix`, `rebaseConflict`, `verify`.
- `purpose_for(stage)` is the table above. `route(db, descriptors, stage)`
  resolves the saved profile (with its fallback) or refuses with
  `no_profile` when none is configured.

### Budget observation (`factory/budget.rs`)

- `check(scopes)` is pure: the first scope, in the order run, initiative,
  team, organization, project, whose spend has reached a limit in any
  dimension reports `{scope, dimension, limit, spent}`.
- `begin_turn(run, task, stage)`: refuses unless the run is running, any
  active lease is held, the task is live, and the stage routes to a model.
  Configured budgets and unpriced-model USD checks run in observe-only mode:
  a breach logs a `budget_exceeded` or `budget_unpriced` audit event
  (`enforced: false`) and a `system` task log line without pausing the run,
  opening a card, or refusing the permit.
- `finish_turn(permit, usage)` prices the usage with `usage_pricing`, writes
  one `factory_spend` row, and adds to the task, run and initiative counters
  in one transaction. The same turn twice is counted once.

### Integrator (`factory/integrator.rs`)

- `on_merged(parent)`: every task stacked on the parent is retargeted (its
  pull request base and start branch become the run's base branch, it is no
  longer stacked) and marked `integration_state = pending`.
- `on_branch_advanced(repo, branch, sha)`: every `prOpen` task whose pull
  request base is that branch and whose `base_sha` differs is marked
  pending.
- `on_head_changed(parent)`: children stacked on it whose `base_sha` differs
  are marked pending.
- `integrate(task)` for a pending `prOpen` task: prepares a fresh sandbox on
  the task's branch, fetches the target, runs `git rebase --onto`, and on
  conflict asks the `ConflictResolver` (each attempt a `rebaseConflict` turn
  through the budget gate) at most 3 times. Success pushes with
  `--force-with-lease`, records the new head and base, clears the state,
  moves the task `prOpen -> verifying`, queues `request_verification` and,
  when the base changed, `retarget_pull_request`. Exhaustion aborts the
  rebase, pushes nothing, sets `conflict`, and opens one `rebase_conflict`
  card. The sandbox is torn down every time.

### Scheduler (`factory/scheduler.rs`)

- `tick()`: for each run in `build` with overlay `running`, takes or renews
  the run lease, runs pending integrations, applies `schedule`, and starts
  one lane thread per dispatched task. A lane calls the builder, then moves
  the task `running -> verifying` (built, with a head) or `running ->
  failed`. Lanes report turns through the gate and log lines to
  `factory_task_log`.

### Automatic reviews (`reviews/auto.rs`)

- A pull request whose repository and number, or whose head, belongs to a
  factory task that is `running`, `verifying` or `prOpen` in a run that has
  not finished is not reviewed automatically. Other pull requests are
  unchanged.

### Protocol 1.88

- `factory/run_cockpit { runId }` -> the run, its tasks (with the new
  fields), lanes (cap and holders), stage routes, spend per scope against
  its limits, and open decisions.
- `factory/task_log { taskId, afterSeq?, limit? }` -> lines after `afterSeq`.
- `factory/run_start` accepts `baseBranch` and `budgetRuntimeSeconds`.
- Event `factory/verification_requested { runId, taskId, headSha }`.
- All additive over 1.86.

### Run Cockpit (`src/components/factory/RunCockpit.tsx`)

- Lanes: one column per lane with its task, plus queued and finished
  tasks; each task card shows key, title, state, repository badge, stacked
  indicator ("on <parent>"), attempt counter `n/max`, and an integration
  badge when pending or in conflict.
- Stage strip: the run's stages with the current one marked.
- Spend meter: USD, tokens and runtime against the tightest limit; warning
  at 80% or more, exhausted at 100%.
- Pause, Resume and Stop call the existing RPCs; Stop asks to confirm.
- Log drawer: selecting a task opens its log, which follows new lines.

## Unit Tests

- `dag_tests.rs`: readiness for merged, stacked, unverified parent, two open
  parents, cross-repository parent, cancelled parent; diamond DAG order;
  run, organization and project caps; lane reuse; branch names; a
  three-task DAG dispatches both roots first, then stacks the child.
- `machine_tests.rs`: `prOpen -> verifying` allowed without an attempt.
- `store_tests.rs` (P3 part): migration columns; `schedule` audit and
  notify; stacked promotion through the gate; `verified_sha` on `prOpen`;
  `head_missing`; spend ceil to cents.
- `routing_tests.rs`: every stage's purpose; resolution against saved
  profiles; `no_profile`.
- `budget_tests.rs`: each scope and dimension detected by `check`; order of
  scopes; monthly window; observe-only `budget_exceeded` and
  `budget_unpriced` audit + task log without pausing or opening cards;
  `finish_turn` idempotent; paused run still refused.
- `integrator_tests.rs`: plans for merge, base advance and head change; real
  git rebase through a local worktree sandbox after a squash merge;
  conflict resolved on the second attempt; retry exhaustion; observe-only
  budget breach mid-resolution; push raced by another push fails safely.
- `scheduler_tests.rs`: the issue's acceptance 1 and 2 end to end with a
  simulated builder: both roots inside `build` at once, the child stacked on
  the verified parent, parent merge, rebase, retarget, re-verification
  event.
- `reviews/auto_tests.rs`: an active factory task's pull request is not
  started; a finished task's is.

## Integration / Functional Tests

- `bridged` dispatch: `factory/run_cockpit` and `factory/task_log` answer
  for an owned run and `not_found` for another owner's.
- `bridge-protocol`: method registry, handshake 1.88, schemas regenerated.

## Smoke Tests

- `cargo test -p bridge-core --lib factory::` and `reviews::auto`.
- `bun run build`, `bun run lint`, `node scripts/clippy-ratchet.mjs`.

## E2E Tests

- The scheduler simulation above is the end-to-end run of a DAG with real
  SQLite and real git. A live agent build is out of scope (no builder yet).

## Frontend Tests

- `RunCockpit.test.tsx`: lanes and queued tasks render; stacked indicator
  and repository badge; attempt counter; spend meter normal, warning and
  exhausted; pause, resume and stop call the API; the log drawer loads and
  appends lines.

## Mutation and fuzz

- Mutation testing is dropped: the owner decided mutation and fuzz runs are
  not worth their time by default. The fuzz target below stays, since it
  was already written.
- Fuzz the DAG planner with arbitrary task graphs and caps, asserting the
  plan invariants.

## Manual Tests

- Screenshots of the Run Cockpit with fixture data, light and dark.
