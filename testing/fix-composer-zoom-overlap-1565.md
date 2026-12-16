# fix/composer-zoom-overlap-1565: Test Contract

Solves issue #1565: after Cmd+ zoom (or in any narrow window) the composer's
controls row overlaps itself in a chat without the model picker (an imported
chat): "Claude" is drawn over the access chip, and the access controls run into
the paperclip. The row must give way by truncating or collapsing labels, never
by painting one control over another.

Locked before implementation. Requirements changes amend this file first.

## Functional Behavior

### The leading group never overflows
- The plain harness label shown in place of the model picker (the no-picker
  branch, `composerHasModelPicker === false` in `App.tsx`) truncates with an
  ellipsis instead of spilling onto the next control. Its wrapper can shrink to
  less than the label's full width without the text leaving it.
- The no-picker label is one shared component, used by `App.tsx` and by the
  layout preview, so the preview measures exactly what the app renders.

### Labels collapse in a narrow composer (`@max-md/composer`, under 28rem)
- The access chip in the composer row ("Full access" / "User approval") shows
  only its shield icon and chevron. Its accessible name stays
  "Access: Full access" / "Access: User approval", and its tooltip names the
  mode.
- The same access control inside the model picker's popover footer keeps its
  full label at every composer width (the popover sits inside the composer's
  container, so the collapse must be opt-in, not a blanket container rule).
- The voice recovery button ("Set up voice" / "Retry voice") becomes an icon
  button. Its accessible name stays "Set up voice" / "Retry voice", and it still
  runs the same action.
- Existing collapses keep working: "Tools" and the picker's harness word hide.
- Anything still needed to fit the floor width below (for example a smaller
  breakpoint) collapses or hides only text or secondary chrome, never attach,
  voice, Send/Stop, or the access mode itself.

### Wide composers are unchanged
- At 28rem and wider, every label shows as it does today: "Full access",
  "Tools", "Set up voice", the harness word in the picker.

### Required no-overlap range
- For composer widths from 300px to 720px, in both the picker and the
  no-picker composer, with the "Set up voice" button present:
  - no two controls in the row intersect (bounding boxes, 0.5px tolerance);
  - every control sits inside the composer's box horizontally;
  - no label's text overflows its own control.
- 300px is the composer at the 420px minimum window zoomed to 125%
  (336 CSS px window, minus the composer's 16px side margins).

## Unit Tests

Vitest + jsdom (class and DOM contract only; jsdom does no layout).

- `ComposerPill.test.tsx`
  - `ComposerHarnessLabel` renders the harness name in a truncating, shrinkable
    box (`min-w-0`, `truncate`).
  - the existing "keeps attach, mic and Send on the model chip's row" test is
    kept, updated only where this change alters the asserted classes.
- `AccessControl.test.tsx`
  - with `collapseLabel`, the visible label carries `@max-md/composer:hidden`,
    the accessible name is unchanged, and the tooltip names the mode;
  - without it, the label has no container-query class (the popover footer
    case).
- `VoiceControls` / `ComposerPill.test.tsx` voice recovery tests
  - the recovery button keeps text "Set up voice" / "Retry voice" and its
    action; its text span hides under `@max-md/composer` and an icon shows
    instead; the accessible name is the full label.
- `DesignSystemPreview`-style smoke for the new preview: it renders both
  composers without throwing.

## Integration / Functional Tests

- `App.tsx` passes `ComposerHarnessLabel` for the no-picker branch and an
  access control with `collapseLabel` in the row, while the picker footer's
  access control has no `collapseLabel`. Covered by the type check and the
  unit tests above; full `vitest run` stays green.

## Smoke Tests

- `bun run lint` (ratchet) passes with no new violations.
- `bunx tsc -b` passes.
- `bun run dev`, open `/?preview=composer-row`: both composers render, with the
  width slider moving them through the range.

## E2E Tests

Browser-level layout check, because vitest/jsdom does no layout:

- `scripts/check-composer-row.mjs` starts Vite (or uses `--url`), opens
  `/?preview=composer-row`, and for each case (picker, no-picker) and each
  width from 720px down to 300px in 4px steps measures the row's controls and
  asserts the three no-overlap rules above. Runs in Chromium and WebKit
  (WKWebView is what the macOS app uses).
- It must FAIL on current `main`'s layout (verified by running it with the fix
  reverted) and PASS with the fix.

## Manual / cURL Tests

- N/A for cURL: no network surface.
- Manual: `bun run dev`, open the mock app, open a chat, zoom the browser to
  110% and 125% in a ~900px window: the row shows no overlap.
- Before/after screenshots of the no-picker composer at 428px from the preview
  are attached to the PR.
