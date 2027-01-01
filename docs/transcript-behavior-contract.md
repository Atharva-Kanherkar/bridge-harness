# Transcript behavior contract

What the conversation surface does, stated once, over the normalized item types
and nothing else.

Bridge draws one transcript for every agent it can drive. The reader is not
supposed to be able to tell, from how the transcript behaves, which agent
produced the turn. Everything below is therefore written in terms of
`ConversationItem` (`src/transcript/item.ts`) and its `type` and `status`.

**No harness name may appear as a condition anywhere in this contract, or in any
code that implements it.** A harness id is display, never behavior; see
[Identity](#identity) at the bottom. `src/transcript/harnessBranchGate.test.ts`
enforces that over every component, with a named allowlist.

Where a provider genuinely says less than another, the gap is closed at the
normalizer in `src-tauri/bridge-core/` (`agent.rs`, `acp_events.rs`) so that the
item the reducer sees is the same shape either way. It is never closed with a
branch in the UI. The four golden fixtures in `src/transcript/fixtures/` are the
proof: one logical turn per harness, reduced and rendered, asserted equal to
each other.

## Thinking

### One component, two states

Transcript-level thinking is drawn by exactly one component (`Reasoning` in
`src/components/AgentConversation.tsx`), and it reads exactly one input: the
item's `status`. It has two states, and no third.

**`streaming`.** The thought is still arriving. It draws the same borderless
collapsible `<details>` shell as a completed thought, collapsed by default to
one fixed-height summary row (`Brain` icon, `Thinking`, the thought's latest
non-empty line truncated to one line beside it, and a chevron once text has
arrived). Opening it keeps the title row fixed above a bounded scrollable body
(`max-h-48`) that follows the tail as new text arrives, stops auto-scrolling as
soon as the reader scrolls up, and resumes following when the reader scrolls
back to the bottom. The live harness mark and pulsing status word live on the
single persistent turn-status tail row (`TurnStatusRow` via `ThinkingRow`,
pulsing on the `thinking-word` keyframe from `src/index.css`) so the transcript
never draws two live harness marks at once or flashes across gaps between steps.
Under reduced motion the word is static.

**`completed`.** The thought is finished. The same `<details>` shell swaps its
summary label to `Thought for …` (plus the thought's last line as a preview
when collapsed) without jumping the layout. Collapsed is the default, always: a
thought is secondary evidence a reader can go and look at, not something the
transcript should keep spending vertical space on.

**Expanding is a user action.** Nothing expands a thought on the reader's
behalf, and nothing re-collapses one they opened — including when a live
thought settles from `streaming` to `completed`.

**Turning it off is a preference, not a third state.** `Appearance ›
Transcript › Show thinking` hides the reasoning rows: neither streaming nor
settled thoughts draw a row or gap, while the persistent tail row continues to
show `Thinking` for the active turn. The item, its status and its durability
are unchanged — the preference hides a transcript, it does not change what a
thought is — so turning it back on draws the thoughts already stored.

### What settles a thought

A thought leaves `streaming` when, and only when, one of these arrives:

- its own completion (`thinking.completed`, from a provider's terminal
  reasoning frame),
- the end of the turn (`turn.completed`, `turn.failed`),
- the session going idle (`session.idle`).

The last two exist because a provider can die mid-thought. They are a floor, not
the normal path: a thought that only ever settles at end of turn shimmers for
the length of the turn, which is the bug this contract was written after. Every
adapter Bridge ships emits a terminal reasoning frame for a thought that ended.
ACP has no such frame on the wire, so `acp_events.rs` assembles one
(`AcpThoughtRun`) at the first non-thought update after a run of thought chunks,
carrying the run's accumulated text under the same item id its deltas carried.

The consequence that matters to a reader: a thought is persisted. The session
forest refuses to store a `.delta`, so a thought that only ever existed as
deltas is a thought that disappears on reload. A thought that ends properly is
one card live and the same card after a reload.

### What is not the thinking presentation

Two other marks exist, they mean different things, and they are deliberately not
folded into the above:

- **`PulseDot`** means *this item is in progress*: a live run of tool work, a
  plan step being executed, a worker still going. It is a state of an item, not
  a statement about the model's attention.
- **The turn-status tail row** (`TurnStatusRow`, driven by
  `computeTurnLiveState` in `src/startupNarration.ts`) is turn-level and
  persistent. It mounts once when a turn, model switch, or compaction begins
  and stays mounted in the same DOM slot until the turn settles or waits on a
  user card, swapping its label in place (`Thinking`, `Working`, `Compacting
  context`, `Switching to …`, `Stopping…`, or quiet mark-only while visible
  prose is streaming). It draws `ThinkingRow` and is the sole owner of the live
  harness mark in the transcript. Its labels never name a model or harness for
  cold-start phases; the mark already says who.
  A surface outside the transcript (the composer, the sidebar, the worker
  roster) may have its own indicator for its own state; those are not the
  transcript's thinking presentation and are not governed by this section.

## Grouping and density

The grouping algorithm itself is not specified here, deliberately: it is one
implementation of these rules and free to change. What follows are the
invariants any grouping has to satisfy, so that a change can be checked against
something.

1. **Grouping is a function of the items alone.** Specifically: of an item's
   `type`, its position in the turn, and its `status`. Not of the harness, not
   of a wire kind, not of a provider payload field. Two harnesses whose turns
   reduce to the same items must group identically.
2. **A run of consecutive tool work is one group.** Reads, searches, commands
   and edits that follow each other with nothing else between them fold into
   one row, whatever mixture of verbs they are.
3. **A group states what happened, not how many frames arrived.** The summary
   counts work (files read, commands run), and the trailer reports a wall clock
   span, not a sum of overlapping call durations. A provider that emits ten
   progress frames per call must not read as ten times busier than one that
   emits one. Where a protocol reports no durations at all, the trailer is
   absent rather than zero, on the same rule as the exit code: a field the
   protocol does not have is not reported as a value.
4. **A completed group is collapsed by default**, and expansion is an explicit user action.
   A user's choice outranks liveness: a group the reader collapsed stays
   collapsed while it is still running, and one they opened stays open after it
   finishes. Appearance → Transcript offers an opt-in to open short groups
   holding a patch automatically; this is off by default. A
   settled group that failed opens on its failed rows, with the rest of the
   timeline one "Show all" click away: the reader clicking the failure marker
   wants the broken step, not the hundred that were fine.
5. **A live group is legible while it is live.** It says what is happening now,
   and it settles into its summary without the row changing identity or the
   scroll position jumping.
6. **A visual is something to read, not tool work.** A call to the `bridge`
   server's `html_render` tool closes the run it interrupts and stands on its
   own row, whether it is still being written, shown, or refused. Checking a
   page with `html_preview` is tool work and stays in the run. It is recognised
   by server and tool name, never by harness. A refused call is one quiet line
   that opens to the server's reasons; it never takes the alert tone, because
   the model is expected to fix it on its next call.
6. **An interleaved thought does not shatter a run.** A thought between two tool
   calls is a thought, not a boundary: the tool work either side of it belongs to
   one run of work.
7. **Nothing disappears into a group.** An approval, a question, an error, a
   plan, a delegation, a checkpoint and a diff each keep their own row. Only
   ordinary tool work folds. The one exception is the setup of a cloud project
   (`src/transcript/cloudSetup.ts`): its card stands for the whole setup, so the
   agent's plan, its thoughts and what it says on the way are behind the steps,
   and what it ran, changed and delegated is listed in them. Approvals,
   questions, errors, artifacts and the person's messages stay rows, and so do
   the agent's last words and those around a message of the person.
8. **A frame Bridge has no name for is visible.** It renders as a collapsed raw
   card, never as an anonymous tool row, and never as nothing.

A recognized tool lifecycle may begin before it names an action. Its empty
pending/running placeholder stays in the reduction without creating a visible
activity group; a tool name, recognized category, title, or output reveals the
same item. Completion and failure remain visible even if the call never gains a
name. This is a presentation delay for known tool events, not a reinterpretation
of startup intent or an instruction to discard unknown frames.

Invariant 6 holds. The rules live in `src/transcript/grouping.ts`, as pure data
with no React in them: a turn is the outer bound of a run, a thought or a plan
update that falls between two tool calls travels with the run rather than
closing it, and anything the reader has to read or answer ends the run and takes
its own row. An earlier implementation flushed the open group the moment a
thought arrived, so an agent that thinks between every pair of calls shattered a
long turn into one-call groups; that is the failure this invariant is written
down to prevent.

## Stream states

`ConversationItem.status` is a small open vocabulary. What each value means, and
what settles it, per item type:

| Item type | Values | Meaning | Settled by |
| --- | --- | --- | --- |
| `message` | `streaming`, then the provider's terminal status (normally `completed`) | text is still arriving / the message is final | the message's own completion frame |
| `reasoning` | `streaming`, `completed` | the thought is still arriving / it is final | its completion, the end of the turn, or the session going idle |
| `activity`, `diff` | `pending`, `inProgress`, `completed`, `failed` | the call is queued / running / finished / errored | the call's own completion frame, by item id |
| `approval`, `permission`, `question` | `pending`, then the decision | waiting on the reader / answered | the resolution frame naming the request's event id |
| `plan` | the provider's status | the newest plan is the plan | replaced wholesale by the next plan |
| `error` | `failed` | the turn hit something it could not continue past | nothing; an error is terminal |
| `delegation` | the worker's status | the worker's own lifecycle | the worker's result |
| `checkpoint`, `compaction`, `branch-summary` | the operation's status | durable history events | their own completion or failure |
| `context.compacting` (live only) | `inProgress` | the harness is compacting its context | the boundary, or the end of the turn; it draws no row of its own, only the status row's label |
| `model-change` | the switch's status (normally `ready`) | the model/harness switch milestone divider | nothing; a switch is terminal history |
| `raw` | none | a frame kept for inspection | nothing |

Three rules over that table:

- **Only thinking is settled by the turn.** `turn.*`, `session.idle` and
  `usage.updated` render nothing themselves, and the only state they change is
  a streaming thought's. A tool call left `inProgress` when a turn ends stays
  `inProgress`: that is a true statement about a call that never reported back,
  and overwriting it with `completed` would be a lie the reader cannot detect.
- **Ordinary tool liveness, unlike status, is scoped to its own turn.** The item keeps what the
  wire said; the row stops claiming live work once the turn is over. A call
  whose completion never arrived settles to the past tense with no spinner, and
  a check it never finished reads `pending` rather than `running` — the state
  that claims nothing. Without this a provider that drops one completion frame
  left "Working · editing files" pulsing under a reply that finished an hour
  ago. Starting another turn does not revive those abandoned calls. Explicitly
  tracked processes are the exception below.
- **`streaming` and `inProgress` are not synonyms.** `streaming` means text is
  accumulating into this item. `inProgress` means an operation is running.
  A reader sees the shimmer for the first and a pulse for the second.
- **A status is never inferred from text.** An item is `failed` because a frame
  said so, not because its body contains the word "error".

## Current activity and tracked processes

Background work gets a small island at the foot of the chat, sticky above the
composer, so it stays visible when the originating command is above the viewport.
It appears only while at least one background process (`data.background: true`)
runs. Collapsed, it reads `Working in background` (or `Watching in background`
when every task is a passive watcher) beside the live harness mark, one dot per
task (a breathing dot runs, a still ring watches) and the oldest task's elapsed
time. It opens into a list that names each task by its description, never by its
shell, with elapsed time and one line of news: reported progress, the newest
output line, or the log file the command redirects into. A row opens its last
lines of output. When a task leaves the list with a reported outcome (`Done`,
`Failed`, `Stopped`), the island names it for four seconds; an unknown outcome,
a launcher acknowledgement or a chat switch announces nothing. The session is
not `working` while only background work runs, so the composer stays ready. The
turn's own calls and the model's status (startup narration, `Thinking`,
`Stopping…`) stay transcript rows, so an ordinary turn draws no island. Read-only
history has none.

The forest snapshot carries a bounded `activeProcessEntries` projection separately
from its history window. Its latest process snapshots keep silent work visible
when the start is no longer in the loaded transcript. Output previews are capped
at 8 KiB per field; the complete record stays in history.

The adapter marks a tracked process with canonical `data.backgroundTask: true`.
`data.background: true` means its running status has an independent lifecycle,
so it stays visible after the assistant turn. `data.passive: true` identifies a
user-started watcher; `data.progress` is the latest reported update. These fields
are read into `ToolCallDisplay` once, without a harness branch in the renderer.
Claude task ids and Codex native execution process ids provide this evidence.
ACP runtimes continue to expose their reported tool lifecycles without inventing
process identities the protocol did not supply.

A launcher acknowledgement with status `backgrounded` reads `Started in background`,
never `Passed`. Only a real task completion or failure supplies its outcome.
A missing membership entry, stopped runtime, or app restart clears liveness with
an `unknown` outcome. An explicit task stop remains `stopped`. Neither is success.
The final snapshot is durable, so reloading does not restore an obsolete spinner.

A person can stop a tracked process from its row in the Work pane, or every
listed one with `Stop all` (one request per task, each refusal on its own row).
`sessions/stop_background_task` names the task's own item id and goes through
the provider's call (Claude's `stopTask`, Codex's
`thread/backgroundTerminals/terminate`), never a pid Bridge kills. It starts no
turn and tells the agent nothing. The row reads `Stopping` until the provider
reports the exit, then leaves, and the shelf says `Stopped`. Codex reports a
killed command as `failed`; an exit Bridge asked for is recorded as `stopped`
with `data.stopped: true`, while a task that finished on its own first keeps
its own outcome. A refusal re-records the task's open snapshot with
`data.stopError`, so the row stays and says why. A provider without the call,
or a chat whose runtime is gone, answers the request with the reason.

A process started behind the runtime's back with a detached shell launcher has no
reliable lifecycle to render. Shared prompt guidance requests tracked execution
and observable output for those cases.

## Identity

The harness id is display, and only display.

- **The id space is open.** `harnessLabel` (`src/utils.ts`) shows an agent
  Bridge has no bespoke label for under the id it was installed by, rather than
  relabelling it. A new ACP agent is a first-class agent the day it is
  installed, with no code change here.
- **The mark is never load bearing.** `src/components/harnessMarks.tsx` (lines 5
  to 9) states it: every row that shows a mark also names the harness beside it,
  so a session on an agent Bridge has no figure for reads exactly the same. A
  mark is a nicety for the built-ins, not a requirement for the fourth agent.
- **No behavior hangs off it.** Not a row's shape, not its grouping, not its
  animation, not its collapse state, not what it is called in the transcript.
  Anything a provider does differently is normalized in Rust and named on the
  typed event, so the difference is a field the UI can read rather than a
  provider the UI has to recognize.
- **Identity for merging is not the harness either.** Live and durable
  projections of the same item are matched on `ConversationItem.identity`
  (the provider item id, or an approval/request/question id), never on a
  per-store autoincrement and never on which agent sent it.

## See also

- [`testing/feat-issue-488-normalized-events.md`](../testing/feat-issue-488-normalized-events.md),
  the event-normalization contract this one is the visible half of.
- [`src/transcript/fixtures/README.md`](../src/transcript/fixtures/README.md),
  the four golden streams and what genuinely differs between them.
- [`docs/session-forest.md`](session-forest.md), for what is durable and what is
  only ever live.
