# feat-factory-p6-team-analytics — Test Contract

Issue: #1364 (Bridge Factory P6: Team Control Plane & Factory Analytics).
Part of #1351. Stacked on #1363.

## Prior art

- **CODEOWNERS:** GitHub's "About code owners": gitignore-style patterns,
  the last matching line wins, `!` negation and `[ ]` ranges are not
  supported, a line with an invalid pattern is skipped, paths are case
  sensitive. Owners are `@user`, `@org/team` or an email. The matcher
  follows hmarr/codeowners (MIT, Go) in compiling each pattern to an
  anchored regex; written fresh, not copied.
- **Snooze and escalation:** PagerDuty escalation policies (act before the
  timeout or it escalates; snoozing holds it; when the snooze ends it comes
  back and escalation resumes).
- **Analytics:** DORA's lead time for changes and LinearB-style cycle time
  for "time to attested PR"; first-pass yield for "first-pass rate".

## Functional Behavior

### Roles (Rust `factory/roles.rs`, cloud `factory.ts`)

- A decision's `requiredRole` is one of `member`, `maintainer`, `admin`.
  Anything else is refused when the card is created.
- Cloud membership roles rank as: `member` 1, `team_admin` 2, `org_admin`
  and `org_owner` 3. `member` needs 1, `maintainer` 2, `admin` 3.
- A person holds every role on their own personal owner.

### CODEOWNERS (`factory/codeowners.rs`)

- `parse(text)` keeps valid rules (pattern plus owners), skips comments,
  blank lines and invalid lines (`!`, `[`, an owner that is not `@name`,
  `@org/team` or an email). A pattern with no owners is valid and leaves
  its paths unowned, as on GitHub.
- `owners_for(rules, path)` returns the owners of the last matching rule.
  Pattern rules: a leading `/` or a `/` in the middle anchors at the root;
  otherwise the pattern matches at any depth; `*` stays within a segment,
  `**` crosses segments, a trailing `/` matches everything under a
  directory, a bare name matches a file or a directory of that name.
- A decision may carry `codeowners` (the owner entries for its paths). Only
  `@org/team` entries can approve: a person approves when they belong to a
  Bridge team in the same organization whose name, slugified, is `team`.
  Individual `@user` and email entries never approve on their own, since
  Bridge does not verify GitHub logins or emails; a card whose entries are
  all individual needs the `admin` role instead.
- Who may answer, in order: the named `requiredApprovers` if any (else any
  person); then the `requiredRole` if any; then the CODEOWNERS rule if any.
  Failing any refuses with `not_an_approver`, audited.

### Snooze and escalation (Rust and cloud)

- `factory/decision_snooze {decisionId, until}`: someone who may answer
  sets `snoozeUntil` (after now, at most 7 days ahead). Audited
  `decision_snoozed`. A snoozed card is in the inbox's Snoozed group only.
- When `snoozeUntil` passes, the sweep clears it, audits
  `decision_resurfaced` and notifies again; the card is back in its group.
- `factory/decision_escalate {decisionId}`: anyone in the owner raises the
  card to `admin`: `escalatedAt` is set, admins may then answer in addition
  to the named approvers, audited `decision_escalated`.
- The sweep also escalates an open, unsnoozed card older than the 24-hour
  SLA (`DECISION_SLA_HOURS`, the same in the cloud), once.

### Inbox (`factory/inbox`)

- Open decisions across the person's runs, owner scoped, grouped:
  - `needsApproval`: Blueprint approvals (runs waiting in `blueprint`) and
    cards that ask a person to sign off (`test_mutation`, `codeowners`,
    `scope`, others);
  - `blocked`: `budget_exceeded`, `budget_unpriced`, `cross_family_required`,
    `verification_failed`, `rebase_conflict`;
  - `readyToMerge`: tasks in `prOpen` with a fresh attestation on the head;
  - `snoozed`: cards with `snoozeUntil` in the future.
- Each card says whether the caller `canResolve`, and carries run and task
  titles, the proof task id, codeowners and escalation.
- Filters: `repoId`.

### Analytics (`factory/analytics_get`, `factory/analytics.rs`)

- Filters: `repoId`, `since`, `until` (on the run's creation time).
- `pullRequests`: tasks with a pull request.
- `costCents`, `tokens`, and `costPerPrCents` (cost over pull requests,
  absent when there are none).
- `firstPassRate`: of tasks with a verified commit, the share whose first
  verified commit was attested.
- `holdoutCatchRate`: of commits where holdouts ran, the share where a
  holdout failed while every gate passed.
- `averageAttempts` over tasks that started.
- `meanSecondsToAttested`: from Blueprint approval to the task's first
  attestation.
- `failuresByDimension`: failed or errored checks per dimension.
- `spendByStage` and `spendByModel`.
- Everything is owner scoped: another owner's rows never count.

### Cloud coordinator (`cloud/src/factory.ts`, migration 0002)

- `POST /v1/owners/:owner_id/factory/sync` (registered device, member):
  the desktop sends run summaries and decision cards; the answer carries
  cards resolved or snoozed in the cloud since, for the desktop to apply.
  A card answered in the cloud keeps its answer when the desktop syncs it
  again.
- `GET /v1/owners/:owner_id/factory/inbox`: open cards grouped as above,
  with `can_resolve` for the caller.
- `POST .../factory/decisions/:id/resolve|snooze|escalate`: the same rules
  as Rust, server side; `answered_by` is the caller; each writes an
  `audit_events` row for an organization owner.
- The daily cron (and a 15-minute one) resurfaces expired snoozes and
  escalates cards past their SLA.
- Anyone outside the owner gets 404 for every route.

### Desktop sync

- Once a minute the outbox maintenance thread posts each signed-in owner's
  live run summaries and their cards (full state, so a missed minute loses
  nothing) and applies what the cloud answers through the store: answers
  audited `decision_resolved` with `via: "cloud"`, snoozes and escalations
  audited likewise. Signed out, or without Bridge Cloud, nothing is sent.

### Protocol 1.91

- `factory/inbox`, `factory/analytics_get`, `factory/decision_snooze`,
  `factory/decision_escalate`; `FactoryDecision` gains `codeowners`,
  `escalatedAt`.

### UI

- `FactoryInbox.tsx`: the four groups with counts, each card with its
  question, options as buttons (disabled with a reason when the caller
  cannot resolve), Snooze (1 h, 4 h, 1 day) and Escalate, CODEOWNERS and
  escalation badges, run and task titles, a Proof link.
- `FactoryAnalytics.tsx`: stat cards (cost per PR, first-pass rate,
  holdout catch rate, time to attested PR, attempts), spend by stage and
  model, failures by dimension, a repo filter and a window (7, 30, 90
  days); an empty state.

## Unit Tests

- `codeowners_tests.rs`: last match wins; anchoring; `*` vs `**`;
  directories; invalid lines skipped; team slug matching.
- `roles` tests in `decisions_tests.rs`: rank table; unknown required role
  refused.
- `decisions_tests.rs`: maintainer card refuses a member and accepts a
  team admin; CODEOWNERS card refuses someone outside the team and accepts
  a member of it; individual-only CODEOWNERS needs admin; snooze bounds;
  snooze hides then the sweep resurfaces; SLA escalation once; escalation
  lets an admin answer.
- `analytics_tests.rs`: seeded runs, tasks, spend, checks and attestations
  for two owners; every number checked by hand; the other owner never
  counts; repo and window filters.
- Cloud `factory.test.ts`: RBAC, CODEOWNERS, snooze and escalation by cron,
  cross-tenant 404s, sync round trip with cloud answers kept.
- `FactoryInbox.test.tsx`, `FactoryAnalytics.test.tsx`: grouping, actions,
  disabled reasons, empty and populated states, filters.

## Integration / Functional Tests

- **Acceptance 1:** maintainer and CODEOWNERS cards refuse unauthorized
  people in Rust and in the cloud.
- **Acceptance 2:** a snoozed card is hidden, then resurfaces after its
  time; past the SLA it escalates.
- **Acceptance 3:** two organizations: inbox, run summaries and analytics
  never cross.
- **Acceptance 4:** analytics match the seeded fixtures.
- Desktop sync against the fake cloud: push, cloud answer applied, audit.
- `bridged` dispatch for the four methods.

## Smoke Tests

- `cargo test -p bridge-protocol`, `-p bridged --lib`, `-p bridge-deck --lib`.
- `cd cloud && npm test && npm run typecheck && npm run lint`.

## E2E Tests

- Inbox and Analytics rendered in Playwright WebKit with fixture data,
  light and dark, no console errors.
- `bridge exec` against a scratch data dir: `factory/inbox` and
  `factory/analytics_get` answer.

## Manual Tests

- N/A beyond the above.

## Not in scope

- Starting runs under a team owner from the desktop (runs stay personal
  until then; the coordinator and RBAC already work per owner).
- Verified GitHub identities for individual CODEOWNERS entries.
- A per-organization SLA setting (the SLA is a fixed 24 hours).
- Mutation testing and fuzzing.
