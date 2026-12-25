# perf/prewarm-claude-launch: test contract

Start the Claude sidecar while the person is still typing the first message
of a new chat, so Claude Code's ~2 s boot (CLI start, initialize, plugins, MCP
connections, SessionStart hooks) is over when they press Send. Written before
the implementation; it is the definition of done for the branch.

Line references are to `e1075796` (origin/main when this was written).

## Evidence this rests on

The spike on the issue (5 runs per arm, real sidecar, 27 MCP servers and 10
plugins, scratch cwd):

| Arm | Send to `requesting` p50 | Send to first text p50 |
| --- | ---: | ---: |
| Cold, as today | 2723 ms | 4538 ms |
| Sidecar started, idle 5 s, then Send | 690 ms | 2432 ms |

- The boot moves with no control request: the sidecar already starts its one
  streaming `query()` at process start with an empty input stream
  (`sidecar/claude-agent/index.mjs:136`), and only pushes a user message when
  a `{"type":"user"}` frame arrives on stdin (`index.mjs:201-215`).
- No model call before Send: no usage, no `/v1/messages`, in all warm runs.
- What remains after Send is the person's UserPromptSubmit hooks (0.6 to
  0.8 s), which every follow-up pays too.
- `requestingMs` is measured from the user frame's arrival on stdin
  (`sidecar/claude-agent/timing.mjs:19-27`), so it compares an adopted first
  turn with a follow-up directly. `initMs` does not: `system/init` arrives only
  after the first user frame.
- One idle warm tree was ~594 MB RSS. Bridge's own `bridge` and `visualize`
  servers were not in the spike config (see "The `bridge` server" below).

## The path today (what this change touches)

### App: draft to Send

- The draft is `NewChatDraft` (`src/App.tsx:249-259`): `overrides`,
  `workspaceId`, `carryFromSessionId`, `trailCarry`, `toolSelection`,
  `autoMode`. Held in `newChatDraft` (`App.tsx:1722`); the speed lives apart in
  `draftSpeed` (`App.tsx:1724`).
- The draft's resolved settings come from `useResolvedChatDraft`
  (`App.tsx:1751`, `src/useChatDefaults.ts:22-51`), enabled while
  `adaptersReady && !session && view === "workspace"`. It re-resolves when
  `[workspaceId, overrides]` changes and carries the defaults `revision`.
- Settings change through `patchDraft` (model, effort, account, access,
  target, worktree; `App.tsx:1787`), `setDraftToolSelection` (`App.tsx:1790`),
  `setDraftAutoMode` (`App.tsx:1793`), `retargetNewChatDraft` (workspace;
  `App.tsx:1820`), `setDraftSpeed` (`App.tsx:4817`), and the Welcome wiring
  (`App.tsx:4803-4850`). Every keystroke in the Welcome composer calls
  `onDraftChange` (`App.tsx:5266`, wired at `App.tsx:4856`).
- The draft closes when a session is selected or the view changes
  (`App.tsx:1009-1011`) and on a successful submit (`App.tsx:2626`).
- `submitNewChatDraft` (`App.tsx:2556`): `resolve_chat_settings`, then
  `createConfiguredChatSession` with
  `{workspaceId, overrides, expectedRevision, title:null, toolSelection?, autoMode?}`
  (`App.tsx:2586`), then the draft speed through `updateChatModel`
  (`App.tsx:2594-2596`), carries (`App.tsx:2603-2617`), then selects the chat;
  the pending-message effect calls `deliverPrompt`.
- `deliverPrompt` (`App.tsx:3312`): `prepareTurn`, then `startChatSession`
  when the chat is not live (`App.tsx:3348`), then `submitInput`. An Auto mode
  chat in `planning` skips the start entirely (`App.tsx:3340-3344`); its
  provider starts only when the plan is approved
  (`bridge-core/src/auto_run.rs:936-945`).

### Core: create

- `chat_defaults::create` (`bridge-core/src/chat_defaults.rs:619`): resolves
  under the workspace operation lock, makes the id with
  `uuid::Uuid::new_v4()` (`chat_defaults.rs:643`), prepares a worktree named by
  that id when `create_worktree` (`chat_defaults.rs:644-664`), then in one
  transaction picks the cwd: worktree path, else the workspace path, else
  `core.chat_scratch_dir(&id)` (`chat_defaults.rs:678-687`), inserts the row,
  writes the settings snapshot, the first tool choice and `chat.created`.
- `chat_scratch_dir` is `<data dir>/chats/<id>` (`sessions.rs:322-329`). The
  create does not make the folder
  (`chat_defaults::tests::creation_is_exact_atomic_and_snapshots_do_not_follow_later_defaults`,
  `chat_defaults.rs:1298`).
- Wire: `CreateConfiguredChatParams` and `CreateConfiguredChatSessionParams`
  are `deny_unknown_fields` (`bridge-protocol/src/messages/chat_defaults.rs:118-176`);
  `autoMode` is the precedent for an optional, skip-if-none field.

### Core: start

- `start_chat_session` and `launch_chat` claim the session lifecycle and call
  `start_chat_claimed` (`live_turn.rs:1800-1833`, body at `live_turn.rs:1899`).
- It reads the row (`live_turn.rs:1903-1920`), refuses imported chats and
  workers (`live_turn.rs:1927-1940`), takes the workspace lock, picks and
  creates the cwd (`live_turn.rs:1946-1990`), checks the harness is enabled
  (`live_turn.rs:1992-1996`), plans the backend dispatch
  (`live_turn.rs:1999-2008`), workflow policy, `root_write_mode`
  (`live_turn.rs:2020-2024`), `interactive` (`live_turn.rs:2026`), validates
  scoped settings and picks the model (`live_turn.rs:2027-2097`), resolves the
  prompt stack (`live_turn.rs:2099-2113`), checks prior history
  (`live_turn.rs:2118-2130`), compiles the prompt (`live_turn.rs:2134-2140`),
  takes the hot return when a process is already running and
  `prompt_compilation_matches` (`live_turn.rs:292-302`, `2136-2190`), then
  builds the account launch (`live_turn.rs:2211`), effort, speed from the row
  (`live_turn.rs:2220-2226`), the restoration plan (`live_turn.rs:2242`), the
  tool launch (`live_turn.rs:2262`) and calls `registry.start_chat`
  (`live_turn.rs:2287-2307`).
- After the spawn it updates the row to `ready`, records the tool event,
  commits the backend plan, persists the prompt compilation, tracks the
  process (`live_turn.rs:2603`), sets the head state, arms the session context,
  records fidelity and `session.started` (`live_turn.rs:2535-2676`), persists
  the adapter's synthetic `startup_messages` into the forest
  (`live_turn.rs:2680-2684`, `persist_startup_message` at `live_turn.rs:3227`),
  puts the runtime in `core.adapters` (`live_turn.rs:2692`), starts the reader
  (`live_turn.rs:2693-2703`), and records `latency.launch`
  (`live_turn.rs:2717`).
- Registry: `start_chat` runs `prepare` (credential gate, availability,
  `validate_start_compatibility`, effort and speed narrowed to what the model
  lists; `harness_lifecycle.rs:299-358`) then `launch`
  (`adapters.rs:1259-1266`, `1308-1320`).

### Core: the Claude sidecar

- `claude_adapter::launch` (`claude_adapter.rs:308`): credential admission,
  node and sidecar entry, a fresh provider session id
  (`Uuid::new_v4`, `claude_adapter.rs:345`), discovery (cached plugin list for
  a chat; `claude_adapter.rs:415-424`), Bridge's own server
  (`visualize`/`bridge`, `claude_adapter.rs:438-440`, built by
  `mcp_apps::ServerLaunch::for_session`, `mcp_apps/mod.rs:118-124`, which puts
  the chat's notes URL and token in its env, `notes/tool.rs:116-122`), the
  config JSON (`sidecar_config`, `claude_adapter.rs:263-305`, passed as argv 1,
  `claude_adapter.rs:476-480`), then the environment: SDK module
  (`configure_sdk_environment`), subscription-token removal, account
  (`apply_account`, `claude_adapter.rs:509`), build cache
  (`claude_adapter.rs:541`), credential proxy (`claude_adapter.rs:543`), process
  group (`claude_adapter.rs:544`), spawn (`claude_adapter.rs:549`). It returns
  at once; it never waits on the boot.
- `startup_messages` is a synthetic `system/session_ready` (plus
  `capability_discovery` when discovery had diagnostics),
  `claude_adapter.rs:573-588`.
- `ClaudeRuntime` terminates its process group on drop
  (`claude_adapter.rs:1274-1278`).

### Core: the first user frame and stdout

- `ClaudeRuntime::start_turn_with_images` sets `current_turn` to a local
  `turn-N` and writes the `{"type":"user"}` frame (`claude_adapter.rs:944-952`,
  frame at `claude_adapter.rs:891-924`).
- The reader thread (`spawn_reader_thread`, `live_turn.rs:2847`) reads lines and
  hands each to `handle_agent_value_timed` (`live_turn.rs:3308`). A frame with
  no current turn is still handled: `bridge_timing` goes to `latency.harness`
  (`live_turn.rs:3323-3340`); everything else is normalized and persisted
  against `runtime_turn_id.or(stored_turn_id).or(last_turn_by_session)`
  (`live_turn.rs:3484-3505`). A `system/status` frame becomes a
  `session.status` entry, and `requesting` also becomes `turn.started`
  (`agent.rs:2131-2152`); hook and other system subtypes normalize to nothing
  (`agent.rs:2180-2181`). Usage is recorded from the frame
  (`live_turn.rs:3784`; a subagent's at `live_turn.rs:3520`).
- Today a cold launch's boot frames almost always arrive after the user frame,
  because the boot takes ~2 s and `submit_input` follows `start_chat` within
  ~100 ms. A warm process emits its SessionStart hook frames with no turn at
  all, so this path must never see them.

### The existing warm session

`suggestion_engine::start_warm_session` (`suggestion_engine.rs:519-600`) keys
on `(provider, model)` only (`suggestion_engine.rs:430-449`), inserts a hidden
`suggestion` row (`suggestion_engine.rs:536-543`) so it is filtered from every
list (`work_briefing_config.rs:336`), drains stdout on its own thread into a
channel (`suggestion_engine.rs:581-594`), and uses an `epoch` so a background
start that loses a race is stopped (`suggestion_engine.rs:383-401`). It is not
in the process ledger. This change reuses the drain-thread and epoch ideas, not
the hidden row: a prewarm writes no row at all.

### Process ledger and orphan recovery

- Session processes are claimed on the row (`adapter_pid`,
  `adapter_process_identity`) by `SessionSupervisor::track_adapter_process`
  (`session_supervisor.rs:52-75`) and reaped at boot by
  `recover_tracked_adapter_processes` (`session_supervisor.rs:96`, called at
  `runtime.rs:958`).
- Processes with no row use the file ledger: `process_ledger::record_launch`
  returns a `LaunchGuard` that deletes its file on drop
  (`process_ledger.rs:56-80`); `recover_in_dir` kills a recorded child whose
  supervisor is verifiably gone and whose identity still matches
  (`process_ledger.rs:140-206`), called at boot (`runtime.rs:973`).

## Decided design

### Shape

```
draft opens / settings change (debounced)          Send
            │                                        │
            ▼                                        ▼
 sessions/prewarm_chat ─▶ reservation (id)   create_configured_chat_session{reservedId}
            │                                  └─ uses the id only if it is an
            ▼                                     outstanding reservation
 prewarm worker: stop old ─▶ plan ─▶ spawn         │
            │   (exact cold-launch command,        ▼
            │    no user frame)              start_chat_claimed
            ▼                                  ├─ compute the cold launch's fingerprint
 warm slot {reservedId, fingerprint,           ├─ equal to the warm one's? adopt
            runtime, pump, ledger guard,       └─ else stop the warm one, launch cold
            deadline}
```

### Scope

- Claude only. `prewarm_chat` answers `skipped: not_claude` for any other
  harness, and the app does not call it for them.
- Top-level chats only: `Direct` and `Orchestrator` targets without a new
  worktree. Skipped: `Agent` targets (they run as workers,
  `App.tsx:4841-4846`), drafts with `createWorktree` (the cwd is a worktree
  named by the id and created only on Send, `chat_defaults.rs:644-664`), Auto
  mode drafts (the first Send starts no provider, `auto_run.rs:903-927`),
  drafts carrying a handoff or trail brief (they start with history, so the
  plan is `CheckpointRestored`, not `Fresh`).
- Never for workers, briefings, connector runs or workflow runs: adoption is
  reachable only from `start_chat_claimed` after `interactive && !is_workflow &&
  workflow_policy.is_none()` and a `Fresh` plan; every other launcher
  (`start_session` at `live_turn.rs:1280`, worker pool, briefings, connector
  runs, workflows, suggestion engine) never asks the slot.

### The reservation

- `prewarm_chat` returns a `reservedId`, a v4 UUID minted by the core and held
  in memory (`core.chat_prewarm`). It is not a row (#350): no `sessions` row, no
  event, no `StateChanged`.
- The app passes the draft's current `reservedId` back on every later prewarm
  call, so one draft keeps one id across settings changes and touches.
- `create_configured_chat(_session)` takes an optional `reservedId`. It is used
  as the chat id only when it is an outstanding reservation this core issued
  and not yet consumed. Anything else (unknown, expired, consumed, malformed,
  a path such as `../x`) is ignored and a fresh UUID is used; the create never
  fails because of it. The reservation is claimed atomically before the
  transaction and marked consumed only when it commits; a failed create gives
  it back.
- The reserved id fixes everything that depends on the id before Send: the
  scratch cwd (`chat_scratch_dir(reservedId)`, created at warm-up) and the
  `bridge` server's notes URL and token.

### What a warm launch is

- The prewarm worker builds the launch with the same code path as a cold
  start: `start_chat_claimed`'s pre-spawn derivation is extracted into one
  function fed by a `LaunchRow` (from the database on Send, from the
  draft's resolved settings at warm-up). The `StartRequest` goes through the
  same `registry.prepare` narrowing, with `interactive: true`,
  `briefing: None`, `read_only_sandbox: None`, `session_id: Some(reservedId)`.
- `claude_adapter::launch` is split into a pure `prepare_command` (config JSON,
  argv, cwd, env set and removed) and `spawn_prepared`. A warm launch spawns
  exactly what a cold one would spawn and writes nothing to stdin.
- No `on_progress` phases are published for a warm spawn.

### The adoption key

A `LaunchFingerprint` is a map from component name to SHA-256, computed from
the prepared command, never from the request that asked for it:

| Component | Source |
| --- | --- |
| `dispatch` | backend-binding adapter id (`live_turn.rs:1999-2008`) |
| `program`, `sidecar`, `sdk` | node path, sidecar entry, managed SDK module |
| one per config key | `model`, `cwd`, `resume`, `instructions`, `writeMode`, `networkAllowed`, `outputDir`, `plugins`, `mcpServers`, `briefing`, `timing`, `effort`, `speed`, `toolSelection`; `sessionId` is excluded (it is the provider id, random per launch) |
| `promptPrefix` | `prefix_hash` and `schema_version`, the `prompt_compilation_matches` fields |
| `account` | account id |
| `env` | the canonical env delta (account variables, removed overrides, subscription-token removal, SDK module, build cache, proxy pass, hydrated PATH); values hashed, never stored |
| `currentDir` | the spawn cwd |
| `chatTools` | hash of the `bridge` server's tool listing served to the warm process (below) |
| `settingsStamp` | size and mtime of the Claude settings files the CLI reads (decision 3) |

Adoption requires every component equal, the reserved id equal to the chat
id, the plan `Fresh` with no prior history, the warm process alive, and its
deadline not passed. Any difference stops the warm process and the chat
launches cold exactly as today. The diff (component names only, no values) is
recorded in `latency.launch` as `prewarm: {outcome, ageMs, droppedFrames,
mismatch?}`.

A Send with no warm process for its id computes no fingerprint and does no
extra work.

### Pre-turn frames

The warm process's stdout is owned by a pump thread from the moment of spawn.
Before adoption it drops every line whole (counting `(type, subtype)` for the
ledger only): nothing is parsed into events, persisted, published, billed,
answered or delivered to app control. At adoption the pump switches to
forwarding whole lines into a channel, and the reader thread gets a
`ChannelReader` (the one at `opencode_adapter.rs:2905`, moved to `adapters`).
EOF before adoption marks the warm process dead and clears the slot.

### The `bridge` server during warm-up

The CLI connects every MCP server at boot, so the `bridge` server asks the core
for its chat tools during warm-up (`mcp_apps/server.rs:182-187`,
`mcp_apps/notes_tools.rs:72-84`). Today that request answers 404 "unknown
chat" for an id with no row (`notes/tool.rs:497-523`), so a warm chat would
boot with none of its notes, memory, settings or history tools, and keep that
list for its whole life. Decided: `GET <id>/tools` for an outstanding
reservation answers what the created top-level chat of that harness will be
answered (`Access::Write`, the same app filters as `apps::draft::eligible`
for a top-level chat), and the answer's hash is stored on the warm entry as
`chatTools`. Every `POST` (a tool call) for a reservation without a row still
answers 404; no turn can make one anyway. At adoption the core lists the tools
for the real row and compares.

### Lifecycle

- At most one warm process overall, in `core.chat_prewarm`. Requests go
  through a single prewarm worker thread with latest-wins coalescing. A
  process it replaces ends on its own thread while the next one starts, so a
  change of settings just before Send does not wait for the old agent
  (Claude Code takes ~0.6 s to end). At most one is ending at a time, and the
  shutdown waits for it. An
  `epoch` stops a spawn that finishes after it was superseded.
- **TTL: 3 minutes idle.** The deadline moves on every prewarm call with the
  same params (a touch); the app touches at most once a minute while the
  Welcome composer is being typed in. Why 3: the full gain needs only ~2.2 s
  between warm-up and Send, so the TTL only has to outlast a slow first
  message; an idle tree costs ~594 MB and makes non-model network calls, so it
  should not outlive someone walking away by much; and 3 minutes survives one
  missed 60-second touch (RPC hiccup, a sleeping tab) where 2 would not.
- A warm process whose reservation was consumed by a create is pinned for up
  to 30 s (until `start_chat` adopts it): a prewarm for another draft in that
  window answers `skipped: pinned` instead of killing the chat already sent.
- Stopped on: TTL, `cancel_chat_prewarm` with its reserved id (a cancel naming
  another id is a no-op), replacement, death, Claude harness config save
  (disable, account added or removed), `set_account_api_key` for Claude,
  Bridge sign-out (`api::sign_out_account`, `api.rs:11791`), the owning
  connection closing (daemon and web client), daemon shutdown
  (`bridged/src/lib.rs:470`) and `BridgeCore::retire`, and the embedded host's
  `RunEvent::Exit` (`src-tauri/src/lib.rs:5411`).
- Stopping uses the registry's cleanup, removes the ledger file, and removes
  the reserved scratch folder when no row uses it.
- Ledger: the warm spawn records `process_ledger::record_launch("claude.prewarm",
  reservedId, pid)`. On adoption `track_adapter_process` commits the row claim
  first and only then drops the ledger guard, so a crash at any point leaves
  the process covered by at least one of the two recoveries.

### Kill switch

`BRIDGE_PREWARM=off` (also `0`, `false`, `disabled`, any case; read once at
boot, like `BRIDGE_READ_POOL`, `read_pool.rs:30`). Off: `prewarm_chat` answers
`skipped: disabled`, issues no reservation and spawns nothing; a `reservedId`
on create is ignored; `start_chat_claimed` never consults the slot. One
release, documented in `docs/latency.md` and the PR.

### Protocol

Additive, minor bump to the next free minor (92 after rebasing onto team
shared workflows' 91; 89 at the time of writing;
`PREWARM_CHAT_MINOR`, `bridge-protocol/src/handshake.rs:440-450`):

- `sessions/prewarm_chat`: `PrewarmChatParams { workspaceId, overrides,
  expectedRevision, toolSelection?, speed?, reservedId? }`
  (`deny_unknown_fields`) answers `PrewarmChatResult { reservedId?, outcome:
  "warming" | "kept" | "skipped", reason?: "disabled" | "not_claude" |
  "worktree" | "agent" | "harness_disabled" | "unavailable" |
  "stale_defaults" | "consumed" | "pinned" }`. Returns at once; the spawn
  happens on the prewarm worker.
- `sessions/cancel_chat_prewarm`: `{ reservedId }` answers `{ cancelled }`.
- Optional `reservedId` on `CreateConfiguredChatParams` and
  `CreateConfiguredChatSessionParams` (`serde(default,
  skip_serializing_if = "Option::is_none")`, like `autoMode`).
- Naming follows `sessions/<verb>_<noun>` (`create_chat_id`,
  `start_chat_session`, `cancel_auto_run`).
- A 1.94 client never sends either method or the field, so it pairs; a 1.94
  daemon answers the new methods "method not found", the app treats that as
  `skipped`, and the field is only ever sent with an id the new method
  returned, so a 1.94 daemon never sees it.
- Wired in `bridged/src/dispatch.rs`, as thin `spawn_blocking` Tauri commands,
  and in `src/api.ts` (mock mode answers `skipped`). Artifacts regenerated.

### App

A `useChatPrewarm` hook owned by `App.tsx`:

- Armed when the person shows intent on the new-chat surface: New Chat
  (`openNewChat`, explicit) or the first keystroke in the Welcome composer
  (`onDraftChange`). The passive landing surface at app start does not arm it
  (decision 1).
- While armed and eligible (Claude, not Auto, no worktree, not an agent, no
  carry), it calls `prewarmChat` as soon as the draft's settings are resolved,
  and from then on 400 ms after the last change of
  `{workspaceId, overrides, settings.revision, toolSelection, draftSpeed}`.
  400 ms collapses a burst of picker changes (keyboard arrowing is 100 to
  200 ms apart). The first call has no burst to wait for, so it keeps the
  whole ~2.2 s head start.
- Touches at most once per 60 s while the composer is being typed in.
- Cancels at once on draft close (`App.tsx:1009-1011`), Auto mode on,
  ineligible settings, and unmount.
- On Send, `submitNewChatDraft` passes `reservedId` to
  `createConfiguredChatSession` and stops the debounce and touches. It never
  substitutes the warm process's settings for the draft's: the backend decides
  adoption from the created row.
- Errors and "method not found" are swallowed silently (a missed prewarm is a
  cold launch, not a failure); after "method not found" the hook stops calling
  for the life of the connection.

### Acceptance

- Send to `requesting` on an adopted launch (`latency.harness requestingMs`,
  first turn) is within 100 ms of a follow-up's in the same setup (p50, n ≥ 10,
  same machine and model).
- Zero `usage_ledger` rows from warm processes.
- The sidecar config of an adopted launch equals a cold one's, except
  `sessionId`.
- A settings change between warm-up and Send never sends with the old
  settings.
- No orphan after crash or quit.

## Must not change

| Behaviour | Pinned by |
| --- | --- |
| A Send with no warm process, or a mismatch, launches exactly as today: same `StartRequest`, tools, rows, forest entries, published events and ordering. | C1 (new, before the change), N7, `live_turn::tests::*` unchanged |
| The cold sidecar config bytes. | `claude_adapter::tests::a_chat_without_a_selection_writes_the_same_sidecar_config` (`claude_adapter.rs:2052`), `..::the_sidecar_config_carries_the_tool_selection_only_for_a_top_level_chat` (`:2063`), C2 |
| The chat row is created only on Send; a draft makes no row, event or state change (#350). | `chat_defaults::tests::creation_is_exact_atomic_and_snapshots_do_not_follow_later_defaults`, `src/App.deferNewChat.test.tsx` (all cases), N1 |
| An empty submit creates nothing. | `App.deferNewChat.test.tsx` "an empty submit creates nothing and keeps the draft open" |
| Policy: the warm process has no authority beyond the chat's: same write mode, tools, servers, account; no turn and no answered permission before adoption. | E1, P1, X1 |
| Usage: no model call is recorded for a warm process. | P1, the e2e usage check (U1) |
| Forest append-only, persist-then-publish ordering. | `session_forest::tests::*`, `live_turn::tests::*` unchanged; P1 asserts nothing is persisted before adoption |
| A second send on a live chat takes the hot return and starts nothing. | `live_turn::tests::hot_prompt_reuse_rejects_a_changed_effective_prefix` (`live_turn.rs:776`) and the hot-path tests unchanged; N8 |
| Workers, briefings, connector runs, workflows and the suggestion engine launch exactly as today. | W1, W2, `suggestion_engine::tests::an_engine_starts_its_warm_session_with_its_own_profile` unchanged |
| Codex and OpenCode cold launches unchanged. | Existing adapter tests unchanged; U1 |
| An older client against the new daemon works; result shapes unchanged. | PR1 to PR3 |
| Process ledger recovery semantics. | `process_ledger::tests::recover_kills_only_dead_supervisor_identity_matches`, `..::recover_skips_live_supervisor`, `..::record_launch_writes_and_guard_removes` unchanged |
| Every launch still writes one `latency.launch` row (one new optional field). | C1 asserts the row and its existing keys |
| A chat that is only opened keeps its place in the lists, its history, its notices and its model's thread, its model is sent nothing, and it counts nowhere as used. | V1 to V4, V7 to V13, F13 |
| Send latency benchmark. | `live_turn::tests::send_latency::measure` (release, ignored): the new-chat p95 must not regress (no warm process in that workload, so no fingerprint is computed) |

## Characterization tests (land first, green before and after)

- **C1** `live_turn::tests::prewarm_characterization::a_cold_claude_chat_launch`:
  through `create_configured_chat_session` then `start_chat_session` on a
  recording Claude adapter, pin the `StartRequest` (every field), the
  `ToolLaunch`, the registry plan kind (`Chat`), the row after start
  (`status`, `provider_session_id`, `cwd`, `model`, `adapter_pid` claim),
  `prompt_compilations`, the head state (`Fresh`), fidelity (`Native`), the
  forest entries in order (`session.started` from `session_ready`), the
  `chat.created` and `session.started` events, the published `CoreEvent`
  sequence, the `SessionStartup` phases (`spawning`, `handshake`), and the
  `latency.launch` row's keys. Variants: direct, workspace orchestrator, with
  account, with tool selection, with speed.
- **C2** `claude_adapter::tests::top_level_chat_config_golden`: the exact
  config JSON of a top-level direct chat with the `bridge` server and notes env,
  with and without an account; extended in step 2 to the full prepared command
  (argv, cwd, env delta).
- **C3** `live_turn::tests::prewarm_characterization::frames_with_no_turn_today`:
  feed a fresh reader (no turn) `hook_started`, `hook_response`,
  `status: idle`, `status: requesting`, a result with usage; pin what is
  persisted and published today. This names exactly what "leak" means for P1.
- **C4** `chat_defaults::tests::create_mints_a_fresh_v4_id_and_scratch_cwd`:
  the id is a fresh v4 UUID, a direct chat's cwd is `chat_scratch_dir(id)`, a
  workspace chat's is the workspace path, a worktree chat's is the worktree
  named by the id.
- **C5** `src/App.prewarm.test.tsx` "submits a draft exactly as today": the
  `createConfiguredChatSession` params of a direct and a workspace draft carry
  no `reservedId` and match today's keys; `updateChatModel` speed call
  unchanged.
- **C6** `bridge-protocol` `create_configured_chat_params_serialize_as_today`:
  serialized bytes of both create params without the new field; an unknown
  field is still refused.

What the characterization found, where today differs from the text above:

- C1: the `session.started` forest entry from `session_ready` is persisted
  but not published as an agent event; the start publishes
  `SessionStartup(spawning)`, `SessionStartup(handshake)`, then one
  `StateChanged`. An orchestrator's forest also gets a hidden
  `session.context` entry before `session.started`. `latency.launch` carries
  `totalMs`, `steps` (`resolve`, `prompt`, `context`, `spawn`, `persist`) and
  `harness`.
- C2: an account is not an input of the sidecar config; it changes only the
  environment. "With and without an account" is pinned on the prepared
  command (`top_level_chat_command_golden`): the account adds exactly its own
  set and removed variables to the delta.
- C3: with no turn, the hook frames normalize to nothing; both status frames
  become `session.status` entries, `requesting` also becomes `turn.started`,
  and the result becomes `turn.completed` and `usage.updated`, with one
  `usage_ledger` row billed to the chat. Every one is published as a durable
  agent event. That is the leak P1 must rule out for a warm process.
- C5: the mock catalog has no speed tiers, so the frontend test pins only that
  a draft with no speed makes no `updateChatModel` call; the speed launch is
  pinned on the backend by C1's speed variant.
- Step 3: `derive_chat_launch` takes the derivation up to the hot check (plus
  the effort, which is pure). The account preparation (links folders, reads
  the Keychain), the launch context packet and its audit, the speed read and
  the tool launch stay after the hot return, so a hot send never pays for
  them. Several derivation steps read session-keyed rows
  (`is_top_level_chat`, `root_write_mode`, `validate_launch`, `plan_launch`,
  `launch_account`, `tool_selection::launch_for`, `LaunchRecord::read`, the
  speed column), so feeding a `LaunchRow` from a draft at warm-up needs those
  values carried on the row instead of read by session id.

## New tests

### Adoption match and mismatch per key (`live_turn::tests::prewarm`)

Recording Claude adapter that implements prepare/spawn, fake spawner with
pids, fixed clock.

- **A1** `a_warm_launch_is_adopted_when_every_key_matches`: prewarm, create
  with the reserved id, start: the adapter spawned once (at warm-up), the
  runtime in `core.adapters` is the warm one, its pid is the row's
  `adapter_pid`, the slot is empty, `latency.launch.prewarm.outcome` is
  `adopted`, and rows and forest entries equal C1's modulo ids and times.
- **A2** `a_mismatch_on_any_key_launches_cold` (table): for each of model,
  effort, speed, access/write mode, account, workspace/cwd, target kind,
  compiled prompt (prompt section edited between warm-up and Send), configured
  session prompt, tool selection, plugin set (discovery cache changed),
  `bridge` server binary, notes env (another reserved id), dispatch backend,
  credential policy, SDK module, account secret rotated, chat-tools listing
  (an app turned off), settings stamp, prior history (a carry
  landed): the warm process is stopped exactly once, a cold spawn follows,
  the cold `StartRequest` equals the no-prewarm C1 request for the same row,
  and `prewarm.mismatch` names exactly that component.
- **A3** `fingerprint_diff_is_exact` (unit, `claude_adapter`): changing one
  input changes exactly one component; `sessionId` changes none.
- **A4** `a_draft_and_its_created_chat_agree` (proptest over model, effort,
  speed, access, account, target, tool selection, workspace): the warm
  fingerprint from the draft equals the fingerprint computed on Send from the
  row the create wrote. Default suite: a few dozen cases.
- **A5** `adoption_waits_for_an_in_flight_spawn_of_its_own_id`: Send during
  the warm spawn waits for it and adopts; a spawn of another id is not waited
  for.
- **A6** `reserved_ids_are_honoured_only_when_issued`: unknown, consumed,
  expired, malformed and `../escape` ids give a fresh v4 id and never fail the
  create; two concurrent creates with one reserved id both succeed and exactly
  one gets it; a failed create returns the reservation.

### Config equality

- **E1** `claude_adapter::tests::warm_and_cold_commands_are_equal`: for the
  C1 variants, `prepare_command` from the draft path and from the row path are
  equal except `sessionId`.
- **E2** e2e (`bridged/tests/chat_prewarm.rs`): the fake sidecar wrapper
  (`testing/fixtures/prewarm-e2e/sidecar.mjs`) writes argv 2, cwd and a hashed
  env listing per pid. One adopted launch and one cold launch (no prewarm) of
  the same settings give equal records except `sessionId`.

### TTL, close and sign-out cleanup (`chat_prewarm::tests`, fake clock)

- **T1** expires after 3 minutes idle: process stopped, ledger file gone,
  reserved scratch folder removed, reservation released.
- **T2** a touch with the same params moves the deadline and spawns nothing;
  different params stop the old process and spawn a new one.
- **T3** `cancel_chat_prewarm` with the reserved id stops it; with another id
  is a no-op; on a consumed reservation is a no-op.
- **T4** Claude harness config save, harness disable, `set_account_api_key`
  for Claude, and Bridge sign-out each stop it; a Codex config save does not
  (U4 is the same for the other harnesses).
- **T5** the owning connection closing stops it; another connection closing
  does not (bridged test).
- **T6** daemon shutdown and `BridgeCore::retire` stop it; the embedded exit
  path calls the same shutdown.
- **T7** a consumed, unadopted warm process is pinned: another draft's prewarm
  answers `skipped: pinned`; after 30 s with no start it is stopped.
- **T8** a warm process that exits before Send clears the slot; Send launches
  cold.
- **T9** the next process is up while the replaced one is still ending; a
  third waits until that one is gone; the draft's scratch folder passes to the
  next process; the shutdown waits for one that is still ending.

### Kill switch

- **K1** `chat_prewarm::tests::the_kill_switch_reads_off_and_only_off`: `off`,
  `0`, `false`, `disabled` in any case turn it off; unset, empty and anything
  else leave it on.
- **K2** off: `prewarm_chat` answers `skipped: disabled`, no spawn, no
  reservation; a `reservedId` on create is ignored; start computes no
  fingerprint (counter is zero).
- **K3** e2e with `BRIDGE_PREWARM=off`: no extra sidecar process after
  prewarm calls; first send is a cold launch.

### Pre-turn frames do not leak

- **P1** `live_turn::tests::prewarm::pre_turn_frames_are_dropped_whole`: the
  warm process emits `hook_started`, `hook_response`, `status: idle`,
  `status: requesting`, an assistant message, a result with usage and a
  `control_request` permission before adoption. After adoption and one turn:
  no forest entry, agent event, `usage_ledger` row, approval row,
  `latency.harness` row or context-window reading comes from them; nothing was
  written to the warm process's stdin; frames after adoption are handled
  normally; `droppedFrames` counts them.
- **P2** `the_pump_never_splits_a_line_at_adoption`: a line delivered in two
  reads around the switch is either dropped whole or forwarded whole.
- **P3** `the_pump_drains_a_noisy_boot`: 1 MB of pre-turn output does not
  block the child; a sentinel after it is seen.
- **P4** e2e: the fake SDK emits SessionStart hook frames at `query()`
  creation; the agent-event stream of the chat has nothing before the user
  message, and its forest kinds in order equal a cold run's.
- **X1** `a_warm_process_receives_no_user_frame`: the fake child records stdin;
  zero bytes before adoption.

### A settings change between warm-up and Send never sends with the old settings

- **S1** `live_turn::tests::prewarm::a_changed_setting_launches_with_the_new_one`
  (table over model, effort, speed, access, account, tool selection): warm with
  value A, create with value B using the same reserved id, start and submit:
  the turn frame went to a process launched with B, and the A process is
  stopped before the turn.
- **S2** the change arrives as a new prewarm that is still spawning at Send:
  adoption waits and the turn runs on B; the change is still in the app's
  debounce at Send: the warm process is A, the create carries B, the launch is
  cold on B.
- **S3** e2e: the fake SDK logs `<pid>\t<model>\t<prompt>` per turn and E2's
  wrapper logs each pid's config; the first turn's pid has model B.

### Orphan recovery

- **O1** `chat_prewarm::tests::a_warm_spawn_is_ledgered_and_unledgered`: kind
  `claude.prewarm`, label the reserved id; the file is gone after stop.
- **O2** `adoption_claims_the_row_before_dropping_the_ledger_file`: injected
  failure points before the claim, between the claim and the file removal, and
  after: in each, boot recovery (`recover_tracked_adapter_processes`, then
  `recover_in_dir`) kills the process exactly once and leaves no error.
- **O3** e2e (`bridged/tests/chat_prewarm.rs`, real `bridged` binary like
  `sigkill_of_a_live_daemon_frees_the_directory_and_preserves_state`,
  `bridged/tests/daemon.rs:1067`): prewarm through the fake sidecar, read the
  warm pid from the wrapper's log, SIGKILL the daemon, check the pid is alive,
  start a daemon on the same directory: the pid is gone and one
  `process.orphan_killed` event names `claude.prewarm`.

### Protocol pairing

- **PR1** `handshake::tests::chat_prewarm_is_additive`: `PROTOCOL_VERSION`
  equals `PREWARM_CHAT_MINOR`; it accepts 1.94 and earlier; 1.94 does not
  accept it; both methods parse.
- **PR2** params round-trip with and without `reservedId`; without it the
  bytes equal C6's.
- **PR3** bridged: a 1.94 client creates and starts a chat with no prewarm;
  the new methods validate their params
  (as `dispatch_validates_params_against_the_contract`).
- **PR4** `cargo test -p bridge-protocol` artifact drift test green after
  regeneration.
- **PR5** `src/api.test.ts`: `prewarmChat` against a daemon that answers
  "method not found" resolves `skipped` and does not throw.
- **R3** `prewarm_chat` refuses a harness with no warm verb, an agent target, a worktree
  draft and a disabled harness with the named reason and spawns nothing.

### Codex and OpenCode (`live_turn::tests::prewarm_unopened`, adapter tests)

Codex marks the folder trusted in the person's `config.toml` when a thread
starts there, and OpenCode writes a session to its history as it is created.
So a draft warms only the process, past its handshake, and the start that
adopts it opens the thread or session.

- **U1** nothing is opened or recorded before Send; the start opens the
  conversation in the warm process with the request a cold start makes, for
  each access, an account and a project.
- **U2** a cancelled draft and a changed setting stop the process with nothing
  opened in it.
- **U3** a process that cannot open the conversation is stopped and the chat
  launches cold (`dead`).
- **U4** the kill switch covers them, and a settings save of the harness stops
  its own warm process only.
- **U5** a process that exited before Send costs the start nothing.
- **U6** `codex_adapter::tests::a_warm_process_opens_its_thread_when_the_chat_starts`:
  the process hears `initialize` and `initialized` only, until the chat starts.
- **U7** each adapter's fingerprint names what differs: model, access,
  instructions, account, tools, config files and login; not OpenCode's port and
  password.
- **U8** a draft gets the team rules file its chat gets
  (`taste::commit_hook::tests`).
- **U9** saving or removing a provider key of OpenCode stops its warm process,
  even when the save reports an error: 2.x keeps keys in its database, which no
  fingerprint reads.

### An agent started before its message (`live_turn::tests`, `provider_threads::launch_tests`)

Opening a chat that was used in the last day and has not ended, and typing in any
chat, start its stopped agent (`sessions/warm_chat`). The message may never come, so such a start must
leave the chat as it found it.

- **V1** `a_thread_that_does_not_load_waits_for_the_send`: a failed resume
  writes no history, starts no other thread and changes no status. The send
  tries the thread again and does the recorded fallback.
- **V2** `a_chat_keeps_its_place_until_its_first_message`: the time the lists
  show and sort by does not move at such a start, however often it happens. The
  first message moves it, the next does not, and a start by a send moves it as
  before. The process itself is still matched by its own start time.
- **V3** other readers of that time use the same place: the chat a review goes to
  (`a_chat_that_was_only_opened_does_not_get_the_review`), the trail candidates
  (`chats_are_the_persons_own_newest_first_and_skip_this_trail`) and a chat
  search with a time window (`a_chat_only_opened_today_is_found_in_the_day_it_ran`).
  A start writes entries of its own (`session.started`, a status, the commands
  the agent offers). They do not move the time a search says the chat was last
  active.
- **V4** `a_returned_thread_is_owed_until_a_message_carries_what_it_missed`: a
  chat switched back to an earlier model, warmed and released, still hands that
  model what was said in between with the next message, once.
- **V5** `typing_starts_nothing_that_a_send_must_decide` covers an Auto chat
  that works in a sandbox: its messages never go to an agent on this computer.
- **V6** `the_first_message_by_any_path_ends_the_short_life`: a queued message
  counts as use, and an agent started by a send never inherits the mark of one
  that died unused.
- **V7** `a_start_ahead_leaves_the_notice_of_a_stale_base_to_the_message`: an
  orchestrator far behind its base is told so in a turn of its own. A start
  ahead of a message sends the model nothing; the first message brings the
  notice.
- **V8** `a_failure_before_any_message_waits_for_the_send`: Claude says that a
  conversation does not load only after its start returned. With no message sent
  yet, that writes no history, does not mark the chat failed and stops the agent.
  The send starts it again and records what comes of it. A failure of what the
  agent was asked for without a message, `/compact` in a chat just opened, is
  reported as in any chat.
- **V9** `session_supervisor::tests::restart_leaves_a_chat_whose_agent_had_no_message`:
  Bridge was killed while such an agent ran. The next start of Bridge stops the
  agent and leaves the chat as it was, not failed.
- **V10** `team_telemetry::tests::a_chat_that_was_only_opened_starts_no_session`:
  an organization that records usage is told of a session when a message starts
  its agent. A chat last used before the recording began and only opened since is
  not a session; its first message makes it one, on the day of that message.
- **V11** `transcript_export::tests::an_export_keeps_the_start_of_a_chat_that_was_only_opened`:
  the start in an exported transcript is the one the lists show.
- **V12** `screen_time::tests::an_agent_that_waits_for_its_first_message_is_no_agent_time`:
  what such an agent writes when it starts and stops adds no minute to Screen
  Time. Work it does without a message (`/compact`) counts, and so does all of it
  from the first message on. A store from before gets the rule when it is opened.
- **V13** `bench::mining::tests::a_chat_that_was_only_opened_keeps_its_age`: of
  two chats that hold one change, the older one keeps it in Bench, also after it
  was opened to read.

### Workers and other launchers

- **W1** a workflow session, a worker and a briefing whose ids are not
  reservations never consult the slot (slot call counter is zero); a
  top-level chat created with a reserved id but started with a non-`Fresh`
  plan launches cold and stops the warm process.
- **W2** the warm `StartRequest` always has `interactive: true`,
  `briefing: None`, `read_only_sandbox: None`.

### The `bridge` server

- **B1** `notes::tool::tests::a_reservation_lists_the_tools_its_chat_will_have`:
  `serve_for(reservedId, "tools")` before the row equals the answer for the
  created chat; a `POST` for the reservation answers 404; an unknown id still
  answers 404.
- **B2** an app turned off between warm-up and Send changes `chatTools`, and
  the launch is cold.

### Frontend draft lifecycle (`src/App.prewarm.test.tsx`, jsdom, fake timers, spies on `bridgeApi`)

- **F1** passive landing: no `prewarmChat` call.
- **F2** New Chat: one call at once with `{workspaceId, overrides,
  expectedRevision, toolSelection?, speed?}`.
- **F3** first keystroke on the landing surface arms it.
- **F4** after the first call, three model changes within 400 ms give one call, with the same
  `reservedId` and the last overrides.
- **F5** Send passes the last `reservedId` to `createConfiguredChatSession`,
  then no more prewarm or touch calls.
- **F6** Send inside the debounce window after a change: the create carries
  the new overrides (never the warm one's) and the same `reservedId`.
- **F7** selecting another chat, leaving the workspace view, and unmount each
  cancel once with the `reservedId`.
- **F8** Auto mode on cancels and stops calls; off resumes them.
- **F9** a Codex draft calls, and switching it to Claude calls again; a harness
  with no warm verb, an agent target, worktree on, carry or trail drafts: no call.
  A draft that turns to a worktree or an agent after its first call cancels it.
- **F10** touches: typing for 2.5 minutes touches twice; no typing, no touch.
- **F11** mock mode: no `reservedId` reaches the create.
- **F12** a rejected prewarm shows no error and the Send still works; after
  "method not found" no further calls.
- **F13** opening a chat that has ended (stopped, cut off, or running when Bridge
  quit) starts nothing, since a start reopens it: that clears the notice of a
  cut-off turn, and an open chat keeps its project from switching branches.
  Typing in it starts the agent.
- **F14** the entries of a start do not make a chat recent (`chatWarmup.test.ts`):
  one that is opened every day only to read stops starting its agent a day
  after its last use.

## Mutation-test scope

`cargo mutants` scoped to:

- `bridge-core/src/chat_prewarm.rs` and `chat_prewarm/machine.rs` (slot
  reducer, reservation issue and consume, pin, TTL and touch decisions,
  kill-switch parse, cleanup triggers).
- `LaunchFingerprint` equality and diff in `claude_adapter.rs`.
- The adoption branch in `start_chat_claimed` (`adopt_or_launch`) and the
  reserved-id branch in `chat_defaults::create`.
- The reservation fallback in `notes::tool::session_access`.

Excluded: the pump thread's I/O loop, the TTL timer thread wiring, process
spawn and kill. Each non-equivalent survivor becomes a deterministic test.

## Fuzz target

`src-tauri/bridge-core/fuzz/fuzz_targets/chat_prewarm.rs` (cargo-fuzz, like
`factory_machine.rs`), plus a proptest twin in the default suite
(`chat_prewarm::machine::tests::random_draft_sessions`, a few dozen cases;
`BRIDGE_PREWARM_MODEL_SECS=900` runs it longer).

Bytes decode into a sequence over: draft open, settings change (a key from a
small alphabet per component), touch, close/cancel (own or another id), send
(create, then start, with the draft's current key or a different one),
create without start, spawn done, spawn failed, process died, TTL tick
(0 to 300 s), harness disable, sign-out, owner connection closed, a second
owner's prewarm, kill switch at boot.

The real slot reducer runs with a fake spawner (pids, a process table) and a
fake clock; a reference model (a few lines: one optional warm `(id, key,
deadline, pinned)`) runs beside it. After every step:

- live warm processes plus in-flight spawns ≤ 1;
- a start adopts if and only if the model says the warm process has the
  chat's id, an equal key, is alive, spawned, and not expired; an adopted
  process's key always equals the start's key (no stale adoption);
- after close, expiry, disable, sign-out, owner close or shutdown, no warm
  process is live except a pinned one inside its 30 s;
- every spawned process ends exactly once, stopped or adopted, never both;
- ledger files equal live warm processes;
- with the kill switch off, zero spawns;
- a reserved id is used as a chat id at most once, and only when issued.

## How to measure the acceptance criterion

1. A scratch data directory and a clean daemon on the branch (release
   build), signed in to Claude, one model and effort throughout.
2. `scripts/latency-experiment.mjs` gains `--prewarm <ms>` (call
   `sessions/prewarm_chat` with the run's overrides, wait, then create with the
   returned `reservedId`) and `--arms cold,prewarm` to interleave arms per run:

   ```bash
   node scripts/latency-experiment.mjs chat --data-dir "$D" --harness claude \
     --model <m> --effort <e> --n 10 --minor 95 --arms cold,prewarm --prewarm 5000
   ```

   Each run's first send is cold or adopted and its second send is a follow-up.
3. `scripts/latency-report.mjs` splits `ledger.harness.<mark>` into
   `first_adopted`, `first_cold` and `followup` (first turn = the
   `latency.harness` row with `boot`, joined to the run's `latency.launch`
   `prewarm.outcome`):

   ```bash
   node scripts/latency-report.mjs --data-dir "$D" --since <start of run>
   ```

   Pass: p50 `ledger.harness.requestingMs.first_adopted` minus p50
   `..followup` ≤ 100 ms; every prewarm arm shows `prewarm.outcome=adopted`.
4. Usage: `SELECT COUNT(*) FROM usage_ledger WHERE session_id NOT IN (SELECT id
   FROM sessions)` is 0, and each adopted chat's first usage row is after its
   first user message entry.
5. Paste both outputs, before (main) and after, from the same machine, plus
   `node scripts/latency-report.mjs` on the daily install, as the epic
   requires.

## Implementation order (small commits)

1. `test:` characterization C1 to C6. No product change.
2. `refactor(claude):` split `launch` into `prepare_command` and
   `spawn_prepared`; golden command test; C2 green.
3. `refactor(live_turn):` extract the launch derivation into a `LaunchRow`
   function; C1 green.
4. `feat(claude):` `LaunchFingerprint` with diff and the registry's
   no-spawn fingerprint; A3, E1.
5. `feat(core):` the pure `chat_prewarm::machine`, its proptest twin and the
   fuzz target.
6. `feat(core):` the slot driver: prewarm worker, pump, ledger, TTL, pin,
   kill switch, reservations; T1 to T3, T7, T8, K1, K2, P2, P3, O1, X1.
7. `feat(chat_defaults):` optional reserved id on create; A6.
8. `feat(live_turn):` adoption in `start_chat_claimed` and the
   `latency.launch` field; A1, A2, A4, A5, P1, S1, S2, W1, W2, O2.
9. `feat(notes):` chat-tools listing for reservations and the `chatTools`
   key; B1, B2.
10. `feat(core):` cleanup hooks (config saves, account key, sign-out,
    shutdown, retire, connection close, embedded exit); T4 to T6.
11. `feat(protocol):` methods, params, minor bump, pairing test, regenerated
    artifacts, dispatch, Tauri commands, `api.ts`; PR1 to PR5, R3.
12. `feat(app):` `useChatPrewarm` and its wiring; F1 to F12, C5 green.
13. `test(e2e):` fake-SDK fixture and `bridged/tests/chat_prewarm.rs`; E2,
    P4, S3, K3, O3, U1.
14. `chore(scripts):` experiment and report flags; `docs/latency.md` kill
    switch section.
15. Mutation run, fuzz run, measurement; PR.

## Decisions

Each design question raised while mapping the path is decided with the
answer it recommended. The sections above already assume these answers.

1. **What counts as "the draft opens".** Arm on New Chat or the first
   keystroke in the Welcome composer, never on the passive landing surface
   at app start, which would boot a ~600 MB tree and run SessionStart hooks
   on every launch of the app.
2. **SessionStart hooks run for drafts never sent.** Accepted. Intent
   arming, the 400 ms debounce and one warm process at a time bound it; the
   PR and release notes say so, and the kill switch covers anyone affected.
3. **Claude settings edited between warm-up and Send.** Add the
   `settingsStamp` fingerprint component: size and mtime of `settings.json`
   and `settings.local.json` in the account's config folder and in the
   project's `.claude/`, and the project's `.mcp.json`. `~/.claude.json` is
   left out because the CLI rewrites it constantly.
4. **The `bridge` server for a reservation.** `GET <id>/tools` for an
   outstanding reservation lists the tools the created chat will have; every
   call (`POST`) is refused until the row exists. Without this an adopted chat
   silently loses its Bridge tools.
5. **Workspace orchestrator chats without a worktree.** Included: the cwd is
   the workspace path, the common case. Worktree drafts and agent targets stay
   out.
6. **Who owns a warm process in daemon mode.** The connection that asked; its
   close stops the process. The TTL is the backstop.
7. **A consumed but unadopted warm process.** Pinned for 30 s; other drafts'
   prewarms answer `skipped: pinned` rather than replace it and make the chat
   already sent launch cold.
8. **TTL.** 3 minutes idle, touched at most once a minute while typing, no
   absolute cap (touches stop when typing stops).
9. **Speed.** The app keeps applying the draft speed after create through
   `updateChatModel` (`App.tsx:2594-2596`) and passes the speed to
   `prewarm_chat`. Moving speed into create is a separate change.
10. **Other new-chat entry points** (`$claude` shortcut, start in current
    repo, notes and storage chats) create and send at once, with no typing
    time to overlap: no prewarm for them.
11. **Leftover empty scratch folders** after a crash with a warm process
    (`chats/<reservedId>`, no row) are left alone. They are empty, and a boot
    sweep of `chats/` would risk folders other paths use
    (`suggestion_engine.rs:527-533`, `connector_runs_live.rs:63`).
12. **The suggestion engine's warm Claude sessions are not in the process
    ledger** (`suggestion_engine.rs:519`), so a crash can orphan them. Out of
    scope for this branch; filed as a follow-up.
