# fix/honest-agent-availability: Test Contract

Locked before implementation.

## Why

An agent's descriptor can say `available: true` while the agent cannot start. Claude's `available` comes from the Agent SDK package and ignores `node`, so Claude reads as available beside a reason saying Node is missing, and an old `node` is never noticed. A Codex older than Bridge supports reads as available and fails only when a chat starts. A Codex whose `--version` cannot be read is unavailable with no reason at all. OpenCode can read as available from its cached model list while the installed copy is too old to start. The setup wizard then tells the person to sign in, which is the wrong advice.

## Decisions

| # | Decision | Why |
| --- | --- | --- |
| D1 | Claude, Codex and OpenCode each decide "can it start, and if not why" in one function that returns the reason and the version together. The descriptor's `available` is "that function gave no reason", and its `unavailable_reason` is that reason. | Two sources can disagree; one cannot. |
| D2 | `available` means installed and able to start. Sign-in stays in `auth_state`: a signed-out agent is still available. | Sign-in has its own repair (the Sign in button), and folding it in would hide which problem the person has. |
| D3 | Claude checks, in order, stopping at the first failure: the sidecar entry (today's sentence); no `node` (`Claude Code needs Node.js 18 or newer. No node was found on PATH.`); a `node` whose version cannot be read (`Claude Code needs Node.js 18 or newer. Bridge could not read the version of the node at <path>.`); a `node` older than 18 (`Claude Code needs Node.js 18 or newer. The node at <path> is <version>.`). The major is parsed as a number; a `-pre` or nightly suffix on 18 or newer passes. Output that has no number is "could not read". | The person learns which `node` Bridge found and what is wrong with it. |
| D4 | The `node` the descriptor checks is the one every Claude spawn path runs: one resolver, `claude_adapter::node_executable`, used by the chat spawn, model discovery, native resume, the usage probe and the descriptor. | The check must describe the executable that will run. |
| D5 | Codex: no runtime keeps `Codex binary is not installed`; a runtime whose version cannot be read gives `Bridge found Codex at <path> but could not read its version.`; an unsupported version gives `Codex <version> is incompatible with Bridge. Upgrade to Codex <minimum> or newer.`, built from `MINIMUM_VERSION` by one function that the spawn path's version gate also uses. Runtime precedence is unchanged. | The frontend's Update Codex action keys off that sentence; one state has one wording. |
| D6 | OpenCode: before the model checks, the descriptor resolves the executable the way a start does (configured path, managed copy, bundled copy, `PATH`) and reads its version. A failure there makes it unavailable with the start path's own sentence (`OpenCode binary is not installed`, the configured-path sentence, `Bridge found OpenCode at <path> but could not read its version.`, or `OpenCode <version> is incompatible with Bridge. Upgrade to OpenCode <minimum> or newer.`). Its catalog reasons are unchanged. | A cached model list must not make an OpenCode that cannot start read as available. |
| D7 | No descriptor call starts a process each time. Codex and OpenCode versions come from `binary::version_at`, memoized per executable file (path, size and modification time). The `node` version is memoized the same way in the Claude adapter and that memo is dropped by Claude's `refresh_availability`, which "Check again" reaches through `refreshModelCatalogs`. The `node` probe is bounded at ten seconds. | Descriptors are built several times per new chat. A `node` behind a version-manager shim changes version without its file changing, so "Check again" must read it again. |
| D8 | No wire change. | `AdapterDescriptor` already carries `available`, `unavailableReason`, `authState` and `version`. |
| D9 | The registry's start refusal keeps returning the reason sentence, so a refused Codex start still offers Update Codex. | The Update action is found by matching that sentence. |
| D10 | Frontend: the setup wizard shows a new "cannot start" state before the sign-in state for an installed agent whose descriptor is unavailable with a reason: the reason as the warning line, no Sign in button, Check again kept, and an Update Codex button when the reason is the Codex version sentence. `friendlyError` shows the availability sentences as written, full path included. | The wizard told people to sign in when Node or Codex was the problem. A shortened path ("the node at node") names nothing. |
| D11 | Mock mode: `?mockAgents=<state>[,onboarding]` puts the mock health into `claude-no-node`, `claude-old-node`, `codex-old` or `codex-unreadable`; `onboarding` empties the demo projects so the setup wizard shows. The code is one block in `src/api.ts`. | Needed for the browser check and screenshots. |
| D12 | Saving a default or restarting a chat on an agent that cannot start fails with the adapter's sentence (`chat_defaults::validate_model`). A disabled agent still says `<label> is disabled`, which wins when both hold. | A restart said only "Codex is unavailable" and lost the Update Codex action. |
| D13 | A slash command resolves against the chat's own agent even when that agent cannot start, so a command it offers resolves to it with no switch. The resolver does not refuse: a live chat runs the command, and a chat that needs a start gets the agent's sentence from the start gate. A command only another agent offers still switches the chat, as before. | Bridge moved a Codex chat to Claude Code without saying why when Codex was too old. |
| D15 | Only a start blocker hides Sign in. OpenCode's "no connected provider models selected" and "has not finished starting" are readiness reasons: a signed-out OpenCode with one of them still offers Sign in. `agentStartBlockerSentence` in `src/errors.ts` is the one list of start blockers. | A signed-out OpenCode has no models yet, so signing in is the repair. |
| D16 | `binary::version_at` bounds `--version` at ten seconds through `git::command_output_deadline`; a probe that times out reads as "could not read its version". Codex's and OpenCode's `refresh_availability` invalidate the selected executable's probe, so "Check again" reads them again. The `node` probe runs outside the memo lock. | A hung binary must not hold the descriptor, and Check again must mean it. |
| D17 | Settings, Coding agents shows a "Cannot start" warning pill instead of "Working" for an installed agent whose adapter is unavailable with a reason. The sign-in pill is unchanged. | "Working" beside a reason saying it cannot start contradicts itself. |
| D14 | Wording: the usage card and the workflow editor say "unavailable" where they only know a boolean, and show the adapter's sentence where they have the descriptor. "Not installed" stays only where the code knows that. The model picker and Settings, Coding agents show the sentence under an agent that cannot start. | "Not installed" was wrong for an installed Codex that is too old. |

## Known limits

- A Bridge-managed agent whose `--version` cannot be read still shows its install receipt's version in Settings and the wizard subtitle, beside the "could not read its version" sentence.
- The Codex sentence quotes the version as the binary prints it, so it can read `Codex codex-cli 0.147.0 is incompatible`.
- Slash command resolution does not check whether an agent is turned on in Settings, as before. A disabled agent can be picked as the target; moving the chat there then fails with "<agent> is disabled", so the chat moves in neither direction.
- Telling a start blocker from a readiness reason still matches English sentences in `src/errors.ts`; a typed descriptor field replaces that in a follow-up.
- A supported or unsupported managed Codex always wins over a copy on `PATH`, as before; the descriptor reports the managed one.
- The SDK package version is still read from its manifest. An unreadable manifest does not make Claude unavailable; the version falls back to `Agent SDK (Node <version>)`, as before.

## Tests

- `testing/fixtures/agent-availability/reasons.json` holds every reason sentence with `{path}`, `{version}` placeholders.
- Rust, one table (`agent_availability::tests`), provider by state, with fake executables in a temporary directory and the environment passed in, never `set_var`:
  - Codex: not installed; version too old; version probe exits non-zero; version probe prints nothing; not signed in (available, `auth_state` signed out); healthy.
  - Claude: sidecar missing; `node` missing; `node` version unreadable (exits non-zero); `node` v16 too old; `node` v9 too old (`v9` below `v18`); `node` `v22.3.0` passes; `v18.0.0-pre` passes; not signed in; healthy.
  - OpenCode: not installed; configured path missing; version too old; version unreadable; no models selected; not finished starting; healthy.
  - Each row asserts `available`, `unavailable_reason` (exact sentence, temp path substituted, equal to the fixture's), `auth_state` and `version`, and the invariant: available exactly when the reason is `None`, and a reason is a non-empty sentence.
- Rust: the Codex spawn gate and the descriptor build the same incompatible sentence.
- Rust: the registry's start refusal for an unavailable adapter returns the Codex version sentence unchanged.
- Rust: the `node` memo returns the cached version without running the probe again and runs it again after it is dropped.
- Vitest (`src/agentAvailability.test.ts`): every fixture sentence through `friendlyError` comes back as written; `isCodexVersionError` is true only for the Codex version sentence; `unavailableHarnessText` gives `<Label> isn't available: <sentence>` for each.
- Vitest (`src/components/ModelSetupWizard.test.tsx`): for each unavailable state the card shows the reason, no Sign in button, Check again; Update Codex appears only for the Codex version sentence and pressing it calls the handler; a signed-out available agent still shows Sign in.
- Vitest: `?mockAgents=` puts the mock health into each state, and `onboarding` empties the demo projects.
- Rust (`chat_defaults::tests`): a saved default and a restart on an unavailable Codex both fail with the Codex version sentence; a disabled agent says disabled.
- Rust (`api::tests`): an old Codex chat and a command both agents offer resolves to Codex with no switch and no error; a live chat whose Codex turned unavailable still resolves to Codex; a command only Claude Code offers still switches; a healthy Codex keeps its own command.
- Rust (`binary::tests`): explicit refresh rechecks both failed and successful versions behind an unchanged launcher; a probe that hangs is unreadable at its deadline.
- Rust (`adapters::tests`): "Check again" through `refresh_model_catalogs` reads a failed OpenCode version again.
- Vitest: `agentStartBlockerSentence` counts every fixture sentence but OpenCode's two readiness ones, and no Cursor or Grok sentence; the wizard offers Sign in to a signed-out OpenCode with a readiness reason and not with a start blocker.
- Vitest: Settings, Coding agents says "Cannot start", never "Working", for a ready or external install whose adapter cannot start, and keeps "Signed in".
- Vitest: the model picker renders an unavailable agent's group with its reason line, with and without models, and no `title` attribute.
- Vitest: a mock state whose version could not be read drops the installed version too.
- Vitest: Settings, Coding agents shows the sentence in the list and the detail page; the usage card says the sentence, or "unavailable", never "not installed"; the workflow editor says "unavailable".

## Manual

`bun run dev`, open `http://127.0.0.1:1420/?mockAgents=claude-no-node,onboarding` in a fresh browser profile (a finished onboarding is remembered in local storage), choose Claude Code, Continue. The card says `Claude Code needs Node.js 18 or newer. No node was found on PATH.` with no Sign in button.

## Review regressions

- Explicit Check again invalidates the selected Codex/OpenCode executable even if its previous version read succeeded. Shims and launchers can switch runtimes without changing their own file. Other executable caches stay warm.
- Node and agent probes share a generation-aware cache. A probe begun before invalidation cannot overwrite a newer cached result; the cache lock is never held while a child runs.
- OpenCode reports the current executable version, including no version when it disappears, instead of the last catalog's version.
- OpenCode Check again retries catalog discovery in the background, coalesces concurrent refreshes, and notifies the UI on every completion. Old start errors clear during retry; transient failures retain a usable catalog.
- Shell fixture tests are Unix-only; fixture sentence tests remain portable.
- Refreshing a different executable preserves both completed and in-flight observations. A replaced file gets a new probe generation so the previous payload cannot overwrite it.
- A late OpenCode discovery success or failure cannot overwrite a newer provider catalog.
- Onboarding updates a managed Codex through `installManagedAgent`, then refreshes readiness. External Codex keeps the existing installer dialog. `updates the managed Codex that Bridge will launch instead of an external copy` fails on the old handler and verifies the managed repair reaches ready.

Regression tests: `check_again_observes_upgrades_behind_an_unchanged_launcher`, `opencode_descriptor_reports_the_launching_runtime_not_the_cached_catalog`, `opencode_catalog_refresh_recovers_and_notifies_after_a_failed_start`, `late_opencode_discovery_cannot_overwrite_a_newer_provider_catalog`, `a_probe_started_before_refresh_cannot_repopulate_the_cache`, `refreshing_another_executable_keeps_an_inflight_probe_cached`, and `a_replaced_file_keeps_the_newer_probe_when_an_old_probe_finishes`.

Browser evidence in `testing/agent-availability-review/`: the managed Codex update and usage-card recovery advice before and after, in dark and light themes. Captures use a fresh Chromium context and mock installation responses. Before captures restore the original update callback in the served module; after captures exercise the managed install callback and readiness refresh. No installer runs on the host.

The usage card prioritizes a known runtime blocker over sign-in status or a usage reader's sign-in error. Signed-out agents with readiness reasons still offer Sign in. `shows %s's runtime repair before sign-in advice` covers Codex, Claude, and OpenCode with and without a conflicting usage error.
