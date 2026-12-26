# feat-playbooks-foundation — Test Contract

Part of Team Dashboard 16, playbooks. The full design is the Bridge note
"Plan: Team Dashboard 16, playbooks". This branch is the first of three PRs and
covers slices P0, P4 and P5:

- **P0** team and organization rules reach every agent, ranked before personal
  rules, and Bridge records which ones each chat received.
- **P4** the playbook store and routes in Bridge Cloud: hand-written playbooks
  by admins, proposals by any team member, and the admin's decision.
- **P5** publishing: a rule playbook becomes a `taste_rule` record on the team
  or organization owner, locked when Required. MCP setups and model defaults
  are stored as recommendation cards.

Later PRs: the console screen, chat and desktop surfaces, and measurement
(PR 2); agent-drafted proposals, evals and safety checks (PR 3). Skills wait
for the `skill` collection (#1483 Part B) and are refused here with a clear
error.

## Functional Behavior

### Playbook model (Bridge Cloud, one `playbooks` table per organization store)

- Id `pbk_` + 32 hex. Kinds: `rule`, `mcp_setup`, `model_default`. `skill` is
  refused with 400 `body.kind: skills are not available yet`.
- Source: `manual` (written by an admin), `member` (proposed by a team member).
  `agent` is reserved for PR 3 and refused on these routes.
- Status: `candidate`, `active`, `dismissed`, `withdrawn`, `retired`.
  (`flagged` arrives with measurement in PR 2.)
- Target: one team owner or the organization's own owner (`target_owner_id`).
- Fields: `title` (1..120), `text` (1..2000, no control characters except
  newline), `rule_kind` (`code_prefer` | `review_prefer` | `review_avoid`,
  rules only, default `code_prefer`), `path_globs` (0..16, each 1..200),
  `required` (bool, rules only), `reason` (0..500), `primary_metric`
  (optional, one of `tool_failure_rate {tool}`, `turn_failure_rate`,
  `denial_rate`, `cost_per_session`), `harness` and `model` (model defaults
  only), `evidence` (0..20 of `{kind: "session", id}`).
- A duplicate (same kind, target and normalized text) of a candidate or active
  playbook answers 409 `playbook_duplicate` with the existing id.

### Who may do what

| Action | Route | Allowed |
|---|---|---|
| List the queue | `GET /v1/organizations/:org/playbooks?status=` | Org owner and org admins: all. Team admins: playbooks targeting a team they admin. Anyone else: 404 |
| My view | `GET /v1/organizations/:org/playbooks/mine` | Any org member: their own proposals, and active playbooks that reach them (their teams, their teams' parents, the organization) |
| Write one by hand | `POST /v1/organizations/:org/playbooks` | Anyone who can write the target owner (`canWrite`). `publish: true` makes it active at once |
| Propose | `POST /v1/organizations/:org/playbooks/proposals` | Any member of the target team, or any org member for an org target. At most 5 open candidates per person (409 `too_many_proposals`) |
| Publish | `POST .../playbooks/:id:publish` | `canWrite` on the target. May edit title, text, rule kind, path globs, required, primary metric before publishing |
| Dismiss | `POST .../playbooks/:id:dismiss` | `canWrite` on the target, optional comment |
| Withdraw | `POST .../playbooks/:id:withdraw` | The author, while it is a candidate |
| Retire | `POST .../playbooks/:id:retire` | `canWrite` on the target, active only |

- A member who is not in the target team gets 404 for that team, as owners are
  hidden today.
- A member who can see the target but cannot write it gets 403
  `role_required` on publish, dismiss and retire.
- No signal is ever required: a hand-written playbook with no evidence and no
  metric publishes.
- Evidence ids a member attaches must be sessions of their own; anyone else's
  answers 400 `body.evidence[i]: not one of your sessions`.

### Publishing a rule (P5)

- Publishing writes collection `taste_rule`, record id = the playbook id,
  scope `account`, payload v1 `{kind, body, status: "active", path_globs,
  provenance: "team_playbook", pinned: false, valid_from, created_at}` to the
  target owner's store, with the publisher as writer. The owner store audits
  it as `records.push`.
- `required: true` then locks the record (`record.lock` audit). A member cannot
  override or hide it on their device (existing lock rule).
- The organization policy's `collections_allowed` applies: a policy that keeps
  `taste_rule` off answers 403 `policy_collections_allowed` (as notes sync
  does) and the playbook stays a candidate.
- Retiring unlocks then tombstones the record, so it leaves every device at
  the next sync.
- MCP setups and model defaults publish without a record; they are listed as
  active recommendations.
- Every write audits: `playbook.create`, `playbook.propose`,
  `playbook.publish`, `playbook.dismiss`, `playbook.withdraw`,
  `playbook.retire`, with `source` and `via` (`web` | `chat`, an optional body
  field `via`, default `web`). Never the text.

### Rules reach every agent (P0, on the Mac)

- An install with every sync switch off still receives the rules of a company
  that manages the person and holds personal sync off (or keeps taste rules
  out of their own owner): after the person reads the managed notice, a held
  collection is in the pass. A company that holds nothing changes nothing for
  such an install. (Found on the staging run: before, the pass with nothing on
  only asked `/v1/me`, never recorded the company, and nothing arrived.)
  Tests: `a_company_that_holds_personal_sync_off_reaches_an_install_with_every_switch_off`,
  `a_company_that_holds_nothing_leaves_an_install_with_every_switch_off_as_it_was`.
- A chat's packet carries the team and organization rules that apply to it
  (effective rules, every kind, `account` scope or the chat's repository),
  before the person's own rules, under their own heading:
  `Team rules your organization's admins set, cited by id. Required ones are
  locked. Follow them when you work in this repository:`
- Each line: `[id] required team rule (Team name) (paths: a, b): Prefer: ...`
  or `Avoid: ...` for `review_avoid`. Not required: `team rule`.
- Team and organization rules are never cut by the 8-rule cap, which still
  applies to personal rules. Inside the 4,000-character packet budget they are
  placed before memories; when they do not all fit, the packet says
  `N more team rules were left out for space.`
- Personal rule behavior is unchanged (code rules only, at most 8).
- The retrieval audit records each team rule with reason `your team's rule`
  and its `owner_id`, and keeps `[{owner_id, record_id}]` in a new
  `team_rules` column (migration 141). A newer packet for the same chat
  compacts `selected_ids` to bare ids, so telemetry reads `team_rules`.
- A new telemetry event `rule.delivered` (capture level 2) carries
  `rules: [{owner_id, record_id}]` (at most 32) for each packet that had team
  rules, with the session, harness and repository like other events. Below
  level 2 nothing is sent.
- Bridge Cloud accepts `rule.delivered`, stores the rules in a new `rules`
  column of `events`, and retention and person deletion remove them with the
  event.

## Unit Tests

Rust (`bridge-core`):
- `taste::chat_rules` tests:
  - `team_and_org_rules_of_every_kind_reach_the_chat_before_personal_ones`
  - `required_rules_are_marked_and_avoid_rules_say_avoid`
  - `the_eight_rule_cap_never_drops_a_team_rule`
  - `team_rules_left_out_for_space_are_counted_in_the_packet`
  - existing personal-rule tests unchanged and passing
- `team_telemetry` tests:
  - `a_packet_with_team_rules_sends_rule_delivered_at_level_two`
  - `below_level_two_no_rule_delivered_is_sent`
  - `rule_delivered_carries_at_most_32_rules`

Cloud (`cloud/test`, vitest in workerd):
- `playbook-routes.test.ts` (the store, the routes and publishing are tested
  through the Worker in one file, as `decision-routes` is):
  - create, propose, publish, dismiss, withdraw, retire transitions;
    duplicate detection; five-open limit; closed playbooks refuse every
    transition with 409 `playbook_closed`.
  - the permission table above for org owner, org admin, team admin (own team
    and other team), member of the team, member outside the team, outsider of
    the organization.
  - a published rule is a `taste_rule` record on the target owner with the
    payload above; required locks it; a team admin's push over it is refused
    `locked`; retire tombstones it; policy refusal.
- `telemetry-ingest` additions: `rule.delivered` accepted with 1 to 32 valid
  `rules`; a bad owner or record id, an empty list, 33 rules or an extra key
  is a 400 naming the field (the device halves the batch until only that
  event is left out); stored in `events.rules` at level 2, without rules at
  level 1. Person deletion and retention delete event rows, rules with them.
- `policy-audit.test.ts` passes with the new `playbook.*` actions listed.

## Integration / Functional Tests

- Cloud end to end in workerd: admin writes a Required rule for team A with
  `publish: true`; a team A member's pull of team A's owner returns the
  record locked; the member's push of a change to it is refused `locked`.
- Member proposes a rule for team A; team A's admin publishes it with edited
  text; the audit log shows `playbook.propose` by the member and
  `playbook.publish` by the admin.
- Rust: a synced team rule in `sync_shared_records` shows up in a chat's
  packet text and in the retrieval audit, and the next telemetry pass emits
  `rule.delivered` with its id.

## Smoke Tests

- `cd cloud && npx vitest run test/playbook-*.test.ts test/policy-audit.test.ts`
- `cargo test -p bridge-core taste::chat_rules`
- `cargo test -p bridge-core team_telemetry`

## E2E Tests

On staging (`bridge-cloud-staging.agentclash.dev`) after the three PRs are
stacked, with throwaway WorkOS users made for the run:

1. An org owner, an org admin, a team admin and two members, two teams.
2. Admin writes a Required rule by hand for team A through the API.
3. A member of team A runs a main-built `bridged` (sandboxed HOME, file token
   store), syncs, starts a chat, and the packet contains the rule.
4. The member's device sends `rule.delivered`; the org store has it.
5. A member of team B does not get the rule.
6. A member proposes; a team admin of another team cannot publish it (403 or
   404); the right team admin publishes it.

## Manual / cURL Tests

```bash
API=https://bridge-cloud-staging.agentclash.dev
# admin writes and publishes a Required rule for a team
curl -sS -X POST "$API/v1/organizations/$ORG/playbooks" \
  -H "authorization: Bearer $ADMIN" -H "x-bridge-device: $ADMIN_DEVICE" \
  -H 'content-type: application/json' \
  -d '{"kind":"rule","target_owner_id":"'$TEAM_A'","title":"Use bun test","text":"In payments/, run tests with bun test, never npm test.","required":true,"publish":true}'
# expect 201, status "active", published_record_id = playbook id

# member proposes
curl -sS -X POST "$API/v1/organizations/$ORG/playbooks/proposals" \
  -H "authorization: Bearer $MEMBER" -H "x-bridge-device: $MEMBER_DEVICE" \
  -H 'content-type: application/json' \
  -d '{"kind":"rule","target_owner_id":"'$TEAM_A'","title":"Prefer early returns","text":"Prefer early returns over nested ifs.","reason":"Reviews keep asking for it"}'
# expect 201, status "candidate"

# member tries to publish their own proposal
curl -sS -X POST "$API/v1/organizations/$ORG/playbooks/$ID:publish" -H "authorization: Bearer $MEMBER" -H "x-bridge-device: $MEMBER_DEVICE" -d '{}'
# expect 403 role_required
```

## Review fixes (#1589 review)

Each fix has a regression test that fails on the code before the fix.

| Finding | Test |
|---|---|
| Two concurrent publishes: the loser removed the winner's rule | `playbook-routes.test.ts` "lets one of two concurrent publishes win..." |
| A refused `via` still changed the playbook | `playbook-routes.test.ts` "changes nothing when via is not web or chat..." |
| Evidence accepted sessions outside the admin's directory scope | `playbook-routes.test.ts` "takes only sessions in the writer's telemetry scope as evidence..." |
| Members were shown evidence and reasons of active rules | `playbook-routes.test.ts` "shows a member the rules that reach them..." |
| Held Required rules did not reach a chat with every switch off | `cloud_sync::tests::org::a_held_required_rule_reaches_the_chat_packet_with_every_switch_off` |
| A rule over the byte budget left no packet and no "left out" line | `taste::chat_rules_tests::a_team_rule_too_long_for_the_budget_is_still_counted_in_the_packet` |
| `rule.delivered` named a second organization's rules | `team_telemetry::tests::rule_delivered_names_only_this_organizations_rules_and_owners_still_in_the_directory` |
