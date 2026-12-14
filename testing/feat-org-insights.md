# feat/org-insights: Test Contract

Team Dashboard 13 (issue #1437, epic #1424): an insights agent and a weekly
org digest. Builds on TD2 (#1426, the org store), TD4 (#1428, who may read
what), TD5 and TD6 (#1429, #1430, the Overview and People numbers), TD10
(#1434, budgets and their delivery channels) and TD12 (#1436, erase and
person deletion). Plan note: "Plan: TD13 org insights and weekly digest
(#1437)".

Terms:

- **Scope**: `org`; `team:<team id>` is that team and every team inside it;
  `person:<person id>` is one person.
- **Period**: inclusive UTC days `from` to `to`, 1 to 31 days long. The
  default is the 7 days ending yesterday. The **previous period** has the
  same length and ends the day before `from`.
- **Label**: `Person N` (N from 1). Labels are numbered within one context,
  in descending order of that person's tokens in the period, with ties broken
  by person id. A label is the only way a person appears in anything a model
  reads.
- **Digest**: the text the model reads. The server renders it from the
  computed figures. Every figure in it is written exactly as it may be
  quoted.
- **Report**: what the model writes: `{headline, summary, highlights[],
  risks[], recommendations[]}`.

## Functional Behavior

### Validator (one rule set, Rust and TypeScript)

- **V1.** Numbers. A number in the report is any match of
  `\d[\d,]*(\.\d+)?` in any of its strings, with commas removed. Every
  number must equal a number that appears in the digest, read the same way
  (`$1,234.50` in the report matches `1234.50` in the digest; `38%` matches
  `38`). `12.0` and `12` are the same number; `12.5` and `13` are not.
- **V2.** People. Every `Person <digits>` in the report must be one of the
  context's labels.
- **V3.** No email address (`\S+@\S+\.\S+`) anywhere in the report.
- **V4.** Shape and bounds:
  - `headline` is 1 to 80 characters and `summary` is 1 to 600.
  - `highlights` has 1 to 5 items of `{title ≤ 48, detail ≤ 240, tone:
    neutral|good|watch}`.
  - `risks` has 0 to 5 items of `{title ≤ 48, detail ≤ 240}`.
  - `recommendations` has 0 to 4 items of `{title ≤ 60, why ≤ 240, action ≤
    240, target ≤ 60}`, where `target` is `org` or text that appears in
    the digest (a team name or a label).
  - Strings are trimmed. Unknown keys are refused.
- **V5.** The device and the cloud give the same verdict on every case in
  `testing/fixtures/org-insights/validator-cases.json`. Each case is
  `{digest, labels, report, ok, numbers, people}`. Both test suites read the
  file.

### Cloud: context (`cloud/src/insights.ts`, `cloud/src/insight-routes.ts`)

- **C1.** `GET /v1/organizations/:org_id/telemetry/insights_context?scope&from&to`
  answers 200 with `{context_id, scope, period, previous, level, digest,
  labels}`. The digest covers:
  - totals for the period and the previous one: sessions, turns, tokens,
    billed spend in USD, API-equivalent value in USD, active people and
    unpriced turns;
  - each harness: sessions, tokens, billed spend and API-equivalent value,
    this period against the previous one;
  - for `org` and `team` scopes, each team in scope by name: people,
    sessions, tokens, billed spend, API-equivalent value, 5-hour limit hits,
    and people whose 7-day reading peaked at 90% or more;
  - people as labels: sessions, tokens, billed spend, 7-day peak, 5-hour
    hits, and status (`active`, `quiet`, `not reporting`, `never
    reported`);
  - coverage: people managed, signed in, reporting, and never reported;
  - budgets covering the scope this month: the name (a label for a person's
    budget), percent used and state.
  
  Billed spend and API-equivalent value are always separate lines and are
  never added together. A figure nobody reported is written `unknown`, never
  `0`. A negative amount is written with its sign first: `-$0.50`, never
  `$0.50` or `$-1.50`.

  The people of a scope are everyone in it with usage in the period, plus the
  managed people in it (as the People list counts them). An unmanaged team
  member who never reports is not counted in a team digest's people or
  statuses.

  `labels` holds only the labels the digest prints: the people listed (at
  most 15), the person of a person scope, and the person of each budget
  listed. Someone past the list has no label, so a report naming `Person 20`
  is refused even when `20` appears elsewhere in the digest.
- **C2.** No person id, name or email appears in the digest, the labels or
  the context id, even when the directory holds names and emails for
  everyone in scope. Prompt text is never read at any capture level.
- **C3.** The store keeps the context as `insight_contexts (context_id,
  scope, period_from, period_to, digest, labels, created_by, created_at,
  expires_at)`, where `labels` maps each label to a person id. A context
  lives 24 hours. Expired rows are deleted when a new context is made.
- **C4.** Access uses the same rules as other telemetry reads (TD4):
  - org owners and org admins may use any scope;
  - a team admin may use `team:<t>` for a team in their subtree, and
    `person:<p>` for someone in their people;
  - a managed member may use only `person:<self>`;
  - anything else answers 404, as an unknown organization does. That covers
    a team admin asking for `org` or for a team outside their subtree, a
    guest, another organization and a malformed scope (400 for malformed).
- **C5.** At capture level 0 the answer is 409 `insight_telemetry_off`. A
  period longer than 31 days, or one that ends after today, answers 400.

### Cloud: insights

- **C6.** `POST /v1/organizations/:org_id/insights` takes `{context_id,
  harness, model, report}`.
  - `harness` must match `^[a-z0-9._-]{1,64}$` and `model` is 1 to 128
    printable characters.
  - The context must exist, be unexpired and have been created by the
    caller. Otherwise the answer is 404 `insight_context_not_found`.
  - Checks run in this order: the body's `context_id`, `harness` and
    `model` (400 or 404), the context and the caller's access to its scope
    (404), capture level 0 (409 `insight_telemetry_off`), then the report
    (422). So a malformed report against someone else's context is 404, and
    a post after telemetry was turned off stores and sends nothing.
  - The report is checked with V1 to V4 against the stored digest and
    labels. A failure answers 422 `insight_unsupported` with `{numbers:
    [...], people: [...], reason}` and stores nothing.
  - On success it stores `insights (insight_id, scope, period_from,
    period_to, harness, model, report, labels, created_by, created_at)`. A
    newer report for the same scope and period replaces the older one.
  - The context row is deleted (it is single use), an audit row
    `insight.generate` is written with `{insight_id, scope, period, harness,
    model}` (never report text), and the answer is 201 `{insight}`.
- **C7.** `GET /v1/organizations/:org_id/insights?scope&cursor&limit` lists
  what the caller may read, newest period first, at most 50 per page.
  `scope` filters to one scope, and omitting it lists every scope the caller
  may read. `GET .../insights/:insight_id` returns one, or 404 when it is
  missing or not the caller's to read. Each insight carries `names: {label:
  {person_id, name}}` only for labels whose person the reader may name
  (`inScope`). Other labels stay as `Person N`.
- **C8.** Who reads: the same matrix as C4. An org insight is for org
  owners and admins only. A team insight is for org admins and team admins
  whose subtree contains the team. A person insight is for that person and
  anyone in C4 who may use that person scope.
- **C9.** Digest channels: `GET` and `PUT
  /v1/organizations/:org_id/insights/settings {channels}`, org owners and
  admins only (everyone else gets 404).
  - Channels follow the budget rules: email people, Slack or webhook URLs,
    at most 5, sealed under the same org secrets key, shown only as hints.
    A new webhook's signing secret is returned once.
  - A change writes the audit row `insight.settings` with the channel kinds
    only.
- **C10.** Saving an `org` insight queues one delivery per digest channel.
  Delivery, retry, backoff, `failed` after 6 attempts, and dropping a
  delivery whose channel was removed all behave exactly as budget
  deliveries do (TD10 B6).
  - Slack gets `{text}`: the headline, the period, the summary, the
    highlights, the recommendations and a console link.
  - Email gets the subject `Bridge digest: <headline>` with the same body.
  - A webhook gets the event `insight.generated` with `{insight_id, scope,
    period, headline, summary}`.
  - People are named only as labels in anything sent. Team and person
    insights are not delivered.
  - A delivered message clears the digest's last failure only when that
    failure was on the same channel, and only when the delivery was still
    pending when it settled (a channel removed mid-send changes nothing).
- **C11.** Erasing telemetry (TD12) deletes every insight and context. A
  person deletion (TD12) deletes that person's person-scope insights and
  removes their entry from every stored `labels`, so they show as `Person
  N` forever after. It also deletes the contexts they fetched, and moves
  `created_by` on the reports they generated to the deletion's tombstone, so
  no reader sees their name as a report's author.

### Device (`bridge-core/src/org_insights.rs`)

- **D1.** `usage/run_org_insight {orgId, scope, from?, to?}` answers
  `RunOrgInsightResult {status: ready|failed|unavailable, insight?, detail?}`.
  `scope` is `{kind: org} | {kind: team, teamId} | {kind: person, personId?}`,
  and a person scope with no id means the caller.
- **D2.** The run:
  1. Pick the harness and model with the same rule as Usage insights
     (`usage_insights::selection`). None answers `unavailable` before any
     context is fetched.
  2. Fetch the context. A 404 or 409 answers `unavailable` with the
     server's reason. Signed out, or with no Bridge Cloud configured, also
     answers `unavailable`.
  3. Refuse to run when the digest contains an email address (defense in
     depth).
  4. Run one tool-less hidden briefing turn whose task is the rubric plus
     the digest, and parse the fenced JSON.
  5. Validate it (V1 to V4).
  6. On a failure, run once more with the reason appended ("These figures
     are not in the digest: 37, 90."). A second failure answers `failed`
     with the reason, and nothing is posted.
  7. Post the report. A 422 from the server answers `failed`.

  The whole run, both turns included, is bounded by one 180 s wall time:
  the retry gets what is left, no turn starts after it, and a report checked
  after it is not posted.
- **D3.** The prompt is the instructions plus the task, and nothing else.
  Its only data is the digest and the labels the server sent. A test
  inspects the exact text handed to the harness.
- **D4.** `usage/list_org_insights {orgId, scope?}` returns the cloud's list
  (C7) for the desktop panel. Both methods are additive: the protocol minor
  is bumped with its own `*_MINOR` const and an `is_additive_over` test.
- **D5.** Desktop: the Usage screen shows an **Organization insights** panel
  only to someone who is an org owner, org admin or team admin of an
  organization (`sync/list_cloud_owners`). The panel has:
  - a scope picker: the org for org admins, and the teams the person may
    use;
  - **Generate now**, with a running state, and the failed or unavailable
    detail when there is one;
  - the latest report for the chosen scope: headline, summary, highlights,
    risks and recommendations. A report just generated shows even when the
    list failed or has not loaded, and replaces the one for the same scope
    and period;
  - "Open in console".
  
  A managed member sees **My insight** (scope `person`) instead. Anyone
  else sees nothing new. A run's running state shows only under the scope
  it is writing for. A team admin's scopes include every team under one
  they administer. Labels become names in any form the validator accepts
  (`person 1`, `Person 01`, `PERSON  1`), here and in the console.
- **D6.** `bridge://insights/<org_id>?scope=org|team:<id>|person`, clicked
  inside Bridge (a chat, a note, a workflow run), opens Usage on that panel
  with that scope chosen. It never starts a run on its own. Bridge
  registers no URL scheme with macOS, so a browser cannot open it: the
  console never links to it and says where in Bridge to generate instead.

### Weekly digest (decision A in the plan note)

- **W1.** `WorkflowStep` gains an optional `action`. Its first variant is
  `{kind: orgInsight, orgId, scope}`. A step with an action runs
  `org_insights::run` with the step's harness and model instead of an agent
  turn. It is recorded as a step like any other: status, summary (the
  headline or the failure reason), and spend from the hidden turn. Its
  `instructions` must be empty: the step runs no agent, and an older build
  that ignores `action` then refuses the step instead of running it as an
  agent step. The step's harness must be one Bridge certifies for briefings,
  checked when it runs. A dry run of an action step writes and sends
  nothing: no hidden turn, no context fetch, no post. It records the insight
  it would write as a previewed effect and succeeds with a summary that says
  so. A run stopped while an action step runs fetches, writes and posts
  nothing more: the step checks the run is still the runner's before the
  context, before each turn and before the post.
- **W2.** Workflow validation requires an action step's `orgId` to be an
  organization the person administers (org or team admin), and keeps every
  existing rule for agent steps. Scope `org` needs an org owner or admin; a
  team scope needs an org admin or that team's admin. A team admin's teams
  include every team under one they administer, as far as the cached owner
  list shows. An action's `teamId` and `personId` are checked as Bridge
  Cloud checks them, whatever the role. A workflow with an action step
  grants no servers and uses no worktree: not on the workflow and not on any
  other step.
- **W3.** Template `weekly-org-digest`, "Weekly org digest": every Monday at
  09:00, scope `org`, offered only to org owners and org admins. Its
  timezone is the org's decision-settings time zone when readable, else the
  person's. Its step names a model the harness lists: the briefing writer's,
  or the catalog's briefing default when the writer is an unlisted alias.
- **W4.** Sync: a synced workflow with an `action` step reaches another
  device of the same person intact. Older builds skip it rather than
  failing the pull: they ignore the unknown `action` field and refuse the
  step's empty instructions, which refuses that one record. Pinned by a
  decode test that strips `action` from the payload, as an older decoder
  does. A pulled action's ids are read as the validator reads them:
  organization and team ids as path segments, a person id up to 255
  characters.

## Unit Tests

Cloud (`cloud/src/*.test.ts`, vitest):

- `insights.test.ts`: `numbersIn`, `validateReport` on every fixture case
  (V5), label numbering and ties, the digest rendering `unknown` and
  separate billed and API-equivalent lines, and a period that is too long or
  ends in the future.
- `insight-routes.test.ts`: the access matrix for context, post, list and
  get (C4, C8); level 0 (C5); post validation, 404 and 422 bodies; replace on
  the same scope and period; single-use contexts; audit rows carrying no
  report text; names only for in-scope labels.
- `insight-delivery.test.ts`: an org insight queues one delivery per channel;
  team and person insights queue none; the Slack and webhook bodies; retry
  and drop as for budgets.
- `org-telemetry.test.ts` additions: erase and person deletion (C11), the
  schema pin, and expired contexts being swept.

Device (`cargo test -p bridge-core org_insights::`):

- `validator_agrees_with_the_shared_fixtures` (V5).
- `prompt_holds_only_the_digest_and_labels` (D3).
- `an_invented_figure_is_retried_once_then_failed` (D2, using a scripted
  harness).
- `a_digest_with_an_email_is_refused_before_any_turn` (D2.2).
- `unavailable_when_signed_out_or_off` (D2.1).
- `scope_wire_round_trips`.

Workflows (`cargo test -p bridge-core workflow`):

- `an_action_step_runs_the_org_insight_without_an_agent_turn`.
- `a_dry_run_action_step_writes_and_sends_nothing`.
- `the_digest_writer_names_a_model_its_harness_lists`.
- `action_step_validation`.
- `weekly_org_digest_template_only_for_org_admins`.
- `older_payload_decoder_skips_an_action_step` (W4).

Protocol:

- `cargo test -p bridge-protocol` (drift, params naming, additive minor).

Frontend (vitest, jsdom):

- `OrgInsights.test.tsx`: the panel is hidden for non-admins; My insight for
  a managed member; the scope picker; Generate now with running, ready,
  failed and unavailable states; the deep link picking the scope.
- `WorkflowEditor.test.tsx`: an action step shows what it writes instead of
  an instructions box, and the workflow can still be saved.
- `cloud/admin/src/screens/InsightsScreen.test.tsx`: the list by period, the
  scope filter, report sections, channels editing (org admins only), and the
  "Generate one in Bridge" guidance for those who may generate (no
  `bridge://` link). AuditScreen labels the new actions. Periods group
  once however the list interleaves them; changing the filter while older
  insights load leaves Load older usable; unchanged email recipients keep
  their channel id on save; removing a draft channel removes only that one.

## Integration / Functional Tests

- The device runs against a fake cloud server: context to hidden turn
  (scripted) to post to stored. Then the weekly workflow fires on a fake
  clock, and exactly one insight is stored and exactly one Slack delivery is
  sent to the fake Slack (issue acceptance 4).
- Worker plus Durable Object (`wrangler` vitest pool): a full round trip
  with a seeded org, a team admin and a member, covering every row of the
  access matrix.

## Smoke Tests

- `bun run build`, `bun run lint`, `bun run test`, `cargo test
  --workspace`, and `cd cloud && npm test` all green.
- The console builds (`bun run admin:build`), and the Insights nav entry
  shows for admins only.

## E2E Tests

- `bun run admin:e2e` step: an org admin opens Insights, sees a seeded
  report with names in place of labels, and a report with an invented
  figure is refused. The run has no content key, so adding a Slack channel
  is refused in words; saving an email channel works. The CSP and axe
  checks pass in light and dark.
- A live run on the local cloud rig (wrangler dev, fake WorkOS, a scratch
  daemon): seed telemetry, then Generate now with real Claude (Haiku). The
  report is stored, shows on the Mac and in the console, and the fake Slack
  receives one message. A team admin daemon gets 404 for `org`.

## Evals

- `BRIDGE_ORG_INSIGHTS_EVAL=1 cargo test -p bridge-core org_insights_eval
  -- --ignored`: 12 fixture contexts (a busy week, a quiet week, plan-limit
  pressure, not reporting, a spend jump, a team scope, a person scope, unknown
  figures), each run once on the real harness. Gates:
  - at least 11 of 12 validate on the first answer;
  - every invented-figure probe (a context and a reply with a planted
    figure) is rejected;
  - 0 prompts contain an `@` or a person id;
  - the quiet-week case says the week was quiet and does not invent a trend.
  
  Results are pasted unedited in the PR.

## Manual / cURL Tests

```sh
# context (org admin token), then post an invented figure: 422
curl -s -H "authorization: Bearer $T" -H "x-bridge-device: $D" \
  "$CLOUD/v1/organizations/$ORG/telemetry/insights_context?scope=org" | jq .
curl -s -X POST -H "authorization: Bearer $T" -H "x-bridge-device: $D" -H 'content-type: application/json' \
  -d '{"context_id":"'$CTX'","harness":"claude","model":"haiku","report":{"headline":"Spend up 999%","summary":"s","highlights":[{"title":"t","detail":"d","tone":"watch"}],"risks":[],"recommendations":[]}}' \
  "$CLOUD/v1/organizations/$ORG/insights" | jq .   # 422 insight_unsupported, numbers ["999"]
# team admin asking for org scope: 404
curl -s -o /dev/null -w '%{http_code}\n' -H "authorization: Bearer $TA" -H "x-bridge-device: $DA" \
  "$CLOUD/v1/organizations/$ORG/telemetry/insights_context?scope=org"
```

## Edge Cases and Error States

- A context fetched by one admin cannot be posted by another (404).
- Two admins generating the same scope and period: the later post replaces
  the earlier one, and both deliveries go out (each save is a new digest).
- A model answer with no JSON, or JSON of the wrong shape, counts as a
  validation failure (retried once).
- A harness that is unavailable answers `unavailable` without fetching a
  context.
- A wall time over 180 s, across both turns, answers `failed` and posts
  nothing.
- A person who leaves the org: their label keeps rendering as `Person N`
  for readers who may no longer name them.
