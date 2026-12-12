# feat/telemetry-store: Test Contract

TD2 of the Team Dashboard epic (#1424), issue #1426: one telemetry store per
organization and the ingest API. Event contract v1 and "Rules every slice
keeps" in #1424 apply. Out of scope: the device collector (#1427), roles
beyond org owner and org admin on the read API (#1428), screens, OTLP (#1442),
retention and deletion jobs (#1436), reading prompt or transcript text over
HTTP (every such read is audited; the slice that shows text adds the route).
Mutation testing and fuzzing are skipped (standing decision); the ingest
validator is covered case by case and the rollups by a randomized property test.

## Functional Behavior

### Store: `OrgTelemetry` Durable Object

- SQLite-backed class `OrgTelemetry`, binding `ORG_TELEMETRY`, addressed by `idFromName(org_id)`. Migration tag `v3` with `new_sqlite_classes: ["OrgTelemetry"]` at the top level (environments inherit `migrations`, as `v1` and `v2` already do); the binding is declared in each environment.
- Trusts its caller: the Worker decides who, which org, and what level. The store records the org id it was first given; a call naming another org stores and reads nothing and answers `{ refused: "another_organization" }` (the Worker treats it as a server error).
- Exported `SCHEMA`, additive only, with the tables from #1426: `events`, `rollup_daily`, `rollup_hourly_presence`, `quota_latest`, `sessions`, plus `rollup_team_daily` (same measures keyed by `day, team_id, harness, model, repo, billing_mode`) so team totals never scan events.
- `events` primary key `event_id`; a repeated id is a duplicate whatever its body (first write wins) and changes nothing else.
- `sessions` primary key `(person_id, session_id)`, so one person can never write into another person's session row.
- Rollups update in the same transaction as the event insert, only for newly inserted events:
  - `turn.usage`: `turns + 1`; token and cost columns add the reported values. A column nobody reported stays `NULL` (unknown), never `0`. `unpriced_turns + 1` when the turn has neither `reported_microusd` nor `estimated_microusd`.
  - `session.started`: `sessions + 1`. `presence.minute`: `active_minutes + 1` and `rollup_hourly_presence.minutes + 1`.
  - Keys: `day` = UTC date of `at`; a missing `harness`, `model`, `repo` or `billing_mode` is stored as `''` in rollup keys and read back as `null`.
  - `rollup_team_daily`: one row per team in the event's `team_ids`.
  - `quota.reading`: kept in `events`; `quota_latest` keeps the reading with the latest `at` per `(person_id, harness, window)`.
  - `sessions`: created by any event with a `session_id`. `started_at` = earliest `session.started` `at` (else earliest event), `ended_at` = latest `session.ended`, `turns`, `tokens_total` (sum of reported token fields), `estimated_microusd` (NULL until reported), `tool_calls` (`tool.completed` that kept its `tool` after the level filter, so a level 1 or out-of-scope tool event adds nothing), `tool_failures` (`success: false`), `denials` (`approval.decided` with `deny`), `has_text` (any stored non-empty text). `harness` and `repo` from the first event that has them.
- Text: at most 2048 UTF-8 bytes is kept in `text_inline`. Longer text goes to R2 `TELEMETRY_CONTENT` at `org/<org_id>/<yyyy-mm>/<event_id>`, encrypted with AES-256-GCM under a per-org data key; the row keeps `text_ref` only. The data key is made once per org, stored in the object wrapped (AES-GCM) by the Worker secret `TELEMETRY_CONTENT_KEY` (base64, 32 bytes). The object is `iv || ciphertext` with the R2 key as additional data. `readText(event_id)` decrypts; a missing or tampered object reads as `null`. `readText` never makes or stores a data key: no stored key (deleted by #1436), no secret, or a secret that does not unwrap the stored key all read as `null`.
- Writing long bodies to R2 runs at most 8 puts at a time.
- Reads add up with `TOTAL()` (a column nobody reported is still `null`), so a sum past the 64-bit integer range can never fail a read.

### Ingest: `POST /v1/telemetry:ingest`

- Device token, `device: "registered"` (403 `device_not_registered` otherwise). `application/json`, body at most 1 MiB (413 `body_too_large`).
- Body `{ "schema": 1, "events": [...] }`, 1 to 500 events, no other top-level keys. Anything else is 400 `bad_request` with a detail naming the field (`body.events[3].kind: ...`), and nothing is stored. Event ids repeated inside one batch are 400.
- Order of refusals, after the body parses: the caller's `persons.managed_org_id` is null, names a deleted org, or names an org they are no longer a member of (the people `/v1/me` tells Off) → 403 `not_managed`. Effective level (TD1 `effectiveTelemetry` over the person's teams in that org and their parent teams) is 0 → 409 `telemetry_off`. More than 64 texts over 2048 bytes survive filtering → 400 `body.events: at most 64 texts over 2048 bytes in one batch`, nothing stored. A text over 2048 bytes survives filtering and `TELEMETRY_CONTENT_KEY` is unset → 503 `telemetry_content_unavailable`, nothing stored.
- Each event (event contract v1):
  - Required: `event_id` (UUID, stored lowercased), `kind` (one of the 11), `at` (RFC 3339 with `Z` or offset naming a real calendar moment: month 01 to 12, a day the month has, hour 00 to 23, minute and second 00 to 59, offset up to 23:59; not more than 1 day ahead of the server, not older than 730 days).
  - Optional, typed: `device_id`, `session_id`, `turn_id` (1 to 128 of `[A-Za-z0-9._:-]`, never `.` or `..`), `origin` (`bridge|import|otlp`), `harness` (`claude|codex|opencode|cursor|pi|grok|antigravity|gemini|other`), `harness_version` (≤ 64 chars), `model`, `serving_model` (≤ 128), `tokens` (`uncached_input`, `cache_read`, `cache_write`, `output`, `reasoning`: whole numbers 0 to 10^12), `cost` (`reported_microusd`, `estimated_microusd`: whole numbers 0 to 10^12; `price_source` ≤ 64), `billing_mode` (`subscription|api_key|local|unknown`), `quota` (`window` `5h|7d|7d_model`, `used_percent` 0 to 1000, `resets_at` RFC 3339 as for `at` with a 4-digit UTC year, `plan` ≤ 64), `repo` (`owner/name`, each side 1 to 100 of `[A-Za-z0-9._-]` and never `.` or `..`, stored lowercased), `tool` (`name` ≤ 128, `kind` `builtin|mcp|skill|subagent`, `mcp_server` ≤ 128, `success` boolean, `duration_ms` whole number 0 to 10^12, `error_class` ≤ 64), `approval` (`decision` `allow|deny|auto`, `tool` ≤ 128), `pr` (`repo` as above, `number` 1 to 10^12, `state` ≤ 32), `text` (string ≤ 16384 UTF-8 bytes).
  - Every free-text field above (`harness_version`, `model`, `price_source`, `plan`, tool `name`, `mcp_server`, `error_class`, approval `tool`, pr `state`) is printable: no control character (below U+0020 or U+007F) and not blank.
  - A wrong type or value is 400. A nested object with an unknown key is 400.
- Server-decided values: `person_id` from the token, `org_id` from the directory, `device_id` from the `x-bridge-device` header, `team_ids` = the person's teams in the org plus their parent teams at ingest time, `level` = the effective level. A `person_id`, `org_id` or other unknown top-level key in an event is not stored and counts in `dropped_fields`. A body `device_id` that differs from the header is not stored (the header wins) and counts.
- Level filter (rule 2), each removed field counts once in `dropped_fields`:
  - Level < 2: `tool`, `approval`, `pr`.
  - `text` survives only on `prompt` at level ≥ 3 or on `reply` and `tool.io` at level ≥ 4; anywhere else it is dropped.
  - Scope: at levels 2 to 4, an event whose `repo` does not match the policy's repository globs (TD1 `repositoryMatches`; a missing repo never matches a non-null scope) loses `tool`, `approval`, `pr` and `text`.
  - The event itself is always kept (a level 1 org still learns a prompt happened, with no text).
- Response `202 { "accepted": n, "duplicates": n, "dropped_fields": n }`. Re-posting a batch answers `accepted: 0`, `duplicates: <batch size>` and stores nothing new.

### Read API: `GET /v1/organizations/:org_id/telemetry/...`

- Device token, `device: "registered"` like every other org admin read (403 `device_not_registered` otherwise).
- `:person_id` and `:session_id` are percent-decoded before they are checked (`auth0%7Cmember%3Aa` is `auth0|member:a`); text that does not decode is 404.
- TD2 access: org owner and org admin of that org. Anyone else, including a member, team admin, guest or a person from another org, gets 404 `not_found` (the admin console's lists already answer this way; #1428 widens it per role). Unknown query keys are 400.
- Range: `from`, `to` as `YYYY-MM-DD` UTC days from 1970-01-01 to 9999-12-31, inclusive. Default: the 30 days ending today. `from` after `to`, or a range over 366 days, is 400. A range ending 9999-12-31 still finds sessions that started that day.
- Lists take `limit` (1 to 200, default 50) and an opaque `cursor`; they answer `{ ..., next_cursor: string | null }`. A cursor from another route or a damaged one is 400: only base64url characters, and the key inside has the shape of that list's key (a sessions cursor holds an ISO time, a person id and a session id).
- Aggregates only (rule 9); no route returns events or text.
  - `overview`: `{ from, to, totals, by_day[], by_harness[], by_billing_mode[], people_reporting }`. `totals` and each row carry `sessions, turns, tokens{uncached_input, cache_read, cache_write, output, reasoning}, cost{reported_microusd, estimated_microusd}, unpriced_turns, active_minutes`; an unreported measure is `null`.
  - `people`: one row per person with data in the range, ordered by `person_id` (no ranking), with `name` and `email` from the directory.
  - `people/:person_id`: that person's totals, `by_day`, `by_harness`, and `quota` (latest reading per harness and window). 404 when the person has no data and is not in the org.
  - `sessions`: rows from `sessions` whose `started_at` is in the range, newest first (`started_at desc, person_id, session_id`), optional `person_id` filter.
  - `sessions/:session_id`: the session row, `?person_id=` optional; without it, a session id held by more than one person answers 404. Unknown id 404.
  - `teams`: one row per team id from `rollup_team_daily`, with the team's `name` (null when the team is gone), ordered by team id.
  - `repositories`: one row per repo, ordered by repo; `null` repo shown as `repo: null`.

### Console: levels read as cumulative (asked for in review of #1449)

- The "What is recorded" choice stays one radio group (one level, as the policy stores it).
- Every level from Usage up to, but not including, the chosen one shows a check and "Included with {chosen level}" beside its name, and its name and description read in the normal text colour, so choosing Prompts visibly includes Usage and Activity.
- The chosen level has no mark (its radio is filled). Levels below the choice and Off show no mark. Choosing Off or Usage shows no marks.
- The marks follow the draft as it changes, before saving.
- Semantic tokens only, light and dark.

### Deploy

- `wrangler.jsonc`: `ORG_TELEMETRY` binding and `TELEMETRY_CONTENT` R2 binding at the top level and in both environments (`bridge-telemetry-dev`, `bridge-telemetry-staging`, `bridge-telemetry-production`).
- `cloud/README.md`: the per-object SQLite limit (10 GB on Workers Paid, writes fail with `SQLITE_FULL` past it) with measured bytes per event and the person-days that fit; the ingest and read routes; the R2 layout and key handling; the two pre-deploy steps (create the bucket, set `TELEMETRY_CONTENT_KEY`).

## Unit Tests

`cloud/test/telemetry-ingest.test.ts`:
- Parser: accepts a full event of each kind; rejects each bad field above (one case per rule), 0 and 501 events, `schema: 2`, extra top-level key, repeated `event_id` in a batch, `at` too far ahead or too old, text over 16 KB.
- Parser, from review of #1450: refuses `2026-02-31`, `2026-04-31`, `2026-02-29`, hour 24, minute 60 and offset `+24:00` in `at`; a `resets_at` that lands past year 9999; `.` and `..` as session, turn and device ids and as either side of a repo; a count over 10^12; a control character or a blank string in each free-text field. Accepts `2028-02-29` and exactly 10^12.
- Filter: level 1 drops `tool`, `approval`, `pr` and `text` and counts them (and the stored session shows `tool_calls: 0` for it, as does an out-of-scope tool event at level 4; an empty text leaves `has_text` false); level 2 keeps `tool`, drops prompt `text`; level 3 keeps prompt `text`, drops reply `text`; level 4 keeps both; out-of-scope repo at level 4 drops level 2+ fields; missing repo with a scope drops them; `person_id`/`org_id`/unknown keys counted and not kept.

`cloud/admin/src/screens/PolicyScreen.test.tsx`:
- Level 3 saved: Usage and Activity show "Included with Prompts", Prompts and Transcripts and Off show none.
- Choosing Transcripts in the draft marks Usage, Activity and Prompts; choosing Off clears every mark.

`cloud/test/org-telemetry.test.ts` (Durable Object through `runInDurableObject`):
- `SCHEMA` pinned.
- Property test: 20 seeded random batches (kinds, people, days, harnesses, repos, missing fields, duplicates across batches) ingested in pieces; every rollup table, `sessions` and `quota_latest` equal a recomputation from `events`.
- Duplicates: same event twice changes no rollup.
- Unknown stays null: a turn with only `output` leaves the other token columns `NULL`.
- R2 round trip: 3000-byte text is stored encrypted (object bytes do not contain the plaintext), `text_inline` null, `text_ref` set, `readText` returns the text; a tampered object reads `null`; 2048-byte text stays inline.
- `readText` after the data key is deleted reads `null` and stores no new key; with the secret unset or replaced it reads `null` instead of throwing.
- Overflow: 1030 turns of `output` 2^53 - 1 in separate rollup rows (the store trusts its caller, so this goes past the Worker's cap) still answer `overview`, `people`, `person`, `teams` and `repositories`, with `output` a number above 2^63.
- A range ending 9999-12-31 lists a session started that day.
- Another org id on the same object is refused.
- Pagination: 120 people, `limit` 50 → three pages, no repeats, `next_cursor` null at the end.
- Storage per event measured (`databaseSize`) for a typical level 1 mix stays under 1 KiB, the figure the README uses.

## Integration / Functional Tests

`cloud/test/telemetry-ingest.test.ts`, real local D1 and Durable Objects through the Worker:
- No token 401; unregistered device 403 `device_not_registered`.
- Guest (no `managed_org_id`) → 403 `not_managed`, nothing stored. A managed person who is not a member → 403 `not_managed`.
- Body over 1 MiB → 413; a bad batch is 400 before the directory is read.
- Managed person, org at level 0 → 409 `telemetry_off`; team ceiling 0 under an org at 2 → 409.
- Level 1 org, a `prompt` with text and a `tool.completed` with `tool` → 202, `dropped_fields: 2`, stored rows have no text and no tool.
- Same batch again → `accepted: 0`, `duplicates: n`, rollups unchanged.
- `person_id` and `org_id` in the body are ignored: the row has the caller's person id and lands in the caller's org store.
- `team_ids` holds the person's teams and parent teams.
- Long text with `TELEMETRY_CONTENT_KEY` unset → 503 `telemetry_content_unavailable`, nothing stored.
- 65 long texts at level 4 → 400 naming the cap, nothing stored; 65 long texts at level 1 (all dropped) → 202.
- Read API: org admin gets overview totals equal to what was ingested, people, person, sessions (newest first, paginated), session by id, teams, repositories. Member and team admin → 404.
- Read API with an unregistered device → 403 `device_not_registered` on every path.
- `people/auth0%7C...` and `sessions/claude%3Asession%3A42` answer 200; `people/%E0%A4%A` (bad percent text) is 404.
- `to=0000-01-01` and `to=10000-01-01` are 400; a cursor with `+`, `/`, `=` or a space is 400; a sessions cursor whose time is `not-a-date` is 400.

`cloud/test/org-readiness.test.ts`: a person in org A asking for every telemetry read path of org B (including guessed person and session ids) gets 404, and org B's store is never read.

## Smoke Tests

- Local: `npm test` in `cloud` (whole suite), `npx tsc --noEmit -p cloud`, `npm run lint` in `cloud`.
- Staging after the user merges and the deploy runs: `node cloud/scripts/smoke.mjs https://bridge-cloud-staging.agentclash.dev` and `node cloud/scripts/console-smoke.mjs https://bridge-admin-staging.agentclash.dev https://bridge-cloud-staging.agentclash.dev`.

## E2E Tests

- `bun run admin:e2e` still passes, with screenshots of the Policy screen at Prompts in light and dark showing the included marks.
- No device collector in this slice. The Worker-level tests above run the real routing, auth, D1, Durable Object and R2 (Miniflare) path.

## Manual / cURL Tests

Against staging after the user merges (no credentials, so shape checks only):

```bash
B=https://bridge-cloud-staging.agentclash.dev
curl -s -o /dev/null -w "%{http_code}\n" -X POST -H 'content-type: application/json' -H 'x-bridge-device: dev_smoke_check_01' -d '{"schema":1,"events":[]}' "$B/v1/telemetry:ingest"
for p in overview people people/x sessions sessions/x teams repositories; do
  curl -s -o /dev/null -w "$p %{http_code}\n" -H 'x-bridge-device: dev_smoke_check_01' "$B/v1/organizations/org_x/telemetry/$p"
done
```

Expected: every line 401 (never 404 or 500), which proves the routes exist and demand a token.

Before merge (the user's Cloudflare account; not done by this branch):

```bash
cd cloud
npx wrangler r2 bucket create bridge-telemetry-staging
npx wrangler r2 bucket create bridge-telemetry-production
openssl rand -base64 32 | npx wrangler secret put TELEMETRY_CONTENT_KEY --env staging
openssl rand -base64 32 | npx wrangler secret put TELEMETRY_CONTENT_KEY --env production
```
