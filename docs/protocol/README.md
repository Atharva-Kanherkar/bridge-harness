# Bridge protocol

The versioned RPC contract every Bridge client speaks — the Tauri desktop
shell today; the `bridged` daemon, TUI, web, and CI clients as they land. The
single source of truth is the **`bridge-protocol`** crate
(`src-tauri/bridge-protocol/`); everything under `docs/protocol/schemas/` and
`src/protocol/generated/` is generated from it.

```
Regenerate artifacts:   cargo run --manifest-path src-tauri/Cargo.toml -p bridge-protocol --bin generate-protocol-artifacts
Drift is test-enforced: cargo test --manifest-path src-tauri/Cargo.toml -p bridge-protocol
```

## Shape

JSON-RPC 2.0 semantics. Bridge's surface — commands, approvals, cancellation,
bidirectional events — is RPC-shaped, so REST+SSE was considered and rejected.

| Transport | Audience |
| --- | --- |
| Unix-domain socket | Local clients (Tauri shell, TUI, `bridge exec`) — served by `bridged` today |
| WebSocket | Browser and remote clients — `bridged --listen`, off by default; same handshake token, limits and events as the socket, plus an exact-match `Origin` allowlist. The browser client is [`docs/web-client.md`](../web-client.md) |
| Tauri invoke/event adapter | The desktop webview; proxied to `bridged` by default, in-process only in embedded fallback |
| Plain HTTP | `/healthz` and `/readyz` only |

## The `bridged` daemon

`bridged` (`src-tauri/bridged/`) is the single local owner of a data
directory's sessions, stores, PTYs, and provider processes:

- **Ownership.** An exclusive OS file lease on `<data_dir>/owner.lock`
  (`bridge_core::ownership`). Exactly one owner per data directory — daemon or
  the desktop app in embedded mode — and the loser fails fast with the
  holder's identity. The lock dies with its process, so `kill -9` needs no
  stale-lock recovery; boot-time recovery handles what the dead owner left.
- **Framing.** Newline-delimited JSON-RPC 2.0 over `<data_dir>/bridged.sock`
  (mode 0600). One frame per line in both directions; notifications
  interleave between responses.
- **Auth.** The handshake must carry `authToken` from `<data_dir>/daemon.token`
  (created 0600 on first start; an existing file is trusted only if it is a
  regular owner-only file holding a 64-hex token — anything else is refused,
  never adopted). A wrong or missing token is rejected with **2001
  `unauthorized`** before the server reveals anything, version included, and
  the whole handshake must complete within a deadline (10s) or the slot is
  reclaimed.
- **Dispatch.** An exhaustive match over the method registry: params are
  validated against the contracted types (wrong casing, unknown fields, and
  out-of-set enum values fail with `invalid_params`), then routed to
  `bridge_core::api` — the same bodies the Tauri shell calls.
- **Limits.** Frames over 32 MiB → `invalid_request`, connection closed.
  Connections beyond the cap → one **2004 `overloaded`** frame, closed.
  Requests per connection are sequential; backpressure is the socket.
- **Events.** One event hub per daemon subscribes to the core bus and fans
  out to per-connection bounded queues. A connection that falls behind is
  told so: it receives a `stream-lagged` notification plus the idempotent
  refetch hints as soon as it drains, and replays durable history via
  `sessions/replay_session_events`. Lag is never silent.
- **Shutdown.** SIGINT/SIGTERM stop the accept loop, drain in-flight
  connections (idle ones close within one poll interval; requests arriving
  after the flag are refused with **2003 `shutting_down`** and their own id),
  then stop live adapters so sessions land recoverable. `kill -9` recovery
  rides boot-time recovery on the next owner.
- **Shipping.** `bridged` is staged by `scripts/prepare-daemon.sh` and ships
  as a Tauri external binary next to the app binary; the bundled browser
  extension is resolved relative to the executable at runtime.
- **Health.** `/healthz` and `/readyz` on `127.0.0.1:4318` by default
  (`--health-addr none` disables). Bind and startup failures are fatal and
  printed — never a silent no-op. Port 4317 stays private and unextended.
- **API key proxy.** Every daemon serves the loopback proxy its agents call
  with saved or pasted keys (`/credential-proxy/<session>/<host>/<path>`),
  on `127.0.0.1:4317` or, when that is taken, an ephemeral port. The agents'
  instructions name the bound port. See `testing/feat-credential-vault.md`.

```bash
bridged --data-dir ~/Library/Application\ Support/dev.bridge.deck
```

## Remote transport (`--listen`)

```bash
bridged --listen 127.0.0.1:4319 --allowed-origin https://app.example.com
```

The same contract as the Unix socket, carried as WebSocket **text messages**
(one JSON-RPC frame per message; no newline framing). Without `--listen` the
daemon binds nothing but the Unix socket and the health listener.

- **Auth.** The handshake token is mandatory, exactly as on the socket. A wrong
  or missing token gets **2001 `unauthorized`** over the socket, then close.
- **Origin.** An upgrade carrying an `Origin` header is refused with HTTP 403
  unless it matches a `--allowed-origin` exactly (case-insensitive, no
  wildcard, no path). An upgrade with no `Origin` is not a browser and is left
  to the token. An empty allowlist therefore admits no browser at all.
- **Loopback by default.** The listener is plaintext. Binding anything but a
  loopback address requires `--allow-remote-bind`, intended for a TLS
  terminator or tunnel in front of it; the token must never cross a network in
  the clear.
- **Limits.** Shared with the socket, not duplicated: the 32 MiB frame cap
  (an oversized message closes the connection), the connection cap (beyond it,
  HTTP 503 with the `overloaded` error body instead of an upgrade), and the
  handshake deadline. Binary messages are not part of the protocol and close
  the connection.

## Deployment and credential policy

`health/health` reports `deployment { topology, credentialPolicy }`.
`topology` (`embedded`, `local-daemon`, `remote-runner`) says where the runtime
lives; `credentialPolicy` says which credentials harnesses may run on. They are
independent: location never decides billing.

```bash
bridged --credential-policy api-key-only --topology remote-runner
# or BRIDGE_CREDENTIAL_POLICY / BRIDGE_EXECUTION_TOPOLOGY
```

| Policy | Admits |
| --- | --- |
| `user-managed` (default) | anything the user signed in with |
| `api-key-only` | an API key or a cloud-provider account |
| `enterprise-managed` | a cloud-provider account the operator provisions |

Enforced where a harness starts, not in the credential broker. Codex is asked
`account/read` before its thread opens; Claude's launch environment is checked
before the sidecar spawns, and a subscription token is neither injected nor
inherited. Other adapters are refused under a restrictive policy because their
credential source cannot be verified yet. A refusal is error **1006
`credential_policy_violation`** naming the policy and what it requires. An
unparseable `BRIDGE_CREDENTIAL_POLICY` fails closed to `api-key-only`.

## Bridge account

`account/*` is who is signed in to Bridge itself, through WorkOS AuthKit. It is
separate from provider accounts and never touches a vendor credential.

| Method | Answers |
| --- | --- |
| `account/account_status` | `{ state, user?, error?, available }`; `state` is `signed_out`, `signing_in` or `signed_in` |
| `account/begin_account_sign_in` | `{ authorizationUrl }`, and starts a one-shot `127.0.0.1` callback listener |
| `account/cancel_account_sign_in` | the status after closing that listener |
| `account/sign_out_account` | the status after removing the session |

`account/changed` is a refetch hint with an empty payload.

The host is a public OAuth client: PKCE (S256), no client secret, and the
client opens `authorizationUrl` in the system browser. The refresh token lives
in the OS keychain (`dev.bridge.deck.account`), the access token in host
memory, and the store keeps the profile only. **No method accepts or returns a
token.** `available` is false when the host has no client id
(`BRIDGE_WORKOS_CLIENT_ID`) or no keychain, and Bridge then works as it does
signed out. Every failure ends signed out with a readable `error`; an
unreachable WorkOS leaves a signed-in profile in place.


## Bridge Cloud sync

`sync/*` is the app half of Bridge Cloud sync (`bridge_core::cloud_sync`). It
is off until the person turns a collection on, and signed out, built without a
cloud address, or with every collection off it makes no request at all.

| Method | Answers |
| --- | --- |
| `sync/sync_status` | `{ available, reason?, syncing, lastError?, managed?: { organizationName, acknowledged }, collections: [{ collection, enabled, lastSyncedAt?, pending, lastError?, policyReason? }] }`; `managed` is present while a company manages the signed-in person, and sync holds before any owner until it is acknowledged; `policyReason` is set on a collection that company's policy keeps out of the person's own cloud copy, which is then off |
| `sync/set_sync_collection` | `{ collection, enabled }` turns one collection on or off for the signed-in person and answers the status; off stops syncing it and clears nothing; turning on a collection with a `policyReason` is refused with that reason |
| `sync/run_sync_now` | wakes the worker and answers the status without waiting for it |
| `sync/acknowledge_managed_notice` | no params; records that the person read the managed notice, wakes the worker, and answers the status |
| `sync/list_sync_devices` | `{ devices: [{ id, name, platform, lastSeenAt?, current }] }`: the person's devices, this one first, revoked ones left out |
| `sync/revoke_sync_device` | `{ deviceId }` removes another device from sync and answers the fresh list; the current device is refused |
| `sync/delete_cloud_data` | deletes what Bridge Cloud holds under the person's personal owner, turns every collection off here, empties the outbox and resets the cursors, and answers the status; local settings and taste rules are not changed |
| `sync/list_cloud_owners` | `{ owners: [{ id, kind, name, orgId?, parentOwnerId?, role }] }`: organizations and teams the signed-in person belongs to (personal owners excluded) |
| `sync/leave_cloud_owner` | `{ ownerId }` leaves an organization or team owner, drops its local shared records, and answers the fresh owner list; personal owners and sole `org_owner` memberships are refused |
| `sync/share_taste_rule` | `{ recordId, teamOwnerId }` shares a personal taste rule with a team (creating a team-owned copy, leaving the personal rule unchanged) and answers `{ recordId, teamOwnerId, teamName }` |

`sync/changed` is a refetch hint with an empty payload.

The status, switch and run-now methods answer from local state at once; the
background worker does the talking to Bridge Cloud. The device and delete
methods call Bridge Cloud directly and answer when it does; while sync is
unavailable they answer an invalid-request error carrying the same `reason`
and make no request. **No method carries a token or a record payload.**

## Paired iPhones

`companion/*` pairs the person's iPhone through Bridge Cloud
(`bridge_core::companion`, `cloud/src/companion.ts`). The phone gets Bridge's
notifications, and the menu bar's agent limits in a Live Activity on the
Dynamic Island. A relay in core forwards new attention rows and a changed
status; signed out, with both switches off, or with no phone paired it makes
no request.

| Method | Answers |
| --- | --- |
| `companion/list_companions` | `{ available, reason?, companions: [{ id, name, platform, model?, appVersion?, pairedAt, lastSeenAt?, notifications, liveActivity }], settings, lastError? }`; unavailable answers at once with the reason |
| `companion/begin_companion_pairing` | `{ url, qr, expiresAt }`: a single-use `bridge-companion://pair` link valid ten minutes, and its QR code as rows of `0`/`1` |
| `companion/remove_companion` | `{ companionId }` unpairs a phone and answers the fresh list |
| `companion/save_companion_settings` | `{ settings: { notifications, limits, notifyKinds } }` saves this Mac's switches and answers them; local only |
| `companion/send_companion_test` | `{ companions, delivered }`: one test notification to every paired phone |

The pairing link is shown once and never stored on the Mac. **No method
carries a WorkOS token, a phone credential or a push token.**
`available` is false, with a `reason` in plain words, when the host has no
cloud address (`BRIDGE_CLOUD_URL`, staging by default in debug builds), has no
Bridge sign-in, or nobody is signed in.
## Shared capabilities (1.78)

Every account of an agent sees the own login's skills, plugins, MCP servers
and instructions (`bridge_core::shared_capabilities`). Bridge links and merges
them into an account's folder before each launch; logins, sessions and
claude.ai synced items stay with the account.

| Method | Answers |
| --- | --- |
| `config/get_shared_capabilities` | `{ harness }` → `{ harness, sharedHome, shared: [{ kind, name }], accounts: [{ id, label, home, layout, onlyHere: [{ kind, name, status }], kept }] }`. Reads only. `claude` and `codex`; other harnesses answer invalid params |
| `config/adopt_shared_capability` | `{ harness, account, kind, name }` adds an item only that account has (`status: adoptable`) to the shared set, shares it into every account, and answers the fresh view. A conflict is refused |

## Bridge Factory (1.85)

Initiatives and runs that turn a goal into shipped work
(`bridge_core::factory`; contract in `testing/feat-factory-p1-core.md`). Every
row belongs to one owner, the signed-in person's own Bridge Cloud owner or
`local:person` while signed out, and carries that owner's `orgId` (null for a
solo person). The daemon resolves the owner; params never name it. A
signed-in person whose owner has not synced yet is refused with
`owner_pending` until it has. Models
propose through fenced JSON blocks and Rust decides: a refused call changes
nothing but the hash-chained audit log.

| Method | Answers |
| --- | --- |
| `factory/initiative_create` | `{ title, goal, budgetUsdCents? }` → `{ initiative }` |
| `factory/initiative_list` | `{ includeArchived? }` → `{ initiatives }`, newest first |
| `factory/initiative_get` | `{ initiativeId }` → `{ initiative, runs }`, finished runs included |
| `factory/run_start` | `{ initiativeId, autonomyTier, projectId?, trailId?, workflowRef?, budgetUsdCents?, budgetTokens?, budgetRuntimeSeconds?, baseBranch? }` (the last two since 1.88) → `{ run }` in `shaping`, `running`. A tier above the run's policy, or a budget above the policy or the initiative's budget, is refused; with no budget asked, the tighter of the two applies |
| `factory/run_get` | `{ runId }` → `{ run, revisions, tasks, decisions }` |
| `factory/run_list` | `{ initiativeId?, includeFinished? }` → `{ runs }`; done, stopped and failed runs only with `includeFinished` |
| `factory/run_pause`, `run_resume`, `run_stop` | `{ runId }` → `{ run }`; pausing a paused run, resuming a running one or touching a finished one is refused. Only a person resumes |
| `factory/blueprint_approve` | `{ runId, revisionId, expectedSha256 }` → `{ run, tasks }`: pins the Blueprint and expands its tasks, only on a running run and only if the stored document still hashes to `expectedSha256`. Up to L2, or when policy says so, only a person approves |
| `factory/decision_resolve` | `{ decisionId, answer }` → `{ decision }`; the answer must be one of its options, once, from a named approver (any person when none are named) holding the decision's role, on a run that has not finished |

A refusal is error code `invalid` (1000) with a stable reason in
`data.reason`, for example `self_promotion`, `tier_above_policy`,
`blueprint_not_approved`, `stage_needs_person`, `resume_needs_person`,
`human_approval_required`, `sha_mismatch`, `run_terminal`, `lease_held`,
`not_an_approver`, `already_answered` or `owner_pending`. Clients branch on
the reason, never the message.

`factory/run_changed` (`{ runId, initiativeId, stage, overlay }`) and
`factory/decision_created` (`{ decisionId, runId }`) are transient refetch
hints, published by the run's outbox at least once.

## Bridge Factory sandboxes (1.86)

Where a Factory task runs (`bridge_core::factory::sandbox*`; contract in
`testing/feat-factory-p2-sandboxes.md`). The default is a container on
Docker or Podman, set with `BRIDGE_FACTORY_CONTAINER_ENGINE` or found on
PATH. It has no host mounts, drops every capability and runs as uid 1000. It
sits on an internal network whose only way out is Bridge's egress proxy,
which denies by default. Pushes go through Bridge's git gateway, which
accepts only the task's `factory/...` branch and adds a short-lived GitHub
App token the sandbox never sees (`BRIDGE_FACTORY_GITHUB_APP_ID`,
`BRIDGE_FACTORY_GITHUB_INSTALLATION_ID`, `BRIDGE_FACTORY_GITHUB_APP_KEY_FILE`).
A local git worktree is the opt-in alternative: a person's own runs at L0 or
L1 only, and under an organization only when the locked org policy allows it.

| Method | Answers |
| --- | --- |
| `factory/sandbox_preflight` | `{ provider?, runId? }` → `{ providers: [{ kind, available, engine?, version?, rootless?, vmIsolated?, egressEnforced, checks: [{ name, ok, detail }], admission? }], egressProxy: { listening, port?, error? }, githubApp: { configured, error? }, snapshots: { cached, capacity }, liveSandboxes }`. With `runId`, `admission` is `{ admitted, code?, reason? }` for that run's tier, organization and policy, for example `local_worktree_tier` or `local_worktree_org_disabled`. Nothing is audited. An engine that is missing or stopped is reported as unavailable with a failed check, not as an error. The first call that finds an engine starts the egress proxy |

## Bridge Factory DAG and Run Cockpit (1.88)

Parallel tasks, stacking and stage routing
(`bridge_core::factory::{dag, scheduler, integrator, budget, routing,
cockpit}`; contract in `testing/feat-factory-p3-dag-routing.md`). A task
starts when every task it depends on merged, or when all but one merged and
that one has a verified pull request in the same repository: then it stacks
on that parent's branch and targets it. When the parent merges, the child is
retargeted to the run's base branch, rebased in a fresh sandbox and verified
again. Every model turn passes a budget gate first (run, initiative, then the
monthly team, organization and project limits, in USD, tokens and runtime)
and runs on the profile its stage routes to: planning stages on the planner,
building stages on the implementer, verification on the verifier. A budget
that runs out pauses the run and opens one `budget_exceeded` decision.

`factory/run_start` also takes `baseBranch` (default `main`) and
`budgetRuntimeSeconds`. Runs carry `baseBranch`, `budgetRuntimeSeconds` and
what they spent; tasks carry `stackedOn`, `prBaseBranch`, `baseSha`,
`verifiedSha`, `integrationState` (`none`, `pending`, `conflict`),
`integrationAttempts` and what they spent.

| Method | Answers |
| --- | --- |
| `factory/run_cockpit` | `{ runId }` → `{ run, tasks, lanes: { runCap, cap, held: [{ laneId, taskId }] }, routes: [{ stage, purpose, provider?, model? }], budgets: [{ scope, scopeId, monthly, limitUsdCents?, limitTokens?, limitRuntimeSeconds?, spentMicrousd, spentTokens, spentRuntimeMs }], decisions }`. `cap` is what the run may hold now, after organization and project caps other runs share; a route without a model has no profile, and a turn of that stage is refused with `no_profile`. Only unanswered decisions are listed |
| `factory/task_log` | `{ taskId, afterSeq?, limit? }` → `{ lines: [{ seq, stream, text, createdAt }] }`, oldest first, 200 lines when `limit` is absent and 500 at most. `stream` is `builder`, `integrator` or `system`. A task keeps its newest 2,000 lines |

New refusal reasons: `head_missing`, `no_profile`, `budget_exceeded` and
`budget_unpriced`. `factory/verification_requested`
(`{ runId, taskId, headSha }`) is a transient event, published by the outbox
when a rebased task needs verifying again and only while it still waits on
that head.

Automatic pull request reviews leave a pull request alone while a Factory
task that is running, verifying or has it open, in a run that has not
finished, owns its number or its head.

## Bridge Factory verification (1.89)

Verification, holdouts and attestations
(`bridge_core::factory::{verify, holdouts, test_mutation, attestation}`;
contract in `testing/feat-factory-p4-verification.md`). A verifying task's
head is checked in a fresh read-only sandbox: the test-mutation and secret
signals over the diff, the repository's gates, GitHub CI, its holdout
scenarios, then a reviewer per dimension from another model family, each turn
through the budget gate. A clean head gets an in-toto Statement v1 in a DSSE
envelope, signed with this Bridge's Ed25519 key (`factory-attestation.key`
next to the database), and its pull request opens. A failing head goes back
to the builder with a `bridge-factory-remediation` packet that names holdouts
by symptom only. A pull request opens only on a head with a fresh
attestation; a new head, from the builder, a rebase or a push seen on
GitHub, makes older ones stale.

Holdout scenarios live outside the repository and are never shown to a
builder: lists carry summaries, and only `factory/holdout_get` returns the
files and the runner command. A scenario's runner reads them from
`$HOLDOUT_DIR`.

| Method | Answers |
| --- | --- |
| `factory/holdout_list` | `{ repoId? }` → `{ holdouts: [{ id, repoId, name, symptom, active, updatedBy, updatedAt }] }` |
| `factory/holdout_get` | `{ id }` → `{ holdout }`: the summary plus `files`, `runnerCmd` and `timeoutSeconds` |
| `factory/holdout_put` | `{ id?, repoId, name, symptom, files, runnerCmd, timeoutSeconds?, active? }` → `{ holdout }` (summary). A symptom that quotes the scenario is refused |
| `factory/holdout_delete` | `{ id }` → `{ deleted }` |
| `factory/gate_list` | `{ repoId? }` → `{ gates: [{ id, repoId, name, dimension, argv, timeoutSeconds, required, updatedBy, updatedAt }] }` |
| `factory/gate_put` | `{ id?, repoId, name, dimension, argv, timeoutSeconds?, required? }` → `{ gate }`. `timeoutSeconds` defaults to 900, at most 3600; `holdoutScenarios` is not a gate dimension |
| `factory/gate_delete` | `{ id }` → `{ deleted }` |
| `factory/verification_get` | `{ taskId, commitSha? }` → `{ commitSha?, checks: [{ id, runId, taskId, commitSha, dimension, name, kind, status, modelFamily?, summary, findings, artifactRefs, createdAt }], signals, attestation?, remediation? }` for the task's head unless `commitSha` names another commit |
| `factory/attestation_verify` | `{ attestationId }` → `{ valid, stale, reason?, commitSha, payloadSha256, keyId, statement? }` |

Task logs gain the `verifier` stream. New refusal reason: `not_attested`
(opening a pull request without a fresh attestation on the head). New
decision kinds: `test_mutation` (`accept` or `rework`),
`verification_failed` and `cross_family_required`.

## Bridge Factory evidence and proof (1.90)

The evidence vault (`bridge_core::factory::{evidence_scrub, evidence_vault}`;
contract in `testing/feat-factory-p5-evidence-vault.md`). Each gate's whole
output is scrubbed (values the sandbox was issued, vendor credentials,
emails, valid SSNs, Luhn-valid card numbers, high-entropy tokens) and kept as
a `log` artifact, encrypted with AES-256-GCM under `factory-evidence/` next
to the database (key `factory-evidence.key`, mode 0600). The check names it in
`artifactRefs`, and the commit's attestation binds every artifact's SHA-256
in `evidenceDigests`. Nothing is written to a git branch. Artifacts expire
after the policy's `evidenceRetentionDays` (30, 90 or 365; default 30). With
Bridge Cloud in use, each one is uploaded to the owner's evidence vault
(`cloud/README.md`, Evidence); signed out, it stays on this Mac.

| Method | Answers |
| --- | --- |
| `factory/proof_get` | `{ taskId, commitSha? }` → `{ task, commitSha?, checks, signals, attestation?, attestationValid?, stale, prHeadSha?, artifacts: [{ id, runId, taskId, commitSha, kind, name, contentType, sha256, size, redactions, remote, expiresAt, createdAt }] }`. Without `commitSha`, the commit of the task's newest attestation, else its head. `stale` when the attestation's commit is not the task's head |
| `factory/evidence_get` | `{ artifactId }` → `{ artifact, contentType, dataBase64 }`: the scrubbed bytes, up to 25 MiB |
| `factory/evidence_link` | `{ artifactId }` → `{ url, expiresAt }`: a Bridge Cloud link valid for at most 15 minutes |

`kind` is one of `log`, `junit`, `sast`, `trace`, `har`, `cast`,
`screenshot`, `video`, `archive`; `remote` one of `local`, `pending`,
`uploaded`, `failed`. `redactions` counts what the scrubber took out by kind,
never the values. New refusal reasons: `evidence_expired`,
`evidence_unscrubbed` (still secret-shaped after scrubbing, so not stored)
and `evidence_local_only` (not in Bridge Cloud, so no link).

## Bridge Factory team inbox and analytics (1.91)

One queue of everything waiting on a person, and what the Factory spent and
how its work fared (`bridge_core::factory::{store_inbox, analytics,
codeowners, roles}`; contract in
`testing/feat-factory-p6-team-analytics.md`). A card may require a role
(`member`, `maintainer`, `admin`; Bridge Cloud's `team_admin` holds
`maintainer`, `org_admin` and `org_owner` hold `admin`) and carry the
CODEOWNERS owners of its paths: then only a member of a matching `@org/team`
(a Bridge team of that name in the same organization) may answer. A card
unanswered for 24 hours escalates once to admins; a snoozed card comes back
when due. With Bridge Cloud in use, the desktop syncs its cards with the
owner's coordinator once a minute (`cloud/README.md`, Factory coordinator)
and applies answers, snoozes and escalations made there.

| Method | Answers |
| --- | --- |
| `factory/inbox` | `{ repoId? }` → `{ cards: [{ group, runId, title, taskId?, taskTitle?, repoId?, decision?, blueprintRevisionId?, blueprintSha256?, prNumber?, prUrl?, canResolve, blockedReason?, since }] }`, escalated first, then longest waiting |
| `factory/decision_snooze` | `{ decisionId, until }` → `{ decision }`: hidden until `until`, at most 7 days ahead; only someone who may answer it |
| `factory/decision_escalate` | `{ decisionId }` → `{ decision }`: raised to admins; anyone in the owner; repeating it changes nothing |
| `factory/analytics_get` | `{ repoId?, since?, until? }` → `{ runs, tasks, pullRequests, costCents, tokens, costPerPrCents?, firstPassRate?, holdoutCatchRate?, averageAttempts?, meanSecondsToAttested?, failuresByDimension, spendByStage, spendByModel, repos }` over runs created in the window |

`group` is one of `needsApproval`, `blocked` (budget, verification, rebase and
cross-family cards), `readyToMerge` (an open pull request whose head carries a
fresh attestation) and `snoozed`. Decisions gain `codeowners` and
`escalatedAt`. New audit events: `decision_snoozed`, `decision_escalated`,
`decision_resurfaced`; an answer, snooze or escalation from Bridge Cloud is
audited with `via: "cloud"` (escalations with reason `cloud`).

## Bridge Factory compliance (1.92)

The person's Factory audit log for an auditor or a SIEM, and the two sandbox
kinds that run elsewhere (`bridge_core::factory::{audit_export,
sandbox_remote, runner_agent}`; contract in
`testing/feat-factory-p7-enterprise.md`). The log is a hash chain: each event
carries the previous event's hash and its own over its canonical contents.
An export verifies the whole chain first and is refused
`audit_chain_broken`, naming the first bad sequence number, when any row was
changed, removed or reordered.

| Method | Answers |
| --- | --- |
| `factory/audit_export` | `{ format, since?, until?, runId? }` → `{ verified, events, headHash, data }`. `format` is `jsonl` (one event per line as stored, `payloadJson` verbatim so each hash can be recomputed), `csv` (the same columns, RFC 4180 quoting, a formula-leading cell prefixed with `'`) or `siem` (Elastic Common Schema: `@timestamp`, `event.action`, `event.sequence`, `event.hash`, `event.prev_hash`, `user.id`, `organization.id`, `bridge.run_id`, `bridge.task_id`, `bridge.payload`). `headHash` is the chain's last hash before the export, which is itself audited `audit_exported` |

Sandbox provider kinds gain `vpcRunner` (a runner the organization hosts,
reached through Bridge Cloud, `cloud/README.md`, Factory runners) and
`cloudMicrovm` (Firecracker with `/dev/kvm`, or a Kata runtime in the
container engine). `factory/sandbox_preflight` reports both with their checks
and never as available: neither runs a task yet.

## Bridge Factory autonomy (1.93)

A repository's own Factory settings, engineering signals as run requests,
L3 merges and L4 post-merge watches, and lessons from verified failures
(`bridge_core::factory::{config_toml, intake, autonomy, lessons}`; contract
in `testing/feat-factory-p8-intake-autonomy.md`). Nothing a signal carries
can raise a tier, open egress or skip an approval.

| Method | Answers |
| --- | --- |
| `factory/config_validate` | `{ text }` → `{ valid, problems: [{ path, line?, code, message }], locked: [{ field, value }], effective? }`. Checks `.bridge/factory.toml` (`schema_version = 1`, unknown keys refused at every depth) and merges it as the `repo` policy layer under the caller's locked organization rules: a tier above the organization's ceiling is `tier_above_policy` at its path, any other field asking for more is `loosening`. `locked` lists the fields the organization sets; `effective` is the policy a run would start under. Stores nothing |
| `factory/signal_submit` | `{ source, deliveryId, subject, projectId?, title, body?, url? }` → `{ outcome, signalId?, runId?, workflow?, deliveries, retryAfter? }`. `source` is `slack`, `github`, `linear`, `jira`, `sentry`, `datadog` or `schedule`. One signal per `(source, subject)` and per `deliveryId`, claimed with unique keys kept 14 days: a repeat is `coalesced` into the first one's run. At most 20 accepted an hour and 5 with unfinished runs per project, past which it is `deferred` with `retryAfter` and nothing is kept. An accepted signal starts a run whose tier, budget and base branch come only from the project's `.bridge/factory.toml` (merged as the `repo` layer under the locked organization rules), recipe `bug_triage` for alerts, `spec_driven` otherwise, or a schedule's named recipe; its text is the run's goal only as spotlighted data (fenced by a nonce boundary, whitespace marked `ˆ`). Refused `factory_file_invalid` when the project's file does not parse. Audited `signal_accepted`, `signal_coalesced`, `signal_deferred` |
| `factory/merge_eligibility` | `{ taskId, paths, enqueue? }` → `{ eligible, refusals: [{ code, message, path? }], headSha?, enqueued }`. Whether the task's pull request may merge without a person, with every reason it may not: `tier_below_l3` (the run's tier, or the stricter of the policy at its start and now), `path_tier` (a path held below L3 by `.bridge/factory.toml`, the strictest matching rule else the default), `risk_above_policy`, `high_risk_path` (auth, billing and payments, migrations and `*.sql`, `.bridge/`, `.github/workflows/`, `CODEOWNERS`; allowed only when the locked organization layer sets `maxAutoMergeRisk` to `high`), `attestation_missing`, `attestation_invalid`, `attestation_stale`, `checks_failed` (a failed, errored or pending check, or a raised signal), `ci_missing` (no passed `ci` check on the head), `holdouts_failed`, `no_pull_request`. With `enqueue`, an eligible task queues outbox `enqueue_merge`, which reads the pull request on GitHub, refuses a moved head or a path outside `paths`, then calls `enqueuePullRequest` with `expectedHeadOid`; audited `auto_merge_enqueued`, or `auto_merge_refused` with the codes |
| `factory/watch_alert` | `{ source, service?, environment?, firedAt, summary, url? }` → `{ regressed, repeated, ignored }`. `source` is `sentry`, `datadog` or `webhook`. An L4 run's merged task is watched for its file's `[watch] window_minutes` (audited `watch_opened`); an alert matching a selector (source, and service and environment when the selector names them, case-insensitive) fired inside the window regresses the watch once: outbox `open_rollback_pr` (GitHub's `revertPullRequest`, the alert quoted as evidence) and a `watch_regressed` inbox card, audited `watch_regressed` and `rollback_requested`. A repeat is counted and changes nothing; anything else is `ignored`. Watches past their window close on the outbox sweep (`watch_closed`) |
| `factory/lesson_submit` | `{ repoId, projectId?, reply }` → `{ lesson?, refused?, message? }`. `reply` carries one `bridge-factory-lesson` fenced JSON block `{ title, kind, body, cites, change }`, `kind` one of `taste_rule` (`{ verb: prefer\|avoid, rule }`), `gate` (`{ name, kind: deterministic\|specialist, command?\|reviewer?, appliesTo? }`) or `path_rule` (`{ glob, maxTier, riskClass?, requiredApprovers? }`). Refused `invalid_lesson`, `ungrounded` (no cites), `invented_citation` (a cite that is not the owner's `verification_failed` audit event for `repoId`), `widens_permissions` (raising a path's tier against `projectId`'s factory file or lowering its risk, removing a gate, a gate of another kind, any egress key, `ciRequired` or `crossFamilyVerification` false, a budget above the file's, a taste rule that does not prefer or avoid), `duplicate` (the same change, keys in any order) or `daily_cap` (3 accepted per repository per UTC day). Accepted: stored `proposed` with outbox `open_lesson_pr`, which opens a pull request adding `.bridge/lessons/<id>.md` on `bridge/lesson-<id>`; nothing is applied. Audited `lesson_proposed`, `lesson_refused`, `lesson_pr_opened` |
| `factory/lessons_list` | `{ repoId }` → `{ lessons, recurring: [{ dimension, summary, taskIds, eventIds }] }`. `recurring` groups the repository's recent `verification_failed` events (written when verification sends a task back, holdouts only by their symptom) by dimension and normalized summary, kept when seen on at least 2 tasks |

## Bridge Factory model contract (1.94)

How a model's prototype take or Blueprint is read
(`bridge_core::factory::proposal`; contract in
`testing/feat-factory-p9-model-contract.md`). Syntax a model gets wrong is
repaired when it has one reading, every repair is reported, and everything
else comes back at once with a repair prompt. A repair never decides
anything: unknown fields never reach the pinned JSON, and a missing risk
reads as `high`. Recording an agent's reply (`factory::record_agent_reply`)
reads it the same way, keeps the repairs in its `revision_recorded` audit
event, and refuses with the repair prompt as its message. Bridge's MCP server offers the same check
as the `factory_check_proposal` tool when started with `BRIDGE_MCP_FACTORY=1`.

| Method | Answers |
| --- | --- |
| `factory/proposal_check` | `{ kind: "prototypeTake" \| "blueprint", reply }` → `{ valid, repairs: [{ path, code, message }], problems: [...], sha256?, document?, repairPrompt? }`. Reads a model's reply the way recording it does: the block is found forgivingly (a loose fence label, a lone `json` block, a bare object, an unclosed fence), comments and trailing commas are dropped, field spellings and aliases are matched, unknown fields are dropped, a missing risk reads as `high`, and dependencies are matched by key, original key, spelling or a unique title. Every repair and every problem comes back at its JSON path, with the repair prompt to send the model. `reply` over 512 KiB is refused `-32602`. Stores nothing (1.94) |
| `factory/proposal_instructions` | `{ kind }` → `{ fence, instructions }`: the generated instructions for writing a prototype take or Blueprint, every field with its limits and one complete example (1.94) |

## Clients

**`bridge-client`** (`src-tauri/bridge-client/`) is the shared Rust client:
token handshake, sequential calls with interleaved notifications, and the
recovery rules encoded once — `SessionEventStream` yields a session's durable
events gap-free across disconnects, live-channel lag (`stream-lagged` →
cursor replay), and sequence gaps. The Tauri proxy and TUI build on it.

**The desktop app** runs as a daemon client by default. On startup it
attaches to a `bridged` serving its data directory, or starts the bundled
binary and waits for it (stdout/stderr land in `<data_dir>/bridged.log`).
Every Tauri invoke is proxied generically: the command's registry method is
called with the invoke payload as params (invoke argument names *are* the
wire names; the shell's signature-parity test pins that), and every daemon
notification is re-emitted to the webview with an unchanged name and payload
— the frontend cannot tell which host it is on. A supervisor thread owns the
connection: after a daemon restart it reattaches on its own, and after any
reconnect or `stream-lagged` marker it emits the `state-changed` /
`adapters-changed` refetch hints, so the UI recovers durable history (open
approvals included) from the session forest exactly as the embedded host's
lag path always worked. `BRIDGE_DESKTOP_HOST` selects the host: `auto`
(default: attach → start → fall back to embedded), `daemon` (no embedded
fallback — the acceptance configuration), `embedded` (the in-process runtime,
kept during migration; never concurrent with a daemon thanks to the lease).
`BRIDGE_DAEMON_BIN` overrides which daemon binary is started.

**`bridge exec --json`** is the CI one-shot. It attaches to a running daemon
when one owns the data directory, and otherwise hosts the runtime itself for
exactly the duration of the command — CI never keeps a user daemon alive, and
an embedded desktop owner is reported by identity instead of failing opaquely.

```bash
bridge exec --json --data-dir "$DIR" --method state/get_state            # one call
bridge exec --json --data-dir "$DIR" --harness codex "run the tests"     # one turn, JSONL events
```

Prompt mode requires `--harness` naming an available structured adapter
(checked against `health/health` before any session is created). The
`--timeout` budget covers the whole command — connect, setup calls, and the
event stream; on timeout the turn is interrupted via
`sessions/interrupt_turn`. Turn failure is recognized in both provider
shapes: a `turn.completed` carrying `failed`, and a completion followed by a
trailing failed `error` event (grace-drained, then settled by the session's
own status). Exit codes: 0 success, 1 failure (RPC error / failed turn),
2 usage, 3 timeout.

## Envelope

Requests, responses, and notifications follow JSON-RPC 2.0
(`docs/protocol/schemas/rpc-*.json`), and the contract types enforce the spec
rather than merely describing it:

- `jsonrpc` is the literal `"2.0"` — any other value fails to decode.
- Request ids are client-chosen strings or numbers, echoed back verbatim.
  Numeric ids must stay within JavaScript's safe-integer range
  (±(2^53 − 1)); the wire rejects anything larger, because a browser client
  would silently round it and correlate the response with the wrong request.
- `params`, when present, must be an object or an array. A literal
  `"params": null` is rejected — omit the key instead.
- A response is a **union** of success and failure: exactly one of `result`
  or `error`, never both, never neither. `"result": null` is a valid success
  (commands returning nothing succeed with it).
- A response id may be `null` when the request id could not be recovered —
  the parse-error and invalid-request cases the spec calls out.

## Handshake

The first request on a connection must be **`protocol/handshake`**
(`handshake-request.json` / `handshake-response.json`); any other first
request is answered with `invalid_request`. The server advertises:

- its `protocolVersion` (this document describes **1.17**),
- its identity (`server.name`/`server.version` — the application version), and
- its `capabilities`: the method domains it serves.

**Versioning policy:** a *major* bump is breaking; a *minor* bump is normally
additive (new methods, notifications, or optional fields). A server accepts a
client when majors match and the client's minor is not newer than the server's,
except for an explicitly documented minimum-client boundary. Version 1.17 is
such a boundary because an older client cannot represent persisted Automatic
memory behavior. Incompatible clients are rejected with the stable code **2000
`incompatible_protocol`**, with both versions in `error.data`.

**1.17 adds automatic memory extraction.** `memory/update_extraction_settings`
accepts `auto_apply`; a 1.17 client rejects an older daemon that would refuse
that setting rather than silently changing its memory behavior. A 1.17 daemon
also rejects older clients because they cannot display or disable an already
persisted automatic setting.

**1.16 adds opt-in dashboard history.** `usage/summary` accepts the optional
`includeDashboard` flag. Only opted-in requests can receive dashboard buckets
with unavailable (`null`) session counts. On a 1.16 daemon, requests from older
clients retained their local-only integer session counts; source origin is an
optional field. Version 1.17's minimum-client boundary supersedes that handshake
compatibility.

**1.7 adds worker prompt proposal grants and attributed prompt revisions.**
An older daemon must reject a new client during handshake so it cannot silently
discard `workerPromptProposalRoles` when saving the permission policy. From 1.7
through 1.16, newer daemons remained compatible with older clients; version
1.17's documented minimum-client boundary ends that compatibility.

**1.0 is a breaking bump, not a stability claim.** Opening `HarnessId` (below)
widened a value domain that appears in *results*, so a 0.x client — whose
generated `HarnessId` is a closed enum — would handshake successfully and then
fail decoding a snapshot containing a `gemini` session. Widening a result domain
is the "clients must upgrade" case the major is reserved for. 0.x clients are
refused at the handshake rather than served values they cannot decode.

Since 0.6 the request carries an optional `authToken`; hosts serving
remote-capable transports (the daemon) require it, and nothing ever echoes it.

## Personal chat defaults (1.23)

Protocol 1.23 adds versioned application/project defaults, draft resolution,
atomic configured chat creation and session-scoped option changes. Both clients
and daemons require 1.23 so access cannot be displayed with older global-only
semantics. See [personal chat defaults](../chat-defaults.md) for inheritance,
revision conflicts, session snapshots and permission boundaries.

## Methods

`docs/protocol/schemas/methods.json` is the registry. Wire names are
`domain/command`, where `command` is the exact Tauri command name — the
compatibility adapter maps an invoke to its method by name alone, and a test
in the shell crate keeps the registry 1:1 with `generate_handler![...]`.

The generated registry is the authoritative domain list; clients should read
its method rows rather than copy a hand-maintained enumeration that can drift.

### Params

**Every** method in the registry carries a `paramsSchema`: a schema file, or an
explicit `null` meaning contracted to take no parameters (a validator rejects
any params sent to it). There is no "not yet contracted" state left — a method
without a params contract fails `cargo test`. See `BridgeMethodParams` in the
generated TypeScript.

Params fields are camelCase, matching Tauri's invoke-argument conversion, and
mirror the command's signature argument for argument — a test in the shell
crate parses each `#[tauri::command]` signature and compares it against the
contracted field names, so renaming an argument without renaming the field
fails the build.

Params objects first contracted in 0.5 **reject unknown fields**. The 19 params
schemas published in 0.4 remain open until the next major version because minor
versions are additive: a 0.5 server must keep accepting every request permitted
by the 0.4 contract. Newly contracted methods have no older schema to preserve,
so an unknown field is a client bug and `invalid_params` is preferable to
silently ignoring it.

Payload types that mirror a `bridge-core` DTO (`CheckRun`, `RouterPreferences`,
`HarnessConfig`, `LearningSchedule`, the browser payloads, and the closed enums
alongside them) exist twice on purpose: the contract does not depend on the
runtime it describes. A test-only module in bridge-core
(`src/protocol_mirror.rs`) is the drift gate — exhaustive matches so a new core
enum variant fails to compile, and JSON round-trips so a renamed or added struct
field fails the test. Input DTOs derive testable serialization too, so optional
field additions cannot slip through a one-way deserialization check.

### Results

Every method's result is contracted or a **documented exception** — never
silently absent. Registry rows carry either `resultSchema` (a schema file,
with a matching type in the generated TypeScript `BridgeMethodResults` map) or
`resultDeferred` (the named core DTO a future slice must mirror). The
aggregate `BridgeState` and `SessionForestSnapshot` trees are fully
contracted, including the nested completion summary; the deferred set is the
remaining domain snapshots (learning runs/state, model setup, the OpenCode
catalog, the browser bridge snapshot, and the marketplace/skill catalogs).
Commands returning no value use the explicit `UnitResult` contract
(`result: null`).

### Harness ids

`HarnessId` is an **open** string naming **which agent** runs a session:

```
HarnessId := [a-z0-9][a-z0-9._-]{0,63}
```

`claude`, `codex`, `opencode`, `shell`, `gemini`, `cline`, … Through 0.8 this
was an enum of the first four; every one of those values is unchanged. Do not
generate a closed union over the values that exist today — an agent installed
from the ACP registry did not exist when your client was compiled, which is
the whole point.

**The id is the agent, never how Bridge runs it.** Claude reached through the
Agent SDK and Claude reached through an ACP shim are the same agent and share
the id `claude`; the transport is Bridge's problem, recorded separately, and
never something a user picks. This is why the live registry's `opencode` entry
and Bridge's own OpenCode adapter are **one** harness with one id and one
session history, rather than two competing products. It also means a bespoke
adapter can replace a generic one later without renaming anything or migrating
a single session.

Whether an id is *runnable* is a separate question from whether it is *valid*.
A well-formed id Bridge has no adapter for parses fine and fails at start with
an error naming the harness.

**Params and results use different types, and the schemas say so.** A
parameter is `HarnessId`, whose schema carries the `pattern` above — a
malformed id is `invalid_params`. A result carries `StoredHarnessId`, an
**unconstrained** string: a session persisted by a newer Bridge, or one whose
agent was uninstalled, still reports the id it was stored with, so history
does not disappear because an agent was removed. Publishing the strict pattern
on the result side would let `state/get_state` return a document that fails
its own contract.

So: read any string from `sessions[].harness`; send back only one that matches
the grammar. An id outside the grammar is readable, never actionable.

## Cancellation

`$/cancel` is a **notification** (`cancel-params.json`) naming the in-flight
request id. Cancellation is best-effort, LSP-style: the cancelled request
still receives a response — its result if it won the race, otherwise error
**2002 `cancelled`**.

On the daemon's socket transport, requests are handled sequentially per
connection, so a `$/cancel` is only ever read after the request it names has
completed: it is consumed as a valid no-op, exactly as best-effort allows.
Sending `$/cancel` as a *request* is answered with `invalid_request` — the
daemon will not claim a cancellation that cannot have happened. The
domain-level interrupt for a running turn is `sessions/interrupt_turn`.

## Errors

Codes are the contract; message text is not. Never reuse or renumber. The
full registry with summaries is `docs/protocol/schemas/error-codes.json`.

| Range | Meaning |
| --- | --- |
| `-32700..-32600` | JSON-RPC envelope errors (spec-reserved values) |
| `1000..1999` | Runtime errors — variant-for-variant with `bridge_core::BridgeError` |
| `2000..2999` | Protocol lifecycle: `incompatible_protocol`, `unauthorized`, `cancelled`, `shutting_down` |

## Notifications (events)

`docs/protocol/schemas/notifications.json` is the registry: every
notification a host pushes, marked **durable** or **transient**. Wire names
are the Tauri event names, so the compatibility adapter forwards them
unchanged.

| Notification | Delivery | Meaning |
| --- | --- | --- |
| `agent-event` | mixed | Persisted entries carry a positive per-session `sequence`; sequence-zero streaming frames are transient |
| `state-changed` | transient | Refetch hint: re-read the state snapshot |
| `adapters-changed` | transient | Refetch hint: re-read adapter availability |
| `learning-job-changed` | transient | Refetch hint carrying the changed run/state |
| `memory-changed` | transient | Refetch hint naming the changed scope (`{"scopeKey": …}`); the records come from `memory/list_memory_records` |
| `session-output` | transient | Terminal bytes; worthless once stale |
| `account-usage` | transient | Provider usage tick for the ambient meter |
| `session-startup` | transient | Cold-start phase observed at a real adapter launch boundary (`{"sessionId", "phase": "spawning"\|"handshake"\|"session_open"}`); never replayed, never timer-driven |
| `attention/changed` | transient | Refetch hint, payload `null`: the attention ledger may have moved. Sent after any durable `agent-event` that can open or close a row, after `attention/mark_attention_seen` or `attention/mark_attention_unread`, and again after lag. Reread `attention/list_attention` from your cursor, and `attention/unread_summary` |
| `stream-lagged` | transient | Host-synthesized: this connection's live channel dropped events (`{"missed": n}`); refetch hints follow, replay durable history from your cursors |

The delivery rules are contract: the session forest (SQLite) is the
authoritative history; the live channel is bounded and notify-only — it
drops the oldest events when a receiver lags and must never be treated as
the source of truth. Durable events are published **only after their DB
transaction commits** and expose the cursor needed to reconcile from the
session forest after a disconnect or lag. Sequence-zero `agent-event` frames
are transient and never replayed. Refetch hints are coalesced and re-emitted
after live-channel lag so clients converge even when the original hint was
evicted. The Tauri compatibility UI also polls the forest; the dedicated
replay method exists as **`sessions/replay_session_events`** — pass the last
seen durable cursor (`afterSequence`) and receive the next page of missed
durable events in order, no gaps, no duplicates. `limit` is optional (default
500, maximum 1000); continue from the last returned sequence until the method
returns fewer than the requested limit. Transient and sequence-zero frames are
never replayed. To close the subscribe-before-replay race, clients discard live
durable events at or below the highest sequence returned by replay, then process
newer live events normally. The daemon brings the remote transport for it;
in-process hosts call it like any other method.

An unreadable stored entry occupies its original sequence and page slot as an
`entry.invalid` event (`status: "degraded"`). Its data contains `entryId`,
`originalKind`, `sequence`, and a validation `reason`; the malformed payload is
not returned. Clients render this as an unavailable history row and advance the
delivered cursor through it normally. Following pages and lag recovery therefore
continue past the damaged row without gaps or duplicates. Replay and tail reads
leave the stored entry unchanged, log each invalid row without its payload, and
log the invalid-entry count for that page. Context traversal and other strict
forest consumers still reject invalid entries.

## Generated client types

`src/protocol/generated/protocol.ts` is generated **from the JSON Schemas**
(one source of truth) and type-checked by `tsc` in `bun run check`/`build`.
It exports the envelope and handshake interfaces, the `BridgeMethod` string
union, the `BRIDGE_METHODS` table, `ERROR_CODES`, and `PROTOCOL_VERSION`. The
frontend migrates onto these types as the compatibility adapter lands.

## Active-turn input preference

`sessions/submit_input` accepts optional `activeTurnInput`: `steer` sends
guidance into a capable provider's live turn and otherwise queues it; `queue`
always waits for the next phase boundary. Neither explicit choice interrupts
the running turn. Idle sessions start a normal turn in either mode. Omitting
the field preserves the legacy interrupt behavior for existing clients.
The desktop stores its global choice locally and sends it on every chat input.
Queued images are refused explicitly, and pending question replies still take
priority over ordinary input routing.
