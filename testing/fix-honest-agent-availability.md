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
| D13 | A slash command resolves against the chat's own agent even when that agent cannot start. When the command it picks belongs to the chat's own agent and that agent is unavailable, the resolve fails with the agent's sentence: no switch, nothing saved. A command only another agent offers still switches the chat, as before. | Bridge moved a Codex chat to Claude Code without saying why when Codex was too old. |
| D14 | Wording: the usage card and the workflow editor say "unavailable" where they only know a boolean, and show the adapter's sentence where they have the descriptor. "Not installed" stays only where the code knows that. The model picker and Settings, Coding agents show the sentence under an agent that cannot start. | "Not installed" was wrong for an installed Codex that is too old. |

## Known limits

- `binary::version_at` has no timeout, so a Codex or OpenCode `--version` that hangs still holds the descriptor.
- A version probe that failed once is remembered until the file changes or Bridge restarts; "Check again" does not retry it.
- A disabled agent is left out of slash command resolution as before, so a command on a chat whose agent is disabled in Settings can still move the chat.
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
- Rust (`api::tests`): an old Codex chat and a command both agents offer fails with the version sentence and no switch; a command only Claude Code offers still switches; a healthy Codex keeps its own command.
- Vitest: Settings, Coding agents shows the sentence in the list and the detail page; the usage card says the sentence, or "unavailable", never "not installed"; the workflow editor says "unavailable".

## Manual

`bun run dev`, open `http://127.0.0.1:1420/?mockAgents=claude-no-node,onboarding` in a fresh browser profile (a finished onboarding is remembered in local storage), choose Claude Code, Continue. The card says `Claude Code needs Node.js 18 or newer. No node was found on PATH.` with no Sign in button.
