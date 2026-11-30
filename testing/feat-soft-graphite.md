# feat/soft-graphite: test contract

Issue: #1252, "Soft graphite: rounder surfaces and a calmer palette across every screen".

## Scope locks (from the requester, override the issue)

- **Mission Control is untouched.** No edits to `src/components/MissionControl.tsx`,
  `src/components/missionControl/*` or `src/missionControlSettings.ts`, and the screen renders
  exactly as on `main` (title bar, canvas, tiles, chips). Screen 9 of the issue is out of scope.
- **The New chat (welcome) screen is untouched.** The hero title, composer, model and tools
  pickers, attach, mic and send buttons, and the project, branch, worktree, agent and
  Orchestrator/Direct row render exactly as on `main`. Screen 1 of the issue is out of scope.
- How: the canvas that hosts those two screens carries `data-look="classic"`, and
  `src/index.css` restores every token this branch changes inside that scope. The issue's
  changes are expressed only through tokens, so the scope can undo all of them.

## Functional Behavior

- Dark tokens equal the issue's palette table: `--background` and `--sidebar` `#0b0b0c`,
  `--card` `#141417`, `--secondary` `#18181b`, `--border` `#222225`, `--muted` `#1b1b1e`,
  `--muted-foreground` `#80818a`, `--ring` and `--info` `#5f95c4`, `--input` `#2f2f32`,
  `--primary` `#ffffff` with `--primary-foreground` `#0b0b0c`, new `--code-ink` `#819bcd`
  exposed as `--color-code-ink`. PR state hues: open `#6fa45b`, merged `#a26bb8`, closed `#e0605a`.
- Radius steps are fixed in both modes: `sm` 6px, `md` 10px, `lg` 14px, `xl` 18px, `2xl` 24px,
  plus `full`. `--radius-window*` is unchanged.
- Buttons, chips, badges, segmented controls, toggles, inputs, selects and icon buttons are
  pills. The default button is the white primary pill.
- Cards, panes, popovers and code blocks round at `lg`; dialogs and the user bubble at `xl`;
  the composer at `2xl`; sidebar rows, menu items and list rows at `md`.
- Inline code ink is `--code-ink`.
- Inside `[data-look="classic"]`: every changed token (palette, radius steps, pill and composer
  radii) resolves to its `main` value, in dark, light, and the dark vibrancy skin.
- The canvas carries `data-look="classic"` exactly when it shows Mission Control (including the
  grid paradigm) or the welcome screen, and never on Settings, Projects, Memory, a chat, or any
  other view.
- The Overview card replaces the toolbar icon cluster and the dock tab strip, lists every pane
  the dock offers, opens a pane on click, and keeps roving focus (arrows, Home, End).

## Unit Tests

- `src/designSystem.test.ts`
  - "locks the graphite and paper grounds": dark `#0b0b0c`, paper `#fbfbfa`.
  - asserts the fixed radius steps 6/10/14/18/24px.
  - asserts `ui/button` defaults to a pill.
  - asserts the classic scope restores every token `.dark` changed, at `main`'s values, and the
    radius steps at `main`'s multiplier values.
  - existing guards (palette classes, alpha washes, raw hex, one-off radii, blur) stay green.
- `src/components/palette.test.ts`: `--muted-foreground` passes 4.5:1 on `#0b0b0c`, `#141417`
  and `#18181b`; `--ring` and `--code-ink` pass 4.5:1 on `--background` and `--card`.
- `src/classicLook.test.ts`: `pinsClassicLook` is true for Mission Control, the grid paradigm
  and the welcome screen, and false for a chat, Settings, Projects, Memory, Usage and the rest.
- `src/components/SessionDock.test.tsx`: the Overview card lists every pane, opens it on click,
  and keeps arrow, Home and End navigation.
- Existing component tests that pin `rounded-lg` or `rounded-md` on changed primitives are
  updated to the new classes.

## Integration / Functional Tests

- `bun run typecheck` (or `tsc --noEmit`) passes.
- `bun run lint` passes, including the lint ratchets.
- Full `vitest` run passes with `NODE_OPTIONS=--no-experimental-webstorage`.
- `git diff main -- src/components/MissionControl.tsx src/components/missionControl src/missionControlSettings.ts`
  is empty, and the `Welcome` function body in `src/App.tsx` is unchanged.

## Smoke Tests

- `bun run build` succeeds and the emitted CSS contains the `[data-look=classic]` rules.

## E2E Tests

- Rendered screenshots at 1440 x 900, dark: welcome and Mission Control on this branch are
  pixel-identical to `main`; conversation, Overview card, changes pane, launcher, settings,
  projects, memory and usage show the new look. Paper screenshots show the new radii.

## Manual / cURL Tests

N/A for cURL: frontend only, no wire or protocol change.

Manual: open Bridge, check the welcome screen and Mission Control against `main` side by side,
then open a chat, the Overview card, Settings, Projects, Memory, the launcher and the usage
popover and compare them with the issue mockups.
