# feat-cloud-sync — Test Contract

Slice C2 of the Bridge Cloud epic: the app half of sync, in
`src-tauri/bridge-core/src/cloud_sync/`. It moves records between the local
store and Bridge Cloud (the API merged in #1234, live since #1237) without
knowing what a record means. Real collections are C3; the UI is C4.

## Functional Behavior

### Cloud address

- `BRIDGE_CLOUD_URL` at run time wins over the value baked in with
  `option_env!` at build time. Debug builds default to
  `https://bridge-cloud-staging.agentclash.dev`; release builds have no
  default.
- Accepted: an `https://` origin, or `http://127.0.0.1[:port]`. Anything
  else (another scheme, a path, a query, credentials, `http://` to any other
  host) is treated as no address. A trailing slash is dropped.

### Local store (migration 114)

- `sync_device(person_id, id, name, created_at)`: one row per person who
  syncs on this install, made on first use, id `dev_` + 32 hex characters.
  The cloud binds a device id to one person and answers 401 to anyone else
  using it, so a second person on the same Mac needs their own.
- `sync_collections(person_id, collection, enabled, last_synced_at,
  last_error, updated_at)`: the person's own switch per collection. Off unless
  set. A different person on the same install starts with everything off.
- `sync_state(owner_id, owner_kind, collection, last_seq, enabled,
  local_watermark, person_id)`: the cursor per owner and collection.
- `sync_outbox(id, owner_id, collection, record_id, scope_key,
  schema_version, base_rev, payload, deleted, status, last_error,
  attempt_count, next_attempt_at, created_at)`: at most one row per owner,
  collection and record (a newer local change replaces the queued one).
  Status `pending` or `parked`.
- `sync_record_revs(owner_id, collection, record_id, rev, synced_hash)`: the
  last rev seen and a fingerprint of the last synced state (scope and
  payload), so the next push knows its `base_rev` and an echo is not pushed
  back.
- `sync_local_refusals(owner_id, collection, record_id, reason)`: a local
  change that was refused (a secret, too large, a bad id or scope), with no
  payload. Its collection keeps its error until the record is next written
  cleanly, deleted, or replaced by a pulled version.
- Existing tables are untouched; no token column anywhere.

### Collection trait

- `name`, `schema_version`, `changes_since(db, watermark) -> (changes, next
  watermark)`, `apply_record(tx, record)`, `apply_tombstone(tx, record_id)`.
  This slice ships the trait and a test-only collection.

### A pass (one run of the worker)

1. No address, signed out, or no collection on for this person: return before
   any request. Since team workflows step 3 (`feat-workflows-team-shared.md`),
   a signed-in person with team or organization data here still asks
   `/v1/me` with nothing on, and only that, so a removal takes effect.
2. Token: `access_token`, or one refresh through `bridge_account` when empty.
   Refreshes are serialized there; a second caller waiting on the first gets
   its result instead of spending the single-use refresh token again.
3. `GET /v1/me` with `X-Bridge-Device` and display hints in
   `X-Bridge-Profile`. Register this device (`POST /v1/devices`, id equal to
   the header) when `/me` does not list it. A revoked device stops sync with a
   plain error.
4. For each `person` owner `/me` lists, and each collection on:
   - an owner and collection seen before: gather local changes since the
     watermark, then pull, then push;
   - first time: pull first, then gather everything local (the cloud wins over
     a new install's defaults), then push. The first gather runs only for a
     collection that is still on and whose pull caught up; one turned off
     mid-pull, or cut off by the page limit, stays first-time.
5. Gathering a change: the payload passes `secret_interception::sanitize`;
   if that changes it, the change is refused locally, recorded as the
   collection's error, and never queued. A change equal to the last synced
   state (the same scope and payload, whatever the schema version) is not
   queued: no echo, and no install rewrites a record only to restamp its
   schema. A scope-only move still goes out. Only the personal owner gets
   local changes. Team and organization owners are pulled only, into
   `sync_shared_records`, since C5 (`testing/test-cloud-org-readiness-proof.md`):
   a collection's own store never sees their records.
6. Pull: `after = min(last_seq)` over the collections on, pages of 500. Each
   page is applied and every cursor advanced in **one transaction**, which
   first gathers local changes again for the personal owner's established
   collections, so an edit made while the request was in flight is queued
   and shadows the pulled record instead of being overwritten. A pulled
   record that replaces a parked (refused) change removes it, and clears a
   local refusal for that record. A record
   with a pending local change is not applied (the local change shadows it)
   but its rev is recorded; if the pulled state equals the pending one, the
   pending row is dropped (it already landed).
7. Push: due pending rows, up to 100 per request, `base_rev` from the row.
   A 404 ends pushing to that owner for the pass.
   `applied` → row removed, rev and hash recorded. `stale` → pull that owner,
   then retry once with the latest rev; stale again → backoff. `refused` →
   row parked with the reason, never retried. Network error or 5xx → rows back
   off with `attempt_count` and `next_attempt_at`.
8. A refresh answers a token, "unreachable" or "signed out". Unreachable
   ends the pass as a transient failure (backoff from 30 s; local changes
   still wake it), never as "sign in again". A refresh only ever hands back
   the token of the person the pass is for, and the pass checks the person
   is unchanged before and after refreshing, after taking its first token,
   and before registering the device. A 401 refreshes once and retries the
   call once. A second 401 on `/me`
   tries `/me` once more under a new device id: if that answers, the old id
   was revoked (the person has since signed in again, or the cloud would still
   refuse the session), so this person's device row is replaced and sync
   continues as a new device. Otherwise the pass ends with "sign in again".
9. If the signed-in person changes during a pass, the pass stops before its
   next write. The person's switches are read again before every request and
   before a pulled page is applied: a collection turned off mid-pass gets no
   further request and no applied record.
10. Owners not in this person's `/me` are never pushed or pulled, and their
    rows are left as they are.

### Worker

- One background thread per host. Wakes on a local change
  (`cloud_sync::notify_local_change`), on `AccountChanged`, on
  `sync/run_sync_now` or a collection being turned on, and on a timer
  (5 minutes while syncing, backoff with jitter after a failure, capped at 30
  minutes). Stops when the core retires.
- No database lock is held across a request. Starting it, a pass in flight, a
  slow or failing server: none of them delays startup, a method call, a turn,
  or shutdown.
- Never logs or stores a token.
- A token refresh that keeps the same person signed in does not wake the
  worker; only a real change of who is signed in does. After a pass ends in
  "sign in again", a local change does not start another pass: an account
  change, `sync/run_sync_now` or turning a collection on does.
- `sync/changed` is published when a pass changes what the status reports: a
  queued, pushed or applied change, or a collection's error appearing or
  clearing (a locally refused change included).

### Wire

| Method | Params | Answers |
| --- | --- | --- |
| `sync/sync_status` | none | `SyncStatus` |
| `sync/set_sync_collection` | `{collection, enabled}`, unknown fields refused | `SyncStatus`; off stops syncing that collection and clears nothing |
| `sync/run_sync_now` | none | wakes the worker, answers `SyncStatus` |
| `sync/changed` | event | empty refetch hint, like `account/changed` |

- `SyncStatus`: `available`, `reason` (when unavailable, in plain words),
  `syncing`, `lastError`, `collections: [{collection, enabled,
  lastSyncedAt, pending, lastError}]`.
- `available` is false with a reason when built without a cloud address,
  when sign-in is unavailable on this host, or when signed out.
- `set_sync_collection` on an unavailable host, or for a collection this build
  does not sync, answers a plain error.
- Protocol 1.66; a 1.65 client still pairs.

## Unit Tests

`cloud_sync` (in-process fake Cloud API speaking the C1 contract, counting
requests):

- `config_accepts_https_and_loopback_only`
- `migration_114_creates_the_sync_tables_with_no_token_columns`
- `device_row_is_made_once`
- `zero_requests_when_signed_out_without_an_address_or_with_everything_off`
- `two_stores_converge_after_create_edit_and_delete_on_either_side`
- `offline_edits_on_both_sides_end_with_one_winner`
- `an_offline_delete_against_an_edit_is_not_lost`
- `a_crash_between_push_and_ack_does_not_duplicate`
- `a_secret_in_a_payload_is_refused_locally_and_never_sent`
- `an_echo_of_a_pulled_record_is_not_pushed_back`
- `the_first_sync_of_a_new_install_keeps_the_cloud_version`
- `a_refused_change_is_parked_and_not_retried`
- `a_401_refreshes_once_then_gives_up`
- `a_different_person_never_pushes_the_previous_persons_outbox`
- `a_page_is_applied_with_its_cursor_in_one_transaction` (an apply failure
  rolls the cursor back with the page)
- `turning_a_collection_off_stops_requests_and_clears_nothing`
- `status_is_unavailable_with_a_reason_when_signed_out_or_without_an_address`
- `a_slow_server_never_blocks_status_or_run_now`
- `the_device_registers_itself_and_a_revoked_device_stops_sync`
- `a_revoked_device_comes_back_as_a_new_device_after_a_new_sign_in`
- `two_people_on_one_install_get_their_own_device_ids`
- `backoff_grows_with_jitter_and_is_capped`
- `an_edit_made_while_a_pull_is_in_flight_survives_and_goes_out`
- `a_collection_turned_off_mid_pass_gets_no_more_requests`
- `a_scope_only_move_is_pushed`
- `a_locally_refused_change_publishes_a_sync_hint`
- `after_sign_in_again_local_changes_do_not_start_passes`
- `a_refresh_that_keeps_the_person_does_not_wake_sync` (`bridge_account`)
- `an_older_install_edit_is_not_overwritten_by_a_newer_one`
- `a_fresh_collection_turned_off_mid_pull_stays_fresh`
- `workos_unreachable_is_a_transient_failure_not_sign_in_again`
- `a_person_change_during_a_401_never_mixes_tokens_and_devices`
- `a_pulled_record_clears_a_parked_change`
- `a_local_refusal_keeps_its_error_until_the_record_is_fixed`
- `shared_owners_are_pulled_but_never_pushed_or_written_into_a_collection`
  (C5; replaced `team_owners_are_not_synced_in_this_slice`)
- `a_404_on_push_sends_one_request`
- `profile_hints_always_fit_the_cloud_limits`

`bridge_account`:

- `concurrent_refreshes_spend_the_refresh_token_once`
- existing tests stay green.

`bridge-protocol`:

- `sync` wire shapes: camelCase, `deny_unknown_fields` on params, version
  1.65 accepts 1.64.

## Integration / Functional Tests

- `bridged/tests/daemon.rs`: on a daemon nobody signed in to, the three sync
  methods answer `available: false` with a reason; `set_sync_collection`
  answers an error; `sync_status` with params and `set_sync_collection` with
  an unknown field answer `-32602`.
- `daemon_host` and `webDaemon` replay `sync/changed` after a gap, like
  `account/changed`.
- Generated artifacts (`docs/protocol/schemas/`, `src/protocol/generated/
  protocol.ts`) match the protocol crate.

## Smoke Tests

- `cargo test -p bridge-core cloud_sync` and `bridge_account` green.
- `cargo test -p bridge-protocol` green (artifact drift included).
- `cargo test -p bridged --test daemon` green.

## E2E Tests

N/A in this slice: no real collection exists until C3, so nothing on a Mac
can sync yet. A live check against staging is in the manual tests.

## Manual / cURL Tests

- Run the engine against `https://bridge-cloud-staging.agentclash.dev` with
  the test collection and no token: the pass ends at "sign in again" before
  any request to the cloud. With a forged token: `/v1/me` answers 401, one
  refresh is attempted, then the pass gives up. No token or payload appears
  in any log line.

## Repo checks

- `bun run lint`, `bun run build`, `bunx vitest run` (the `webDaemon` and
  protocol tests), `node --test scripts/test/*.test.mjs`.
- `cargo test --workspace`, `node scripts/clippy-ratchet.mjs` with no new
  violation beyond the Tauri command macro lines in `src/lib.rs`.
