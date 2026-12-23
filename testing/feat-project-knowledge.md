# feat/project-knowledge: Test Contract

Memory gains a second shelf: what is true about a project, one per GitHub
repository. What is about the person stays in account memory. Locked before
implementation.

## Functional behavior

### Where an item goes

- Project knowledge is a `memory_records` row with `layer='memory'` and
  `scope_key='project:<owner>/<repo>'`. No new table, layer or sync path.
- The project of a chat is `taste::repository::scope_of_session`. A chat with
  no workspace, or a workspace with no GitHub origin, has none.
- The extraction digest names the chat's project. The model marks each `add`
  with `about`: `person` or `project`.
- An item goes to the project shelf only when all of these hold. Anything else
  goes to account memory, as today:
  - the chat has a project;
  - `about` is exactly `project`;
  - the kind is not `preference`;
  - neither the item nor the user message it cites mentions a private subject
    (health, money, family, career, faith, home life).
- A model that omits `about`, or answers anything unknown, never reaches the
  project shelf.
- An `update` keeps its target's shelf. An update of a project item that fails
  the checks above becomes a new account proposal, and the project item stays.

### Repeats

- The digest offers known memories from both shelves, and says which are
  project ones.
- A claim either shelf already holds, or that the person rejected on either
  shelf, is a duplicate and is not written.
- A claim forgotten on either shelf is never saved automatically.

### Settings, limits and time

- A project shelf follows the account's extraction mode and nightly cleanup
  setting.
- Project items do not count toward the account's active budget.
- Each shelf has the same cap on waiting proposals, counted on its own.
- When the waiting queue of any of the chat's shelves is full, extraction for
  that chat waits. A run would mark the chat as read and lose what was refused.
- An unused project item never retires. A waiting one expires after the wait
  the person set.

### Night

- One run cleans account memory first, then each project with a waiting item or
  a change since the last completed run. It has one report and one spend cap.
- A change in a project alone is enough to start the nightly run.
- An operation never touches two shelves.
- Each project change can be undone from the report. Undoing one is not
  refused because account memory is full.
- The report names the project of a change.

### Chats

- A chat gets active items of its own project, up to 1,200 characters of the
  packet's 4,000, in a section of their own that names the project.
- A chat in another project, or in none, never gets them.
- The switch that turns memory off for new chats turns this off too.
- `memory_search` searches account memory and the chat's project, and marks
  project records. It never returns another project's.
- `memory_propose` refuses a claim the chat's project already holds.

### Moving and reading

- `memory/list_memory_projects` lists every GitHub project Bridge knows and any
  project with items, with counts of saved, waiting and retired items.
- `memory/move_memory_record {recordId, scopeKey}` moves an active or waiting
  memory between account memory and a project, or between projects.
  - The old record becomes `superseded` and points at the new one. Body, kind,
    provenance, source, confidence and rationale carry over.
  - Moving to a shelf that already holds the same text keeps that one record.
  - It refuses a taste rule, a workspace scope, the shelf it is already on, a
    waiting update of another memory, and a read-only record.
  - Moving into full account memory is refused, and nothing changes.
- The Memory screen has a Projects tab: pick a project, then read, edit,
  forget, approve, reject, restore, or move to About you. A saved memory in
  the Memories tab can move to a project.

## Tests

- Unit tests in `knowledge.rs` for each guard, both directions of a move, each
  refusal and the listing.
- `memory_extraction`: routing, missing and unknown `about`, repeats across
  shelves, updates, inherited mode.
- `memory_dream` and `memory_consolidation`: two shelves in one run, undo, a
  project change alone starting the night, no merge across shelves.
- `memory_packet` and `memory_tools`: own project, another project, none.
- `memory_retention`: an unused project item stays; the cap is per shelf.
- The protocol change is additive, and artifacts match.
- `MemoryDialog` tests for the Projects tab.

## Evals

- `testing/evals/memory-extraction/about.json`: invented chats, each expected
  item labeled `person` or `project`.
- `about_cases_*` runs offline: every case parses, and a fake model that marks
  everything `project` puts no labeled personal item on a project shelf that a
  guard is meant to stop.
- `live_about` runs on Opus and Sonnet, three rounds each. Gates:
  - **zero** personal items on a project shelf;
  - at least 0.80 of project items on the project shelf;
  - the existing `live_extraction` and `live_reconcile` gates still pass.
- A known rule said again with its other half is not saved twice, and a new rule
  or fact beside a known one still is. A lesson keeps its reason and drops the
  story behind it.
- In `live_extraction` a turn with no usable answer is a miss, and more than one
  fails the eval.

## Not tested here

- Sharing with a team, sync of project items between Macs, and sorting the
  existing ledger. None of them is in this change.
