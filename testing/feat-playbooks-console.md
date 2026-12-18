# Test contract: playbooks, PR 2 of 3 (#1440)

Branch `feat/playbooks-console`, stacked on `feat/playbooks-foundation` (PR 1,
#1589). It covers slices P6, P7 and P7b of the plan note
(`bridge://p/01a27f9d-5dea-7a11-b60c-03ab8baff12f`):

- **P6** measurement: adherence from `rule.delivered`, a before and after card
  per active playbook with a difference-in-differences verdict against the
  rest of the organization, a pre-trend placebo, verdict thresholds, and
  automatic flagging (never automatic retiring).
- **P7** console: a Playbooks screen (Candidates, Active, Flagged, Retired), a
  New playbook composer, a Propose a playbook form for members, a review card
  with reach, context cost and conflicts, and "Draft a playbook" on a finding.
- **P7b** desktop: Propose to my team on a personal rule, My proposals with
  status and the admin's reason, and a chat tool that drafts a playbook the
  person must confirm in the app before anything is sent.

Out of scope here (PR 3): agent-written drafts (P1 to P3), evals and fuzzing
(P8). Skills wait for #1483 Part B. The Overview tile and the digest line are
not in this PR.

## Behavior

### Measurement (P6, cloud)

Inputs, all from the organization's own store:
- Treatment people: those in `rollup_team_person_daily` for the target team
  in the window. An organization-wide playbook has every person as treatment
  and no comparison group.
- Comparison people: everyone else in `rollup_daily` in the window.
- Windows: before = the 28 days before `published_at`; after = the 28 days
  from `published_at`. When either side has too little data at day 28, the
  after window grows to 56 days. Novelty: the treatment rate for days 1-14 and
  15-28 is shown apart.
- Metrics (lower is better for all four):
  - `tool_failure_rate {tool}`: failures / calls of that tool name, from
    `rollup_tool_daily`.
  - `turn_failure_rate`: `turn.failed` events / turns.
  - `denial_rate`: denied approvals / approvals, from `approval.decided`.
  - `cost_per_session`: cost / sessions, from `rollup_daily`.

Results:
- **Adherence** (rule playbooks): in-scope sessions after publish that got a
  `rule.delivered` naming the playbook's record id, divided by in-scope
  sessions. Below 30%: `adoption: "not_adopted"`, and no verdict.
- **Last used**: the newest `rule.delivered` naming it; `never_used: true`
  when none.
- **Verdict**, one of `likely_helped`, `no_detectable_change`, `likely_hurt`,
  `not_enough_data`, or `measuring` before day 28:
  - `not_enough_data` when either group has fewer than 30 sessions or 5 people
    in either window, when there is no comparison group, when the playbook has
    no primary metric, or when the pre-trend placebo fails. The reason is
    given (`too_few_sessions`, `too_few_people`, `no_comparison`, `no_metric`,
    `pretrend`), or, after the counts pass, when adherence is under 30%
    (`not_adopted`: a change cannot be the playbook's). No percent is shown,
    only raw counts and window sizes.
  - Otherwise the DiD estimate with a 95% interval: entirely below 0 is
    `likely_helped`, entirely above 0 is `likely_hurt`, else
    `no_detectable_change`.
  - Pre-trend placebo: the same DiD between days -56 to -29 and -28 to -1. If
    its 95% interval excludes 0, the verdict is `not_enough_data` with
    `pretrend`.
- **Guardrails**, labeled descriptive: treatment cost per session before and
  after, and treatment pull requests merged vs closed unmerged before and
  after.

Job:
- Once a day (store alarm), only for `active` and `flagged` playbooks, at most
  50 per organization, newest first. Results are stored per playbook with the
  time they were computed.
- An `active` playbook is flagged (status `flagged`, `flag_reason`) when its
  verdict is `likely_hurt` (`hurt`), or when it is a rule never delivered 14
  days after publish while its team had 30 or more sessions (`unused`). The
  store writes an audit row `playbook.flag`. Nothing is ever retired by the
  job. A flagged playbook stays flagged until an admin retires it or keeps it
  (`:keep`, back to `active`, audit `playbook.keep`).

Routes (same access as the list: org owners and admins, and team admins for
their teams; anyone else 404):
- `GET /v1/organizations/:org/playbooks/:id/results`: the stored result, or
  one computed now when none is stored yet.
- `GET /v1/organizations/:org/playbooks/:id/review`, for a candidate or a live
  one:
  - `reach`: sessions and people of the target in the last 28 days;
  - `context`: this text's tokens (characters / 4, rounded up), the target's
    live rule tokens (the target's own plus every organization-wide one), and
    the budget (2,000);
  - `conflicts`: live rule playbooks on the same target or organization-wide
    whose word overlap with this text is 0.5 or more (Jaccard on lowercased
    words), with ids and titles.
- `POST .../playbooks/:id:publish` takes an optional `replaces`: a live
  playbook on the same target. After the publish it is retired (its record
  removed), audited as `playbook.retire` with `replaced_by`. A `replaces` that
  is not live on the same target answers 409 `replaces_invalid` and publishes
  nothing.
- `POST .../playbooks/:id:keep`: flagged to active, admin only.

### Console (P7)

- A **Playbooks** screen for org owners, admins and team admins (tabs
  Candidates, Active, Flagged, Retired), and for every other member (Propose a
  playbook, My proposals with status and reason, and the live playbooks that
  reach them).
- **New playbook** (admins): kind (rule, MCP setup, model default), title,
  text, target (organization or one of their teams), rule kind for a rule,
  path globs, Required or Guidance, optional primary metric, optional reason.
  Publish now or save as a candidate. Calls send `via: "web"`.
- **Review card** on a candidate: the exact text (editable), target,
  Required/Guidance, reach, context cost with a warning over budget (never a
  block), conflicts with a "Replace this one" choice, Publish, Dismiss with a
  reason. A member's proposal shows "From <name>".
- **Active and Flagged** cards: Last used or Never used, adherence, the verdict
  in words with the interval, or "Not enough data" with counts and window
  sizes and no percent, weeks 1-2 and 3-4, guardrails labeled descriptive,
  Retire, and on Flagged also Keep.
- **Draft a playbook** on a finding in Needs attention opens the composer with
  the finding's title as the reason and, when the finding names a tool, that
  tool's failure rate as the metric. Amended during P7: a finding carries no
  team, so the target starts at the first one the person may write for.

### Desktop (P7b)

- Protocol 1.x+1 (additive), methods:
  - `sync/propose_playbook { orgId, targetOwnerId, title, text, ruleKind?,
    pathGlobs?, reason?, fromRecordId? }` -> the created playbook, sent with
    `via: "chat"`.
  - `sync/list_my_playbooks { orgId }` -> `{ proposals, active }`.
  - `sync/list_playbook_drafts {}` and `sync/resolve_playbook_draft
    { draftId, action: "send" | "discard", targetOwnerId? }`.
- Taste rules: each personal rule has **Propose to my team**, which opens the
  team picker and calls `propose_playbook` with the rule's text and kind.
- A Team playbooks panel lists My proposals (status, the admin's reason) and
  pending drafts.
- Chat tool `playbook_propose { title, text, rule_kind, team, reason }` on the
  `bridge-org` server writes a local draft only and answers that the person
  must confirm it in Bridge. Nothing reaches Bridge Cloud until the person
  presses Send on the draft. Incognito chats are refused. The draft is
  validated like the cloud does (lengths, control characters).
- Amended during P7b:
  - `fromRecordId` is dropped: the cloud stores no link to the personal
    rule, so the desktop sends the rule's text and kind instead.
  - `path_globs` stays on `sync/propose_playbook` (a personal rule's paths go
    with it); the chat tool takes no paths.
  - Drafts are capped at 3 per chat and 20 on the Mac (429 past that), and
    refuse credentials as `memory_propose` does.
  - Proposing needs no Taste rules sync, only a signed-in person in an
    organization; Share with team still needs it.
  - The tool is in the Claude sidecar's reviewed allowlist
    (`BRIDGE_ORG_REVIEWED_TOOLS`), since Bridge shows the draft to the
    person before anything is sent, like `memory_propose`.
  - The drafts table is schema migration 142.

## Unit Tests

Cloud (vitest in workerd unless noted):
- `playbook-measure.test.ts` (pure functions):
  - DiD estimate and interval on known inputs;
  - each verdict and each `not_enough_data` reason;
  - the pre-trend placebo;
  - adoption under 30%;
  - the 56-day extension.
- `playbook-results.test.ts` (through the Worker, data seeded by ingest):
  - adherence and last used from `rule.delivered`;
  - a seeded improvement gives `likely_helped`, a seeded regression
    `likely_hurt` and a flag with an audit row;
  - a small team gives `not_enough_data` with counts and no rate;
  - an organization-wide playbook gives `no_comparison`;
  - the job only measures live playbooks;
  - keep unflags.
- `playbook-routes.test.ts` additions:
  - review: reach, context and conflicts;
  - `replaces` retires the old playbook, and an invalid `replaces` is refused
    with nothing published;
  - results and review refuse members with 404.

Console (vitest, jsdom, `cloud/admin/src`):
- `PlaybooksScreen.test.tsx`:
  - tabs per role;
  - a member sees Propose and their proposals only;
  - the composer sends the right body with `via: "web"`;
  - the review card shows the context warning and publishes with `replaces`;
  - dismiss sends the reason;
  - "Not enough data" never shows a percent.
- `Console.test.tsx`: the Playbooks screen in the nav for each role.

Desktop:
- `bridge-protocol`: params round trip, unknown keys refused, handshake bump.
- `bridge-core`:
  - `propose_playbook` sends the right body with the person's token and
    `via: "chat"`;
  - `playbook_propose` writes a draft only, refuses incognito, and validates;
  - resolving a draft sends or discards it exactly once.
- `src/components/TasteRules.test.tsx`: Propose to my team calls the API with
  the rule's text and the chosen team.
- `cargo test -p bridge-deck --lib` passes unfiltered after the Tauri
  commands change.

## Integration / Functional Tests

- Cloud end to end in workerd:
  - a member proposes from the desktop route body;
  - an admin reviews it with conflicts and publishes it replacing an older
    rule;
  - the member's next pull has the new record and a tombstone for the old one.
- Staging E2E (with PR 1 and PR 3, throwaway WorkOS users):
  - the console screens for an owner, a team admin and a member;
  - a member proposing from the Bridge app;
  - the chat tool drafting and the person confirming.

## Edge Cases

- A playbook published less than 28 days ago shows `measuring` with adherence
  only.
- A team with no comparison activity gives `no_comparison`, never a verdict.
- A deleted person's rows count in totals and never appear by name.
- `replaces` naming itself, a retired one, or one on another target: 409.
- Two drafts with the same text are both kept locally; the cloud refuses the
  duplicate on send with `playbook_duplicate`, and the draft stays for the
  person to discard.
- A draft for a team the person has since left: 404 on send, and the draft
  stays.

## Expected Outputs

- `GET .../results`:
  ```json
  { "result": { "computed_at": "...", "adherence": 0.82, "adoption": "adopted",
      "last_used": "...", "never_used": false,
      "verdict": "likely_helped", "estimate": -0.07, "interval": [-0.11, -0.03],
      "windows": { "before_days": 28, "after_days": 28 },
      "counts": { "treatment": { "before": { "sessions": 140, "people": 9 }, "after": {...} }, "comparison": {...} },
      "novelty": { "weeks_1_2": 0.12, "weeks_3_4": 0.10 },
      "guardrails": { "cost_per_session": { "before": 410000, "after": 395000 }, "prs": { "before": { "merged": 12, "closed": 3 }, "after": {...} } } } }
  ```
- A `not_enough_data` result carries `reason` and counts, and no `estimate`
  or `interval`.

## Acceptance Criteria

- Every unit test above passes. tsc, oxlint, `bun run lint`, the clippy
  ratchet for touched files, and the protocol artifact check are clean.
- No verdict ever shows a percent below the thresholds.
- Nothing in chat reaches Bridge Cloud without the person's Send.
- Measurement never auto-retires.

## Review fixes (#1591 review)

Each fix has a regression test that fails on the code before it.

| Finding | Test |
|---|---|
| A reviewer saw only the text, not the verb or the paths agents get | `PlaybooksScreen.test.tsx` "shows exactly what agents read on a candidate..." and the review test's `[data-rendered]` |
| A model default could not be submitted (no harness or model) | `PlaybooksScreen.test.tsx` "saves a model default for review with its harness and model..." |
| An erase or a person's deletion left the stored card readable | `playbook-results.test.ts` "drops a stored card with the telemetry...", "drops stored cards when one person's telemetry is deleted" |
| A delivery in an older session counted toward the new sessions | `playbook-results.test.ts` "counts a delivery only in the session it went to..." |
| A team below Activity was flagged unused | `playbook-results.test.ts` "flags nothing unused and claims no adoption when the team sends below Activity"; `playbook-measure.test.ts` "claims no adoption and flags nothing unused..." |
| One tool call a window gave a verdict with a zero-width interval | `playbook-measure.test.ts` "never gives a verdict from one tool call a window..." |
| The daily cap always skipped the oldest playbooks | `playbook-results.test.ts` "measures every live playbook over two days..." |
| Retention changed the verdict as before-window events expired | `playbook-results.test.ts` "keeps the verdict when retention removes the events..."; `org-telemetry.test.ts` rollup pair and "failed turns and approvals by day" |
| The dialog offered replacements the API refuses | the review test: one checkbox, `[data-conflict-elsewhere]` for the wider rule |
| Cost novelty shown as a percent | `PlaybooksScreen.test.tsx` "shows a cost metric's weeks in dollars, not as a percent" |
| Design-system CI (loading copy, `text-destructive-foreground`) | `src/designSystem.test.ts` (fails 2 checks on the old screen) |
| No warning when the desktop's 2,000-byte team section drops a rule | `playbook-routes.test.ts` "sums the desktop's team section in UTF-8 bytes..."; `playbookLine.test.ts` parity; the review test's `[data-review="bytes"]` |
