# feat-factory-p7-enterprise — Test Contract

Issue: #1365 (Bridge Factory P7: Enterprise Runners & Compliance Governance).
Stacked on #1374 (P6). Merge order 7 of 8 under #1351.

## Prior art

- **Runners:** Buildkite's agent API (a registration token is exchanged for
  an agent token; the agent pings for work, accepts a job, heartbeats, and
  finishes it) and GitHub Actions self-hosted runners (every connection is
  outbound HTTPS from the runner, so a VPC needs no inbound hole). Bridge's
  runners poll the coordinator the same way. Leases are fenced by an epoch,
  as the Factory outbox and run leases already are.
- **Audit export:** hash-chained JSONL audit logs (each line carries the
  previous line's hash; a verifier walks the chain and names the first
  broken entry, tamper-evident rather than tamper-proof) and Elastic Common
  Schema field names (`@timestamp`, `event.action`, `event.sequence`,
  `user.id`) for the SIEM shape.

## Scope

#108 (the outbound runner tunnel) is still open, so P7 builds the
coordinator side of runners, the runner's client and job loop, and the
policy and audit pieces. Dispatching a desktop run's task to a VPC runner
stays a seam until #108 lands. Firecracker and Kata are detected, not driven.

## Functional Behavior

### Locked organization Factory policy

- An organization's policy (`organizations.policy`, #1232) gains a `factory`
  object, set by org admins through the existing `PATCH` policy route:
  `max_tier` (`l0`–`l4`), `ci_required`, `cross_family_verification`,
  `require_human_blueprint_approval`, `allow_consumer_subscriptions`,
  `max_budget_usd_cents`, `max_parallel_tasks`, `allowed_providers` (model
  provider ids, `null` allows all). Unknown keys and out-of-range values are
  400. A change is audited `policy.update`.
- `/v1/me` carries it on the organization's owners, as the rest of the
  policy. The desktop stores it with the owner.
- A run started in an owner the organization governs (the org owner, its
  teams, and the personal owner of a person it manages) merges the Factory
  policy as the `lockedOrg` layer. A lower layer (team, repo, Blueprint,
  agent) that asks for more (a higher tier, CI off, more providers) is
  refused with the merge's existing `loosening` code (`tier_above_policy`
  for a requested tier above the ceiling), the refusal audited
  `transition_rejected`, and the run is not started. Rules this build
  cannot read refuse the run (`invalid`) rather than lapse.
- `allowed_providers` is a new constraint: each layer may only narrow it. A
  stage whose routed model's provider is not allowed is refused
  `provider_not_allowed`.

### Runners (coordinator: `cloud/src/runners.ts`, migration `0003_runners.sql`)

- An org admin mints a registration token (`POST
  /v1/organizations/:org_id/factory/runner-tokens`): shown once, valid one hour,
  stored hashed, single use. Audited `runner.token_create`.
- A runner registers with it (`POST /v1/factory/runners/register`,
  unauthenticated except for the token) with a name, labels, the sandbox
  providers it offers (`container`, `vpcRunner`, `cloudMicrovm`) and the
  credential sources its harnesses use (`api_key`, `cloud_provider`,
  `subscription`). Answer: runner id and a runner secret (stored hashed).
  Audited `runner.register`.
- **Admission:** an org runner declaring `subscription` is refused 403
  `credential_policy_violation` unless the org's Factory policy sets
  `allow_consumer_subscriptions`. `api_key` and `cloud_provider` are
  accepted. Unknown sources are 400.
- A runner authenticates with `Authorization: Bearer <runner secret>`.
  `POST .../runners/:id/heartbeat` marks it online. `POST
  .../runners/:id/claim` leases the oldest queued job of its org whose
  labels it has (or a job whose lease expired, bumping the epoch), for 60
  seconds (`{ job: null }` when none waits). `POST .../jobs/:job_id/renew`
  and `.../complete` carry the
  epoch; a stale epoch is 409 `lease_lost` and changes nothing. A completed
  job records the runner id, the result and the sandbox digest.
- A desktop in the owner queues a job (`POST
  /v1/owners/:owner_id/factory/jobs`, idempotent by task and attempt) and
  reads it back (`GET .../factory/jobs/:job_id`). Only owners inside an
  organization may queue; a personal owner outside one gets 403.
- An org admin lists runners (`GET /v1/organizations/:org_id/factory/runners`, with
  online state and current lease) and revokes one (`DELETE`): its secret
  stops working and its leases return to the queue. Audited `runner.revoke`.
- The 15-minute cron returns expired leases to the queue.
- Runners, jobs and tokens of one organization are never visible to
  another: 404.

### Runner client and job loop (desktop crate)

- `cloud_sync/runner.rs`: register, heartbeat, claim, renew, complete
  against the coordinator, refusals kept apart from failures worth retrying.
- `factory/runner_agent.rs`: one pass claims a job, prepares a sandbox with
  the runner's provider, runs the job's commands, collects their outputs
  (scrubbed by the provider), tears the sandbox down and completes the job
  with the runner id and sandbox digest. A lease lost mid-job abandons the
  result. A failure in a command is a completed job with that exit code; a
  failure to prepare is a failed job.
- Sandbox kinds `vpcRunner` and `cloudMicrovm`. Preflight for `cloudMicrovm`
  reports Firecracker (`/dev/kvm` and a `firecracker` binary) or Kata (a
  `kata` runtime in `docker info`) as available or says what is missing;
  neither runs tasks yet. `vpcRunner` preflight says it needs the runner
  tunnel (#108).

### Audit export (desktop, `factory/audit_export`)

- `{ format: jsonl | csv | siem, since?, until?, runId? }` → `{ verified,
  events, headHash, data }`. The owner's whole chain is verified first; a
  broken chain refuses `audit_chain_broken` naming the first bad sequence
  number, and nothing is exported.
- JSONL: one event per line as stored (seq, prev hash, hash, actor, kind,
  payload, time). CSV: the same columns, RFC 4180 quoting, formula-leading
  cells prefixed with `'`. SIEM: one ECS-shaped object per line
  (`@timestamp`, `event.action`, `event.sequence`, `event.hash`,
  `event.prev_hash`, `user.id`, `bridge.run_id`, `bridge.task_id`,
  `bridge.payload`).
- The export itself is audited `audit_exported`.

### Offboarding

- A person offboarded through SCIM (#1231) loses their memberships, so the
  coordinator refuses their decision answers, snoozes and escalations (404,
  as outside the owner) and their evidence link requests (404) at once.

### Admin console (`cloud/admin`)

- Policy screen gains a Factory section: tier ceiling, CI required,
  cross-family verification, human Blueprint approval, consumer
  subscriptions, budget cap, parallel tasks, allowed providers.
- A Runners screen: mint a registration token (shown once with a copy
  button), the runner list with online state, labels, providers, credential
  sources and current job, and Revoke.

## Unit Tests

- `policy_merge` tests: `allowed_providers` narrows and refuses widening;
  an org Factory policy becomes a `lockedOrg` layer; refusal matrix for
  tier, CI, cross-family and providers.
- `runner_agent` tests with a fake provider and fake coordinator: success,
  command failure, prepare failure, lease lost mid-job.
- `cloud_sync/tests/runner.rs`: register, claim, renew, complete, refusal vs
  retry.
- `audit_export` tests: JSONL/CSV/SIEM shapes, formula escaping, window
  filters, a tampered row refused with its sequence number.
- `cloudMicrovm` preflight with a fake probe.

## Integration / Functional Tests

- **Acceptance 1:** a runner registers, claims a leased job, goes silent,
  another runner takes the expired lease (epoch bumped), the first one's
  completion is refused `lease_lost`, the second's completion records its
  runner id and sandbox digest.
- **Acceptance 2:** with locked `ci_required`, `max_tier = l2` and
  `cross_family_verification`, a repo layer asking for L3 or CI off is
  refused and audited.
- **Acceptance 3:** org runners declaring `subscription` are refused;
  `api_key` and `cloud_provider` are admitted.
- **Acceptance 4:** export verifies the chain; changing any stored row makes
  export fail on that row's sequence number.
- **Acceptance 5:** after SCIM offboarding, the person cannot answer a
  decision or get an evidence link.
- Cross-org isolation for runners, jobs and tokens.

## Smoke Tests

- `cargo test -p bridge-protocol --lib`, `-p bridged --lib`,
  `-p bridge-deck --lib`, the factory and cloud_sync filters.
- `cd cloud && npm test && npm run typecheck && npm run lint`, and the admin
  tests.

## E2E Tests

- Admin console Policy (Factory section) and Runners screens rendered in
  Playwright WebKit against fixture data, light and dark, no console errors.
- `bridge exec` against a scratch data dir: `factory/audit_export` answers.

## Manual Tests

- N/A beyond the above: no deployed coordinator or VPC is available here.
