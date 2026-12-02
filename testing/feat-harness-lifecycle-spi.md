# feat/harness-lifecycle-spi — Test Contract

Stage 1 of the shared harness lifecycle: `HostCapabilities` and one
prepare / start / send / resolve_outcome / cleanup contract for every harness,
so automatic failover can drive any harness in the same words. The contract is
documented in `docs/harness-lifecycle.md`.

Stage 1 added the contract and routed the registry's launches through it,
with no change in behaviour, wire type or protocol artifact. Stage 2 (below)
moves Codex and Claude onto native stages and has `live_turn.rs` consume
`TurnOutcome`.

## Functional Behavior

1. **Capabilities.** `HostCapabilities` is advertised per harness: native
   resume, fork and compaction, steering, images (`Some(true)` when every
   session takes them, `None` when the session says so at its handshake),
   briefings, approvals, sandbox modes, and whether failures carry typed codes.
   By default it is derived from the descriptor and the `supports_native_*`
   answers. It grants nothing. It stays Rust-only: the wire `capabilities`
   list is unchanged.
2. **One gate path.** Every registry launch verb (`start`, `start_chat`,
   `resume`, `resume_chat`, `start_reviewer`, `start_completion`,
   `start_app_courier`) runs `prepare` then `launch`. The gates and their
   order are the ones each verb ran before, and every error string is the same.
3. **Prepare starts nothing.** `AdapterRegistry::prepare` runs the host gates
   and the adapter's `prepare` hook, and returns a `PreparedLaunch` without
   spawning a process or touching a provider session.
4. **Authority cannot widen.** Only the registry builds a `PreparedLaunch`.
   Its fields are private and it has no setters. The write mode, read-only
   sandbox, briefing and account an adapter's verb receives are the very
   values the host prepared. The host may narrow effort and speed, as before.
5. **Outcome.** `resolve_outcome` turns a `TerminalSignal` into a
   `TurnOutcome`. The default reads a limit through
   `provider_limit::detect_from_failure` (the stamped failure class first,
   then the provider's wording), then a safety block, then the failure class
   (`provider_failure::classify`). For a stamped error event it finds exactly
   the limit `provider_limit::detect_event` finds, with the same kind, reset
   and phrase.
6. **Failover eligibility.** `failover_eligible` is true only for a usage
   limit. A capacity limit, a safety block and every other ending are false.
7. **Send and cleanup.** The default send routes images, trusted context and
   plain text to the runtime method the host used before. The default cleanup
   forgets the session's normalization state, then stops the process.
8. **Untouched implementors.** Cursor, Grok, Pi, OpenCode and every test
   double compile without edits.

## Unit Tests

**Rust (`bridge-core/src/harness_lifecycle.rs`, inline)**
- `an_adapter_receives_exactly_the_authority_the_host_prepared`
- `the_registry_verbs_hand_each_launch_to_its_own_adapter_verb`
- `prepare_starts_nothing`
- `an_adapter_may_refuse_a_prepared_launch_and_nothing_starts`
- `prepare_refuses_with_the_messages_the_registry_always_gave`
- `prepare_narrows_an_effort_and_speed_the_model_does_not_list`
- `only_a_usage_limit_is_eligible_for_failover`
- `the_default_reading_finds_codex_and_claude_limits_and_their_reset`
- `a_safety_block_is_read_first_even_beside_limit_wording`
- `the_default_reading_of_other_endings`
- `the_built_in_capabilities_agree_with_their_contracts`
- `the_default_send_and_cleanup_do_what_the_host_did_before`

**Doc test**
- `PreparedLaunch` (compile_fail): code outside the module cannot assign a
  prepared launch's fields.

**Unchanged and still green**
- `adapters::tests` (registry gates, resume session drift, default
  `start_chat`/`resume_chat`), `builtin_compatibility`, `provider_failure`,
  `provider_limit`, every `*_adapter::` module.

## Stage 2: Codex and Claude native, live_turn on the contract

### Functional Behavior

9. **Native readers.** Codex and Claude own the reading of their typed
   failure codes (`codex_adapter/failure.rs`, `claude_adapter/failure.rs`).
   `provider_failure::classify` delegates its `codex` and `claude` arms to
   them, so `data.failure` on the wire does not change.
10. **Native resolve.** Codex resolves `usageLimitExceeded` to a usage limit
    and `serverOverloaded` to a capacity limit. Claude resolves a `rate_limit`
    whose wording says the account is spent to a usage limit, and `overloaded`
    to a capacity limit. The reset and phrase come from the wording when it
    states them, because neither frame has a typed reset field. The default
    reading runs first and a limit it finds stands as it is; the native
    reading only adds a limit the default missed, and never drops one or
    changes its kind. A safety block is never a limit.
11. **Capabilities.** Codex and Claude state `typed_failure_codes: true` and
    `images: Some(true)`. Their cleanup stays on the default, which is already
    their full teardown.
12. **live_turn.** A failed `error` event is resolved through the registry.
    `LimitReached` cools the harness down (`record_provider_limit`, with the
    global scope when the chat has no workspace) and, on a root chat, is
    handed to `limit_recovery::observe_with_descriptors` after the database
    lock drops. `SafetyBlock` and every other outcome do neither. Every
    harness records exactly the limits it recorded before.

### Unit Tests

**Rust (`bridge-core/src/harness_lifecycle.rs`, inline)**
- [x] `codex_reads_its_limit_from_codex_error_info`
- [x] `claude_reads_its_limit_from_the_api_error_code`
- [x] `a_native_reading_still_puts_a_safety_block_first`
- [x] `the_registry_resolves_codex_and_claude_natively_and_the_rest_by_default`
- [x] `every_limit_the_event_reading_finds_resolves_to_the_same_limit`: over
  the recorded limit frames and the strings of the `provider_limit`,
  `provider_failure` and lifecycle tests, stamped as the registry stamps
  them, every limit `provider_limit::detect_event` finds resolves to the same
  `LimitReached`, for every harness.

**Rust (`bridge-core/src/live_turn.rs`, inline)**
- [x] `a_typed_codex_limit_on_a_root_chat_schedules_limit_recovery`
- [x] `a_safety_block_on_a_root_chat_schedules_no_limit_recovery`

**Unchanged and still green**
- [x] `provider_failure::tests`, without edits.
- [x] `a_codex_usage_limit_frame_cools_the_harness_down_with_no_worker_prose`,
  `a_chat_limit_without_a_reset_hint_still_cools_down_to_the_floor`,
  `a_safety_block_never_cools_the_harness_down_or_schedules_recovery`.

**Gate**
- [x] `scripts/check-builtin-adapters.sh` runs
  `the_built_in_capabilities_agree_with_their_contracts`.

## Out of scope

- Routing `live_turn`'s turn sends through the `send` stage.
- The failover candidate list in `limit_recovery`. Failover shipped in #1276
  checking candidates against the adapter descriptors directly; moving that
  check onto `host_capabilities` and `prepare` is the follow-up.
- Any change to `bridge-protocol` or generated artifacts.
