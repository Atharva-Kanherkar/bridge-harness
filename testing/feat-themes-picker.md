# feat/themes-picker

Bridge in a theme's colors, and the page that picks one (#1685, second part of
#1684). With no theme chosen nothing on screen changes. Written before the
picker and the windows; the color engine was tried first to find its limits.

## How it works

- `src/themes/tokens.ts` turns one half of a theme into Bridge's CSS variables,
  after the rule in `src/themes/readable.ts`: canvas never moves, surfaces step
  toward it only if no ink could be read on all of them, inks change lightness
  only, washes get weaker and faded text less faded.
- `scripts/theme-fades.mjs` names every fade in the built CSS, for example
  `var(--ink-foreground-65, 65%)`. Unset names compute to what was there.
- `src/themes/active.ts` puts the colors on `<html>` as variables such as
  `--dark-card`. One style sheet, the same for every theme, hands them to the
  names the app draws with. It is written once: WebKit builds all rules of the
  page anew when a sheet changes, which took up to 1.8 s on a slow Mac.
- No color fades while a theme is put on (`data-still` on `<html>`, lifted 150 ms
  later). Fading 1,700 colors was more than half of the time of a switch.
- `data-palette` on `<html>` is the theme revision: whatever draws color outside
  CSS listens to `src/appearance.ts` and nothing else.
- What is painted is kept in `localStorage` (`bridge.palette`), so `index.html`
  paints it before React and the other windows follow. It is only a copy. What
  the core answers wins, every start and after every `config/themes_changed`.
- Omarchy's skin paints its own colors. No theme applies under it and the
  picker is not shown.

## Criteria and the tests that own them

| | Test |
|---|---|
| A1 to A4, A11 | `src/themes/tokens.test.ts`, which measures by itself and uses nothing from `readable.ts` |
| A2 | the same file; 10,000 seeded palettes with `THEME_PALETTES=10000` |
| A5 | the same file reads `src/index.css` |
| A6, A7 | `scripts/bench/themes.mjs`, production build in WebKit; the counts and times go in the PR |
| A8, A9 | `scripts/bench/themes.mjs --starts` and `src/themes/active.test.ts` |
| A10 | `src/keymap.test.ts` |
| A12 | `src/themes/active.test.ts`, `src-tauri` menu test, and the built Mac app |
| G1 | `scripts/bench/themes.mjs --unchanged <base dist>`: every variable, light and dark |

## Decisions that protect people, each with a named test

- A damaged, stale or foreign `bridge.palette` never stops the window opening.
- A chosen theme that is gone gives Bridge's own look, not the last colors.
- A core that cannot answer leaves what is painted alone.
- A choice made in another window or by another writer is never overwritten: a
  stale write reads the state again and says so.
- "Use Default Theme" works while a dialog is open and without a core answer on
  screen first.
- Status colors keep their hue. A theme cannot make a failure look like a pass.
