# perf-virtualize-transcripts: Test Contract

Issue #1659 (P1 of epic #1657, follow-up to #1658). A long chat keeps only
the rows near the reader in the page. Everything else is a blank block of the
same height, so the DOM grows with the window, not with the history.

## Functional behavior

### Window
- The transcript is already cut into blocks of rows with stable keys
  (`src/transcript/blocks.ts`). Blocks are smaller: 16 rows, down from 40.
- With real layout, only the blocks that meet the viewport plus an overscan
  above and below it are mounted. Each run of other blocks is one spacer whose
  height is the sum of those blocks' heights, so the scroll height and the
  scrollbar stay what they would be with everything mounted.
- The overscan is at least one viewport each side. A block is unmounted only
  once it is well past the overscan, so a small scroll back and forth does not
  mount and unmount the same block.
- Mounted rows stay proportional to the viewport plus overscan as pages load:
  with 1,000 rows held, the page holds a few blocks, not 1,000 rows.
- A block that leaves is unmounted whole: its rows leave at once, with no exit
  animation. A block that comes back mounts without an entrance animation.
  New rows at the tail still rise in as today.
- New rows at the tail mount in the commit that brings them when the window
  reaches the tail, so a reader at the bottom never sees a blank strip.
- Rows are in document order; spacers are `aria-hidden` and hold no content.

### Heights
- Each mounted row is measured (a ResizeObserver, plus a read on mount). A row
  that draws nothing counts as zero, gap included.
- Heights are kept per chat and density by row key, in a bounded module cache,
  so a chat reopened or a block coming back uses real heights. A row never
  measured uses the average of the chat's measured rows.

### The reader's place
- WebKit has no scroll anchoring. Whenever the layout above the reader moves
  (a block mounting with a real height that differs from its estimate, an
  image decoding or code highlighting above, a window resize, rows trimmed
  above), the first row on screen is put back where it was before paint.
- Only a row on screen is held. Over a spacer there is nothing to hold, and
  the next row that mounts there is held from then on.
- Putting the row back never stops a smooth scroll in flight (the Home or page
  keys, a scroll the app animates). While the reader scrolls, the move goes
  into the spacer on top instead of the scroll offset, and the first block
  stays in that spacer; when the scrolling stops, the spacer goes back to its
  rows' heights and the offset holds the row. Stopped at the top edge, the
  reader gets the chat's first rows.
- Expanding or collapsing a group on screen leaves that group where it is.
- A reader at the bottom stays at the bottom: live rows still pin, and layout
  that moves above them does not push them off the bottom.
- Reopening a chat at a remembered row mounts that row's block and places it;
  it does not mount the whole history.
- Earlier pages and trims keep the behavior #1658 added.

### What the reader is using stays mounted
- The block holding keyboard focus stays mounted while focus is in it.
- A text selection keeps both of its ends and every block between them
  mounted, so copying it copies all of it.
- A jump to an entry (search, a reply card, recall) mounts the entry's block
  in the same commit. When that block was outside the mounted window, it is
  centred at once, so the smooth scroll that follows does not cross blank
  space. Find still reports an entry outside the loaded history as not found.

### Only with real layout
- Without ResizeObserver or rows that measure (jsdom, a hidden pane), the
  transcript behaves exactly as before: it opens on its newest rows and
  hydrates the rest in idle slices.
- Once real layout has been seen, the whole held history is the scroll height
  from the first commit and idle hydration slices stop.

## Test list

### Unit (Vitest, node)
- Planning: the window covers viewport plus overscan from measured and
  estimated heights; keeps the current window inside the tolerance; jumps to
  a new window outside it; extends to the tail when the window reaches it.
- Spacers: a run's height is the sum of its rows' heights with gaps, minus one
  gap; rows that draw nothing add nothing; an empty run draws no spacer.
- Kept blocks (focus, selection range, jump target, the row on screen) are
  mounted even when outside the window.
- Height cache: bounded, keyed by chat and density, average of measured rows
  as the estimate.

### Component (Vitest, jsdom)
- Without layout every row mounts as before (existing tests unchanged).
- With layout stubbed (row and scroller rectangles, ResizeObserver): a long
  chat mounts a bounded number of rows; scrolling to the top mounts the head
  and unmounts the tail; spacers keep the scroll height; a remounted block
  has no entrance animation; a focused row's block and a selection's blocks
  stay mounted; a highlighted entry outside the window mounts and is centred.

### Real browsers (CI, Playwright, Chromium and WebKit)
Against `bridged --listen` and the built app on the bench fixture:
- With about 600 rows held, mounted rows stay under a bound.
- A smooth scroll to the top from halfway down reaches at least the screens
  near the top where older history is fetched.
- Resizing the window keeps the row on screen within 2 px.
- Expanding and collapsing a group on screen moves it by at most 1 px.
- Search jumps to an entry outside the mounted window and shows it on screen.
- A focused button stays focused and connected after scrolling far away.
- A selection keeps its text and stays connected after scrolling far away.
- At the bottom with a writer appending, the reader stays at the bottom.

### Bench (CI, base against head)
- With about 100 and about 1,000 rows held: mounted rows, DOM nodes, JS heap,
  frame times and blank frames while sweeping through the chat.
- The #1658 trim check and switch scenarios still run; the trim check also
  reports frame times while the chat grows.

## Out of scope
- Event reduction and streaming work (#1660).
- Refreshing only changed sessions (#1661), prefetch (#1662), file lists (#1663).

## Review amendments

- A scroll that lands over a spacer remembers no row; once the rows under the viewport mount, the row on screen is remembered (read position and `READING_FROM`), so history retention and reopening keep it. Webview check `retain`.
- The blocks either side of the focused block stay mounted, so Tab and Shift+Tab from the last or first control drawn move into the next row instead of leaving the transcript. Webview check `tab`.
- A row that is not one entry (an activity group, a raw-event group, a fan-out's trailing row) names an entry for retention in `data-anchor-entry`, its first entry; a row with none names the next entry below it. A reader on a collapsed group no longer leaves `READING_FROM` empty. `data-entry-id` is unchanged, so selection actions still find no single owner in a group.
- A block the window mounts for the first time (history the reader scrolls to) mounts without an entrance animation; only a block new to the chat rises in.
- While the window swaps blocks, the content keeps a minimum height of what it was, lifted when the commit settles: WebKit clamps the scroll offset at a layout read mid-commit, after the leaving blocks are removed and before the arriving ones are inserted. Webview checks `pinned`, `focus`, `jump` in WebKit.
- The floor is also set on every scroll (not on a window resize), so a commit a scroll sets off elsewhere (history retention trimming above a reader who came down to the newest message) cannot clamp either. It lifts at the next commit, or 600 ms after the scrolling stops.
- Any mounted row changing height holds the reader's row, from the rows' own observer: a change the transcript's total height does not show (one row shrinking as another grows) moved the reader's row 47 px in WebKit on a resize.
