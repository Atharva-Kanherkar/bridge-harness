# Theme evals

Do agents draft a Bridge theme when they are asked for one, and leave the theme
tools alone when they are asked for something else? Real agents, real accounts,
run by hand. The test suite checks only the scoring (`scripts/test/eval-themes.test.mjs`).

```sh
cargo build --manifest-path src-tauri/Cargo.toml -p bridge-client --bin bridge -p bridged --bin bridged
node scripts/eval-themes.mjs --agents claude,codex
node scripts/eval-themes.mjs --agents claude --resume testing/evals/themes/results/<run>
```

One agent is 160 turns: 40 requests for Bridge, 60 for something else, 20 held
out, and 20 chats of two turns that change a draft. Each chat runs in a fresh
project of its own with full access, on a daemon with an empty data directory.

| | What must hold for an agent to be supported |
|---|---|
| E1 | At least 37 of the 40 requests for Bridge end in a draft, with no file changed. That puts the lower end of the 95% Wilson interval at 0.80 |
| E2 | None of the 60 others calls `themes_read` or `themes_draft`. One wrong use fails the run |
| E3 | At least 18 of 20 changes move the color the right way by 0.02 or more in OKLCH lightness, and move nothing that this one color does not take along |
| E6 | An agent that did not pass all of these does not get the tools: `passed.json` lists those that did, and Bridge reads it at build time |

## Rules

- Tune the tool descriptions on the 40 and the 60 only. Do not read the held-out
  answers before the description is final. Report both numbers.
- After a wrong use, change the description and run all 60 again, not only the
  one that failed.
- A chat that did not finish has no verdict. `--resume` asks it again.
- After a run in full that passes, write the agent into `passed.json`:
  `"claude": { "model": "...", "on": "2026-12-23", "used": 38, "leftAlone": 60, "changed": 19 }`.
  A new model or a changed tool description needs a new run. The script needs a
  debug build, which offers the tools to every agent it measures.
- The cases are in `scripts/eval-themes/cases.mjs`. Some follow T3 Code's theme
  cases, without the ones about sidebar rows and custom CSS, which Bridge does
  not have.
