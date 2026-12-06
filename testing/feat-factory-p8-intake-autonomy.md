# feat-factory-p8-intake-autonomy — Test Contract

Issue: #1366 (Bridge Factory P8: Signal Intake, Composable Loops, L3–L4
Autonomy & Self-Improvement). Stacked on P7 (#1365). Merge order 8 of 8
under #1351.

## Prior art

- **Factory file:** `workflow_repo_file.rs` (strict `deny_unknown_fields`
  TOML with a `schema_version`), and Dependabot's `.github/dependabot.yml`
  and Renovate's config: a versioned, repository-owned file a bot reads,
  with unknown keys refused instead of ignored.
- **Intake dedupe:** webhook idempotency as Stripe, Svix and Standard
  Webhooks describe it: key on a stable delivery or subject id, claim it
  with a unique constraint in the same transaction (not check-then-insert),
  and keep keys longer than the sender's retry window.
- **Untrusted text:** Microsoft's spotlighting (Hines et al., 2024):
  delimit untrusted text with a per-request boundary the text cannot
  contain, and datamark it (interleave a marker through it) so a model
  reads it as data. Structural isolation on top: a signal type with no
  field for tier, egress, approvers or tools.
- **L3 merge:** GitHub merge queue (`enqueuePullRequest` with
  `expectedHeadOid`, so a moved head is refused by GitHub too); Bors and
  Mergify's "merge only what CI tested" rule.
- **L4 rollback:** progressive delivery guards (Argo Rollouts and Flagger
  analysis windows: watch error and latency signals for a window after a
  change, roll back on breach), done here as a revert pull request a
  person merges.
- **Lessons:** `taste/learn.rs` and `taste/permissions.rs` (suggest only,
  only ever ask agents to do less), Reflexion-style lessons from failures,
  grounded by citing the failure events.

## Scope

Slack, Sentry and Datadog webhooks need a public endpoint and per-source
secrets, which arrive with the outbound tunnel (#108) and connectors. P8
builds intake behind `factory/signal_submit` (what a connector or the
cloud forwards), the merge-queue and rollback GitHub calls as outbox
effects, and the lesson pipeline up to a proposal and its pull request
request. Nothing here starts a model turn by itself.

## Functional Behavior

### Factory file (`factory/config_toml.rs`)

- Parses `.bridge/factory.toml` text, at most 64 KiB. `schema_version = 1`
  only (`unsupported_schema_version`). Every table refuses unknown keys
  (`unknown_field`, with the dotted path).
- Tables: `[repo]` (`base_branch`, `merge_method` merge/squash/rebase,
  `ci_required`), `[autonomy]` (`default_tier`, `[[autonomy.path_rules]]`
  `{glob, max_tier, risk_class, required_approvers}`), `[sandbox]`
  (`provider`, `image`, `setup_cmd`, `app_cmd`, `test_cmd`,
  `egress_allow`, `snapshot_inputs`), `[routing]` (per-stage model
  profiles, `cross_family_verification`), `[budget]` (`max_usd_cents`,
  `max_tokens`, `max_attempts_per_task`), `[[workflow]]` (`name` one of
  `spec_driven`, `bug_triage`, `security_patch`, `migration`,
  `review_driven`; `[[workflow.step]] {name, role, gate,
  on_fail_return_to, applies_to}`), `[[gate]]` (`name`, `kind`
  deterministic/specialist, `command` or `reviewer`, `applies_to`),
  `[watch]` (`window_minutes`, `[[watch.selector]] {source, service,
  environment}`).
- Tiers read `L0`–`L4` or `l0`–`l4`. Globs must compile. A step's
  `on_fail_return_to` names an earlier step of the same workflow; a step's
  `gate` names a `[[gate]]`; names are unique. Watch window 5 minutes to 7
  days. Each problem is reported with its path; all problems at once.
- The file is the `repo` policy layer: its ceiling is the highest tier it
  names (default or any path rule), plus `ci_required`,
  `cross_family_verification`, `max_usd_cents`, `max_tokens`. Merged under
  the platform and the caller's locked org layer: a file asking for more
  than the org allows is refused with the merge's code (`loosening`,
  `tier_above_policy`) and the field shown as locked by the organization.
- `factory/config_validate {text}` answers `{valid, errors[{path, code,
  message}], locked[{field, value}], effective}` without storing anything.

### Signal intake (`factory/intake.rs`)

- A signal: `source` (slack, github, linear, jira, sentry, datadog,
  schedule), `deliveryId`, `subject` (the thing it is about: an issue, a
  thread, an alert group, a schedule slot), `repoId`, `title`, `body`,
  `url`, `occurredAt`. No field for tier, egress, approvers or tools.
- Dedupe: `(owner, source, subject)` is claimed with a unique index in one
  transaction. A second delivery of the same subject, or a redelivery of
  the same `deliveryId`, answers `coalesced` with the first signal's id and
  its run, and counts the delivery. Keys are kept 14 days.
- Backpressure per owner and repository: at most 20 accepted signals an
  hour and 5 open (accepted, not yet finished) at once; beyond either,
  `deferred` with `retryAfter`. Deferred signals are not stored as claimed,
  so a later delivery may be accepted.
- An accepted signal starts a Factory run (an initiative and a run in the
  signal's project) whose tier, budget, egress, approvers and tools come
  only from the project's `.bridge/factory.toml` and policy: the file's
  default tier and budget, merged as the `repo` layer under the locked org
  layer. The workflow is named by the source: sentry/datadog →
  `bug_triage`, github/linear/jira/slack → `spec_driven`, schedule → the
  recipe before `/` in its subject when it is one. A project whose file is
  invalid refuses the signal (`factory_file_invalid`). If the run could not
  be started after the claim, the next delivery of the subject starts it.
- The signal's text reaches the run only as a spotlighted goal: a
  per-request boundary with a random nonce, the markers removed from the
  text if present, whitespace datamarked with `ˆ`, control characters
  stripped, the whole goal within the 4,000-character goal limit. The wire
  type refuses unknown fields, so a payload cannot add a tier field.
- Audited `signal_accepted`, `signal_coalesced`, `signal_deferred`.

### Autonomy (`factory/autonomy.rs`)

- A path's tier: the most restrictive matching path rule, else the default.
- High-risk paths (auth, billing and payments, migrations and `*.sql`,
  `.bridge/`, `.github/workflows/`, `CODEOWNERS`) never merge at L3 unless
  the locked org layer set `maxAutoMergeRisk` to high or above.
- L3 eligibility for a task lists every refusal, not just the first:
  `tier_below_l3` (run tier or effective ceiling), `path_tier` (a touched
  path's tier), `risk_above_policy`, `high_risk_path`,
  `attestation_missing`, `attestation_invalid`, `attestation_stale`
  (attested commit is not the pull request head), `checks_failed`,
  `ci_missing`, `holdouts_failed`, `no_pull_request`.
- Eligible: outbox `enqueue_merge {repo, prNumber, headSha}`, performed as
  `enqueuePullRequest(pullRequestId, expectedHeadOid)`; audited
  `auto_merge_enqueued`. Refused: audited `auto_merge_refused` with codes.
- L4 watch: a task merged in an L4 run whose file has `[watch]` opens a
  watch (merge commit, window, selectors). `factory/watch_alert` with an
  alert matching a selector inside the window marks the watch `regressed`,
  queues one `open_rollback_pr` (revert of the merge commit, the alert as
  incident evidence, quoted) and an inbox card; a second alert changes
  nothing. Outside the window or unmatched: ignored, counted. Expired
  watches close on the sweep. Audited `watch_opened`, `watch_regressed`,
  `rollback_requested`, `watch_closed`.
- Nothing raises a run's tier: L3 and L4 come only from a person's tier
  within the ceiling.

### Lessons (`factory/lessons.rs`)

- Recurring findings: failed checks and holdouts of one repository grouped
  by dimension and normalized summary, seen on at least 2 tasks.
- A proposal is a `bridge-factory-lesson` fenced JSON block: `title`,
  `kind` (`taste_rule`, `gate`, `path_rule`), `body`, `cites` (audit event
  ids), `change`.
- Refused: `ungrounded` (no cites), `invented_citation` (a cite that is not
  one of the owner's verification failure events), `widens_permissions`
  (a path rule raising a tier or lowering a risk, removing a gate, a gate
  that is not deterministic or specialist, egress, `ci_required = false`,
  `cross_family_verification = false`, a larger budget, a taste rule that
  allows rather than prefers or avoids), `daily_cap` (more than 3 accepted
  per repository per UTC day), `duplicate`.
- Accepted: stored `proposed`, outbox `open_lesson_pr` with the change, for
  a person to review. Never applied automatically. Audited
  `lesson_proposed`, `lesson_refused`.

### Protocol 1.93

`factory/config_validate`, `factory/signal_submit`,
`factory/merge_eligibility`, `factory/watch_alert`, `factory/lesson_submit`,
`factory/lessons_list`. Served by `bridged` and the desktop app.

### Editor (`src/components/factory/FactoryWorkflowEditor.tsx`)

- A TOML editor with validation as you type (debounced), each problem with
  its path, fields the organization locks marked, and the effective policy.
  Empty text reads as no file. Light and dark.

## Unit Tests

- config_toml: a full valid file; unknown field at each depth; schema 2;
  bad tier, glob, recipe, step reference, gate reference, duplicate names,
  watch window bounds; all problems at once; size limit; repo layer
  mapping; org lock refusals (`tier_above_policy`, CI off under org CI on,
  providers) with locked fields.
- intake: coalesce by subject and by delivery id; distinct subjects kept;
  hourly and open limits with retryAfter; deferred not claimed; injection
  body changes nothing but the brief; boundary in the body removed;
  datamarking; control characters; size cap; workflow per source.
- autonomy: path tier most-restrictive; each refusal code; all at once;
  high-risk exemption only from the locked org layer; eligible enqueues one
  outbox row; refused audits; watch open, match, window, selector miss,
  second alert, expiry.
- lessons: recurring grouping; parse fenced blocks; each refusal; cap at 3
  per day per repo; accepted creates outbox row; never edits the file.

## Integration / Functional Tests

- bridged dispatch: config_validate and signal_submit through the daemon,
  owner-scoped.
- Protocol: 1.93 additive over 1.92; artifacts regenerated.
- Outbox effects: `enqueue_merge` and `open_rollback_pr` and
  `open_lesson_pr` call the GitHub seam with the recorded payload, once.

## Smoke Tests

- `bridge exec` each new method on a scratch data dir: valid, invalid and
  refused answers.

## E2E Tests

- The editor in the browser (Vite with a stubbed backend): typing a bad
  key shows the path; an org-locked tier shows the lock; light and dark
  screenshots.

## Manual / cURL Tests

N/A beyond the smoke tests: no new cloud routes.
