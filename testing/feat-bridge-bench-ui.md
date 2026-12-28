# Test contract: Bridge Bench, desktop half

Locked before implementation. The runtime half has its own contract in
`testing/feat-bridge-bench-core.md`.

## Goal

A person can benchmark a model on their own finished chats without leaving the
app: from the model picker, from chats picked in the sidebar, or from the Bench
app. They see what it will use before it spends, watch it run, stop it, read
the evidence behind each verdict, compare runs that can be compared, and share
a summary that gives nothing about their code away.

## Functional expectations

### Reaching it
- Bench is in beta. On a fresh install it is off: the launcher, the model picker
  and the chat menu do not offer it, and core refuses to start a run. Turning it
  on in the Store brings all of them, and stays on across restarts.
- Bench is a built-in app: in the launcher, the Store and the pins, and listed
  by core under the same id.
- The model picker offers "Benchmark this model" on a harness Bridge can
  isolate, and not on one it cannot. It opens the setup with that model chosen
  and the newest eligible chats picked. From a chat it offers that project's
  chats and says so, with "All projects" beside it; from anywhere else it offers
  every project's and names the project on each row.
- The sidebar's chat menu offers "Select for a benchmark". Rows then toggle
  instead of opening, Escape leaves, and "Benchmark" opens the setup with
  exactly the picked chats. Picked chats that cannot be used are named with the
  reason.

### Setup
- Nothing is spent before the person presses "Start benchmark".
- The estimate shows tokens, cost, time and who reviews. An unknown cost reads
  as unknown, never as free. When no reviewer is available it says only tests
  can grade.
- A late estimate for an earlier selection never replaces a newer one.
- The limit is in dollars, from $1 to $10,000, and follows the estimate until
  the person edits it. An amount outside that says the range.
- Excluded chats are counted by reason and can be listed.
- No eligible chats, a failed read and a refused start each have their own
  state with a way out.

### Running
- Every picked chat has a row from the start, so nothing shifts as results
  arrive. Each phase (`queued`, `preparing`, `replaying`, `grading`, `done`,
  `failed`) reads in words.
- Progress is live, and correct again after a missed notification.
- Stop asks nothing, stops the run, and keeps what was graded. A chat the run
  never reached reads "Not graded", on its own page too, and is not read again.

### Results
- The success rate names its denominator. Results with no verdict are counted
  beside it, not inside it.
- A verdict shows the strongest evidence behind it. `checks` alone is labelled
  as weak evidence. Nothing in the UI says proved or verified.
- A result opens to its tiers, both diffs side by side, the evidence output,
  the conversation, and outside lookups when there were any. It names the
  commit the replay started from and the one that was graded.
- One tier is marked as deciding the result: the strongest failed one, or the
  strongest that passed when none failed. A result with no verdict marks none.
- In a narrow window the tier moves under the chat's title.
- Cancelled, budget-reached, interrupted and failed runs say so, and what that
  means for their numbers.

### Comparing
- Only finished-or-stopped runs over the same chats, start commits and grader
  can be picked. The others are listed with the reason they cannot.
- Runs with the same comparison key compare on their verdicts. A model cannot
  review its own family, so a Claude run and a Codex run never share a
  reviewer: those compare on test results alone, and the page says so.
- Charts cover only the tasks every picked run gave a verdict on, and say how
  many that is. With none in common, nothing is charted.
- A run that cannot be read says so and can be tried again; unticking it clears
  the message.
- One measure per chart, one scale per measure, bars labelled in words, and the
  same numbers in a table.

### Sharing
- The card has the model, the totals and the date. It has no chat title, path,
  repository name, code, request text or error text, whatever the run contains.
- It copies as plain text, or as a PNG of the same card.

## Unit tests

- `src/bench.test.ts`: comparability reasons, shared-task comparison, estimate
  words, limit suggestion, share text against hostile titles and errors, phase
  and verdict words.
- `src/benchMock.test.ts`: the preview's run walks every phase, stops on
  cancel, and stops at its limit.
- `src/components/BenchPage.test.tsx`: setup, unknown cost, stale estimate,
  each phase, stop, evidence, comparison refusal, share card, keyboard-only
  start, failed reads.
- `src/components/ChatModelControl.test.tsx`: the entry shows, is absent for a
  harness that cannot be isolated, and passes the harness and model.
- `src/components/BridgeSidebar.test.tsx`: select mode toggles, does not open
  chats, Escape leaves, Benchmark passes the picked ids.
- `bridge-core` `apps::builtin`: the new id, in launcher order.

## End to end

`scripts/smoke-bridge-bench.mjs` starts the preview and drives it in a fresh
Playwright profile: model picker to setup to start, progress, stop, a result's
evidence, a comparison, the share card, sidebar picking, a chat's own project, a
narrow window, and picker to result with only the keyboard, with no page errors.
CI runs it in the Frontend job. Given a folder, it saves light and dark
screenshots; the ones in `docs/design/bridge-bench/` come from it.

## Out of scope

- Any change to mining, grading or the wire.
- Uploading a run or a card anywhere.
- The `proof` tier and router labels.
