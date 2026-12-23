# feat/themes-editor

Make, change, open, export and delete a theme (#1686, third part of #1684).
Written with the first editor sketch, before its tests.

## How it works

- `src/themes/draft.ts`: every change to a theme as a plain function from a
  theme to a theme. Colors are written in full, so a saved theme does not
  change its look when Bridge gets better at filling gaps.
- `src/themes/file.ts`: one theme has one text. Export, and the comparison that
  notices a theme changed somewhere else, both use it.
- `src/themes/editor.ts`: the one theme being made. It draws through
  `themes.preview`, which paints this window and writes nothing. The screen
  (`src/components/themes/`) only shows this state.
- While a color is dragged the colors on `<html>` change once per frame, with fades
  held (`data-still`). `data-palette`, which terminals, diagrams and frames listen to, changes
  150 ms after the color rests.

## Criteria and the tests that own them

| | Test |
|---|---|
| B1 | `src/themes/tokens.test.ts`; 10,000 pairs with `THEME_PAIRS=10000` |
| B2 | `src/themes/draft.test.ts` |
| B3 | `src/themes/open.test.ts`, on files written by T3 Code's own exporter |
| B4 | `src/themes/editor.test.ts`; 10,000 sequences with `THEME_SEQUENCES=2500` and `THEME_SEED` 1 to 4 |
| B5 | `src/themes/generate.test.ts`, `draft.test.ts`, and the list on screen in `ThemeEditor.test.tsx` |
| B6 | `scripts/bench/themes.mjs --drag` |
| B7 | `src/themes/editor.test.ts` |
| B8 | `src/components/themes/ThemeEditor.test.tsx` |

## Decisions that protect people, each with a named test

- A file is only shown. Nothing is kept until the person saves.
- Saving never replaces a theme the person was not shown: one with the same
  name says so on the button, one that changed in another window says so first.
- Closing with changes asks, and pressing Escape twice goes back to editing.
- A color that was not read is never saved as another one.
- A copy keeps the author and the license.

## Not in this part

- Custom CSS (never), VS Code themes (#1687), picking a color by pointing at a
  place in the app.
