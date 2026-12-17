# fix-chat-options-popover-clip — Test Contract

## Functional Behavior

1. **No clipping by overflow ancestors**:
   - Opening the chat settings popover (`ChatOptionsControl`) portals the panel to `document.body` with `position: fixed` and `z-50`.
   - Even when the trigger sits inside `overflow-hidden` / `overflow-clip` / `overflow-auto` ancestors (e.g., `<main>` beside an open sidebar, or a narrow split pane), the entire popover renders unclipped within the viewport.
2. **Responsive horizontal sizing & positioning**:
   - Panel width is `min(320, max(0, viewportWidth - 16))` (8px viewport margin on each side).
   - Preferred horizontal anchor aligns with the trigger's left edge (`triggerRect.left`), clamped to `[8, viewportWidth - panelWidth - 8]`.
   - Shrinking the viewport below 336px narrows the panel to `viewportWidth - 16`; widening back above 336px restores the full `320px` width (no stale `offsetWidth` lock-in).
   - No horizontal overflow (`scrollWidth <= clientWidth`) inside the panel at any viewport width down to 280px:
     - "While running" row wraps cleanly if needed.
     - Model / Access source `dl` truncates long values without widening the panel.
     - Action `RowButton`s remain full-width, left-aligned, and wrap cleanly when narrow.
     - Status/error notices wrap cleanly.
3. **Responsive vertical sizing & flipping**:
   - Opens above the trigger (`side: "up"`, anchored via `bottom = viewportHeight - triggerRect.top + 8`) when space above fits the panel or exceeds space below, so dynamic content (e.g., save confirmation notice) grows upward without overlapping the trigger.
   - Flips below the trigger (`side: "down"`, anchored via `top = triggerRect.bottom + 8`) when space above is smaller than the panel height and space below is greater than space above.
   - `maxHeight` is clamped to the available vertical space on the chosen side (`above` or `below`), with `overflow-y-auto` so short viewports scroll cleanly inside the panel rather than overflowing off-screen.
4. **Live tracking across resizes & layout shifts**:
   - While open, the panel re-measures on `window` `resize`, `visualViewport` `resize`/`scroll`, ancestor `scroll` (ignoring scrolls inside the panel itself), and `ResizeObserver` on the trigger and its ancestors (sidebar toggle, split-pane resize, composer height change).
5. **Interaction & accessibility**:
   - Trigger uses the shared `Button` primitive (`variant="quiet"`, `size="icon-sm"`, `aria-label="Chat settings"`, `tooltip="Chat settings"`, `aria-haspopup="dialog"`, `aria-expanded={open}`).
   - Panel has `role="dialog"` and `aria-label="Chat settings"`.
   - Clicking the trigger toggles the popover open/closed.
   - Pressing `Escape` closes the popover and restores focus to the trigger button.
   - Clicking outside both the trigger and the portalled panel closes the popover; clicking inside the panel (e.g. toggling Steer/Queue or saving defaults) keeps it open.
   - Clicking navigation actions (`onContinue`, `onOpenDefaults`) closes the popover and invokes the callback.

## Unit Tests

Module under test: `src/components/ChatOptionsControl.tsx` (`src/components/ChatOptionsControl.test.tsx`):
- `offers both running modes inside the panel and marks the active one` — Steer / Queue segmented control renders inside the open popover with `aria-pressed` reflecting `settings.activeTurnInput`.
- `lays the actions out as full-width, left-aligned rows` — all action `RowButton`s render with `w-full` and `text-left`.
- `shows where the model and access came from on separate lines` — `dl` renders `Model` and `Access` terms with separate `dd` values.
- `computeChatOptionsLayout` pure math tests:
  - Normal desktop viewport: opens upward, left-aligned to trigger, `width === 320`, `bottom === viewportHeight - rect.top + 8`.
  - Near right edge: clamps `left` to `viewportWidth - width - 8`.
  - Near left edge: clamps `left` to `8`.
  - Very narrow viewport (`< 336px`, e.g. `280px`): shrinks `width` to `264`, sets `left` to `8`.
  - Near top edge with more room below: flips `side` to `"down"`, sets `top === rect.bottom + 8`, `maxHeight === below`.
  - Short viewport: clamps `maxHeight` to available space on the chosen side.
- DOM / portal integration tests:
  - Portals panel to `document.body` outside an `overflow-hidden` ancestor.
  - Recovers full `320px` width when viewport resizes from narrow (`280px`) back to wide (`1000px`).
  - Updates position when `window` `resize` fires while open.
  - Closes on `Escape` and restores focus to the trigger button.
  - Closes on outside `pointerdown` and stays open on inside `pointerdown`.
  - Closes when `onContinue` or `onOpenDefaults` is clicked.

## Integration / Functional Tests

- `bun run build` (`tsc -b && vite build`) passes with zero errors.
- `bun run lint` (`oxlint` design system & correctness ratchet) passes with zero new errors.
- `bun run test` (Vitest + Cargo test suite) passes.

## Smoke Tests

- `node scripts/check-composer-row.mjs` passes in Chromium and WebKit across all composer widths from `720px` down to `320px` with zero control overlaps.

## E2E Tests

- Playwright browser check against `/?preview=composer-row` (including an `overflow-hidden` sidebar-offset wrapper simulating `<main>` beside a 240px sidebar) across viewports `1280x800`, `768x600`, `440x600`, `360x600`, `320x500`, and short `800x260`:
  - At every viewport, clicking "Chat settings" opens a visible dialog whose bounding box is fully inside `[0, viewportWidth] x [0, viewportHeight]` with `>= 8px` margin (or fits viewport) and `scrollWidth <= clientWidth`.
  - Resizing live from `1280px -> 320px -> 1280px` while open keeps the popover unclipped and restores full width (`320px`).
  - Dark and light theme screenshots captured for PR verification.

## Manual / cURL Tests

N/A — no HTTP/cURL endpoints; verified via Vitest, `check-composer-row.mjs`, and Playwright screenshots.
