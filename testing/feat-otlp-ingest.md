# feat/otlp-ingest: test contract

Team Dashboard 18 (#1442, part of #1424): OpenTelemetry ingest for CI and
machines without Bridge.
Plan note: bridge://p/01a28825-b4cf-7c83-8d88-23fe85ad6bf9

## Functional Behavior

### Ingest keys: `/v1/organizations/:org/ingest-keys`

- **Who.** Org owners and org admins only. A team admin, member, guest or
  outsider gets 404, as on `/seats`.
- **Create** (`POST`, body `{ label, identity?, repo? }`):
  - `label` is printable text of 1 to 64 characters.
  - `identity`, when present, is 1 to 64 of letters, digits, `.`, `_`, `:`,
    `/` or `-`, such as `ci:acme/web`.
  - `repo`, when present, is `owner/name` and is stored lowercased.
  - Any other key in the body is a 400.
  - Answers 201 with the key's view and a `token` of the form
    `bik1.<key id>.<secret>`. The token appears in this answer only. D1
    holds the SHA-256 of the secret and never the secret itself.
  - An organization may hold at most 50 live keys. The 51st is a 409
    `too_many_keys`.
  - Writes one `audit_events` row `ingest_key.create` whose detail has the
    key id, label, identity and repo and never the token.
- **List** (`GET`): every key, live and revoked, newest first. Each row has
  id, label, identity, repo, created_by (with the person's name),
  created_at, last_used_at, revoked_at, accepted_events and
  unmatched_events. Never the hash or the token.
- **Revoke** (`DELETE .../ingest-keys/:key_id`): sets `revoked_at` and
  `revoked_by` and writes `ingest_key.revoke`. A second revoke is a 409
  `key_revoked`. A key from another organization is a 404.
- The migration is additive (`0004_ingest_keys.sql`), and the migration
  contract test lists the new table column for column.

### OTLP endpoints: `POST /v1/otlp/v1/logs` and `POST /v1/otlp/v1/metrics`

- **Auth.** `Authorization: Bearer bik1...`. A missing, malformed, unknown
  or revoked key, or a wrong secret, gets 401. All of them get the same
  answer.
- **Body.**
  - `Content-Type` is `application/x-protobuf` or `application/json`;
    anything else is a 415.
  - `Content-Encoding: gzip` is accepted.
  - The body is capped at 1 MB on the wire and 4 MB after gunzip. Past
    either cap it is a 413.
  - A body that does not decode is a 400, and nothing is stored from it.
- **Capture off.** An organization at level 0 gets 409 `telemetry_off`, and
  nothing is stored.
- **Answer.** 200, in the request's encoding:
  - an `ExportLogsServiceResponse` for logs;
  - an `ExportMetricsServiceResponse` for metrics;
  - `partialSuccess` carries the number of records not stored and a message
    naming why.
- **Store busy.** 503 with `Retry-After`. Chunks stored before the busy
  one stay stored; the exporter's resend stores each event once, because
  event ids are deterministic.
- **Metrics** are decoded and validated, and nothing from them is stored.
  The answer's `partialSuccess.rejectedDataPoints` is the number of data
  points, with a message saying Bridge reads usage from logs.
- **Idempotent.** The same request sent twice stores each event once. The
  event id is a UUID made from the key id and the record's content.
- **Bookkeeping.** `last_used_at` and the key's `accepted_events` and
  `unmatched_events` counters are updated by the request.

### Decoding

- Protobuf: `ExportLogsServiceRequest` → resource attributes, scope, log
  records. Each record carries:
  - `time_unix_nano`, else `observed_time_unix_nano`;
  - `event_name`;
  - `body`;
  - `attributes`, with string, bool, int, double, array and kvlist values.
- JSON: the OTLP lowerCamelCase form. Int64 values are accepted as numbers
  or as decimal strings.
- Unknown protobuf fields are skipped by wire type. A truncated varint, a
  length past the end, or nesting deeper than 32 is a 400.
- The event name comes from `event.name`, else `event_name`, else a string
  `body`.

### Mapping (`origin = "otlp"`)

Claude Code (`harness = "claude"`; resource and record attributes are merged
and the record wins):

| OTLP event | Contract kind | Fields |
| --- | --- | --- |
| `api_request` | `turn.usage` | `model`; tokens: `input_tokens` → uncached_input, `cache_read_tokens` → cache_read, `cache_creation_tokens` → cache_write, `output_tokens` → output; cost: `cost_usd_micros` (else `cost_usd` × 1e6) → reported_microusd with price_source `provider_reported`, else list price → estimated_microusd with `model_priced`, else none |
| `user_prompt` | `prompt` | `text` = `prompt` (else `prompt_text`) unless it is `<REDACTED>` |
| `tool_result` | `tool.completed` | tool name; kind `mcp` when the name starts `mcp__` or `mcp_server_scope` is set, else `builtin`; success; duration_ms; error_class = `error_type` |
| `tool_decision` | `approval.decided` | `reject` → deny; `accept` from source `config` → auto; any other `accept` → allow; tool name |

For Claude Code:

- `session_id` = `session.id` and `turn_id` = `prompt.id`.
- `harness_version` = `app.version`.
- `repo` = `vcs.owner.name/vcs.repository.name` when both are present and
  valid, else the key's repo.
- `billing_mode` = `unknown`.

Codex (`harness = "codex"`):

| OTLP event | Contract kind | Fields |
| --- | --- | --- |
| `codex.sse_event` with `event.kind = response.completed` | `turn.usage` | `model`; tokens: uncached_input = max(0, input − cached − cache_write), cache_read = cached, cache_write, output, reasoning = min(reasoning, output); cost: list price, else none |
| `codex.user_prompt` | `prompt` | `text` = `prompt` unless it is `[REDACTED]` |
| `codex.tool_result` | `tool.completed` | tool name; kind `mcp` when `mcp_server` is non-empty, else `builtin`; success; duration_ms. `arguments` and `output` are never kept |
| `codex.tool_decision` | `approval.decided` | `approved*` from source `config` → auto; other `approved*` → allow; `denied*`, `abort`, `timed_out` → deny |

For Codex:

- `session_id` = `conversation.id` and `harness_version` = `app.version`.
- `billing_mode` comes from `auth_mode`: `ApiKey`/`api` → `api_key`,
  `Chatgpt`/`swic` → `subscription`, anything else → `unknown`.
- Every other event name is counted and dropped, for either harness.
- Anything a source did not report is absent, never 0 or `""`.
- An id that is not a valid contract id (`[A-Za-z0-9._:-]{1,128}`) is left
  out. The event is still kept.
- Bridge's Action event `bridge.agent_run` maps to one `turn.usage` with the
  run's model, tokens and cost, `session_id` = `gha:<run id>:<attempt>`, and
  the repository.

### Who an event is about

- A key with an `identity` attributes every event to `svc:<hash>`, one row
  per identity in the organization (amended below), with no
  teams. The org's level applies, the same as for a managed person with no
  team.
- With no identity, `user.email` (case-insensitive) must match a person
  whose `managed_org_id` is the key's organization and who is still a member
  of it. That person's teams and team ceilings apply.
- In either case, no match, a missing email, or an email managed by another
  organization adds to `unmatched_events` and stores nothing. No `persons`
  row is ever created.
- `device_id` is `otlp:<key id>`.

### Policy

- `filterEvent` runs with the effective level and repository scope. At level
  1, a batch carrying `user_prompt` text stores the `prompt` event with no
  text. At level 1, tool and approval details are dropped.
- An event older than the retention window is not stored.
- Long texts follow the device rules, with one change: past 64 texts over
  2 KB in a request, the extra events are kept without their text rather
  than refused, since an exporter cannot split its batch. A 503 when the
  content key is missing.

### Store and reads

- A `turn.usage` with `origin = "otlp"` counts in the outside-Bridge ledger
  (`outside_turns`, `outside_microusd`) and marks its session `outside`, as
  `import` does.
- People (`GET .../telemetry/people`):
  - A row whose id starts `svc:` has `service: true` and the key's identity
    as its name. It is never `managed` and never counted in coverage.
  - Team admins never see service rows, because those rows are in no team.
- Overview `coverage` gains `unmatched_events`, the sum over the org's
  keys. It is a number at org scope and `null` for a team admin, since keys
  belong to the org.
- **Equivalence.** A Claude fixture and a recorded Codex fixture produce the same `rollup_daily` rows as the equivalent device events: same
  turns, the same token columns and the same cost columns.

### Console

- New admin screen "Ingest keys" (`ingest-keys`) for org owners and admins.
- It lists keys with their status, last used, and the accepted and
  unmatched counts. It has create and revoke actions; revoke asks for
  confirmation.
- After a create, the token shows once with a copy button, alongside two
  snippets:
  - The Claude Code environment block: `CLAUDE_CODE_ENABLE_TELEMETRY=1`,
    `OTEL_LOGS_EXPORTER=otlp`, `OTEL_METRICS_EXPORTER=none`,
    `OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf`, the endpoint, the
    `Authorization=Bearer` header, `OTEL_METRICS_INCLUDE_REPOSITORY=true`,
    and `OTEL_LOG_USER_PROMPTS` set to 1 only at level 3 or above.
  - The Codex `[otel]` block: `otlp-http` to `.../v1/otlp/v1/logs`, protocol
    `binary`, the header, and `log_user_prompt` true only at level 3 or
    above.
- People shows a "Service" tag on service rows.
- Overview's coverage shows "Unmatched" when it is above 0.

### GitHub Action (`actions/agent-usage/`)

- Inputs: `execution-file`, `endpoint`, `ingest-key`, optional `harness`
  (default `claude`).
- It reads the final `result` entry of the Claude Code execution file
  (`total_cost_usd`, `usage`, `num_turns`, `duration_ms`) and the model
  from the `system`/`init` entry.
- It posts one OTLP JSON `bridge.agent_run` log record with the
  repository, workflow, run id and run attempt taken from the GitHub
  environment.
- It never prints the file, the key or the server's answer. A failure warns
  and exits 0, so the agent's job is never failed by telemetry.

## Edge Cases

- Protobuf with fields out of order, repeated fields, packed and unpacked
  forms, and an unknown wire type 3/4 (groups) → 400.
- A JSON `intValue` like `"9007199254740993"` beyond the safe range: token
  and duration counts above `maxCount` drop the field, not the event.
- A Claude `api_request` with no tokens at all still counts one turn,
  priced as unknown.
- A model missing from the rate table is unpriced, never $0.
- 2,000 log records in one request are stored in chunks of at most 500.
  More than 2,000 is a 413.
- The key's org was deleted → 401.
- The same email belongs to a person in another organization → unmatched.
- Revoking a key while a request is in flight: the in-flight request may
  finish, and the next one is a 401.

## Regression Risks

- Device ingest (`/v1/telemetry:ingest`) is unchanged, and its tests stay
  green.
- `filterEvent` is shared and unchanged.
- The store's schema stays additive. The `outside` flag widens from
  `import` to `import` or `otlp`, and no stored row changes.
- People and Overview answers only add fields.
- The audit action list only grows. The console audit screen labels the two
  new actions.

## Test Coverage Plan

- `cloud/test/otlp-decode.test.ts`: protobuf and JSON fixtures, malformed
  input, gzip, the caps.
- `cloud/test/otlp-map.test.ts`: Claude and recorded Codex fixtures →
  contract events, unknown names counted, redaction markers dropped.
- `cloud/test/otlp-ingest.test.ts`: the endpoint end to end with the store,
  covering:
  - 401 for a revoked key;
  - level 1 stores no prompt text;
  - unmatched emails never create a person;
  - a service identity with repo;
  - idempotent resend;
  - rollup equivalence with device events;
  - metrics stored as nothing.
- `cloud/test/ingest-keys.test.ts`: create, list, revoke, roles, the limit,
  audit rows, and that the hash is never returned.
- Pricing (in `otlp-map.test.ts`): list price matches the device formula
  for a few models; reported beats list.
- `cloud/test/migrations.test.ts`: the new table.
- Console: `IngestKeysScreen.test.tsx` (create shows the token once,
  snippets follow the level, revoke) and the People service tag.
- Action: `actions/agent-usage/test/*.mjs` under `node --test`.
- Fuzz: the protobuf decoder (random and mutated bytes never throw anything
  but a 400 `HttpError`, never hang).

## Amendments

Changes made during implementation, each covered by a test:

- **Busy store.** A 503 can follow stored chunks; the resend dedupes (see
  Store busy above).
- **Unmatched for team admins** is `null`, not hidden.
- **Long texts past 64** lose their text and keep the event.
- **Approval source casing.** Codex 0.172 sends `source: "Config"`; both
  harnesses compare the source case-insensitively.
- **Claude fixture.** The Claude Code records are built from the
  documented attribute names and checked against the 2.1.352 binary, not
  recorded live: this machine's Claude Code telemetry is managed and
  pointed elsewhere. The Codex fixture is a real `codex exec` capture with
  personal values scrubbed.
- **Codex websocket prewarm.** Codex sends a `response.completed` for its
  prewarm request (2 input tokens, 0 output), which counts as a turn.
- **Session starts.** Exporters send no session start, so ingest adds one
  `session.started` per session a request names, at its earliest event, with
  an id from the key, the subject and the session (later requests are
  duplicates). Without it OTLP sessions counted as 0 in Overview and People,
  unlike imports. The key's accepted count still counts only records sent.
- **No tokens is unpriced.** A turn whose token counts are all missing or
  refused has no cost, never $0, even for a known model.
- **Bearer scheme in any case.** The ingest endpoint takes `bearer` and
  `BEARER`: people type the header into exporter settings by hand.
- **Many people in one request.** A collector batch can name hundreds of
  people. Looking each address up on its own cost one D1 query per address
  and two per person, so 2,000 records about 1,000 people made about 3,100
  queries, past the Worker's 1,000, and took 47 s locally. Addresses are now
  looked up 500 a query and sources read in one batch per 500 people, and
  events go to the store 500 a call (`ingestMany`) instead of one call per
  person: at most 10 queries and 6 store calls for that request, 2 s locally.
- **Claude Code billing per key.** Claude Code's OpenTelemetry does not say
  whether a turn ran on a Claude plan or an API key, so its cost reached only
  Overview's outside-Bridge ledger. A key now carries `claude_billing`:
  `subscription` (a Claude plan; cost fills API-equivalent), `api_key` (fills
  Billed) or `unknown` (the API's default). The console's create dialog asks,
  with no answer preselected. Claude Code records take it as `billing_mode`;
  Codex keeps `auth_mode`, and the Action's `bridge.agent_run` stays
  `unknown`. It is in the list, the create audit row, and fixed for the key's
  life (a new answer is a new key).
- **Unmatched once across a busy retry.** A 503 records what was stored but
  not the unmatched records: the exporter sends them again and they count
  then, instead of twice.
- **Cloudflare's store overload is a retry, not a 500.** On real Cloudflare
  (staging preview Worker), 100 senders at once into one organization made
  Cloudflare refuse calls to its store with "Durable Object is overloaded".
  That surfaced as `500 internal`, which OTLP exporters do not retry, so 16%
  to 74% of a 100,000-record flood was lost. Both ingest routes now answer
  `503 telemetry_busy` + `Retry-After: 5`, recording what earlier calls of
  the request stored (as for the store's own busy answer), and every other
  route answers `503 busy` + `Retry-After: 5`. The same flood then stored
  all 100,000 records exactly once.
- **One service row per identity.** On staging, two keys with identity
  `ci:qa/web` showed as two People rows with the same name, and replacing a
  CI key (make a new one, revoke the old) would split its history the same
  way. The row id is now `svc:` and the first 24 hex of SHA-256 of the
  organization id and the identity (a hash, because an identity may hold `/`,
  which the person URL cannot), so every key with that identity in the
  organization reports to one row, and the same identity in another
  organization is another row.
- **Proto3 JSON's NaN, Infinity and null.** On staging, a JSON request with
  one attribute `{"doubleValue": null}` (or `"NaN"`, `"Infinity"`) was
  refused whole with 400, so up to 2,000 good records went with it. Proto3
  JSON allows those: a field set to null is a field not sent, and the three
  strings are its spelling of non-finite doubles. The decoder now takes them
  (protobuf already did); a non-finite cost or count is then unknown.
- **List price beside a reported cost.** On staging, a Claude plan turn
  with a reported cost added nothing to Lee's API-equivalent. Rollups sum
  `reported_microusd` and `estimated_microusd` apart, and API-equivalent
  reads `COALESCE(estimated, reported)` per row, so once a row held any
  list-price turn, reported-only turns dropped out. The Mac sends both for a
  priced turn (`sources.rs` `cost_of`); OTLP now does the same: the reported
  cost, and the list price beside it whenever the model has a rate. Billed's
  read (`COALESCE(reported, estimated)` per row) has the mirror gap for an
  API-key turn with no report beside reported ones. That formula is on
  main and applies to the Mac's events too, so it is left for its own change.
- **D1 overloaded, and revoked keys that keep sending.** On staging, 50
  senders still using a revoked key made about 450 requests a second, each
  a D1 read, and the shared staging D1 refused queries ("D1 DB is
  overloaded. Too many resources consumed within a 10 second window"),
  answered as 500. Any route now answers a D1 overload with `503 busy` +
  `Retry-After: 5`. A Worker instance remembers key ids it found revoked,
  unknown or of a deleted organization (none comes back), so such a sender
  costs one D1 read per instance. Live keys are still read on every request,
  so revoking stays immediate.
- **Review, Dec 20.** An adversarial review of the PR found these; each has
  a test:
  - A leaver's row keeps `managed_org_id`, so the email lookup found two
    people for an address the active member holds and dropped the member's
    records as unmatched. Uniqueness is counted among active members only.
  - One resource shared by 2,000 records was copied into each record and
    written into each event id: a 100 KB request with a 5,000-attribute
    resource cost about ten million map inserts and 200 MB hashed. Records
    look attributes up in their own map, then the resource's, and each
    resource's canonical form is written once a request.
  - The synthetic `session.started` id hashed the key, so a session sent
    over two keys for the same person or identity counted twice. The id is
    the subject and the session.
  - `ingestMany` called `ingest` per person, so the queue's 10,000-event
    guard saw one person's events at a time, and a 500-person call took 500
    queue turns and transactions. The call now reserves room for all its
    events and stores them in one turn and one transaction; busy turns the
    whole call away.
  - A revoke and its audit row were separate round trips; they now commit
    in one batch, the audit insert only when the update changed the key.
  - `cost_usd` below a millionth of a dollar is written `5e-7`; the decimal
    pattern takes an exponent now.
  - A JSON number wider than 64 bits is refused as a string already was;
    `bytesValue` is base64-decoded; a null `resource`, `eventName` or metric
    kind is a field not sent.
  - An insight label on a service row is named by the key's identity.
    Findings run over managed members only, so they never name a service row.
  - The console's ingest keys screen says when it could not read the policy
    rather than set up a key as if prompts were not kept, shows no table
    under a failed first read, and says when the clipboard refused a copy.
    The screen is mounted afresh per organization (`key={org.id}`), so an
    organization switch cannot mix two organizations' answers.
  - The Action reads `codex exec --json` runs (summed `turn.completed`
    usage; no model or cost) and sends the same body again after a 429,
    502, 503 or 504, after its `Retry-After` up to 15 seconds, twice at most.
