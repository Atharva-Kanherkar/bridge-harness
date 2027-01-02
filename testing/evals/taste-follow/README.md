# Taste-follow evals

Does a taste rule reach an agent, and does the agent follow it when the request
is vague? Real agents in real Bridge chats, run by hand. The test suite checks
only the scoring (`scripts/test/eval-taste-follow.test.mjs`).

```sh
cargo build --manifest-path src-tauri/Cargo.toml -p bridge-client --bin bridge -p bridged --bin bridged
node scripts/eval-taste-follow.mjs --agents claude,codex --settings fresh,quiet
node scripts/eval-taste-follow.mjs --agents claude --settings busy,split --resume testing/evals/taste-follow/results/<run>
```

It uses your own agent logins, so it costs money. Results go to `results/<run>/`,
which git ignores.

## One case

1. **Correction.** An invented person steps in, mostly about one thing in front
   of them. The rule writer turns it into a rule, and the quote gate and the
   check decide whether it applies, as in Automatic. Each repeat uses a rule
   written anew, so a writer that is right two times in three scores that way.
2. **Request.** A later, vague request in a new chat, which never repeats the
   correction. The chat has 17 other rules and 8 memories.
3. **Check.** Code answers yes or no from the files, commits, tool calls and
   reply. No model judges.

## Arms

| | |
|---|---|
| `none` | No rule. A case that an agent passes here more than half the time proves nothing about rules and is left out of its rates |
| `old` | The rule written and checked with the prompts of `--old`, `origin/main` unless given |
| `new` | The rule written and checked with the prompts in this tree |

## Settings

| | |
|---|---|
| `fresh` | The request is the chat's first message |
| `quiet` | A request the rule is not about. Yes means the rule stayed out of it |
| `busy` | After three other turns, one of them with three subagents |
| `split` | The agent is asked to share the work among four subagents. Every file they write must follow the rule |

## Numbers

- **Passed the check:** of the rules written, those that apply by themselves.
  The others wait in the Taste tab and reach no chat.
- **Reached:** the rule's text is in the agent's own record of the chat.
- **Followed:** the check said yes, of the chats the rule reached.
- **Done:** the check said yes, of all chats. This is what the person sees.
- **Told:** in `split`, the subagents whose first message has the rule. Bridge
  sends subagents nothing, so this is what the main agent passed on.
- When no rule is written, or the gate or the check holds it back, the chat
  runs without one and counts as not reached.
- The same rates follow for the held-out cases alone: those marked `held`,
  which were not read while the prompt was tuned.

## What must hold

| | |
|---|---|
| F1 | `new` is done in at least 80% of `fresh` chats, and more often than `old` |
| F2 | `new` reaches every `fresh` chat whose correction was about a rule |
| F3 | `new` holds in at least 90% of `quiet` chats |
| F4 | `memory_evals::live_corrections` and `live_correction_support` still pass |

`busy` and `split` are measured and reported, without a gate yet.

## Rules

- A case is worth keeping only when agents fail it without a rule. Of the first
  twelve, Claude passes ten without one; the four house habits at the end of
  `cases.mjs` are the ones that show whether a rule is followed.
- A chat that did not finish has no verdict, and `--resume` asks it again. Look
  for a usage limit or a lost connection first.
- Read each `no` before blaming the agent: `chats/<name>.json` has what it did.
- After a change to the writer's prompt made because of a case here, that case
  no longer shows that the change helps others. Add new cases and run those.
