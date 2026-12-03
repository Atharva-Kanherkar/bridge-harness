# feat-sync-memory — Test Contract

First PR of slice C6 of the Bridge Cloud epic (#1223), issue #1229: opt-in sync
for "About me" memory (`memory` collection). Workflow definitions land in the
second PR of #1229.

No Cloud API or protocol schema change is needed: the API already accepts any
valid collection name, and `sync/sync_status` already returns every registered
collection dynamically.

## Functional Behavior

### Schema & local change log (migration 119)

- `memory_records.synced_from_remote INTEGER NOT NULL DEFAULT 0`: marks rows
  written or updated by a cloud sync pull, so local-only background jobs
  (consolidation, dreaming) never treat a pulled record as a new local change.
  Local writes leave it at `0`.
- Triggers in `cloud_sync/store.rs` maintain `sync_local_changes` for the
  `memory` collection (`layer = 'memory'` and `scope_key = 'account:local'`):
  - `sync_log_memory_insert`: AFTER INSERT ON `memory_records` WHEN
    `NEW.layer = 'memory' AND NEW.scope_key = 'account:local'`.
  - `sync_log_memory_update`: AFTER UPDATE ON `memory_records` WHEN
    `((NEW.layer = 'memory' AND NEW.scope_key = 'account:local') OR (OLD.layer = 'memory' AND OLD.scope_key = 'account:local'))`
    and at least one synced column changed (`layer`, `scope_key`, `kind`,
    `body`, `status`, `provenance`, `supersedes`, `superseded_by`, `valid_from`,
    `valid_to`, `conflict_group`, `created_at`). Updating local-only columns
    such as `last_used_at`, `confidence_bps`, `rationale`, `source_session_id`,
    `expires_at`, or `outcome_score` logs nothing.
  - `sync_log_memory_delete`: AFTER DELETE ON `memory_records` WHEN
    `OLD.layer = 'memory' AND OLD.scope_key = 'account:local'`.
- Existing installs upgrading to migration 119 have no `sync_collections` row
  for `memory`, so `memory` starts off and queues nothing.

### `memory` collection (schema 1)

- Collection name: `"memory"` (valid cloud collection name, referable by O3
  organization policy).
- Source: `memory_records` where `layer = 'memory'` and
  `scope_key = 'account:local'`. Mapped to cloud `scope_key = "account"`.
  Records in any other scope (e.g. `workspace:*`, `project:*`) or layer
  (`taste`) are never queued.
- What travels:
  - `active`: travels as a record.
  - `superseded` and `expired` (retired): travel as history records only when
    they ever held (`valid_to IS NOT NULL` and `valid_to != valid_from`).
  - `deleted` (forgotten): travels as a tombstone (`payload: None`).
  - `proposed`, `rejected`, and swept/merged proposals with an empty interval
    (`valid_to == valid_from`): never leave the device.
- Payload fields: `kind`, `body`, `status`, `provenance`, `supersedes`,
  `superseded_by`, `valid_from`, `valid_to`, `conflict_group`, `created_at`.
  Never: `source_session_id`, `confidence_bps`, `rationale`, `expires_at`,
  `last_used_at`, `memory_evidence`, `path_globs`, `outcome_score`, `pinned`,
  `paused_reason`, transcript text, paths, or tokens.
- Validation on pull (`apply_record`):
  - `scope_key` must be `"account"`.
  - `kind` must be a valid memory kind (`preference`, `fact`, `decision`,
    `constraint`).
  - `body` must pass `memory_ledger::require_body` (non-empty, within
    `MAX_MEMORY_BODY_CHARS`, no credentials/secrets).
  - `status` must be `active` (with `valid_to == None`), or `superseded` /
    `expired` (with `valid_to == Some(t)` where `t != valid_from`). `proposed`,
    `rejected`, `deleted`, `paused`, or unknown statuses are refused.
  - `provenance` must be non-empty, <= 64 chars, lowercase ASCII / digits /
    `_` / `:` / `-`.
  - `supersedes` and `superseded_by` (when present) must pass `valid_record_id`.
  - `valid_from`, `valid_to` (when present), and `created_at` (when present;
    defaults to `valid_from` if absent) must parse as RFC3339 timestamps.
  - `conflict_group` (when present) must be non-empty printable text <= 128
    chars with no control characters.
  - Unknown extra JSON fields from newer Bridge versions are ignored.
  - Invalid payloads return `Applied::Refused` with a plain-English reason; the
    rest of the page still applies.
- Applying through `memory_ledger.rs` (never raw SQL in `cloud_sync/memory.rs`):
  - A newly inserted pulled record keeps its id and writes with
    `synced_from_remote = 1`; updating an existing row preserves its origin flag
    so a Mac's own memories stay eligible for local dreaming and retention. An
    unchanged echo skips writing and emits no `MemoryChanged` event.
  - Never touches a row with the same id on the `taste` layer (`Applied::Refused`).
  - Scope budget (`maxRecords`) holds: if applying a pulled `active` memory
    would grow `held_records("account:local")` past `max_records`, defer it with
    `Applied::Deferred` naming the budget, evict nothing, and hold the
    collection's cursor before that record so later passes retry it once space
    opens (after forgetting or raising `max_records`). Updates to an
    already-active record, history (`superseded`/`expired`), or an active pull
    that closes a local active record (same conflict group, `supersedes` an
    active local record, or folds an unsynced duplicate) do not grow the scope
    and are allowed at budget.
  - Conflict groups keep their rule of at most one active member using a
    deterministic order computable identically on every Mac (explicit
    `supersedes` first, then later `valid_from` instant, then larger `id`): a
    winning pulled `active` member closes weaker local active peers in the same
    `conflict_group` as `superseded` (`superseded_by = pulled_id`, contiguous
    `valid_to`, FTS updated, `synced_from_remote = 1`), while a weaker pulled
    member is applied as already `superseded` by the local survivor so
    concurrent edits converge to one active member everywhere.
  - A pulled `active` memory whose `supersedes` names a local active memory
    closes that predecessor as `superseded`.
  - An unsynced local active memory with the same normalized text as a pulled
    active memory folds into the pulled record (`superseded_by = pulled_id`),
    avoiding duplicates across two Macs. Already-synced twins are left alone.
  - Applying a pulled `expired` (retired) record for a local active record goes
    through `memory_ledger::retire`.
  - Applying a tombstone goes through `memory_ledger::forget_synced_memory`
    (using `memory_ledger::forget` for active rows) and leaves `taste` rows
    untouched.
  - `Collection::applied(core)` publishes
    `CoreEvent::MemoryChanged { scope_key: "account:local" }` when a page wrote
    any memory record.

### Local-only extraction, consolidation, dreaming, and unused-memory sweeps

- `memory_consolidation::changed_since_last_dream` considers only local records
  (`synced_from_remote = 0`) and local retention sweeps: pulling new memories or
  updates from another Mac never triggers `enqueue_nightly` or
  `enqueue_when_full`.
- `memory_dream::dream_records` reads only local records
  (`synced_from_remote = 0`), so dreaming/consolidation never operates on pulled
  records.
- `memory_retention::sweep_unused` selects only local records
  (`synced_from_remote = 0`), so a quiet receiving Mac never retires a memory
  still used on its origin Mac; only the origin Mac retires unused memories and
  syncs that retirement.
- Extraction (`memory_extraction::enqueue_after_turn`) triggers only after local
  chat turns, never on a pulled memory.

### Waking, hosts, and C4 Account page

- `api::save_memory_record` and chat `/pin` & `/unpin` (`live_turn.rs`) call
  `cloud_sync::notify_local_change(core)` (alongside existing calls in `forget`,
  `supersede`, `approve`, `review_batch`, `restore`).
- `worker::builtin_collections()` registers `Memory` alongside `Settings` and
  `TasteRules`. Both hosts (`bridged`, Tauri shell) expose `"memory"` in
  `sync/sync_status`, off by default.
- `AccountSync.tsx` provides label and description copy for `"memory"`
  (`About me memory`) and generalizes the delete-cloud-data dialog wording;
  `syncMock.ts` includes `"memory"` in `COLLECTIONS`. No further UI work.

## Unit Tests

`cloud_sync::tests::memory` (fake Cloud API, two in-process installs):

- `migration_119_adds_memory_triggers_and_synced_from_remote` — schema column,
  triggers, no token/payload columns, and upgrade keeps `memory` off with empty
  outbox.
- `memory_change_log_catches_writes_and_ignores_local_only_columns` — save,
  approve, supersede, retire, forget, conflict group assignment log `memory`;
  `stamp_used` (`last_used_at`), taste writes, and non-account scopes log
  nothing for `memory`.
- `memories_converge_save_approve_edit_retire_and_forget` — two-store sync for
  explicit save, approved proposal, `supersede` (history walkable via
  `list_as_of`), `retire` (visible in Retired and restorable), and `forget`
  (tombstone removes from active/FTS/as-of).
- `proposals_rejections_swept_proposals_and_non_account_memories_never_leave` —
  `proposed`, `rejected`, swept unreviewed `expired` proposal (empty interval),
  merged `superseded` proposal (empty interval), and `workspace:` memory never
  appear in the cloud.
- `memory_payload_contains_no_session_rationale_evidence_path_or_token` — exact
  allowlisted payload keys; `source_session_id`, `confidence_bps`, `rationale`,
  `expires_at`, `last_used_at`, and evidence never leave.
- `applied_memory_is_not_pushed_back` — zero echoes and stable rev on repeat
  syncs.
- `pulled_memory_joins_local_conflict_group_and_closes_local_active` — Mac B has
  active memory in `conflict_group`; pulling Mac A's newer active member closes
  Mac B's local active member as `superseded` by the pulled id with contiguous
  interval, removes it from FTS/packet, and propagates convergence back to A.
- `concurrent_conflict_group_edits_on_two_macs_converge_to_one_active_member` —
  both Macs supersede the same grouped memory before syncing (both orderings);
  after syncing A, B, A, B, both Macs converge to the single deterministic
  active winner.
- `pulled_memory_over_scope_budget_refuses_without_evicting` — full scope on Mac
  B defers a new active pull with visible budget error on `memory` collection,
  evicts nothing, leaves cloud record intact, applies conflict-group replacement
  or retire on the same page, keeps the error visible while full, and fetches
  deferred memories once space opens via `forget` or raising `max_records`.
- `same_memory_pinned_on_two_macs_folds_into_one` — unsynced local duplicate
  folds into pulled active memory.
- `pulled_memory_never_touches_taste_rule_with_same_id` — layer isolation.
- `invalid_pulled_memory_is_refused_and_rest_of_page_applies` — bad kind,
  `proposed` status, empty-interval `expired`, empty body, secret in body, bad
  scope, bad timestamp refused; valid record with unknown future field applies.
- `pulled_memory_never_triggers_dream_or_consolidation_and_stays_out_of_dream_records`
  — Mac B with only pulled memories (and Mac B after a settled dream that pulls
  more memories) has `changed_since_last_dream == false`,
  `enqueue_nightly == false`, `enqueue_when_full == false`, and
  `dream_records` excludes pulled records while including local ones.
- `origin_mac_memory_stays_dreamable_after_repeat_syncs_and_remote_updates` —
  origin Mac's saved memory keeps `synced_from_remote = 0` and stays in
  `dream_records` across repeat syncs and remote metadata updates.
- `sweep_unused_ignores_pulled_memories_and_only_origin_retires_them` —
  100-day-old pulled `model_proposal` memory is ignored by `sweep_unused` on Mac
  B with zero queued changes, while the origin Mac still retires its own unused
  memory and syncs that retirement to B.
- `applied_memory_publishes_memory_changed_event` — `CoreEvent::MemoryChanged`
  for `account:local`.
- `deleting_cloud_data_leaves_local_memories_untouched` — cloud erase turns
  `memory` off and leaves local `memory_records` intact.
- `worker_wakes_when_a_memory_is_saved` — `api::save_memory_record` wakes the
  sync worker and pushes to fake cloud.

Frontend (`src/components/settings/AccountPage.test.tsx`):

- Account sync page renders `About me memory` label, description, and off-by-default
  switch, and toggles `"memory"` through `setSyncCollection`.

## Integration / Functional Tests

- `src-tauri/bridged/tests/daemon.rs`: `sync/sync_status` on a fresh daemon
  lists `memory`, `settings`, and `taste_rule`, all off.
- `src-tauri/bridge-core/src/cloud_sync/tests/collections.rs`:
  `both_hosts_sync_settings_and_taste_rules_and_start_with_them_off` updated for
  all three builtin collections (`memory`, `settings`, `taste_rule`), all off.

## Smoke Tests

- `cargo test -p bridge-core --lib cloud_sync`
- `cargo test -p bridge-core --lib memory_ledger`
- `cargo test -p bridge-core --lib memory_consolidation`
- `cargo test -p bridge-core --lib memory_dream`
- `cargo test -p bridge-core --lib memory_retention`
- `cargo test -p bridged --test daemon`
- `bun run test` (Vitest + Cargo tests)
- `bun run build` (`tsc -b && vite build`)
- `bun run lint`
- `node scripts/clippy-ratchet.mjs`

## E2E Tests

N/A — live Bridge Cloud staging E2E requires interactive WorkOS browser sign-in
with a personal account; covered by two-store fake Cloud API tests in
`cloud_sync::tests::memory`.

## Manual / cURL Tests

- Verify staging cloud endpoint still responds `401` without auth:
  `curl -s -o /dev/null -w '%{http_code}\n' https://bridge-cloud-staging.agentclash.dev/v1/me`
- Verify `bun run test`, `bun run build`, `bun run lint`, and
  `node scripts/clippy-ratchet.mjs` all exit 0 cleanly.
