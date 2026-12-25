# Test contract: color themes from a chat

A chat proposes a theme for Bridge as a card. Only a person applies or saves it.
Written before the card was built. The numbers are the acceptance criteria.

## What it does

- Two tools for a top-level chat: `themes_read` lists the themes and gives the
  colors of one; `themes_draft` makes a draft or changes one. Neither saves nor
  applies anything.
- A draft keeps what was asked for: a name, what it starts from, and up to 40
  steps with a mode, a background, an accent and single colors, each in hex or
  `darker` or `lighter`. The app works out the colors with the functions of the
  theme editor.
- The core keeps the newest 500 drafts, apart from the themes. A changed draft
  is a new one: the card of the old one stays as it was.
- The card has Try it, Save (or Replace, naming the theme) and Revise. Try it
  shows the theme on all of Bridge until the person stops, leaves the chat,
  picks a theme, opens the theme editor or tries another card.
- `settings_change` has no key for themes and says to use `themes_draft`.

## Criteria

| | What must hold | Where it is checked |
|---|---|---|
| D1 | 10,000 random sequences of both tools and `settings_change`, valid and not: the choice and the saved themes stay the same | `themes/draft_tests.rs` `no_sequence_of_calls_applies_or_saves_a_theme`; the tools take no access mode, so there is none that lets more through |
| D2 | 10,000 random sequences of up to 20 steps without a save: once a trial ended, what is painted is what the core has then | `src/themes/trying.test.ts` D2, 10,000 with `THEME_SEQUENCES=10000`; a save over another version asks again: `ThemeDraftCall.test.tsx` |
| D3 | At most one trial over all windows and chats, at every step | `src/themes/trying.test.ts` D3 |
| D4 | An invalid draft names its field, and the last good card stays; a chat and a file get the same verdict on 10,000 files, half of them broken; every accepted draft is readable | `draft_tests.rs` `an_error_names_the_field_at_fault`, `a_chat_and_a_file_get_the_same_verdict`; `chatDraft.test.ts` D4, 10,000 with `THEME_PALETTES=10000` |
| D5 | 100 drafts in a chat with 300 turns: call to answer p95 at most 100 ms, answer to card p95 at most 200 ms, longest stall at most 100 ms | `draft_tests.rs` `a_hundred_drafts_are_answered_in_time`; `scripts/bench/themes.mjs --drafts` |
| D6 | Names, titles, descriptions and schemas of both tools: at most 2,400 bytes; a minimal call at most 1 KB | `draft_tests.rs` `the_tools_are_cheap_for_every_other_chat` |
| D7 | After a restart 20 of 20 cards show the same draft with the same hash, and none is applied by itself | `draft_tests.rs` `a_card_shows_the_same_draft_after_a_restart`; `ThemeDraftCall.test.tsx` |

## Decisions that protect people, each with its own test

- A worker can neither read nor draft.
- A draft never takes the place of a theme the person has not seen here: another
  saved version with that name asks first, and one that changed meanwhile asks
  again.
- Under a new name it is a new theme. A theme from a pack is copied.
- A card shows only the draft whose hash it holds.
- In history the card has no buttons.

## Left out

How well agents choose the tool, which has its own evals. Themes in the phone app.
