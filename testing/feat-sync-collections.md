# feat-sync-collections — Test Contract

Slice C3 of the Bridge Cloud epic (#1223), issue #1226: the first two real
collections on the C2 sync engine, `settings` and `taste_rule`. After this, a
second Mac signed in as the same person with both collections on gets the
same look and reviews with the same taste. No UI (C4) and no Cloud API
change: the API merged in #1234 takes any collection name, and staging and
production already run it.

## Functional Behavior

### Local change log (migration 116)

- `sync_local_changes(seq INTEGER PRIMARY KEY AUTOINCREMENT, collection,
  record_id, UNIQUE(collection, record_id))`, written only by triggers:
  - any insert, update or delete of a `memory_records` row whose layer is
    `taste` (before or after the write) logs `('taste_rule', id)`; an update
    logs only when a synced column changed (score recompute rewrites
    `outcome_score` on every rule and that stays local);
  - a new `memory_evidence` link to a taste rule logs the rule;
  - any insert or update of the `configuration_entries` row
    `('app_preferences_v1', 'application')` or
    `('chat_defaults_v1', 'application')` logs `('settings', kind)`.
- A newer change to the same record replaces its row with a higher `seq`, so
  the table holds one row per record. Every write path is caught: the API, the
  taste learner, score recompute, import, and records applied from a pull.
- A collection's watermark is the highest `seq` it has read. Its first gather
  (no watermark) reads every record there is.
- `memory_records.synced_evidence_count INTEGER NOT NULL DEFAULT 0`: the
  evidence count another device reported. A rule's evidence count, everywhere
  it is shown, is the larger of its local evidence links and this.
- No token, secret or payload column is added.

### `settings` collection (schema 1)

- One registry, in `src-tauri/bridge-core/src/cloud_sync/settings.rs`, lists
  every synced key with its owner module and type, and every key that stays
  local with the reason.
- Synced, one record per key, scope `account`:

  | Record id | Owner | Field |
  | --- | --- | --- |
  | `app.theme` | `app_preferences` | `theme` |
  | `app.skin` | `app_preferences` | `skin` |
  | `app.show_thinking` | `app_preferences` | `showThinking` |
  | `app.auto_expand_edits` | `app_preferences` | `autoExpandEdits` |
  | `chat.create_worktree` | `chat_defaults` (application) | `createWorktree` |
  | `chat.active_turn_input` | `chat_defaults` (application) | `activeTurnInput` |

- Stays local: `benchProof` (makes benchmarks spend more on this Mac),
  `allowOpencodeAppCourier` (lets personal apps reach servers
  only OpenCode connects to; a security choice made per Mac), chat defaults
  `target` (can name a local agent), `model` and `effort` (a machine's model
  install and login), `access` (execution authority is never imported), every
  project's chat defaults (keyed by a local project id), and every column of
  every `*_settings` table (memory model, extraction, consolidation,
  retention, injection, routing evaluation: they name a local harness or
  model, or budget this Mac's own jobs). Settings kept only in a window's
  localStorage never reach the core and are out of scope.
- Payload `{"value": <the field's JSON value>}`. An unset key is a delete if
  it was synced before; a key that was never synced and is unset sends
  nothing.
- Applying a pulled value goes through the owning module, which bumps that
  record's revision (an open settings window's next save sees "changed in
  another window"). A delete unsets the key (the built-in default). A value
  the owning type does not accept is not applied and shows as the
  collection's error; a key this build does not know is ignored.
- Last write wins by rev (the engine's rule).

### `taste_rule` collection (schema 1)

- Each rule is two records, both in the rule's scope:
  - `{id}` (the rule's `memory_records.id`): what the person decided;
  - `{id}:trust`: `last_confirmed_at` and `evidence_count`, which reviews
    move on their own. It merges by keeping the later confirmation and the
    larger count, so a review confirming a rule on one Mac never shadows or
    overwrites a pause or pin made on another.
- Scope `account:local` is sent as `account`, `project:{owner}/{repo}` as it
  is; a `workspace:` rule is never queued.
- Synced: `active` and `paused` rules, and a rule that held and then ended
  (`superseded`, or `expired`, which is also what retiring writes) when its
  validity interval is not empty. A forgotten (`deleted`) rule is a
  tombstone. Never synced: `proposed`, `rejected`, and proposals that
  expired or were merged without being approved (empty interval).
- Rule payload: `kind`, `body`, `status`, `path_globs`, `provenance`,
  `pinned`, `paused_reason`, `supersedes`, `superseded_by`, `valid_from`,
  `valid_to`, `created_at`. Trust payload: `last_confirmed_at`,
  `evidence_count`. Never: evidence rows or signal ids, `rationale`,
  `source_session_id`, `confidence_bps`, `conflict_group`, finding text,
  paths outside `path_globs`.
- `outcome_score` stays local (a change from the issue): each Mac recomputes
  it from its own review history on every recompute, so syncing it would
  make two Macs overwrite each other each time.
- Applying goes through ledger functions in `memory_ledger.rs`, never raw SQL
  in the collection:
  - a pulled rule keeps its id; it is inserted or updated as a `taste` row;
  - a row with that id on the `memory` layer is never touched (not applied,
    collection error);
  - a trust record sets `last_confirmed_at` to the later of the local and
    pulled values and `synced_evidence_count` to the larger; no evidence
    rows are created, so a pulled rule's evidence list is empty and its
    count is the one given; a trust record for a rule this Mac does not
    have changes nothing;
  - a tombstone marks the rule `deleted` and closes its interval, as forget
    does; the row stays.
- A pulled active rule whose scope and body (trimmed, case-insensitive) match
  a local active rule that was never synced supersedes that local rule, which
  passes its evidence links on: two Macs that wrote the same rule end with
  one.
- A payload this build cannot use (unknown kind or status, empty or oversized
  body, a secret, a bad scope or timestamp) is not applied and shows as the
  collection's error. Fields this build does not know are ignored.
- Taste rules are outside the memory budget (`held_records` counts only the
  `memory` layer), so a pull adds rules without evicting anything.
- A pinned or person-written rule with a local change still queued is not
  overwritten by a pull: the local change shadows it and goes out on top
  (the engine's rule, tested with a real rule). Two Macs changing the same
  rule's decisions between syncs: the later push wins, as for any record.
- The outbox sends rows queued in the same instant in the order they were
  queued, so a rule reaches other Macs before its trust record.

### A fix the collections need

- Score recompute only moves `last_confirmed_at` forward, and a learned rule
  expires 90 days after its last confirmation (stored), not after its
  creation, so a rule another Mac confirmed recently is not expired here.
  (An edited or restored taste rule already stays a taste rule:
  `inherit_from` carries the layer and globs; a test pins that for sync.)

### Engine changes

- `Collection::apply_record` answers `Applied::Done` or
  `Applied::Refused(reason)`. A refused record is not written and the rest of
  the page still applies; the reason is the collection's error until a later
  clean pass. The cursor moves past it, so only its next version is fetched,
  and its rev is not recorded, so this Mac's own unset value is never sent
  as a delete over it.
- `Collection::applied(core)` runs after a page that wrote records for that
  collection commits: settings publish `AppPreferencesChanged` and
  `StateChanged`; taste rules publish `MemoryChanged` for each scope written.

### Waking and hosts

- Saving app preferences or chat defaults, and the taste-rule and memory
  write methods, call `cloud_sync::notify_local_change`. Background writers
  (learner, recompute) are picked up by the next timed pass.
- Both hosts (`bridged`, the Tauri shell) register both collections before
  the worker starts. `sync/sync_status` lists `settings` and `taste_rule`,
  both off until turned on.

## Unit Tests

`cloud_sync` (fake Cloud API from C2, two in-process installs with real
collections):

- `migration_116_adds_the_change_log_and_the_synced_evidence_count`
- `every_settings_key_is_synced_or_kept_local_on_purpose` (walks
  `AppPreferenceValues` and `ChatDefaults` through their JSON schema, and
  every column of every `*_settings` table)
- `the_change_log_catches_every_write_path` (save, set state, learner
  proposal approval, recompute, import edit, forget, app preference and chat
  default saves; a memory-layer write logs nothing)
- `settings_converge_between_two_installs` (set, change, reset to default)
- `a_setting_that_stays_local_never_leaves`
- `a_pulled_setting_goes_through_its_owner_and_bumps_the_revision`
- `a_setting_value_this_build_does_not_accept_is_refused_and_the_rest_applies`
- `a_setting_this_build_does_not_know_is_ignored`
- `taste_rules_converge_add_pause_pin_edit_and_forget`
- `proposals_rejections_and_workspace_rules_never_leave`
- `a_taste_payload_carries_no_evidence_rationale_session_or_score`
- `a_pulled_rule_keeps_its_id_and_shows_the_given_evidence_count`
- `an_applied_rule_or_setting_is_not_pushed_back`
- `the_same_rule_written_on_two_macs_ends_as_one`
- `a_pulled_rule_never_touches_a_memory_with_the_same_id`
- `an_invalid_pulled_rule_is_refused_and_the_rest_of_the_page_applies`
- `a_pull_into_a_full_memory_scope_evicts_nothing`
- `a_pinned_rule_with_a_queued_edit_is_not_overwritten_by_a_pull`
- `a_pull_never_moves_a_rules_last_confirmation_back` (a confirmation on one
  Mac and a pause on another both survive)
- `the_first_sync_of_a_second_mac_keeps_the_cloud_and_adds_its_own`
- `applied_records_tell_clients`

`taste::score`:

- `recompute_never_moves_last_confirmed_back`
- `a_rule_confirmed_recently_elsewhere_is_not_expired`
- existing ledger, retention, taste and C2 sync tests stay green.

## Integration / Functional Tests

- `bridged/tests/daemon.rs`: `sync/sync_status` on a fresh daemon lists
  `settings` and `taste_rule`, both off.
- `the_worker_wakes_when_a_synced_setting_or_rule_is_saved` (through the
  `api` functions, with the worker started against the fake cloud).

## Smoke Tests

- `cargo test -p bridge-core cloud_sync`, `memory_ledger`,
  `memory_retention`, `taste` green.
- `cargo test -p bridged --test daemon` green.
- `cargo test -p bridge-protocol` green (no protocol change expected).

## E2E Tests

- `live_staging_two_installs_sync_settings_and_taste_rules`, `#[ignore]`d:
  one real WorkOS sign-in in the browser (PKCE on a loopback port, nothing in
  the Keychain, the token held in memory only), then two installs against
  `https://bridge-cloud-staging.agentclash.dev` with the real collections:
  - Mac A sets the theme and adds a project rule; Mac B pulls both.
  - Mac B pauses and pins the rule and turns thinking on; Mac A gets both.
  - Mac A forgets the rule; Mac B's copy is deleted.
  - The raw records on staging carry no rationale, session id, score or
    evidence ids.

## Manual / cURL Tests

- Staging is up and refuses strangers before the live run: without a token,
  `curl -s -o /dev/null -w '%{http_code}'
  https://bridge-cloud-staging.agentclash.dev/v1/me` and
  `.../v1/owners/x/records` answer 401.
- After the live run, a `GET /v1/owners/{owner}/records` with the run's token
  (inside the test, never printed) lists the run's records with the payload
  keys above and nothing else.

## Repo checks

- `bun run lint`, `node --test scripts/test/*.test.mjs`.
- `cargo test --workspace`, `node scripts/clippy-ratchet.mjs` with no new
  violation.
