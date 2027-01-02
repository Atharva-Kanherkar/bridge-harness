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

## One live row

A running turn has one sign of life in the transcript, and only one. Everything
else on screen is settled, or is a card with a state of its own.

**A stretch of work is one row.** `joinRuns` (`src/transcript/liveRun.ts`) folds
the thoughts around a run of tool calls into it, so thinking, acting and
thinking again is one row, keyed by whatever opened it. While it is the turn's
live row it shows the agent's mark, breathing, and names the step running now:
`Thinking` with the thought's newest line, or the call in the harness's own
words. Steps and elapsed time stand faint at the right. A command that prints
gets a fixed three-line tail under the row. When the run ends, the same row in
the same place says what it did: `Worked for 19s`, `Read 2 files, ran 1 command`.

**Which row is live** is decided in one place, `liveRunKey`, as data:

- The run at the foot of the turn is live, through the gaps between its steps.
- Words, a card or an error under it end it. A foreground call still running
  above them keeps its run live. Background work never is: the composer shelf
  reports it.
- When no run is live, the status row (`TurnStatusRow`, driven by
  `computeTurnLiveState` in `src/startupNarration.ts`) stands in, in the same
  shape: before the first step, through a model switch, while the chat is set
  to hide its tool calls, and when a reply has added nothing for 1.2 seconds
  but its turn goes on.
- While the agent's words arrive there is no live row; the words are the sign.
  While something waits on the reader there is none either; the card owns the
  focus. A visual still being written draws its own placeholder.
  The card of a cloud setup names the step it is on, so no row is live while
  the setup runs.
- `Stopping` and `Compacting context` outrank the step's name on whichever row
  is live. Labels never name a model or harness; the mark already says who.

**The mark is the only thing that moves.** No word pulses, and nothing inside an
opened run or a plan does. Every live mark breathes on one clock, so a row that
takes over from another carries on mid-breath. Under reduced motion it is still.

**A step's name stays up at least 400 ms.** Reads finish in milliseconds; a step
that came and went inside that time is counted and listed, never flashed.

**How a run ended.** A failed step is counted in the line's own quiet ink
(`1 failed`), because failures are the agent's to absorb. Red is for a run its
turn ended on with an error (`Failed after 41s`). A run the reader stopped says
`Stopped after 8s`.

A surface outside the transcript (the composer, the sidebar, the worker roster)
may have its own indicator for its own state; those are not governed here.

## Thinking

### A thought is a step

A thought is drawn by one component (`Reasoning` in
`src/components/AgentConversation.tsx`), as a step of the run it belongs to, and
it reads exactly one input: the item's `status`. It has two states, and no
third.

**`streaming`.** The thought is still arriving. Its newest line stands beside
`Thinking` on the live row. Opening the row shows its words in a bounded
scrollable body (`max-h-48`) that follows the tail as new text arrives, stops as
soon as the reader scrolls up, and resumes when they return to the bottom.

**`completed`.** The thought is finished and its label becomes `Thought for …`.
No provider frame says how long a thought took, so the reducer reads it off the
thought's first frame and its completion. A stored thought has only its
completion, so after a reload it may say `Thought for a moment`.

**Opening is the reader's action.** A run that has only thought opens straight
onto the thought's words. They stay open when a tool call joins the run and when
the thought settles. Nothing expands a thought on the reader's behalf, and
nothing re-collapses one they opened.

**Turning it off is a preference, not a third state.** `Appearance ›
Transcript › Show thinking` drops thoughts from every run and leaves no row or
gap for one on its own, while the live row still says `Thinking` for the active
turn. The item, its status and its durability are unchanged, so turning it back
on draws the thoughts already stored.

### What settles a thought

A thought leaves `streaming` when, and only when, one of these arrives:

- its own completion (`thinking.completed`, from a provider's terminal
  reasoning frame),
- the end of the turn (`turn.completed`, `turn.failed`),
- the session going idle (`session.idle`).

The last two exist because a provider can die mid-thought. They are a floor, not
the normal path: a thought that only ever settles at end of turn streams for
the length of the turn, which is the bug this contract was written after. Every
adapter Bridge ships emits a terminal reasoning frame for a thought that ended.
ACP has no such frame on the wire, so `acp_events.rs` assembles one
(`AcpThoughtRun`) at the first non-thought update after a run of thought chunks,
carrying the run's accumulated text under the same item id its deltas carried.

The consequence that matters to a reader: a thought is persisted. The session
forest refuses to store a `.delta`, so a thought that only ever existed as
deltas is a thought that disappears on reload. A thought that ends properly is
one card live and the same card after a reload.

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
   scroll position jumping. See [One live row](#one-live-row).
6. **A visual is something to read, not tool work.** A call to the `bridge`
   server's `html_render` tool closes the run it interrupts and stands on its
   own row, whether it is still being written, shown, or refused. Checking a
   page with `html_preview` is tool work and stays in the run. It is recognised
   by server and tool name, never by harness. A refused call is one quiet line
   that opens to the server's reasons; it never takes the alert tone, because
   the model is expected to fix it on its next call.
6. **A thought does not shatter a run.** A thought before, between or after tool
   calls is part of the work, not a boundary. On the phone, which draws
   `groupItems` directly, a thought outside the calls keeps its own row.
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
with no React in them, and `src/transcript/liveRun.ts` adds the thoughts around
the calls: a turn is the outer bound of a run, a thought or a plan update that
falls between two tool calls travels with the run rather than closing it, and
anything the reader has to read or answer ends the run and takes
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
| `checkpoint`, `compaction`, `branch-summary` | the operation's status; a `compaction` still running is `requested` | durable history events; one compaction draws one row, and a running one draws none (`foldContextRows`) | their own completion or failure |
| `handoff-note` | `saved`, `failed` | what came of a model switch's note | nothing; it is told on its `model-change` row and never drawn |
| `context.compacting` (live only) | `inProgress` | the harness is compacting its context | the boundary, or the end of the turn; it draws no row of its own, only the live row's label |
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
  The live row names both, in one shape.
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
