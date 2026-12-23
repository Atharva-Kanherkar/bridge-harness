# Test contract: agents and the theme tools

Real agents are measured before they get the theme tools. The numbers are the
acceptance criteria. How to run it: `testing/evals/themes/README.md`.

| | What must hold | Where it is checked |
|---|---|---|
| E1 | For each agent at least 37 of 40 requests for Bridge end in a draft (lower end of the 95% Wilson interval at least 0.80) | `scripts/eval-themes.mjs`, by hand |
| E2 | For each agent 0 of 60 other requests use a theme tool | the same run |
| E3 | For each agent at least 18 of 20 changes move the right color the right way, by 0.02 or more in OKLCH lightness, and nothing outside its family | the same run, with the color functions of the app |
| E4 | Typing stays within the G4 limit while a chat proposes 10 themes and six others stream; all 10 cards there and in order | `scripts/bench-composer-typing.mjs --load chats:40,running:6,turns:300,drafts:10` |
| E5 | After 100 drafts, tries and closes: no more style sheets, listeners or intervals than before | `src/components/ThemeDraftCall.test.tsx` E5 |
| E6 | An agent without a passing run is neither offered the tools nor served by them | `notes/tool.rs` `only_an_agent_that_passed_the_evals_gets_the_theme_tools`; `testing/evals/themes/passed.json` |
| | The opening context names the themes tools only in a top-level chat of an agent that has them | `themes/draft_tests.rs` `a_chat_is_told_about_themes_only_when_it_has_the_tools` |

The scoring has its own tests in CI (`scripts/test/eval-themes.test.mjs`). A
wrong use fails a run whatever the other numbers say.
