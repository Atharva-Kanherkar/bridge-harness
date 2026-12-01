# feat/product-story-and-start-worker: Test Contract

Locked before implementation. Frontend only: no backend method, no wire change,
no change to what `sessions/dispatch_agent_shortcut` does.

## Functional Behavior

### The story line
- The new-chat screen shows one muted line directly under its greeting:
  "Your rules gate every write, every worker returns a structured result, and
  the evidence behind each result is kept."
- The line balances its wrap (`text-balance`) so a narrow column does not leave
  one word on the last line.
- The sentence lives in one module (`src/productStory.ts`) so a test holds it.
- An open chat's empty state does not carry it.

### Start a worker, in an open chat
- The docked composer's context strip gets a control labelled "Start a worker".
  In a narrow column the control shrinks and its label truncates inside the
  strip, as the strip's other named chips do.
- It opens a menu of the configured agents that are enabled and are not
  orchestrators. Each row shows the agent's name, its role, its model (or
  "automatic model" / "default model", as the `#` popover reads), and a scope line.
- Scope line, static and true in every chat:
  - implementation: "Writes across the whole project, in its own worktree. Asks
    you first unless this chat has full access."
  - every other role: "Read only".
  The "unless this chat has full access" clause comes from the policy engine
  (`policy.rs`, `policy_coordinator.rs`): a full-access chat skips the write-scope
  card. The line wraps; it is never truncated. The agent's name wraps too.
- Each row is named by the agent's name (`aria-labelledby`) and described by its
  role, model and scope lines (`aria-describedby`), so a screen reader reads the
  name first. A menu row without secondary lines carries neither attribute.
- Picking a row puts that agent's `#` tag in the composer (the token
  `agentShortcutCandidates` yields, the format `parseAgentMention` reads) and
  focuses the composer. It never sends and never dispatches.
  - Existing draft text is kept after the tag; leading whitespace is ignored.
  - An existing leading agent tag is replaced. Whether a leading tag is an agent
    tag is decided with the same list sending uses (it includes agents on
    disabled harnesses).
  - A draft that is only a half-typed `#word` that is not an agent tag is
    finished by the pick: `#res`, then a pick, gives `#researcher `.
  - A leading `#` followed by digits only (`#389 fix the bug`) is an issue
    reference and is kept after the tag.
  - The composer is updated from its current value, not from the value when the
    menu opened.
- Keyboard: Enter on the trigger opens the menu with focus on the first row;
  ArrowDown and ArrowUp move; Enter picks and focus ends in the composer; Escape
  closes and focus returns to the trigger.
- Sending stays the person's own step, through the existing `#agent` path.
- The control shows only where the host accepts a direct dispatch: a top-level
  chat (depth 0) with a project that is not itself a worker. A nested chat,
  including an imported subagent chat (kind `imported`, a parent, depth 1), has
  no control. With no eligible agent configured there is no control and no empty
  menu (the `#` popover also stays closed then).

### Agents pane empty state
- Under "No agents running" the same control appears under the same conditions;
  with no eligible agent it does not.

## Known limits
- A verification agent started this way is refused by the host unless the chat
  has an open verification gate (its newest implementation attempt is still
  `verifying` or `changes_requested`) or its checkout has uncommitted changes on
  top of at least one commit. Work that was already committed with no open gate
  does not count. The host refuses the dispatch with its reason
  (`implementation_revision_unavailable`); the row still reads "Read only".
- Picking a row while an image or a browser selection is attached still fails on
  send with the host's message; the draft is kept.
- The menu opens up to 420px above a trigger at the bottom of the window, as the
  strip's existing agent menu does.

## Tests
- `src/App.startWorker.test.tsx`: the new-chat screen renders the line, which is
  the literal sentence above, with `text-balance`; an open chat does not.
- `src/components/StartWorkerMenu.test.tsx`: lists only non-orchestrators with
  role, model, scope line; both scope sentences asserted as literal text; picking
  calls `onPick` with the candidate; renders nothing with no candidates; a row's
  `aria-labelledby` points at the name and `aria-describedby` at the role, model
  and scope lines; a plain `MenuItem` has neither attribute.
- `src/agentMention.test.ts`: leading whitespace, a half-typed tag, an issue
  reference, an unknown hash with words, a tag known only to the sending list,
  and no candidates at depth 1 or 2.
- `src/App.startWorker.test.tsx`: picking inserts the tag and leaves
  `dispatchAgentShortcut`, `submitInput` and `startChat` uncalled; a draft is
  kept behind the tag; the keyboard path and Escape; control absent in a worker
  chat, in a chat with no project, and in a chat whose depth is 1. Waits are two
  animation frames, not a fixed timeout.
- `src/components/TasksPane.test.tsx`: empty state shows the control; absent
  without candidates.
