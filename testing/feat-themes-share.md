# Test contract: sharing a color theme

Share puts a theme on a page of Bridge Notes and publishes that page. Another
person reads the page and adds a copy. Written before the code. The numbers are
the acceptance criteria.

## What it does

- **Share** on a saved theme (Settings, Appearance) makes or updates one page:
  the theme's name, one sentence, and a `bridge-theme` block with the theme as
  one line of JSON. It publishes that page and opens the normal Share dialog.
  Nobody new can open it until the person picks an audience there.
- Links, audiences, versions, reports, takedown and the edge cache are those of
  every shared page (`docs/artifacts.md`). There is no new table, route or rule
  in Bridge Cloud. An older viewer shows the block as code.
- The page keeps the theme as it was shared. Share again brings it up to date.
- In Bridge the block shows a sample of each mode, the credit and **Add and
  use**. That reads the page again, checks the theme, saves a copy with a new
  id and puts it on. On the web it shows the same sample and a file to download.
- Under a theme that names no publisher, the public link asks first: "Did you
  make this theme, or may you share it?"

## Criteria

| | What must hold | Where it is checked |
|---|---|---|
| F1 | 1,000 random themes and every imported palette come back whole, but for the id and the link to the source | `share_tests.rs` `a_thousand_random_themes_are_shared_whole`; `shared.test.ts` F1; through the fake cloud: `shared_themes.rs`; imported: `scripts/theme-corpus.mjs` |
| F2 | Only the listed fields leave the Mac, with a fixed list of code color names; 20 planted markers found 0 times | `share_tests.rs` `nothing_but_the_colors_the_name_and_the_credit_is_shared`, `a_code_color_bridge_does_not_know_is_refused_and_not_passed_on`; `shared_themes.rs` `what_is_published_names_nothing_else_on_this_mac` |
| F3 | All 20 pairs of audience and reader follow the policy; no public link where the organization has them off | `cloud/test/artifact-share.test.ts` F3; signed out: `cloud/pages/test/public-cache.test.ts` |
| F4 | Stop, reset and takedown end the old link in at most 30 s, 60 of 60, on staging | `scripts/` run by hand on staging, output in the PR |
| F5 | The bytes of an added copy never change, 50 of 50 | `SharedTheme.test.tsx` F5 |
| F6 | No broken or changed theme from a server is accepted, on either side | `shared.test.ts` F6; the core checks again in `save_theme` |
| F7 | A cached public page runs nothing in Cloud; a theme is at most 64 KB | `public-cache.test.ts`; `share_tests.rs` `a_theme_over_64_kb_is_refused`; `shared.test.ts` F7 |
| F8 | Two accounts on staging: at most 3 clicks from the link to the theme on, 10 of 10 | by hand on staging, with a recording |
| F9 | 1,000 themes made, changed and deleted without Share: 0 requests with a theme in them, signed in and out | `shared_themes.rs` `without_a_press_on_share_the_cloud_hears_of_no_theme` |
| F10 | 10,000 steps by other people change neither the themes nor the choice of a reader | `shared_themes.rs` `nobody_else_can_change_the_themes_on_this_mac` |
| F11 | No theme code asks for a plan | `shared_themes.rs`: sharing works on an account with no organization; search of the change |
| F12 | The credit is unchanged and shown; a theme without one asks before the public link | `shared.test.ts` F12; `SharedTheme.test.tsx`; `ShareDialog.test.tsx` |
| F13 | What is added is what was shown, 50 of 50; a changed page shows the change first | `SharedTheme.test.tsx` F13 |

The long runs of `shared_themes.rs` take `THEME_SHARES=10000`.

## Decisions that protect people, each with its own test

- Pressing Share opens the page for nobody.
- A theme is checked on the reader's Mac whatever the page or the server says.
- Nothing a page says becomes a style, except checked hex colors.
- A copy never takes the place of a theme that is there.
