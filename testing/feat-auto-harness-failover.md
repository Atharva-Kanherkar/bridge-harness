# feat-auto-harness-failover — Test Contract

Branch `feat/auto-harness-failover`. Automatic cross-harness failover when a provider reaches its usage, rate, or quota limit, with typed provider-limit detection, routing-aware fallback selection, clean pause with actionable guidance when no fallback is eligible, in-app status reporting, and distinct limit-exhaustion classification across chats and workers.

## Functional Behavior

### 1. Typed Provider-Limit Detection & Failure Distinction
- `provider_limit::detect_from_failure(failure, text, now)`:
  - When `failure` carries `source == Typed`:
    - `UsageLimit` (with `reason != Some("billing")`) or `RateLimit` -> `Some(ProviderLimit { kind: LimitKind::Usage, signal, reset_at })`, extracting any reset timestamp from `text`.
    - `Capacity` -> `Some(ProviderLimit { kind: LimitKind::Capacity, signal, reset_at })`.
    - Any other typed category (`SafetyBlock`, `HarnessDenial`, `Auth`, `ContextFull`, `OutputLimit`, `ModelUnavailable`, `ServerError`, `Connection`, `Aborted`) -> `None`, even if the error prose contains words like `"quota"` or `"429"`.
  - When `failure` is `SafetyBlock` (typed or text) -> always `None`.
  - Otherwise -> falls back to `detect_at(text, now)` preserving the 45-frame recorded eval corpus (`22/22` recall, `0` false positives, `17/17` resets).
- `worker_retry::FailureClass`:
  - Distinct `ProviderLimit { signal }` variant (`as_str() == "provider_limit"`) instead of collapsing into `Transient`.
  - `live_turn::classify_worker_failure` checks `WORKER_STALLED_OBSERVED`, then `PROVIDER_LIMIT_OBSERVED` (returning `ProviderLimit`), then `worker_retry::classify`.
  - `decide_with_class` never retries the same exhausted harness in place for `ProviderLimit`.
- `record_provider_limit` records quota cooldowns for standalone chats (`workspace_id IS NULL`, using global scope `""`) as well as workspace chats, so compaction/switch summaries never waste a turn on an exhausted harness and failover never selects a harness that just exhausted in another chat.

### 2. Automatic Alternate-Harness Selection (`LimitRecoveryMode::Failover`)
- New `LimitRecoveryMode::Failover` (`"failover"`) alongside `Off`, `Resume`, and `Backup`.
- Pure `select_fallback(current, current_tier, preferred_backup, candidates, constraints, now) -> FallbackSelection`:
  - Never selects the exhausted harness itself (`SameAsExhausted`).
  - Respects `RoutingConstraints::pinned_harness`:
    - If pinned to the exhausted harness -> returns `NoneAvailable` explaining that workspace routing is pinned to that harness and what action is needed (never violates the user's explicit harness pin).
    - If pinned to another harness -> only that pinned harness is eligible.
  - Excludes harnesses that are unavailable, disabled in `agent_config`, incompatible with the chat's session access policy (`chat_defaults::validate_access`), in active quota cooldown (`cooled_down_until > now`), or listed in `excluded_harnesses`.
  - Excludes models that are unavailable, incompatible, listed in `excluded_models`, or do not match `pinned_model`.
  - Ranks eligible candidates deterministically:
    1. Configured preferred backup target (if set and eligible on a different harness),
    2. Workspace `default_harness` (if set and eligible),
    3. Candidate with an eligible model at `>= current_tier` (matching exact tier + `default_for_tier` first, then closest higher tier, then harness default),
    4. Deterministic harness order (`codex`, `claude`, `opencode`, `pi`, `cursor`, `grok`, then alphabetical).
  - Never bounces A -> B -> A when both are exhausted (cooldowns + `MAX_ATTEMPTS`).
- In `LimitRecoveryMode::Backup`:
  - Still switches immediately to the configured backup model when eligible, and waits for backup's reset if already on the backup.
  - If the configured backup is ineligible (unavailable, disabled, cooled down, access-incompatible, or blocked by routing pin/exclusion), pauses cleanly (`LimitRecoveryState::Paused`) with an actionable explanation instead of crashing into `Failed` on `tick()`.

### 3. Clean Pause When No Eligible Fallback Exists (`LimitRecoveryState::Paused`)
- New `LimitRecoveryState::Paused` (`"paused"`).
- When `Failover` (or `Backup` with an ineligible backup) finds no eligible alternate harness:
  - Writes a `Paused` row with a clear, actionable `outcome` naming why candidates were ruled out (e.g., pinned harness, excluded harnesses, all other harnesses at limit with earliest reset time, incompatible access policy, or no alternate harness installed/enabled) and what the user can do next.
  - Records a `limit_recovery.paused` ledger event.
  - Does not loop, retry, or alter the session's harness/model/files.

### 4. Context Preservation & Automatic Continuation
- On eligible failover, `tick()` switches the SAME session (`session_id`) via `api::update_chat_model` (preserving conversation forest entries, tool facts, worktree/cwd/files, and completion state) and submits `CONTINUE_ON_FAILOVER_PROMPT` without requiring the user to restate the task.
- Because the exhausted outgoing harness has an active quota cooldown, `detach_switch_summary` skips asking the exhausted harness to summarize and commits immediately on Bridge's mechanical context projection.
- Immediate wake signal wakes the recovery loop on immediate failover/backup rows instead of waiting for the 20s polling interval.

### 5. In-App Status Reporting & Settings UI
- `LimitRecoveryView` exposes `from?: LimitRecoveryTarget` (the exhausted harness/model) and `state: "paused"`.
- `LimitRecoveryBanner` / `limitRecoveryNotice`:
  - `pending` / `acting` (switch): names exhausted harness and selected fallback (`"{from} hit its usage limit. Failing over to {target}…"`).
  - `done` (`switchesModel: true`): shows a dismissible in-app status notice identifying the limit event and selected fallback (`"{from} hit its usage limit ({signal}). Switched to {target} and continued."`), cleared when dismissed or when the user sends a new message.
  - `done` (`switchesModel: false`): remains hidden (`null`) as before.
  - `paused`: shows a dismissible problem/attention status notice explaining why failover paused and what action is needed.
- `LimitRecoverySection` adds **"Auto failover"** mode (`failover`) with an optional preferred fallback selector (defaulting to automatic routing order).
- `workerStatus.ts` and `AgentConversation.tsx` render `failureClass === "provider_limit"` distinctly (`LIMIT REACHED` / `Provider limit reached`) from retryable transient errors and permanent task failures.

## Unit Tests

### Rust (`bridge-core`)
- `provider_limit::tests::typed_usage_and_rate_limits_are_detected_regardless_of_wording`
- `provider_limit::tests::typed_non_limit_failures_never_trigger_failover_even_with_quota_words`
- `provider_limit::tests::billing_error_and_safety_block_never_trigger_recovery`
- `provider_limit::tests::eval_recorded_limit_frames` (22/22 recall, 0 false positives, 17/17 resets)
- `worker_retry::tests::quota_signals_classify_as_provider_limit_and_decline_same_harness_retry`
- `limit_recovery::tests::failover_selects_eligible_alternate_harness_matching_tier`
- `limit_recovery::tests::failover_respects_pinned_harness_and_pauses_cleanly`
- `limit_recovery::tests::failover_skips_cooled_down_disabled_excluded_and_access_incompatible_harnesses`
- `limit_recovery::tests::failover_prefers_configured_backup_when_eligible_else_falls_back`
- `limit_recovery::tests::failover_pauses_cleanly_with_actionable_reason_when_no_fallback_exists`
- `limit_recovery::tests::backup_mode_pauses_cleanly_when_backup_is_ineligible`
- `limit_recovery::tests::chained_failover_never_bounces_back_to_exhausted_harness`
- `limit_recovery::tests::standalone_chat_cooldown_suppresses_exhausted_switch_summary`
- `limit_recovery::tests::observe_failover_schedules_switch_and_records_paused_ledger`
- `bridge-protocol`: generated schema & TypeScript artifact drift tests pass.

### Frontend (Vitest)
- `src/limitRecovery.test.ts`:
  - `done` with `switchesModel: true` renders clear status identifying exhausted provider, signal, and selected fallback.
  - `done` with `switchesModel: false` remains `null`.
  - `paused` renders actionable explanation.
  - `pending` / `acting` with `from` names both exhausted provider and target.
- `src/components/LimitRecoveryBanner.test.tsx`:
  - Renders and dismisses failover-completed notice and paused notice.
- `src/components/settings/LimitRecoverySection.test.tsx`:
  - Selects and saves `failover` mode without requiring a backup model, and allows choosing an optional preferred fallback.
- `src/components/workerStatus.test.ts` & `src/components/AgentConversation.test.tsx`:
  - `failureClass: "provider_limit"` renders distinctly from `transient`, `permanent`, `stalled`, and `protocol_invalid`.

## Fuzz & Property Tests (`proptest`)
- `provider_limit::tests::fuzz::typed_non_limit_never_returns_limit`
- `limit_recovery::tests::fuzz::select_fallback_invariants`: for arbitrary candidate sets, cooldowns, exclusions, pins, access flags, and tiers:
  - Never returns `current.harness`.
  - Never returns an unavailable, disabled, access-incompatible, cooled-down, or user-excluded harness.
  - Never violates `pinned_harness` or `pinned_model`.
  - Always returns `Selected` iff at least one eligible `(harness, model)` exists, and always returns a non-empty actionable explanation on `NoneAvailable`.
- `limit_recovery::tests::fuzz::plan_invariants` & `store_and_tick_interleavings` extended to cover `LimitRecoveryMode::Failover` and `LimitRecoveryState::Paused`.

## Mutation Testing (`cargo mutants`)
- Run `cargo mutants` over `provider_limit.rs` and `limit_recovery.rs` (excluding live process/loop wiring `LiveActions`, `maintenance_pass`, `start_limit_recovery_maintenance`, `tick_interval`, `spawn_caffeinate`).
- Kill every surviving mutant in the new/changed logic or document any truly equivalent mutant.

## Integration / Functional Tests
- `live_turn` tests verifying typed `ProviderFailure` (Codex `usageLimitExceeded`, Claude `rate_limit`, OpenCode `provider.quota`) triggers `record_provider_limit` and `PROVIDER_LIMIT_OBSERVED`, while typed `unauthorized` / `cyberPolicy` / `contextWindowExceeded` does not.
- `live_turn` test verifying `worker_runtime.failure_class` is stored as `"provider_limit"` on provider limits.

## E2E Tests (`src-tauri/bridged/tests/limit_recovery.rs`)
- Existing J1–J5 continue to pass.
- **J6 (Cross-harness failover)**: real daemon with `failover` mode, fake Claude sidecar + fake second harness (OpenCode or Codex CLI fixture); chat starts on Claude in a workspace with a file on disk, hits Claude's limit mid-task, automatically switches the SAME session to the eligible alternate harness, preserves conversation context & files & cwd, continues automatically without user restatement, and reports `done` with `from: claude` and `target: <fallback>`.
- **J7 (No-fallback clean pause)**: real daemon with `failover` mode when all alternate harnesses are unavailable/excluded/pinned; chat hits limit, transitions cleanly to `paused` with actionable outcome, sends zero extra turns, and does not switch harness.

## Smoke Tests & Live Desktop App Verification
- Run full `bun run build`, `bun run lint`, `bun run check`, and `bun run test`.
- Launch the real Bridge desktop app (Tauri + real `bridged` daemon against a scratch `BRIDGE_DATA_DIR`):
  1. Open Settings -> New chat defaults -> verify **"Auto failover"** renders cleanly in dark and light themes and persists across reload.
  2. Run a live chat flow hitting a provider limit with an eligible fallback harness available: verify the distinct usage-limit card, the in-app failover status banner naming the limit and fallback, automatic harness switch on the same chat preserving context/files, and automatic continuation.
  3. Run the no-fallback path: verify the chat pauses cleanly with the in-app paused status banner explaining why and what action is needed.
  4. Capture dark, light, and interaction screenshots for the PR and report honestly whether everything works.
