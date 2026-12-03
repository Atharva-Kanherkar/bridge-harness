# feat-failover-candidates-via-prepare — Test Contract

Branch `feat/failover-candidates-via-prepare`. Automatic cross-harness
failover (`LimitRecoveryMode::Failover`) asks each candidate harness through
the harness lifecycle contract before it chooses one: the harness's
`HostCapabilities` must cover what the continuing chat needs, and
`AdapterRegistry::prepare` must pass for the launch the failover would make.
Nothing is started at selection time. Follow-up to
`testing/feat-auto-harness-failover.md` and
`testing/feat-harness-lifecycle-spi.md`.

## Functional Behavior

### 1. What the continuing chat needs

- `limit_recovery::FailoverLaunch` is read from the chat row
  (`FailoverLaunch::read(db, session_id)`): the Bridge session id, its working
  directory (the session's `cwd`, else its workspace path, else empty), its
  write mode (`chat_defaults::root_write_mode`: `Ask` -> `Shared`, `Full` ->
  `Full`, no snapshot -> none) and its speed. Failover only runs for root
  chats that are not workflow runs, so the launch is interactive and carries
  no briefing, no read-only sandbox and no extra account: a harness change
  drops the account (`AccountRequest::Keep` on another harness is the user's
  own login).
- `FailoverLaunch::sandbox()` maps the write mode to the sandbox mode the
  start gate checks: `Shared`/`Isolated` -> `WorkspaceWrite`, `Full` ->
  `DangerFullAccess`, `ReadOnly` -> `ReadOnly`, none -> none.
- Capability requirement: `HostCapabilities::supports_sandbox(sandbox)` when
  the chat has one. No other field is required, because nothing else is
  determinable today:
  - native resume and fork: the failover start is always a fresh chat start
    on another harness, restored from Bridge's own checkpoint projection;
  - images: the continue turn carries no images, and `images: None` is only
    answerable by a live session;
  - briefings: a failover chat never carries a briefing;
  - model selection: `HostCapabilities` has no model field; the model stays
    chosen from the descriptor catalog as before.

### 2. Checking one candidate

- `limit_recovery::check_candidate(registry, launch, target) ->
  Result<(), String>`:
  - `registry.host_capabilities(target.harness)`; an unknown harness is
    refused.
  - A missing sandbox capability is refused with a reason naming the harness
    and the access level, before prepare is asked.
  - `registry.prepare(target.harness, LaunchPlan::chat(request, None))` with
    `request` built from the launch and the target's model and effort. A
    refusal returns the registry's own message.
  - Never calls a launch verb; never takes the store lock (it runs the
    descriptor and adapter checks, which may spawn `--version`).

### 3. Selection

- New `IneligibleReason::LaunchRefused(String)`.
- `select_fallback_checked(current, tier, preferred, candidates, constraints,
  now, check)`: the existing ranking unchanged; then candidates are checked in
  rank order and the first that passes is selected. A refused candidate is
  recorded as `LaunchRefused(reason)` and the next is tried. Candidates below
  the selected one are not asked.
- `select_fallback` is `select_fallback_checked` with a check that admits
  everything, so every existing pure test keeps its result.
- When every remaining candidate was refused, the pause explanation names
  each harness with its refusal.
- `plan_with_fallback` and `observe_with_candidates` keep their signatures and
  behaviour; checked variants take the check.
- Capabilities and prepare only remove candidates. Routing pins and
  exclusions, enablement, access (`chat_defaults::validate_access`),
  cooldowns and the model catalog stay as they were, read from descriptors and
  settings, because `HostCapabilities` has no equivalent for them; the access
  check is stricter than the capability sandbox check for a descriptor with
  an empty mode list, so both stay.
- `Backup` mode (an explicit target) is unchanged.

### 4. Live path

- `limit_recovery::observe_with_registry(db_lock, registry, session_id, kind,
  signal, reset_at, now)` replaces the `live_turn` call to
  `observe_with_descriptors`:
  1. reads descriptors with no lock held, as before;
  2. under a short lock, in `Failover` mode for a usage limit, builds the
     ranked candidates and the `FailoverLaunch`;
  3. with the lock dropped, checks the ranked candidates in order until one
     passes;
  4. under the lock, observes with a check that returns the stored result for
     that harness and model, and refuses anything that was not checked.
- Resume, Backup and Off rows are planned exactly as before.
- A refused prepare never errors the observation: it becomes a candidate
  refusal, and with no candidate left the row pauses.

## Unit Tests (`bridge-core`)

- `limit_recovery::tests::failover_launch_reads_the_chat_cwd_and_speed_and_maps_its_write_mode`
- `limit_recovery::tests::check_candidate_needs_the_chat_sandbox_in_host_capabilities`
- `limit_recovery::tests::check_candidate_returns_a_refused_prepare_and_starts_nothing`
- `limit_recovery::tests::checked_selection_drops_a_refused_candidate_and_asks_in_rank_order`
- `limit_recovery::tests::every_candidate_refused_pauses_with_each_refusal`
- `limit_recovery::tests::observe_with_registry_prepares_outside_the_store_lock_and_starts_nothing`
- `limit_recovery::tests::observe_with_registry_leaves_resume_mode_alone`

## Regression

Unmodified and passing:

- every `limit_recovery::` test;
- `live_turn::retry_settlement_tests::`;
- `harness_lifecycle::`, `adapters::`, `provider_` filters;
- `bridged --test limit_recovery` (J1-J7; J6 fails over to the fake Grok,
  which passes prepare; J7 pauses before any candidate is prepared).

## Gates

`cargo check --workspace`, the test filters above,
`node scripts/clippy-ratchet.mjs`, `bun run check:builtin-adapters`,
`bun run lint`.
