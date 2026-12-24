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

### Labels collapse in tiers, by the composer's own width

Amended after measuring (step 2): one `@max-md` breakpoint is not enough. With
"Set up voice" showing, an imported chat's row needs about 660px to show every
label, and the picker's chip ran its " · High" past itself up to 528px. The
row's text gives way in this order, each tier keeping the ones above it:

| Composer width | What collapses |
|---|---|
| under 42rem (672px) | "Set up voice" / "Retry voice" becomes an icon button; the row's access chip shows only its shield and chevron |
| under 36rem (576px) | the word on the send button of a running chat ("Steer", "Queue") hides |
| under 32rem (512px) | "Tools" hides (was 28rem); the picker's harness word (was 28rem) and its chip's effort (was 24rem) hide, because Stop and "2 off" take their room |
| under 28rem (448px) | the context ring's percentage hides; the row's access and Tools chevrons hide; "off" after the count of tools hides |
| under 24rem (384px) | the voice recovery button hides (the mic stays, and its tooltip says why it is off) |
| under 22rem (352px) | the picker's chevron and the divider after it hide; the gaps between the trailing controls (attach to send) halve |

- Accessible names never change: "Access: Full access" / "Access: User
  approval", "Set up voice" / "Retry voice", "Tools: ...", "Context window: N%
  used", the model chip's full name with effort. Collapsed controls keep a
  tooltip that names them (the access chip's tooltip names the mode).
- The access control inside the model picker's popover footer keeps its full
  label and chevron at every composer width. The popover sits inside the
  composer's container, so the collapse is opt-in (`collapseLabel`), not a
  blanket container rule.
- Attach, the mic, Send/Stop, the access mode, Tools, chat settings and the
  context gauge are never hidden.

### Wide composers are unchanged
- At 42rem (672px) and wider, every label shows as it does today: "Full
  access", "Tools", "Set up voice", the context percentage, the effort, the
  harness word in the picker.

### Required no-overlap range
- For composer widths from 320px to 720px, in both the picker and the
  no-picker composer, with the "Set up voice" button present:
  - no two controls in the row intersect (bounding boxes, 0.5px tolerance);
  - every control sits inside the composer's box horizontally;
  - no label's text overflows its own control.
- 320px (20rem) is the floor because the row's controls at their smallest
  (attach, context gauge, mic, Send, chat settings, Tools, access, model slot,
  with their gaps) need about that much. Amended from 300px: below 320px an
  imported chat's harness label, already truncated to nothing, keeps its
  10px padding and its empty box touches the access chip by up to 7px.
  320px covers the 420px minimum window up to 115% zoom (a 365 CSS px window,
  where the sidebar is a drawer, leaves a 333px composer).

## Unit Tests

Vitest + jsdom (class and DOM contract only; jsdom does no layout).

- `ComposerPill.test.tsx`
  - `ComposerHarnessLabel` renders the harness name in a truncating, shrinkable
    box (`min-w-0`, `truncate`).
  - the existing "keeps attach, mic and Send on the model chip's row" test is
    kept, updated only where this change alters the asserted classes.
- `AccessControl.test.tsx`
  - with `collapseLabel`, the visible label carries `@max-2xl/composer:hidden`
    and the chevron `@max-md/composer:hidden`, the accessible name is
    unchanged, and the tooltip names the mode;
  - without it, neither carries a container-query class (the popover footer
    case).
- `ComposerPill.test.tsx` voice recovery tests
  - the recovery button keeps text "Set up voice" / "Retry voice", its action
    and its accessible name; its text hides under `@max-2xl/composer` with an
    icon shown instead, and the button hides under `@max-sm/composer`.
- `ChatToolsControl.test.tsx`: the "Tools" word hides under `@max-lg/composer`
  and the chevron under `@max-md/composer`.
- `ContextRing.test.tsx`: the percentage hides under `@max-md/composer`; the
  accessible name keeps the percentage.
- `ChatModelControl.test.tsx`: the effort suffix hides under
  `@max-lg/composer`; the accessible name keeps the effort.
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
  width from 720px down to 320px in 4px steps measures the row's controls and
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
