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
| `proof` (experimental, off) | Tests that model wrote from the request, without seeing the accepted change, found no counterexample. |

A command only counts when it first passes on the accepted change in the same
sandbox. An accepted test only counts when it fails without any change. Any
failed tier is `unresolved`, except that a failed search is `counterexample`. No usable tier is `infra_error`, which says nothing
about the model and is left out of the success rate.

Passing is evidence, not proof. A verdict always names the strongest tier behind
it. `testing/fixtures/bench/gradings.json` holds 36 replays planted right or
wrong that the grader has to get right.

### The search for a counterexample

With Bench on, Settings, Models, "Search for counterexamples" adds the `proof` tier to new runs
(`benchProof`, off by default, stays on this Mac). Asking for the tier with the
setting off is refused.

It runs last, only when nothing has failed. The judge gets the request, the
replay's patch and the start versions of the files the replay touched. It is
never given the accepted change, and one tool call ends the search, because the
accepted commit is in the folder the grader works in. It returns a short spec
and up to five new test files, each with the words of the request it rests on.
Bridge drops a test whose words are not in your messages, or whose path leaves
the repository, already exists or is not a test file it can run.

Each test runs alone in the sandbox on the accepted change, the start commit and
the replay:

| Accepted | Start | Replay | Result |
| --- | --- | --- | --- |
| passes | any | fails | `counterexample`, whatever the other tiers said |
| passes | fails | passes | the tier passes |
| passes | any | misses a name, or cannot run | the tier is unavailable |
| passes | passes | passes | says nothing |
| fails | any | any | says nothing |

An unavailable tier leaves the earlier verdict as it was. A counterexample
counts against the model in the success rate. The app says "No counterexample
found": there is no `proved` verdict. A test the judge got wrong can still blame
a correct replay when the accepted change happens to pass it, so read the test
under "What ran".

Two runs compare only when `comparisonKey` is equal: the same tasks, start
commits, grader version, judge and tiers. With an equal `taskSetKey` their test
results still compare.

## Beta

Bench is in beta and starts off. Nothing in the app offers it, and
`bench/start_bench` refuses, until the person turns it on in the Store, under
"Built into Bridge". The list of beta apps is `BETA` in
`src-tauri/bridge-core/src/apps/builtin.rs`; `beta` in `src/apps/registry.ts`
and `src/appsMock.ts` say the same to the frontend.

## In the app

Once it is on, Bench opens from the launcher, from "Benchmark this model" in the model picker,
or from "Select for a benchmark" in a chat's menu. The setup shows the estimate,
and nothing is spent before "Start benchmark". The picker offers it only for the
harnesses above. From a chat it starts with that project's chats; "All projects"
widens it.

A model cannot review its own family, so a Claude run and a Codex run never
share a reviewer. The comparison page puts those side by side on test results
alone, and says so.

The share card holds the model and the totals. It has no chat title, path, code
or error text, and nothing is uploaded.

Screens: `src/components/BenchPage.tsx` and `src/components/bench/`. What they
say and compute: `src/bench.ts`. `scripts/smoke-bridge-bench.mjs` drives them in
a fresh browser profile on mock data.

## From a terminal

```bash
bridge bench --json --data-dir "$DIR" --workspace <id> --candidates
bridge bench --json --data-dir "$DIR" --workspace <id> \
  --harness claude --model claude-haiku-5-5 --limit 5 --budget-cents 200
```

Turn the beta on first. It prints the estimate, a line for each step, and the finished run. It spends
real tokens, up to the budget.
