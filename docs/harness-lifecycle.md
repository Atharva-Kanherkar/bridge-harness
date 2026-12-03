# Harness lifecycle

Bridge runs six harnesses: Codex, Claude, OpenCode, Cursor, Grok and Pi. Each
has its own launch verbs and its own runtime. This document describes the one
contract the host drives all of them through, so that work such as automatic
failover can move a chat between harnesses without knowing which one it is
talking to.

The types live in `src-tauri/bridge-core/src/harness_lifecycle.rs`. The stages
are default methods on `HarnessAdapter` in `adapters.rs`. The test contract is
`testing/feat-harness-lifecycle-spi.md`.

## Ownership

The host owns approval and policy. It decides the write mode, the read-only
sandbox, the briefing and the account of every launch, runs every gate, and
answers every permission request. An adapter reads what the host decided. It
may refuse a launch. It never loosens one.

This is enforced by type, not by convention. A `PreparedLaunch` is built only
by `AdapterRegistry::prepare`, after the gates pass. Its fields are private and
it has no setters, so an adapter can read it and say no, and nothing else.

## Stages

| Stage | Method | Rule |
| --- | --- | --- |
| prepare | `AdapterRegistry::prepare(id, LaunchPlan)`, then `HarnessAdapter::prepare(&PreparedLaunch)` | Runs the host gates (credential policy, availability, sandbox and briefing compatibility, native resume and fork, effort and speed narrowing), then the adapter's own check. No process is started and no provider session is touched. Safe to call on a candidate that is never started. |
| start | `AdapterRegistry::launch(PreparedLaunch)` | Hands the prepared launch to the adapter verb it names (`start_chat`, `resume_chat`, `start_reviewer`, `start_completion`, `start_app_courier`). A plain resume that comes back on another session is stopped and refused. |
| send | `HarnessAdapter::send(&dyn AdapterRuntime, TurnInput)` | Delivers one user turn. The default sends images through `send_turn_with_images`, trusted context through `send_turn_with_context`, plain text through `send_turn`. |
| resolve_outcome | `HarnessAdapter::resolve_outcome(&TerminalSignal) -> TurnOutcome` | Says how a turn ended. The default reads a limit through `provider_limit::detect_from_failure` (the stamped failure class first, then the provider's wording), then a safety block, then the failure class. A safety block or a typed non-limit code never reads as a limit, and a safety block is never retried or rerouted. |
| cleanup | `HarnessAdapter::cleanup(&mut dyn AdapterRuntime, ShutdownReason)` | Lets go of a session. The default forgets its normalization state, then stops its process. |

Every registry launch verb (`start`, `start_chat`, `resume`, `resume_chat`,
`start_reviewer`, `start_completion`, `start_app_courier`) is now
`prepare` followed by `launch`, so there is one gate path. The gates, their
order and their error messages are the ones each verb had before.

`TurnOutcome` is one of `Completed`, `Interrupted`, `Failed(ProviderFailure)`,
`LimitReached { kind, reset_at, signal }`, `SafetyBlock(ProviderFailure)` or
`ProcessExited`. `failover_eligible()` is true only for a usage limit. A
capacity limit clears in seconds and is the provider's retry to make, which is
also why `limit_recovery::plan` ignores it.

## HostCapabilities

What the host may rely on from one harness. It is advertised by the harness,
read by the host, and grants nothing: a harness that lists a sandbox mode still
passes the sandbox gate on every launch.

| Field | Meaning | Default source |
| --- | --- | --- |
| `native_resume` | Reopens a stored session in place | `supports_native_resume()` |
| `native_fork` | Forks a stored session into a new one | `supports_native_fork()` |
| `native_compaction` | Has its own compaction command | `supports_native_compaction()` |
| `steering` | Takes input into a running turn | `steering` in the descriptor |
| `images` | `Some(true)`: every session takes images. `None`: the session says so at its handshake | `None`; Codex, Claude and OpenCode override with `Some(true)` |
| `briefings` | Can run an orchestrator briefing | `briefings` in the descriptor |
| `approvals` | Routes permission requests to the host | `approvals` in the descriptor |
| `sandbox_modes` | Sandbox modes it can enforce | the descriptor's list (empty means all) |
| `typed_failure_codes` | Failures carry codes `provider_failure::classify` reads | `provider_failure::reads_typed_codes`; Codex and Claude state `true` themselves |

`HostCapabilities` is Rust-only. The `capabilities` string list on the wire is
unchanged.

## Failover

Automatic failover across harnesses (`LimitRecoveryMode::Failover`) sits
behind the resolve stage: the limit it acts on is the `LimitReached` the
harness resolved. It chooses its candidate through this contract.

`live_turn` hands a root chat's limit to
`limit_recovery::observe_with_registry`, which works in three steps:

1. Under a short store lock it ranks the candidates exactly as before. The
   ranking reads descriptors and settings for what `HostCapabilities` has no
   field for: routing pins and exclusions, whether the harness is enabled,
   whether it can enforce the chat's access level
   (`chat_defaults::validate_access`, the same check a model switch runs),
   quota cooldowns and the model catalog the target model is picked from.
2. With the lock dropped it asks the ranked candidates in order, and stops at
   the first that passes `limit_recovery::check_candidate`:
   - `host_capabilities(candidate)` must cover the chat's sandbox mode, which
     comes from its access level (`Ask` is `WorkspaceWrite`, `Full` is
     `DangerFullAccess`);
   - `prepare(candidate, LaunchPlan::chat(request, None))` must pass, where
     `request` is the start the switch would make: the chat's session, working
     directory, write mode and speed, the picked model and effort, an
     interactive launch, and no briefing, read-only sandbox or account (a
     harness change leaves the account behind).
3. Under the lock again it decides and writes the row, reusing those answers.
   A candidate that was not asked in step 2 because the chat changed in
   between is refused, so the gap can only remove candidates.

A refusal drops that candidate as `IneligibleReason::LaunchRefused(reason)`
and the next one is asked. If none is left the row pauses with each refusal
in its outcome. A refusal never fails the turn. Nothing is started at
selection time: the chosen harness is launched later, by the next turn after
`api::update_chat_model`.

The chat needs nothing else from `HostCapabilities` that the host can tell
today. The failover start is a fresh chat restored from Bridge's own
checkpoint, so native resume and fork are not needed. The continue turn
carries no images, and `images: None` only a live session can answer. A
failover chat never carries a briefing.

Capabilities and prepare only remove candidates. The ranking, the preferred
backup and the policy gates stay as they were. `Backup` mode, which names
its target, does not ask the candidates.

```mermaid
sequenceDiagram
    participant Host as live_turn / limit_recovery
    participant Old as Current harness
    participant Reg as AdapterRegistry
    participant New as Candidate harness
    Old-->>Host: terminal event
    Host->>Old: resolve_outcome(signal)
    Old-->>Host: LimitReached { kind: Usage, reset_at }
    Note over Host: failover_eligible() is true
    Note over Host: rank candidates (routing, enabled, access, cooldown, model)
    loop ranked candidates, until one passes
        Host->>Reg: host_capabilities(candidate)
        Note over Host: the chat's sandbox mode must be listed
        Host->>Reg: prepare(candidate, LaunchPlan::chat)
        Reg-->>Host: PreparedLaunch, or a refusal (nothing started)
    end
    Note over Host: write the row: Pending with the target, or Paused
    Host->>Old: stop (Replaced), on the tick's model switch
    Host->>Reg: the next turn prepares and launches the target
    Reg->>New: start
    Host->>New: send(continue)
```

## Migration

| Harness | Lifecycle | Native stages |
| --- | --- | --- |
| Codex | Native | `resolve_outcome` from `codexErrorInfo`; `images: Some(true)`, `typed_failure_codes: true` |
| Claude | Native | `resolve_outcome` from the API error code; `images: Some(true)`, `typed_failure_codes: true` |
| OpenCode | Shim | `images: Some(true)` |
| Cursor | Shim | none |
| Grok | Shim | none |
| Pi | Shim | none |

"Shim" means the default stages: each delegates to what the host did before
the contract existed, so a harness that overrides nothing behaves as it did.

### What the native harnesses read

Each native harness owns the reader of its typed failure codes
(`codex_adapter/failure.rs`, `claude_adapter/failure.rs`).
`provider_failure::classify` delegates its `codex` and `claude` arms to those
readers, so the `data.failure` stamped on every `error` event is the same as
before, and the resolve stage reads the same class.

| Harness | Typed code | Outcome |
| --- | --- | --- |
| Codex | `codexErrorInfo: usageLimitExceeded` | `LimitReached { kind: Usage }` |
| Codex | `codexErrorInfo: serverOverloaded` | `LimitReached { kind: Capacity }` |
| Claude | `apiError.error: rate_limit`, with wording that says the account is spent | `LimitReached { kind: Usage }` |
| Claude | `apiError.error: overloaded` | `LimitReached { kind: Capacity }` |
| Both | a safety-block code (`cyberPolicy`, `bioPolicy`, `misalignmentPolicyViolation`, a Claude refusal) | `SafetyBlock`, read before any limit |

The default reading runs first, and a limit it finds stands with its kind,
reset and phrase. It reads the typed class before the wording, so it already
finds most of the rows above, and it reads a typed `rateLimitExceeded` and a
Codex `sessionBudgetExceeded` as usage limits too. A Claude `billing_error` is
never a limit. A harness's own reading speaks only when the default found
nothing: it can add a limit, never drop one or change its kind. The test
`every_limit_the_event_reading_finds_resolves_to_the_same_limit` pins this
over the recorded frames.

Neither provider puts a reset time in a typed field of its error frame. The
reset always comes from the wording: Codex
writes "Try again at Sep 7th, 11:35 AM." on the local clock, and Claude writes
"resets 6:20pm (Asia/Calcutta)" or an epoch after `|`. A typed limit whose
wording states no reset has `reset_at: None`.

Codex and Claude keep the default `cleanup`. Each keeps its normalization
state under the session's provider id, so the default is already their full
teardown: forget that id, then stop the process. Send also stays on the
default for both, and `live_turn` still sends turns through the runtime
directly. Routing the turn path through `send` touches the steering, image
and checkpoint send sites in `live_turn.rs`, and is left for later.

### live_turn

`live_turn.rs` builds a `TerminalSignal` from a failed `error` event and asks
the registry to resolve it. It takes no lock to do so, because the registry is
shared without a mutex. A `LimitReached` outcome feeds the harness cooldown
(`record_provider_limit`), and on a root chat it is also handed to
`limit_recovery::observe_with_registry` once the database lock is dropped.
A `SafetyBlock` or any other outcome feeds neither. For every harness the
limit read is the one `provider_limit::detect_event` gives for the stamped
event.

## Prior art

OpenClaw's agent harness SDK has a similar split between a host and the
harnesses it runs:

- [Registration](https://docs.openclaw.ai/plugins/sdk-agent-harness/registration.md)
- [Attempt runtime](https://docs.openclaw.ai/plugins/sdk-agent-harness/attempt-runtime.md)
- [Sessions and results](https://docs.openclaw.ai/plugins/sdk-agent-harness/sessions-and-results.md)

Two differences matter. OpenClaw uses the name `HostCapabilities` for the other
direction: what the host offers a harness. Here it is what a harness offers the
host, because the host is the one choosing between harnesses. And OpenClaw's
harness exposes two calls, `supports(ctx)` and `runAttempt(params)`, rather
than five stages. Bridge keeps prepare apart from start so that failover can
ask every candidate without starting any, and keeps cleanup separate because a
replaced session must be let go before its successor starts.
