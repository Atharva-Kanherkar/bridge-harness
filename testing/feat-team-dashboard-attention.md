# feat/team-dashboard-attention: Test Contract

Team Dashboard 15 (issue #1439, epic #1424): the "Needs attention" list.
Builds on TD3 (collector), TD4 (who sees what), TD10 (channels and the alarm),
TD12 (deletion) and TD13 (digest).

Terms:

- **Worked**: a `turn.usage` event with output tokens above 0. A failed turn
  also writes a `turn.usage` with none, so a turn alone proves nothing.
- **Working day**: Monday to Friday, UTC.
- **Firing**: the last run saw the condition. A finding that is not firing is
  **quiet**.

Deviations from the issue, on purpose:

- No `stuck_loop`: on one person's month of chats it fired twice, both false
  (13 and 16 failures written within 20 ms when a turn ended).
- No `denial_heavy`: 0 denials in 5,301 approvals.
- No `unpriced_usage`: the Overview already shows unpriced turns.
- `rate_limited_streak` becomes `limit_days` (3 of the last 7 days).
- New: `login_expired`, `provider_down`, `tool_failing`, from what really
  stopped people.
- No model-written explanation. Each finding has fixed text and a fix.

## Functional Behavior

### The Mac

- **M1.** An `error` entry of a chat the person opened makes one
  `turn.failed` event with `failure.reason`, at Activity and above, inside the
  repository scope. Never at Usage, never outside the scope.
- **M2.** The reason is the failure Bridge stamped on the entry, else
  Bridge's own classifier over it: `usage_limit`, `rate_limit`, `auth`,
  `capacity`, `server_error`, `connection`, `context_full`, `output_limit`,
  `model_unavailable`, `safety_block`, `harness_denial`, `unknown`. An
  aborted turn and an error the provider retries itself send nothing.
- **M3.** The error's text, code and explanation are never sent.
- **M4.** The level descriptions in Bridge and the console both say Activity
  records why a turn failed.

### Ingest

- **I1.** `turn.failed` with a known reason is stored. An unknown reason, or
  any other key in `failure`, is 400.
- **I2.** Below Activity, or outside the scope, `failure` is dropped and
  counted, and the event stays.
- **I3.** A store from before this change gains the column and keeps its rows.

### Rules (`cloud/src/detectors/`, pure; each with a firing and a quiet case)

- **R1. `login_expired`** (person and harness, high): the latest `auth`
  failure is within 72 hours and nothing worked after it, and the first
  failure since it last worked is at least 30 minutes old.
- **R2. `provider_down`** (harness, high): at least `outage_people` (2)
  people whose latest `capacity`, `server_error` or `connection` failure is in
  the last 2 hours with nothing worked after it.
- **R3. `limit_days`** (person and harness, medium): a limit (a `usage_limit`
  or `rate_limit` failure, or a 5-hour window at 100%) on at least
  `limit_days` (3) of the last 7 days.
- **R4. `spend_jump`** (person, medium): today's or yesterday's cost is above
  `spend_times` (3) times the median of the person's active days in the 28
  before it, with at least 7 such days, and at least `spend_floor_microusd`
  ($20). Evidence: the day, its cost, the usual day, the part billed to API
  keys, and the 5 sessions that cost most. The text never calls it billed.
- **R5. `tool_failing`** (MCP server, medium): over today and yesterday, at
  least `tool_min_calls` (10) calls with a known outcome, at least
  `tool_fail_percent` (50) percent failed, and failures from at least
  `tool_people` (2) people.
- **R6. `harness_silent`** (harness, medium): at least `silent_people` (3)
  people managed now used it in the 7 days up to its last event, and at least
  `silent_days` (2) full working days have passed since with none.
- **R7. `person_silent`** (person, low): a managed person with activity on at
  least 5 days of the 14 up to their last one, and at least
  `person_silent_days` (5) full working days since with none. Never for
  someone who left or is no longer managed.
- **R8.** Nothing fires while the organization's level is Off.

### Findings

- **F1.** One row per rule and target. A later run updates it.
- **F2.** Over as soon as a run no longer sees it: `resolved`, so an open
  finding's words are still true. Two linger, for 7 days at most:
  `spend_jump`, which is about one day, and `login_expired`, until a turn
  works. It fires again after a quiet day: `open`, with a new `first_seen`.
  (Changed while reviewing: the first version kept every finding open for 7
  quiet days, so a fixed sign-in still read "nothing has worked since".)
- **F3.** An acknowledged finding stays acknowledged while it keeps firing.
  It went quiet for a day and fires again: it opens again. A shorter gap is
  the same trouble, so it stays acknowledged.
- **F4.** Findings about an organization, harness or tool hold counts, never
  person ids.
- **F5.** Deleting a person's telemetry deletes findings about them. Erasing
  the organization's deletes them all.
- **F6.** The run is hourly while the store has recent telemetry. A failed
  run never stops budgets, digests or retention.

### Routes

- **A1.** `GET /v1/organizations/:org/telemetry/findings?status=open|all&person=`.
  Org owners and admins see everything. A team admin sees findings about
  people in their teams. A member sees only their own. A guest or another
  organization: 404.
- **A2.** `PATCH .../findings/:id {"status":"acknowledged"|"open"}`: org
  owners and admins, and team admins for their people. A member: 403 on their
  own, 404 on anyone else's. Audited.
- **A3.** `GET` and `PUT .../findings/settings`: org owners and admins only.
  Thresholds, rules turned off, rules that alert. A bad value is 400 naming
  the field. Saving runs the rules again at once. Audited.

### Alerts and digest

- **N1.** A rule that alerts sends each newly opened finding once to the
  digest channels (Insights). A finding that opens again within 24 hours
  sends nothing more. No rule alerts by default.
- **N2.** The weekly digest lists open findings in scope, people as
  `Person N`, never an email.

### Console

- **C1.** Overview shows "Needs attention" first: high, medium, low; firing
  before quiet; each with what happened, the fix and links. None: one calm
  line. Not shown to a member who only sees totals.
- **C2.** Acknowledge removes it from the open list and can be undone.
- **C3.** The person page lists that person's. My usage lists the caller's
  own, worded to them, with no Acknowledge.
- **C4.** Org admins can change thresholds, turn a rule off and choose which
  alert. Saving checks again at once, so the list shown is by the new rules.
- **C5.** The session timeline shows a failed turn and why.
- **C6.** Below Activity, it says which checks need Activity.

## Unit and integration tests

- `cloud/test/detectors.test.ts`: R1 to R7, firing and quiet.
- `cloud/test/findings-store.test.ts`: F1 to F6, R8, N1 with a fake clock.
- `cloud/test/findings-routes.test.ts`: A1 to A3, I1, I2, N2.
- `team_telemetry/tests.rs`: M1 to M3.
- `cloud/admin/src/FindingsPanel.test.tsx` and the screens' tests: C1 to C6, M4.

## Smoke and end-to-end tests

- Local: the console e2e run stays green.
- Staging, real Worker and real D1, with throwaway people: a managed person's
  built Bridge daemon runs a real turn that fails on sign-in; the finding
  appears for the admin, for that person, and for nobody else. Acknowledge,
  settings and the other rules are checked on seeded telemetry sent through
  the real ingest route. Everything made is deleted after.

## Manual / cURL tests

```bash
curl -sS "$API/v1/organizations/$ORG/telemetry/findings" -H "authorization: Bearer $ADMIN" -H "x-bridge-device: $DEVICE"
```
