# feat/typed-unavailable-kind: Test Contract

Locked before implementation.

## Why

The honest-availability work gave every unavailable Codex, Claude Code and OpenCode descriptor a sentence, but the screens still decide from that sentence's English whether signing in can help (`agentStartBlockerSentence` in `src/errors.ts`). That rule was already wrong once: a signed-out OpenCode with no models lost its Sign in button. Every new reason needs a new regular expression, and a reworded sentence silently changes which button shows. The backend knows which kind of problem it is when it writes the sentence, so it should say.

## Decisions

| # | Decision | Why |
| --- | --- | --- |
| D1 | `AdapterDescriptor` gains an optional `unavailableKind`: `"cannot_start"` or `"not_ready"`. It is set exactly when `unavailableReason` is set, for Codex, Claude Code and OpenCode. | The kind is what the screens need; the sentence is what people read. |
| D2 | `cannot_start`: no executable, a configured OpenCode path that is gone, a version that cannot be read or is too old, no or an old or unreadable Node.js, a missing sidecar. `not_ready`: OpenCode's "no connected provider models selected", "has not finished starting", and the catalog error OpenCode's discovery reports after its executable passed. | Signing in cannot fix the first group; it can fix the second. The catalog error keeps the behavior it had (it never matched a start-blocker pattern). |
| D3 | The kind is set where the sentence is built. `agent_availability::AgentAvailability` carries `unavailable_kind` beside `unavailable_reason`; `blocked` gives `cannot_start`, `not_ready` gives `not_ready`; `opencode_availability` returns an `AgentAvailability`. Each descriptor copies both from the one answer. | Two separate decisions could disagree; one cannot. |
| D4 | Wire: `#[serde(default, skip_serializing_if = "Option::is_none")]`, in `bridge-protocol` first, artifacts regenerated. No minor bump: the field is in a result, optional, and both sides read its absence; a bump would make a new client refuse a 1.69 daemon, which the fallback in D6 exists to serve. Protocol stays 1.69. | An older client ignores the field, a newer client copes without it. |
| D5 | Cursor, Grok, Pi and any descriptor built elsewhere (tests, disabled-in-Settings routing copies) send no kind. | Out of scope; they keep their current behavior. |
| D6 | Frontend: one helper, `agentUnavailableKind(adapter)` in `src/agentAvailability.ts`, returns the kind for an unavailable adapter. With no kind on the wire it falls back to `cannot_start` for Codex, Claude Code and OpenCode (an older daemon; the safer answer) and to `not_ready` for every other agent (their sign-in and availability arrive together, as before). | One place decides; no screen reads English for it. |
| D7 | Setup wizard: an installed, unavailable agent shows the "cannot start" block (reason, no Sign in, Check again, Update Codex for the Codex version sentence) when its kind is `cannot_start`, or when it is `not_ready` and already signed in. Otherwise it shows the sign-in block. | Same buttons as before in every state the old patterns covered. |
| D8 | Settings, Coding agents and the model picker keep what they show: they never read the sentence's English. The "Cannot start" pill and the reason line still appear for any unavailable reason. | No visual change is intended; reading the kind there would change the pill for OpenCode's readiness reasons. |
| D9 | `agentStartBlockerSentence` and the start-blocker/readiness split are removed from `src/errors.ts`. One list of the availability sentences stays, for `friendlyError` to show them whole. | The pattern list stops growing with each reason. |
| D10 | `testing/fixtures/agent-availability/reasons.json` gains a `kind` for each sentence; Rust and Vitest read it. | Both sides test the same truth. |
| D11 | Mock mode: each `MOCK_AGENT_STATES` entry carries its kind, and `applyMockAgents` copies it onto the adapter. | Mock mode exercises the same branch as a real daemon. |

## Known limits

- A client talking to a 1.69 daemon from before this change reads every unavailable Codex, Claude Code or OpenCode as `cannot_start`, so a signed-out OpenCode with no models there shows no Sign in until the daemon is updated.
- The disabled-in-Settings routing copy of a descriptor carries a reason and no kind. It is not shown on the screens this contract covers.
- Cursor and Grok still decide sign-in from `authState` alone.

## Tests

- Rust (`agent_availability::tests`), provider by state: every row asserts the kind (or its absence), and the invariant becomes "available exactly when there is no reason, and a kind exactly when there is a reason". Each row's kind equals the fixture's kind for its sentence where the row uses a fixture sentence.
- Rust: the fixture's kinds are exactly `cannot_start` for every sentence but `opencode_no_models` and `opencode_starting`, which are `not_ready`.
- Rust (`adapters::tests`): the OpenCode descriptor carries `not_ready` with the readiness reason and `cannot_start` with a runtime reason; a ready descriptor carries no kind.
- Rust (`protocol_mirror`): the core descriptor with a kind serializes to the wire shape, and one with no kind leaves the field out.
- Rust (`bridge-protocol`): the drift test passes on regenerated artifacts; a descriptor without `unavailableKind` still decodes.
- Vitest (`src/agentAvailability.test.ts`): every fixture sentence still comes back whole through `friendlyError`; `agentUnavailableKind` returns the wire kind, falls back to `cannot_start` for the three kind-reporting agents and `not_ready` for Cursor and Grok, and is undefined for an available adapter; each mock state carries the fixture's kind.
- Vitest (`src/components/ModelSetupWizard.test.tsx`): a signed-out OpenCode with each `not_ready` fixture sentence shows Sign in and no "cannot start" line; a signed-in one shows the cannot-start block; a `cannot_start` agent never shows Sign in; with no kind, an installed unavailable Codex, Claude Code or OpenCode shows the cannot-start block and a signed-out Cursor still shows Sign in.
- Vitest: Settings, Coding agents and the model picker tests pass unchanged.

## Tests of the tests

- Dropping the kind on one row of the Rust table fails that table.
- Giving OpenCode's readiness reason the `cannot_start` kind fails the wizard's signed-out OpenCode cases.

## Manual

`bun run dev`, open `http://127.0.0.1:1420/?mockAgents=codex-old,onboarding` in a fresh browser profile, choose Codex, Continue. The card says `Codex is installed but cannot start yet.`, the Codex version sentence, Update Codex and Check again, with no Sign in button, exactly as before this change.
