# feat/themes-foundation

The theme format, its checks and where Bridge keeps themes (#1692, first part of
#1684). Nothing on screen changes. Written before the code.

## What a theme is

T3 Code's version 1 theme file, with colors as hex and one more optional field,
`source` (where a theme came from). `testing/fixtures/themes/rules.json` holds
the color roles, reserved ids and limits. Every checker is compared with it.

- A checker answers "good" with exactly the theme it was given, minus top-level
  fields it does not know, or "bad" with the field at fault. It never repairs.
- `css` is refused by name. The opener (`src/themes/open.ts`) is the one place
  that repairs: it reads what T3 reads, turns CSS colors into hex, leaves `css`
  out and says so.
- Fields a newer Bridge may add are ignored, so going back to this version does
  not call its themes damaged.

## Criteria and the tests that own them

| | Test |
|---|---|
| S1 | `themes::check` tests and `src/themes/check.test.ts` read the same `cases.ndjson`, and both reproduce `generated.json`: one digest over 10,000 generated files, verdicts and accepted themes included |
| S2 | `themes::tests::ten_thousand_random_themes_come_back_exactly_also_after_a_reopen` |
| S3 | `limit-*` cases in `cases.ndjson`, one inside and one outside per limit; `themes::tests::the_hundredth_theme_is_saved_and_the_next_is_not` |
| S4 | `themes::tests::of_two_writes_at_the_same_moment_only_one_lands` |
| S5 | `bridged/tests/themes.rs`: SIGKILL during saves, and two windows retrying |
| S6 | `themes::tests::a_hundred_kinds_of_damage_never_stop_a_read_or_lose_a_good_theme`, `deleting_the_theme_in_use_falls_back_in_the_same_step` |
| S7 | `themes::tests::a_thousand_preference_records_keep_their_bytes`, and a run of the previous release by hand, pasted in the PR |
| S8 | `bridged/tests/themes.rs`, ignored, release build |

## Decisions that protect people, each with a named test

- A save never replaces a theme with the same id unless it says `replace`.
- A write based on an old revision changes nothing and answers with the state now.
- A damaged theme stays in its record, is listed as damaged and is only
  overwritten after a copy is put aside.
- `config/reset_all_config` keeps themes and the choice.
- A paired phone cannot call the theme methods.
- Themes are on `STAYS_LOCAL`: nothing about them reaches Bridge Cloud.
- A theme with `css`, a link that is not https, or a name with hidden or
  text-reversing characters is refused.
