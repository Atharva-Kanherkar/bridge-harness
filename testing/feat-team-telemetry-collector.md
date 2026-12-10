# feat/team-telemetry-collector: Test Contract

TD3 of the Team Dashboard epic (#1424), issue #1427: Bridge on each Mac
turns what it already records into telemetry events (event contract v1),
filters them to the organization's level and scope, strips secrets, and
uploads them to `POST /v1/telemetry:ingest` (#1426, live on staging) in the
background. "Rules every slice keeps" in #1424 apply. Out of scope: screens
(TD4 to TD7), OTLP (#1442), Linux, and recording which credential a session
ran on (see Billing mode). Mutation testing and fuzzing are skipped (standing
decision); the mappers and filter are covered case by case and the ledger by
a reconciliation test.

## Functional Behavior

### When it runs

- New module `bridge-core/src/team_telemetry.rs` with `team_telemetry/` (`event.rs`, `filter.rs`, `sources.rs`, `outbox.rs`, `upload.rs`, `tests.rs`, `tests/ingest.rs`), its own named thread started by each host next to `start_cloud_sync` (`bridged` and the embedded app). It never shares a lock with a turn beyond short database transactions.
- Each tick reads `cloud_sync::effective_telemetry(core)` from the local database (no network). Signed out, no managing organization (`org_id` none), or level 0: the tick builds nothing, writes nothing, sends nothing, and deletes the person's cursors so that raising the level later starts from that moment.
- Capture start: the first tick that finds level ≥ 1 for a person and organization records `capture_since` (now) and starts every cursor at the current end of its source. Nothing that happened before `capture_since` is ever sent (rule 1: capture is off until raised); this also keeps one person's history from being uploaded under another person who signs in on the same Mac.
- Tick cadence: every 60 s while capture is on, every 5 min while it is off; woken at once when the cloud sync pass records a changed telemetry policy, and when the core retires so the thread ends. Uploads at most once a minute; after a failure, exponential backoff with jitter from 1 min to 30 min.
- Policy refresh: a cloud sync pass with every sync switch off still asks `/v1/me` (and so refreshes the telemetry policy) when the signed-in account came through an organization (`bridge_account.organization_id` set) or a telemetry policy row is stored for the person. Anyone else still makes no request.

### Events (event contract v1)

- `event_id`: a UUID (version 8 layout) derived from SHA-256 of `bridge-telemetry:v1:<kind>:<stable source key>`, so the same source row always makes the same id and a resend is a server-side duplicate.
- `at`: RFC 3339 UTC with milliseconds. `person_id`, `org_id` and `device_id` are never in the body.
- `harness`: `claude`, `codex`, `opencode`, `cursor`, `pi`, `grok`, `gemini`, `antigravity` as stored; any other agent is `other`. `shell` sessions send nothing.
- `repo`: `owner/name` lowercased from the session's workspace `origin` remote (`taste::repository::origin_of`, cached per path); absent when there is none. Never a path or branch.
- Ids the server would refuse (`[A-Za-z0-9._:-]{1,128}`, not `.` or `..`) are replaced by a hash of themselves.
- `billing_mode`: `api_key` for a session on an extra account whose login is an API key (`provider_accounts` driver `ApiKey`); `unknown` otherwise. Bridge does not record which credential a session ran on; a follow-up records it at launch. Never guessed from the model.
- Absent means not reported: no field is sent as `0` or `""` to stand for unknown.

### Sources (one cursor per person per source in `team_telemetry_cursors`)

| Kind | Level | Source | Cursor |
| --- | --- | --- | --- |
| `turn.usage` (`origin: bridge`) | 1 | `usage_ledger` rows with `source LIKE 'provider.%'`: `turn_id`, `model`, `serving_model`, tokens (`uncached_input`, `cache_read`, `cache_write`, `output`, `reasoning`, each only when not null), cost (`provider_reported` → `reported_microusd`, `model_priced` → `estimated_microusd`, `price_source` = the ledger's `cost_source`) | ledger `id` |
| `turn.usage` (`origin: import`) | 1 | `agent_usage_observations` from complete sources whose session's `native_session_id` matches no Bridge session's `provider_session_id` (a turn run through Bridge is never counted twice); no `repo` | observation rowid |
| `session.started` / `session.ended` | 1 | `sessions.started_at` / `ended_at` (Bridge), `agent_usage_sessions.started_at` / `ended_at` (import). One `session.started` per session id (a resume is a duplicate); one `session.ended` per distinct end time | timestamp and rowid per table |
| `quota.reading` | 1 | `usage_overview::cached_windows_of` for every provider, shown in the menu bar or not (a stale or failed reading is skipped), plus the cached `plan`: window `session` → `5h`, `weekly` → `7d`, `weekly-opus`/`weekly-sonnet`/`weekly-oauth` → `7d_model`; other windows are skipped. Sent only when `used_percent` or `resets_at` changed, at most once per window per 15 min | last sent per window |
| `presence.minute` | 1 | `human_activity_chats` joined to the chat's harness; one event per minute, sent only once its hour has ended | last sent hour |
| `tool.completed` | 2 | `session_entries` `tool.completed`, `command.completed`, `file_change.completed` through `tool_facts`: `name`, `kind` (`mcp` when the name is an MCP tool or the entry names its server, with `mcp_server`; `subagent` for `Task`/`Agent`; `skill` for `Skill`; else `builtin`), `success` | entry rowid |
| `approval.decided` | 2 | `permission.resolved` entries: `accept*` → `allow`, `decline`/`cancel` → `deny`, `resolvedBy: policy` → `auto` | entry rowid |
| `pr.linked` | 2 | `session_pull_requests`: `pr.repo`, `number`, `state` (`open`, `closed`, `merged`); again when the state changes | `COALESCE(fetched_at, created_at)` and rowid |
| `prompt` | 3 | `user.message` entries, `text` | entry rowid |
| `reply` | 4 | `assistant.message` entries, `text` | entry rowid |
| `tool.io` | 4 | the same tool entries, `text` = the tool's output with paths redacted | entry rowid |

- A source whose kind needs a level above the current one is not read at all; its cursor still moves to the end, so raising the level later never sends the past.
- Every event carries `session_id` (Bridge session id, or the import's native id) where the source has one, and `harness`, `repo` when known. Every event from a Bridge session carries `origin: bridge`; every event from an import carries `origin: import`.

### Filter (rule 2, before anything enters the outbox)

- An event whose kind needs a level above the effective level is not built.
- At levels 2 to 4, an event of a level 2 to 4 kind from a session whose `repo` is outside `telemetry_scope.repositories` (or has no repo under a non-null scope) is not built; that session's level 1 events still go.
- `text`: `secret_interception::sanitize`, then the `history_tools::scrub` patterns; a text that changed is sent sanitized and counted (`sanitized` in status). Capped at 16384 UTF-8 bytes on a character boundary. Tool output also has the workspace path replaced by `.` and the home directory by `~`.
- The device never sends `tool`, `approval`, `pr` or `text` on a level 1 kind.

### Outbox (`telemetry_outbox`, migration 131)

- `telemetry_outbox(id INTEGER PRIMARY KEY, event_id TEXT UNIQUE, person_id, org_id, level INTEGER, repo TEXT, payload TEXT, created_at, attempt_count, next_attempt_at)`; `team_telemetry_cursors(person_id, source, position, PRIMARY KEY(person_id, source))`; `team_telemetry_state(person_id PRIMARY KEY, org_id, capture_since, last_upload_at, last_error, sanitized, paused_policy_at, failures, next_upload_at)`.
- Events and the cursor that produced them are written in one transaction (at most 500 events per transaction), so a crash re-reads from the last committed cursor and never double-enqueues (`event_id` unique, `INSERT OR IGNORE`).
- Each tick first deletes outbox rows above the current level, rows of level ≥ 2 whose repo is now outside the scope, and rows of any other person or organization.
- Cap 50 MB of payload: past it, delete the oldest level 4 rows that cover the excess, then level 3, then level 2. Level 1 is never dropped by the cap.

### Upload

- Batches of at most 500 events and at most 900 KB of JSON, oldest first, only rows of the signed-in person and current organization, through `cloud_sync::engine::Session` (token refresh on 401, same-person check) and `json_call`.
- `202`: delete the batch's rows; `last_upload_at` = now; `last_error` cleared.
- `409 telemetry_off` or `403 not_managed`: delete every outbox row of the person, record `paused_policy_at` = the stored policy's `updated_at`, and stop uploading until the cloud sync pass stores a different policy.
- `400`: the batch is a bug on this side. Delete it, record `last_error` = the server's detail, and carry on (no poison batch).
- `413`: halve the batch size and retry at once.
- Unreachable, `429`, `5xx`, malformed answer: keep the rows, `attempt_count + 1`, back off.
- Quit: `team_telemetry::flush_on_quit(core, 2 s)` from `Daemon::shutdown` (before `retire`) and the embedded app's exit, one batch at most, connect and total time inside the budget, skipped while backing off or paused; it never delays quit past it.
- The database lock is never held across a network call.

### Status: `account/telemetry_status`

- Result `{ level, scope: { repositories? }, pending, lastUploadAt?, lastError? }` (`level` 0 to 4; `pending` = outbox rows of the signed-in person). No params; unknown params refused like every method. Protocol 1.93; schemas and TypeScript regenerated; Tauri command and daemon dispatch; `src/api.ts` with a mock.

## Unit Tests

`bridge-core/src/team_telemetry/tests/`:
- Event ids: same source row → same id; different kinds → different ids; valid UUID text.
- Mappers, each from fixture rows: ledger row → `turn.usage` with tokens and cost mapped and absent fields absent; import observation → `origin: import`; an observation whose session Bridge ran is skipped; session start and end; quota windows mapped, unchanged reading not resent, changed reading within 15 min held; presence only for ended hours, one per minute; tool, command and file change entries → `tool.completed` with success; MCP tool → `kind: mcp` and `mcp_server`; approvals mapped for each decision; PR link and a state change; prompt, reply, tool output.
- Harness mapping including `other` and `shell` (nothing sent).
- Filter, every level 0 to 4 × scope `null`, `["acme/*"]`, `[]` × session in scope, out of scope, no repo: which kinds are built.
- Text: a prompt holding a fake API key arrives without it and counts once in `sanitized`; 20 KB text capped to 16384 bytes on a character boundary; tool output paths redacted.
- Outbox: unique `event_id`; purge above level; purge out of scope; other person's rows dropped; 50 MB cap drops level 4, then 3, then 2, never 1.
- Capture start: rows before `capture_since` are never sent; level 0 makes no outbox rows and clears cursors; lowering 3 → 1 purges level 2 and 3 rows before the next upload.
- Reconciliation: 200 random ledger rows across 3 sessions and 2 harnesses: the `turn.usage` events' token and cost sums equal the ledger's.

## Integration / Functional Tests

Against a fake ingest server (`tiny_http`, the `cloud_sync/tests/fake.rs` pattern) and a real `BridgeCore::for_tests` database:
- Signed out, guest (no telemetry row), level 0: a full session on every harness leaves `telemetry_outbox` empty and the server sees no request.
- Level 1: Claude, Codex and OpenCode sessions through Bridge plus an imported terminal Claude session each send `session.started`, `turn.usage` and `session.ended`, tokens equal to the ledger, and no `tool`, `text`, path or branch anywhere in any body.
- Level 3: a prompt with a fake API key arrives sanitized.
- Scope `acme/*`: a session in `other/repo` sends level 1 kinds only.
- Upload: `202` empties the outbox; `409 telemetry_off` clears it and stops until the policy changes; `400` drops the batch and records the detail; `413` halves; `503` backs off with the attempt count rising; a 501-event outbox goes in two batches.
- Kill mid-upload: the server stores the batch but the answer is lost; after restart the same rows are resent and the server reports them as duplicates; nothing is lost and nothing is stored twice.
- The upload never holds the database: with the fake server holding the request, another thread takes the writer lock at once (template `a_slow_server_never_blocks_the_database_or_a_wake`).
- Quit flush returns within its budget against a server that never answers.
- Cloud sync: with every switch off, an account that came through an organization refreshes the telemetry policy; a personal account with no team data still makes no request.
- `account/telemetry_status` answers the level, scope, pending count, last upload and last error.

## Smoke Tests

- `cargo test -p bridge-core team_telemetry` and `cargo test -p bridge-core cloud_sync` (never the whole crate or `-p bridged --test daemon` on this Mac), `cargo test -p bridge-protocol`, `cargo clippy` ratchet (`node scripts/clippy-ratchet.mjs`), `bun run lint`, `tsc -b` (the repo has no `typecheck` script), `cargo test -p bridge-deck --lib` (Tauri command contract), generated protocol artifacts up to date.
- Live against staging (the route is deployed): a test that posts one level 1 event with a device token is not possible without a signed-in managed account; covered by the fake server. The `401` shape check from TD2 stays.

## E2E Tests

- No UI in this slice. The collector runs in the real `BridgeCore` against a real database in the integration tests above; the HTTP path is the real `reqwest` client against the fake server.

## Manual / cURL Tests

- None beyond the staging `401` check (`curl -X POST $B/v1/telemetry:ingest` → 401). A full Mac-to-staging run needs a managed account on staging, which the user holds.

## Amendments during implementation

- Non-usage events from Bridge sessions carry `origin: bridge` too (the contract only named it on `turn.usage`); the server takes it as optional.
- `quota.reading` reads every provider's cached plan windows, not only the providers shown in the menu bar: Claude is off there by default, so the menu bar filter dropped every Claude reading.
- The cap deletes exactly the oldest rows of a level that cover the excess (one window-function delete per level) instead of fixed chunks.
- Tool kinds add `subagent` and `skill`, which event contract v1 allows.

## Review of #1451 (amends the sections above)

Blocking:
- **R1 Ids unique per Mac.** `start_capture` stores a random `capture_id` (UUID v7) in `team_telemetry_state`. Every `event_id` is SHA-256 of `bridge-telemetry:v1:<capture_id>:<kind>:<key>`, so two Macs (or two people) never mint the same id, and a resend from the same capture still repeats it. Test: two Macs in one org with the same ledger ids, presence minutes and quota readings upload to one fake ingest and every event is stored.
- **R2 Nothing done while signed out leaves.** Signing out (`bridge_account::clear_user`) forgets every capture state, cursor and outbox row on the Mac in the same call. A tick that finds nobody signed in does the same, and a tick for one person forgets every other person's capture. Test: sign out, chat, sign back in: nothing from the signed-out chat is ever built; a second person signing in without a sign-out never inherits the first one's cursors.
- **R3 Policy reaches a directory-managed person.** A signed-in person with every collection off, no team data and no organization on the account still asks `/v1/me` once a day (amended by S4: wall-clock time, and at once on Sync now or a new sign-in; a full pass counts as that check), so an organization that manages them through directory sync is found. Anyone the answer shows as managed then asks every pass. Test: such a person learns level 2 on the first pass; a second pass within the day makes no request.

Important:
- **R4** `turn.usage` skips ledger rows whose `source` ends in `.progress` (workflow snapshots replaced by the final row). Test: a progress row and its final row send one turn.
- **R5** Session, presence and entry events come only from sessions a person drives: top-level `direct` and `orchestrator` sessions. Turns of any other session (briefings, suggestions, subagents, workflows) still send `turn.usage` for spend, without `session_id`. Test: background sessions send no session events; their turns arrive without a session id.
- **R6** `tool.name` is only a real tool name (`data.name` or `data.tool` of the completed or started entry) matching `[A-Za-z0-9_.:-]{1,128}`; commands are `command`, file changes `file_change`; otherwise the name is absent. Never a title. `mcp_server` follows the same rule. Test: a background Bash completion whose title is a command line sends `name: command` and no part of the command.
- **R7** Prompts and replies get the same path redaction as tool output, and any absolute path left after the workspace (`.`) and home (`~`) replacement becomes `…/<last segment>`. Test: prompt and reply with the workspace path, a home path and `/etc/...` arrive with none of them.

Moderate:
- **R8** Entries are read through `team_telemetry_entry_log` (`seq INTEGER PRIMARY KEY AUTOINCREMENT, entry_id`), filled by an insert trigger on `session_entries` for the kinds the collector reads, only while a capture state exists. The cursor is `seq`, which SQLite never reuses, so deleting the newest entries (archiving a workspace) cannot hide the next ones. Read rows are deleted each tick. Test: archive the newest entries, then new prompts still arrive.
- **R9** `antigravity-acp` is sent as `antigravity` everywhere. Test in the harness mapping.
- **R10** The transcript scan runs in chunks of 250 records with the database free between chunks, and the policy read for a tick and `account/telemetry_status` uses a read connection. Test: during a scan of a 10,000-record backlog, another thread never waits more than 250 ms for the writer lock (debug build; the same scan unchunked makes it wait 310 ms, chunked 18 ms). The review asked for the #1037 marks or chunked locking; this is the chunked locking, measured by the test rather than live marks.

CI: `scripts/test/cloud-deploy.test.mjs` expects the `ORG_TELEMETRY` binding #1450 added, and checks each environment has its own telemetry bucket.

## Review of #1451, round 2 (amends the sections above)

Important:
- **S1 Capture starts exactly at `capture_since`.** Starting a capture writes every source's cursor at its current end in the same transaction as the state row, so nothing written between the start and the first read (a transcript scan of the backlog, a slow tick) falls behind a cursor. Signing in starts the capture at once when this person's stored policy is above Off, in the same database lock as the sign-in, instead of at the next tick. A capture starts only while its person is signed in, and a batch commits only while its capture is still the current one, so a tick that raced a sign-out never revives it. Tests: rows written after the start but before the first read all arrive; a prompt one second after signing in arrives; a batch built for a capture that was forgotten meanwhile commits nothing.
- **S2 No absolute path in any common shape.** Besides a start of text, whitespace and opening marks, a path is found after `:` (as in `scp host:/path`; a URL's `://` never matches), after markdown emphasis (`**/path**`), and after `file://`. A path in quotes or backticks runs to the closing mark, spaces included; `\ ` is part of a path; an unquoted path continues over a space when the next words start with a capital or digit and the last of them holds a `/` (`/Volumes/Client Share/acme/x.pdf`). Test: each shape the review listed arrives as `…/<last part>`, and a URL, a relative path and plain prose are left alone.

Moderate:
- **S3 Signing out sends what was captured first.** Before the account is forgotten, the collector reads every source once more and uploads within 2 seconds, through the still-valid token, even during a backoff. What does not fit in that time is dropped with the capture. Test: a turn and a prompt made just before signing out reach the server; a server that hangs keeps signing out under the budget.
- **S4 The daily management check uses the wall clock and Sync now.** The last check is stored per person in `sync_management_checks` (migration 132) as a wall-clock time. The check is due a day after it, after signing in again, when the clock went back, and on an explicit `sync/run_sync_now`. Tests: a stored check from yesterday asks again; Sync now asks within the day; a new sign-in asks.
- **S5 A crashed workflow step's spend is sent.** The ledger cursor passes a `.progress` row while its turn runs but remembers its `(session_id, turn_id)`. Once the session no longer runs that turn and a minute has passed with no final row, every `.progress` row left for the turn is sent; when the final row arrives instead, it alone is the turn. Test: a step that ends with zeroed figures keeps its progress row and the events add up to the ledger.
- **S6 ACP tools keep a kind name.** A completed tool that declares no name takes the ACP `data.kind` of its started entry when it is one of the protocol's fixed kinds (`read`, `edit`, `delete`, `move`, `search`, `execute`, `think`, `fetch`, `switch_mode`, `other`). Never the title. Test: a Cursor `execute` tool whose title is a command line sends `name: execute` and no part of the command.

## Review of #1451, round 3 (amends the sections above)

Blocking:
- **T1 A batch holds at most 64 long texts.** `outbox::batch` stops a batch before a 65th event whose `text` is over 2048 UTF-8 bytes, as the Worker's `maxLongTexts` asks. Test: 70 replies of 2.1 KB go in batches of 64 and 6, none refused, all stored (the fake ingest refuses a batch over the limit with 400 as the Worker does).
- **T2 Raising the level or widening the scope never reaches back.** The policy a capture last read under is kept as a pseudo-cursor. When the current policy is wider (higher level, scope removed, or a pattern added), the pending rows are read once under the old policy, then the entry log and pull request cursors move to their end, so what was written before the change is never sent under the new one. A narrower policy applies at once. Tests: 1 to 4 sends no prompt, reply or pull request from level 1's time and does send a prompt after; 2 to 3 still sends a level 2 tool but not the prompt from then; a repository added to the scope sends only its later tools.

Important:
- **T3 Paused means nothing from the paused time, whichever upload heard it.** On `409 telemetry_off` or `403 not_managed`, `upload::run` itself deletes the outbox, the cursors and the entry log of that capture (tick, quit flush or sign-out flush alike). Resuming starts every cursor at its end and sets `capture_since` to the resume time in one transaction. While paused, nothing is flushed. Test: a quit flush answered 409 leaves no cursor; a turn, a prompt and a presence minute written while paused are never sent after the policy comes back.
- **T4 An answer for an old capture never touches the next one.** Outbox rows are deleted and marked by `event_id`, never by rowid, and every state update (sent, failed, paused, dropped) and the pause's deletes require the capture id the upload started with. A pass lock serialises tick, quit flush and sign-out flush. Test: after a sign-out and sign-in with reused rowids, the old upload's delete, pause and failure change nothing of the new capture.
- **T5 A field the server would refuse is left out, a batch it refuses is halved.** Before an event enters the outbox it is conformed to the Worker's rules: `model`, `serving_model`, tool name and `mcp_server` printable 1 to 128 UTF-16 units, `price_source` and `plan` 1 to 64, `repo` `owner/name` of `[A-Za-z0-9._-]{1,100}` without dot segments, counts 0 to 1e12, `pr.number` 1 to 1e12; a bad field is dropped, an event with a bad `pr` or an `at` outside one day ahead and 729 days back is dropped. A 400 halves the batch until the event at fault is alone, and only it is dropped; the drop is reported after the pass. Only 400 and a single-event 413 drop; 408, a proxy 403, 404 and any other status keep the batch and back off. Tests: the refused fields arrive absent and the turn still goes; a refused batch of 4 loses only its bad event in 4 requests; 408, 403 and 404 keep every row.

Moderate:
- **T6 No absolute path in the shapes round 3 found.** A path continues over up to two plain words when a later word holds a `/` (lowercase too, `client share`, `Client and Co`); a path is found after `_`, `~~`, `*` marks and short flags (`-I/usr/include`), and after `file://localhost`. A sentence that runs into a spaced path may lose the words up to the next `/` with it. Test: each listed shape arrives as `…/<last part>`; `~/notes/plan.md` and prose stay.
- **T7 Imported sessions are read by when they were written.** The session cursor is `(updated_at, rowid)`, which the importer sets on every upsert, and `started`/`ended` times are compared to `capture_since` after parsing. Test: a session found by a later scan that started before one already sent still sends `session.started` and `session.ended`.
- **T8 Signing in wakes the collector.** When signing in starts a capture, the collector thread is woken at once instead of waiting for its 5-minute idle tick. Test: the sign-in test sees the wake signal.

R10 amended: the scan test compares the longest wait to the scan's own time (under a quarter of it) instead of a fixed 250 ms, so a loaded CI machine does not fail it while an unchunked scan still would.
