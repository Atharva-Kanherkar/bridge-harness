# feat/product-story-and-start-worker: Test Contract

Locked before implementation. Frontend only: no backend method, no wire change,
no change to what `sessions/dispatch_agent_shortcut` does.

## Functional Behavior

### The story line
- The new-chat screen shows one muted line directly under its greeting:
  "Your rules gate every write, every worker returns a structured result, and
  every result is checked before it ships."
- The sentence lives in one module (`src/productStory.ts`) so a test holds it.
- An open chat's empty state does not carry it.

### Start a worker, in an open chat
- The docked composer's context strip gets a control labelled "Start a worker".
- It opens a menu of the configured agents that are enabled and are not
  orchestrators. Each row shows the agent's name, its role, its model (or
  "automatic model" / "default model", as the `#` popover reads), and a scope line.
- Scope line, static and true in every chat:
  - implementation: "Writes across the whole project, in its own worktree. Asks
    you first unless this chat has full access."
  - every other role: "Read only".
  The "unless this chat has full access" clause comes from the policy engine
  (`policy.rs`, `policy_coordinator.rs`): a full-access chat skips the write-scope
  card. The line wraps; it is never truncated.
- Picking a row puts that agent's `#` tag in the composer (the token
  `agentShortcutCandidates` yields, the format `parseAgentMention` reads) and
  focuses the composer. It never sends and never dispatches. Existing draft text
  is kept after the tag; an existing leading agent tag is replaced.
- Sending stays the person's own step, through the existing `#agent` path.
- The control shows only where `#agent` already works: a chat with a project that
  is not itself a worker. With no eligible agent configured there is no control
  and no empty menu (the `#` popover also stays closed then).

### Agents pane empty state
- Under "No agents running" the same control appears under the same conditions;
  with no eligible agent it does not.

## Tests
- `src/productStory.test.ts`-style check inside `src/App.startWorker.test.tsx`:
  the new-chat screen renders the line and it equals the exported constant; an
  open chat does not.
- `src/components/StartWorkerMenu.test.tsx`: lists only non-orchestrators with
  role, model, scope line; both scope sentences held verbatim; picking calls
  `onPick` with the candidate; renders nothing with no candidates.
- `src/App.startWorker.test.tsx`: picking inserts the tag, keeps a draft, and
  leaves `dispatchAgentShortcut`, `submitInput` and `startChat` uncalled; control
  absent in a worker chat and in a chat with no project.
- `src/components/TasksPane.test.tsx`: empty state shows the control; absent
  without candidates.
