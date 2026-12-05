# feat-factory-p1-core — Test Contract

Bridge Factory P1: the owner-scoped control plane foundation. Issue #1359,
1 of 8 under epic #1351. Plan note: `bridge://p/01a244c6-3160-7432-81af-d8863759eca1`.

Models propose; Rust decides. Free-form prose never advances a run. Every
state change, rejection and side effect is written in one SQLite transaction
with an audit event, and side effects leave through an outbox that survives a
`bridged` restart without repeating itself.

## Functional Behavior

### Schema (migration 126, `factory::store::install_store`)

- Seven tables: `factory_initiatives`, `factory_runs`, `factory_revisions`,
  `factory_tasks`, `factory_decisions`, `factory_outbox`,
  `factory_audit_events`, with the columns listed in the issue.
- Every table carries `owner_id TEXT NOT NULL` and `org_id TEXT` (nullable).
  This extends the issue's column lists for revisions, tasks, decisions and
  outbox, following its "every table" design decision, so Cloud can filter by
  tenant without joins.
- Additions the mechanisms need: `factory_runs.policy_json` (the effective
  policy the run was started under, hashed into `policy_hash`),
  `factory_outbox.lease_holder` and `lease_expires_at` (claim leases), and
  `factory_audit_events.seq` (chain order, `UNIQUE(owner_id, seq)`).
- Enum columns carry `CHECK` constraints. `factory_outbox.idempotency_key` is
  `UNIQUE`. `factory_tasks` has `UNIQUE(run_id, key)`.
- The migration is idempotent (`CREATE ... IF NOT EXISTS`) and
  `LATEST_SCHEMA_VERSION` becomes 126.

### Owner scope

- A solo run binds the personal owner: the signed-in person's `kind='person'`
  row in `sync_owners` (its `org_id`, `NULL` for an unmanaged person), or the
  local personal owner `local:person` with `org_id = NULL` when signed out.
- Every store read and write takes an `OwnerScope` and filters by `owner_id`.
  Owner B reading, changing, approving, resolving or listing owner A's rows
  gets "not found" or an empty list, never A's data.
- A run inherits `owner_id`/`org_id` from its initiative.

### State machine (`factory::machine`, pure)

- `AutonomyTier` L0 < L1 < L2 < L3 < L4. `RiskClass` low < medium < high <
  critical. `RunStage`: shaping, prototyping, blueprint, build, verify,
  integrate, done. `RunOverlay`: running, paused, stopped, failed.
  `TaskState`: pending, ready, running, verifying, prOpen, merged, failed,
  cancelled.
- Stage edges, and only these: shaping → prototyping | blueprint;
  prototyping → blueprint; blueprint → build (needs an approved, pinned
  Blueprint); build → verify; verify → integrate | build; integrate → done.
- `Advance` while paused, stopped or failed is rejected (`run_not_running`).
  Anything on a stopped/failed run or a done run is rejected (`run_terminal`),
  except reads.
- `Pause` running → paused; `Resume` paused → running; `Stop` any
  non-terminal → stopped; `Fail` any non-terminal → failed.
- `SetAutonomyTier`: an agent or system actor may only lower the tier
  (`self_promotion` otherwise); a person may raise it up to the run's policy
  ceiling (`tier_above_policy` otherwise). Starting a run above the ceiling
  is rejected the same way.
- `ApproveBlueprint` only in the blueprint stage, only once per run
  (`blueprint_already_approved`), only for a `blueprint` revision of that run.
- Task edges: pending → ready | cancelled; ready → running | cancelled;
  running → verifying | failed | cancelled; verifying → prOpen | failed |
  running; prOpen → merged | failed | cancelled; failed → ready only while
  `attempt < max_attempts` (`attempts_exhausted` otherwise); merged and
  cancelled are terminal.
- Every rejection has a stable snake_case `code()`.

### Prototypes and Blueprints (`factory::blueprint`)

- An agent message is scanned for fenced blocks whose info string is exactly
  `bridge-factory-prototype` or `bridge-factory-blueprint`. Zero blocks of the
  expected kind → `missing_block`; two or more → `ambiguous_block`. Prose
  outside the block is ignored.
- Block JSON over 256 KiB → `too_large`. Unknown fields at any level →
  rejected (`deny_unknown_fields`). `version` must be 1.
- Prototype take: `{version, title, summary, approach, tradeoffs[],
  estimatedTasks}`.
- Blueprint: `{version, title, goal, summary, acceptanceCriteria[],
  outOfScope[], tasks[{key, title, description, repo?, risk, dependsOn[],
  acceptance[]}]}`. 1..=200 tasks. Keys match `[a-z0-9][a-z0-9_-]{0,63}` and
  are unique. `dependsOn` names existing keys, no self edge, no duplicates.
  A cycle is rejected (`cyclic_dependencies`) naming the keys on it.
  Titles are non-empty after trimming and bounded.
- Canonical JSON: the validated struct, object keys sorted, no whitespace,
  array order kept. `sha256` is the lowercase hex SHA-256 of those bytes.
  Re-ordering JSON keys or whitespace in the agent's block gives the same
  hash; changing any value gives a different one.
- Each revision stores rendered Markdown (title, goal, acceptance criteria,
  task table with risk and dependencies, the SHA-256 in a footer).

### Revisions and approval (`factory::store`)

- Prototype takes may be recorded in shaping or prototyping, any number of
  them; recording the first take in shaping moves the run to prototyping.
  Blueprint revisions may be recorded in shaping, prototyping or blueprint;
  recording one before the blueprint stage moves the run to blueprint.
- `approve_blueprint(run, revision, expected_sha256)` recomputes the hash from
  the stored canonical JSON, refuses a mismatch with either the stored or the
  expected hash (`sha_mismatch`), re-validates the document, pins
  `blueprint_revision_id`, stamps `approved_by`/`approved_at`, and expands one
  `factory_tasks` row per Blueprint task in the same transaction (ready when
  it has no dependencies, pending otherwise, `attempt = 0`,
  `max_attempts = 3`). A failed approval writes no tasks and no pin.

### Transitions, audit and outbox

- `apply_command` loads the run, runs the reducer, and in one transaction
  writes the new state, an audit event and the outbox rows it implies
  (`notify_run_changed` for every accepted change). A rejection writes a
  `transition_rejected` audit event with the code and commits it, then
  returns the error. The run row does not change.
- Audit events chain per owner: `seq` 1, 2, 3...; `prev_hash` is the
  previous event's `event_hash` (64 zeros for the first);
  `event_hash` = SHA-256 of the canonical JSON of the event's fields.
  `verify_audit_chain(owner)` returns the count, or the first broken `seq`
  when a payload, hash, or order was edited or a row deleted.
- Outbox: `enqueue` is `INSERT OR IGNORE` on the idempotency key (a repeat
  is a no-op that reports it). `claim_due(worker, now, lease)` takes pending
  rows that are due plus claimed rows whose lease expired, sets the lease,
  increments `attempts`, and returns each row with that attempt as its fence.
  `ack` and `retry` succeed only for the current holder at the current
  attempt (`lease_lost` otherwise). `retry` backs off exponentially (capped)
  and parks the row as `dead` after `max_attempts`.
- Run lease: `acquire_run_lease(holder, now, ttl)` succeeds when free, when
  the holder renews, or when the lease expired (a `lease_takeover` audit
  event names the previous holder). A live lease held by someone else is
  refused (`lease_held`). A transition that names a lease holder is refused
  unless that holder owns a live lease.

### Decisions

- `create_decision` stores the question, options, recommendation, required
  role and approvers, writes an audit event and a `notify_decision_created`
  outbox row. `resolve_decision` needs an answer that is one of the options,
  refuses a second answer (`already_answered`), refuses an actor outside a
  non-empty `required_approvers` list (`not_an_approver`), and audits.

### Policy merge (`factory::policy_merge`)

- Layers in precedence order Platform > LockedOrg > Team > Repo > Blueprint >
  Agent; each kind at most once and in that order (`layer_out_of_order`).
- Constraints: `maxAutonomyTier`, `maxBudgetUsdCents`, `maxBudgetTokens`,
  `maxParallelTasks`, `maxAutoMergeRisk`, `requireHumanBlueprintApproval`.
  Tighter means lower for the maxima and `true` for the requirement.
- Merge starts from the platform defaults. A layer may set a field equal to
  or tighter than the effective value; a looser value fails the whole merge
  (`loosening`) naming the layer, the field and the layer that set it.
- `EffectivePolicy` records which layer set each field; `policy_hash` is the
  SHA-256 of its canonical JSON.

### Service and wire (`factory::mod`, protocol 1.84)

- Methods: `factory/initiative_create`, `factory/initiative_list`,
  `factory/initiative_get`, `factory/run_start`, `factory/run_get`,
  `factory/run_list`, `factory/run_pause`, `factory/run_resume`,
  `factory/run_stop`, `factory/blueprint_approve`,
  `factory/decision_resolve`. Params refuse unknown fields.
- Events: `factory/run_changed`, `factory/decision_created` (transient
  refetch hints), published by the outbox handler.
- The outbox handler is idempotent per key: `notify_*` publishes the event;
  `materialize_note` finds a Notes page tagged with the revision id before
  creating one, then records `notes_page_id`.

### Review round 1 additions (PR #1368)

These tighten the rules above after review; where they differ, they win.

- Reducer: at L0 and L1 only a person advances a stage
  (`stage_needs_person`); only a person resumes a paused run
  (`resume_needs_person`); a Blueprint is approved only on a running run,
  and only by a person when policy says so or the tier is L2 or lower.
  Missing approval is reported before the person check.
- Recording a prototype take or Blueprint moves the run into the matching
  drafting stage at any tier, along the stage edges. The run's state (finished,
  paused, wrong stage, lease) is checked before the reply is parsed, and
  every recorded revision queues `notify_run_changed`.
- Task edges add verifying → cancelled and failed → cancelled. Verifying →
  running is a rework and spends an attempt like failed → ready. A task moves
  forward only on a running run (any task may be cancelled after a stop or
  pause), and pending → ready needs every dependency merged
  (`dependencies_open`).
- Run leases carry an epoch that changes with each new holder. A caller
  naming a lease must hold it live at its epoch; an agent or system caller
  naming none is refused while another worker's lease is live
  (`lease_held`); a person may act regardless. Revisions, approvals, task
  moves and decisions check the lease like commands do. No lease is taken on
  a finished run, with an empty holder or a non-positive ttl.
- Decisions: with no approvers named only a person answers; a required role
  must be held (every role on the person's own personal owner, else the
  synced `sync_owners.role`); finished runs take no new decisions or answers;
  recommended answers and roles are trimmed; at most 20 well-formed
  approvers.
- `start_run` caps the budget by the initiative's budget too, validates
  `projectId`, `trailId` and `workflowRef`, and every row it and later calls
  write carries the run's own `org_id`.
- Policy: `maxParallelTasks = 0` is refused (`zero_limit`).
- Blueprints: repository parts start with a letter or digit and never end in
  `.git`. Rendered pages escape structural Markdown in agent prose, so the
  only rule on the page is the one above the real SHA-256 footer; headings
  are not table-escaped.
- Outbox: idempotency keys are unique per owner; an idle outbox takes no
  write lock; spent abandoned rows are parked before the batch is chosen; a
  drain takes batches until none are due and stamps each ack or retry when it
  happens; done rows older than 7 days are pruned. Recording a Notes page
  needs the live outbox claim and only fills an empty slot; a page made by an
  attempt that lost its claim, or lost the race, is discarded.
- Service: calls no longer drain the outbox inline; they wake a named
  background worker that stops when the core's event bus closes. A
  signed-in person whose personal owner has not synced is refused
  (`owner_pending`). Wire refusals carry `data.reason` with the stable code.

## Unit Tests

`factory/machine_tests.rs`
- `every_stage_pair_outside_the_edge_list_is_rejected` (exhaustive 7x7).
- `advance_to_build_without_an_approved_blueprint_is_rejected`.
- `advance_while_paused_or_terminal_is_rejected`.
- `agent_cannot_raise_tier_but_can_lower_it`.
- `person_cannot_raise_tier_above_the_policy_ceiling`.
- `approve_blueprint_outside_blueprint_stage_or_twice_is_rejected`.
- `every_task_state_pair_matches_the_edge_list` (exhaustive 8x8) and
  `failed_task_retries_only_below_max_attempts`.
- `rejection_codes_are_stable_and_unique`.

`factory/blueprint_tests.rs`
- `parses_one_blueprint_block_and_ignores_prose`.
- `missing_and_ambiguous_blocks_are_rejected`.
- `unknown_fields_are_rejected_at_every_level` (top, task, prototype).
- `cyclic_dependencies_are_rejected_naming_the_cycle` (2-cycle, 3-cycle,
  self edge), `unknown_dependency_and_duplicate_key_are_rejected`.
- `invalid_keys_counts_versions_and_sizes_are_rejected`.
- `sha256_ignores_key_order_and_whitespace_but_not_values`.
- `markdown_names_every_task_and_the_sha`.

`factory/policy_merge_tests.rs`
- `repo_can_tighten_l2_to_l1`, `repo_cannot_loosen_l2_to_l3`.
- `every_field_tightens_and_refuses_loosening` (one case per field).
- `layers_out_of_order_or_repeated_are_rejected`.
- `provenance_names_the_tightest_layer` and `hash_is_stable_and_sensitive`.

`factory/store_tests.rs`
- `migration_creates_every_table_with_owner_columns` and
  `migration_is_idempotent`.
- `solo_run_binds_the_personal_owner_with_null_org` and
  `another_owner_sees_nothing`.
- `multiple_prototype_takes_are_stored`.
- `approving_pins_the_sha_and_expands_tasks`,
  `approval_with_a_wrong_or_tampered_sha_writes_nothing`,
  `approving_a_prototype_take_is_rejected`.
- `rejected_transition_is_audited_and_leaves_the_run_unchanged`.
- `audit_chain_verifies_and_detects_edits_deletes_and_reorders`.
- `outbox_enqueue_is_idempotent_by_key`, `stale_holder_cannot_ack_after_takeover`,
  `retry_backs_off_then_parks_dead`.
- `run_lease_refuses_a_live_holder_and_takes_over_an_expired_one`.
- `decision_answer_must_be_an_option_and_only_once`.

## Integration / Functional Tests

- `crash_mid_transition_leaves_nothing_behind`: on a file database, a
  transition transaction is dropped before commit; reopening shows the old
  stage, no audit row and no outbox row; replaying it produces exactly one of
  each.
- `restart_mid_outbox_dispatch_completes_exactly_once`: two connections on the
  same file stand in for the old and new daemon. Worker A claims and performs
  the effect, then dies before ack. Worker B is refused while A's lease is
  live, claims after expiry, the idempotent handler sees the effect by key
  and does not repeat it, and B acks. A's late ack fails with `lease_lost`.
  The effect sink records exactly one application per key; every row ends
  `done`.
- Service tests over `BridgeCore::for_tests`: run start → record blueprint
  from agent text → approve over the API → tasks listed in `run_get`;
  draining the outbox publishes `FactoryRunChanged` and creates one Notes
  page per revision even when drained twice or after a simulated crash
  between page creation and recording.
- `bridged` dispatch: each `factory/*` method round-trips, and a payload with
  an unknown field is refused.

## Smoke Tests

- `cargo test -p bridge-core factory::` green.
- `cargo test -p bridge-protocol` green after regenerating artifacts
  (drift test).
- `cargo test -p bridged dispatch` green for the factory arms.

## E2E Tests

N/A: no UI in this PR (the cockpit and inbox are #1361 and #1364). The
`bridged` dispatch tests are the end-to-end wire check.

## Fuzz and mutation

- New fuzz target `factory_blueprint`: arbitrary bytes as agent output through
  `parse_blueprint` / `parse_prototype`; a parse that succeeds must
  re-canonicalize to the same hash and have an acyclic, closed dependency
  graph. Never panics.
- `cargo mutants --in-place` over `src/factory/`; every non-equivalent
  surviving mutant gets a test.

## Manual / cURL Tests

With a running `bridged` (token from the data dir), over the socket:

```bash
bridge rpc factory/initiative_create '{"title":"Ship onboarding","goal":"New users reach a first chat in 60s"}'
bridge rpc factory/run_start '{"initiativeId":"<id>","autonomyTier":"l1"}'
bridge rpc factory/run_get '{"runId":"<run>"}'          # stage shaping, overlay running
bridge rpc factory/run_pause '{"runId":"<run>"}'        # overlay paused
bridge rpc factory/run_start '{"initiativeId":"<id>","autonomyTier":"l1","bogus":1}'  # refused
```

If the CLI has no raw `rpc` verb, the `bridged` dispatch tests stand in.
