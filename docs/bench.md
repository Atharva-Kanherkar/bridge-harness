# Bridge Bench

A benchmark built from your own chats. Bridge finds chats whose work was
accepted, gives the same request to another model in an isolated copy of the
repository, and grades what it did. Everything stays on this machine except the
model calls you start.

Code: `src-tauri/bridge-core/src/bench/`. Wire types:
`src-tauri/bridge-protocol/src/messages/bench.rs`.

## What becomes a task

A chat needs a commit it started from, a request that stands on its own, and a
change that was accepted:

- `pull_request`: exactly one merged pull request the chat opened or worked on.
- `chat_snapshots`: the folder before and after the chat, when a commit on the
  default branch kept that content or the chat has a verified proof.

Every other chat is listed with one reason: `no_start_state`, `no_outcome`,
`reverted` (undone within seven days), `abandoned`, `non_git`,
`needs_outside_context` (the request points at an issue, a link or an image) or
`several_changes`.

## What the model can reach

The copy is a new repository that holds the start commit and what came before
it: no remote, no other branches, no reflog. The agent runs in Bridge's OS
sandbox (Seatbelt or Landlock) and cannot read your checkout, its worktrees, any
project Bridge knows, past transcripts, or what signs you in to Git hosts and
deploy tools. It gets no MCP servers or connectors, because nobody is watching
it. Only Claude Code, Codex and OpenCode can run this way; others are refused.

The network stays open, because the model is on it. A model could find the
finished work in a public repository. Web, GitHub and remote lookups are
discouraged and counted (`outsideLookups`).

When the original chat had follow-ups, a model of another family stands in for
you. It may only ask for what your own messages asked for.

## How a result is graded

| Tier | What it says |
| --- | --- |
| `checks` | The repository's own checks for the changed files pass. |
| `hidden_tests` | Test files from the accepted change pass on the replay. |
| `reference_review` | A model of another family finds the replay does what was asked. |

A command only counts when it first passes on the accepted change in the same
sandbox. An accepted test only counts when it fails without any change. Any
failed tier is `unresolved`. No usable tier is `infra_error`, which says nothing
about the model and is left out of the success rate.

Passing is evidence, not proof. A verdict always names the strongest tier behind
it. `testing/fixtures/bench/gradings.json` holds 36 replays planted right or
wrong that the grader has to get right.

Two runs compare only when `comparisonKey` is equal: the same tasks, start
commits, grader version, judge and tiers. With an equal `taskSetKey` their test
results still compare.

## From a terminal

```bash
bridge bench --json --data-dir "$DIR" --workspace <id> --candidates
bridge bench --json --data-dir "$DIR" --workspace <id> \
  --harness claude --model claude-haiku-5-5 --limit 5 --budget-cents 200
```

It prints the estimate, a line for each step, and the finished run. It spends
real tokens, up to the budget.

Each chat's last `bench.task` line is its label: what kind of work it was, who
did it, how it went, and what it took.

```json
{"type":"bench.task","taskId":"bt_bd37…","title":"fix: double","family":"fix","harness":"codex","model":"gpt-5.1-codex","phase":"done","verdict":"resolved","tier":"reference_review","costMicrousd":34500,"wallMs":352,"error":null}
```

`costMicrousd` is the model, its simulated person and its judge. `wallMs` is the
conversation alone, without making the copy or grading. Both are only final on
the line that has a verdict. The labels are there to help a person choose a
model for a kind of work. Bridge's own router does not read them.

## Checking the whole flow

`src-tauri/bridge-client/tests/bench.rs` runs the daemon and this command over
planted chats with fake models (`testing/fixtures/bench-e2e/`), Claude Code
judged by Codex and the other way round, three times each. Any other verdict or
tier fails the build. It costs nothing.

`scripts/dogfood-bridge-bench.mjs` repeats a run on real models and prints how
many replays got a verdict, how many verdicts are `resolved`, and how many chats
changed verdict between runs. It prints the estimate and stops unless you add
`--yes`.
