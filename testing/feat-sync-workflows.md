# feat-sync-workflows — Test Contract

Second PR of slice C6 of the Bridge Cloud epic (#1223), issue #1229: opt-in sync
for workflow definitions (`workflow` collection).

No Cloud API or protocol schema change is needed: the API already accepts any
valid collection name, and `sync/sync_status` already returns every registered
collection dynamically.

## Functional Behavior

### Schema & local change log (migration 120)

- Triggers in `cloud_sync/store.rs` maintain `sync_local_changes` for the
  `workflow` collection (`workflows` table):
  - `sync_log_workflow_insert`: AFTER INSERT ON `workflows`.
  - `sync_log_workflow_update`: AFTER UPDATE ON `workflows` WHEN
    `NEW.current_revision_id IS NOT OLD.current_revision_id OR NEW.name IS NOT OLD.name OR NEW.project_id IS NOT OLD.project_id`.
    Updating local-only columns (`enabled`, `disabled_reason`, `updated_at`)
    logs nothing.
  - `sync_log_workflow_delete`: AFTER DELETE ON `workflows`.
- Changes to `workflow_revisions.approved_at`, `workflow_runs`,
  `workflow_run_effects`, `workflow_run_steps`, `workflow_events`,
  `workflow_event_sources`, `workflow_ingress_items`, and
  `workflow_ingress_polls` never log a sync change and never leave the device.
- Existing installs upgrading to migration 120 have no `sync_collections` row
  for `workflow`, so `workflow` starts off and queues nothing.

### Collection-level local refusals in `cloud_sync`

- `LocalChanges` carries `refused: Vec<LocalRefusal>` (`record_id`, `reason`).
- In `engine::gather_in`, every `LocalRefusal` drops any pending outbox row for
  that `(owner_id, collection, record_id)`, records `(owner_id, collection,
  record_id, reason)` in `sync_local_refusals`, sets
  `sync_collections.last_error = reason`, marks the collection errored for that
  pass, and does not queue or push the record.
- Fixing or deleting a refused workflow clears its row from
  `sync_local_refusals`. When all refusals and parked rows for the collection
  are cleared, `finish()` clears `sync_collections.last_error`; if other
  refusals remain, `sync_collections.last_error` reflects a remaining refusal
  reason rather than the cleared workflow's stale reason.

### `workflow` collection (schema 1)

- Collection name: `"workflow"` (valid cloud collection name, referable by O3
  organization policy).
- Source: the current revision of each workflow (`workflows` joined with
  `workflow_revisions` on `current_revision_id`). Always synced in cloud
  `scope_key = "account"`.
- Payload fields:
  - `name` (trimmed)
  - `expected_result`
  - `steps` (`harness`, `model`, `effort`, `instructions`, `servers`, `files`)
  - `trigger` (`manual`, `schedule { cron, timezone }`, `event { event, repo, channel, from, batch }`)
  - `grants` (`server`, `read`, `write`)
  - `always_allow`
  - `files` (`"none"`)
  - `budget` (`max_wall_seconds`, `max_turns`, `max_tool_calls`, `max_output_tokens`, `cost_ceiling_microusd`)
  - `notify` (`on_success`)
- Never on the wire: `project_id`, `enabled`, `disabled_reason`, `approved`,
  `approved_at`, `revision_id`, `revision`, `digest`, `created_by`, runs,
  effects, run steps, events, ingress items, session IDs, transcripts, local
  paths, or tokens.
- Pre-queue refusal rules (never strip and send; record visible per-workflow
  reason naming the workflow in `sync_local_refusals` and `last_error`):
  1. **Local project or workspace binding / ID**:
     - `definition.project_id.is_some()`, `definition.files == Worktree`, or
       any `step.files == Some(Worktree)`.
     - Explicit text references (`project_id=...`, `projectId:...`,
       `workspace_id=...`, `workspaceId:...`, `session_id=...`, `sessionId:...`,
       `workspace:<id>`) or local `projects.id` / `workspaces.id` (length >= 8,
       boundary-matched) / local `projects.path` / `workspaces.path` present in
       any definition text field.
  2. **Absolute path**:
     - Unix home paths (`~/...`), `file://...` URIs, standard Unix root paths
       (`/Users/...`, `/home/...`, `/tmp/...`, `/var/...`, `/etc/...`,
       `/opt/...`, `/usr/...`, `/Library/...`, `/Applications/...`,
       `/Volumes/...`, `/private/...`, `/System/...`, etc.), multi-segment
       rooted POSIX paths (`/dir/file`), Windows drive paths (`C:\...`,
       `C:/...`), and UNC paths (`\\server\share\...`) in any definition text
       field.
     - Must NOT false-positive on normal prose (`read/write`, `owner/repo`),
       IANA timezones (`Asia/Kolkata`, `America/New_York`), cron expressions
       (`*/15 * * * *`), or `http://`/`https://` URLs.
  3. **Credential reference or secret**:
     - Bridge placeholders (`[secret:...]`), credential proxy paths/headers
       (`/credential-proxy/`, `BRIDGE_PROXY_PASS`, `x-bridge-proxy-auth`),
       opaque secret IDs (`sec_...`), secret URI/key references (`op://`,
       `keychain://`, `vault://`, `credential_id=...`, `secret_ref=...`),
       secret env-var expansions (`$OPENAI_API_KEY`, `${GITHUB_TOKEN}`, etc.),
       or anything flagged by `secret_interception::sanitize`.
  4. **Connector account ID**:
     - Explicit account/installation/tenant ID assignments
       (`connector_account_id=...`, `account_id=...`, `account_identity=...`,
       `installation_id=...`, `team_id=...`, `org_id=...`, `tenant_id=...`),
       connector account ID prefixes (`acct_...`, `conn_...`, `conacct_...`,
       `inst_...`, `oauth_...`), Slack team/user identity pairs
       (`T0001/U0001`), or connector server names containing account scoping
       (`@`, `acct_`, `conn_`, UUIDs).
     - Must NOT false-positive on portable connector names (`claude.ai Slack`,
       `claude_ai_Slack`) or `Event.from` sender email filters.
- Pulling onto another device (`apply_record`):
  - Validates scope (`"account"`), all structural workflow bounds (name, steps,
    harness id, model, effort, instructions, schedule/event trigger, grants,
    step authority, always_allow, budget, expected_result, `files == None`),
    and the same portability/refusal checks as push. Unknown extra JSON fields
    from newer Bridge versions are ignored. Invalid or non-portable payloads
    return `Applied::Refused` without modifying local state.
  - A newly pulled workflow is inserted via `workflows::apply_synced_workflow`
    with `enabled = 0`, `disabled_reason = "synced"`, `approved_at = NULL`,
    `project_id = NULL`, and its full trigger definition preserved. Because
    `enabled = 0` and `approved = false`, its schedule, catch-up, event, and
    manual triggers are all off until the person enables (and approves) it on
    that device.
  - Updating an existing local workflow inserts the next immutable revision;
    if the pulled definition equals the current local definition, it returns
    `Unchanged` (no duplicate revision, no event). If the pulled update widens
    authority (`workflows::widens`), `approved_at` is cleared; otherwise local
    `enabled` and `approved_at` are preserved.
  - Applying a tombstone deletes the workflow and its local revisions/runs/
    effects/events via `workflows::delete_synced_workflow`, stops any active
    run sessions, removes its `workflow_home` directory, and publishes
    `CoreEvent::WorkflowsChanged`.
  - `Collection::applied(core)` ensures `workflow_home` exists for created/
    updated workflows and publishes `CoreEvent::WorkflowsChanged { workflow_id }`.
- Local change wake hooks: `api::save_workflow`, `api::delete_workflow`, and
  `api::decide_workflow_effect` (`CreatedBy::AlwaysAllow`) call
  `cloud_sync::notify_local_change(core)`.
- Account sync UI (`AccountSync.tsx` and `syncMock.ts`): registers `workflow`
  with its own switch and description; no further UI work.

## Unit Tests

In `src-tauri/bridge-core/src/cloud_sync/tests/workflows.rs`:
- `upgrade_starts_workflow_collection_off_and_queues_nothing`
- `workflow_change_log_tracks_definition_writes_and_ignores_local_only_state`
- `portable_workflow_syncs_both_ways_and_arrives_disabled_with_triggers_off`
- `enabling_and_approving_pulled_workflow_turns_triggers_on_without_echo`
- `workflow_with_local_path_is_refused_with_visible_reason_and_nothing_is_sent`
- `workflow_with_project_or_workspace_id_is_refused_and_nothing_is_sent`
- `workflow_with_credential_reference_or_secret_is_refused_and_nothing_is_sent`
- `workflow_with_connector_account_id_is_refused_and_nothing_is_sent`
- `fixing_or_deleting_refused_workflow_clears_refusal_and_keeps_other_refusals_visible`
- `workflow_edited_on_both_sides_offline_converges_without_echo`
- `widening_pulled_update_clears_approval_while_non_widening_keeps_it`
- `deleting_workflow_propagates_tombstone_and_removes_home_dir`
- `runs_effects_events_and_ingress_never_sync_and_no_payload_leaks_local_data`
- `malformed_or_non_portable_pulled_workflow_is_refused_without_stopping_page`
- `unknown_future_fields_on_pulled_workflow_are_ignored`
- `multi_step_and_event_trigger_workflows_round_trip_cleanly`
- `proptest_parse_workflow_and_portability_never_panic_or_leak`

## Integration / Functional Tests

- `src-tauri/bridge-core/src/cloud_sync/tests/collections.rs`: migration
  triggers include `sync_log_workflow_{insert,update,delete}`;
  `builtin_collections()` lists `["memory", "settings", "taste_rule", "workflow"]`,
  all starting off.
- `src-tauri/bridged/tests/daemon.rs`: `sync/sync_status` lists `workflow` off
  by default alongside `memory`, `settings`, and `taste_rule`.
- `src/components/settings/AccountPage.test.tsx`: renders the Workflows sync
  row, description, and off switch, and toggles `workflow`.

## Smoke Tests

- `bun run build` (TypeScript + Vite) passes.
- `bun run lint` passes.
- `node scripts/clippy-ratchet.mjs` passes with zero new violations in touched
  files.
- `cargo test -p bridge-core --lib cloud_sync` and `workflows` and
  `workflow_trigger` pass.
- `cargo test -p bridged --test daemon sync` passes.
- `bunx vitest run src/components/settings/AccountPage.test.tsx` passes.

## E2E Tests

N/A — authenticated two-Mac cloud E2E requires interactive WorkOS browser
sign-in; two-store end-to-end sync is verified against the in-process fake
Bridge Cloud server in `cloud_sync/tests/workflows.rs`.

## Manual / cURL Tests

- Verify staging Bridge Cloud rejects unauthenticated `/v1/me` with `401`:
  `curl -s -o /dev/null -w '%{http_code}\n' https://bridge-cloud-staging.agentclash.dev/v1/me`
  (expected: `401`).
