# fix-stable-chat-scroll: Test Contract

Issue #1664 (P2 of epic #1657, follow-up to #1658 and #1659). The text a
reader is on stays still while images, tools and replies arrive. The chat
moves by itself only while the reader follows the newest message.

## Functional behavior

### Following the newest message
- A reader at the bottom follows it: every new row and streamed line pins.
- Any upward scroll by the reader ends following at once, however small. The
  next streamed line does not pull them back.
- Following resumes when the reader comes back to the bottom, by scrolling or
  with the jump button. Scrolling down to within a line or two (32 px) counts,
  so a growing reply can be caught; a small adjustment further up does not.
- Sending a message follows it, from wherever the reader was. Following now
  ends on small scrolls too, and one's own message must not land off screen.
- A scroll Bridge makes itself never ends or starts following.
- The bottom is kept when the scroller changes size (the window, a side pane,
  the message box growing as the reader types), whether or not a turn runs.
- Opening or closing something in the chat (an activity group, a tool's
  output, a `<details>`) while following holds what was clicked where it is.
  When its content still fits, following goes on; when it pushes the newest
  message off screen, following ends and the jump button shows.

- The browser cutting the scroll offset is not the reader scrolling. It does so
  when the transcript gets shorter, and WebKit also in the middle of a commit
  that swaps rows. Following goes on, and a reader further up keeps their row.

### Reading further up
- The first row on screen and its offset stay within 2 px, on every painted
  frame, while: an earlier page lands, an image decodes, a diagram draws, a
  visual reports its height, the window is resized, a group above opens.
- Leaving a chat and coming back puts the same row at the same offset, on the
  first painted frame that shows it, when the layout still allows it. When the
  row itself was joined to an earlier one meanwhile, the row under it is held.

### Space for content that arrives late
- An attached image takes its final height from the first frame: its size is
  read from the image's own header, with no decode. A format whose header is
  not read falls back to today's behavior.
- A diagram drawn before comes back drawn, at its full height, with no
  placeholder in between. The cache is bounded and keyed by source and colors.

- A visual seen before keeps its height while its page draws itself again. A
  page that is really shorter now takes its new height a moment later.

### Entrances and reduced motion
- Rows restored by a switch, an earlier page or the mounted window appear at
  full opacity and in place on their first painted frame.
- Only a row that arrives in the open chat rises in.
- Under reduced motion nothing in the transcript fades, slides or grows: a new
  row and an opened group are at their final state on their first painted
  frame, and no scroll is animated.

## Test list

### Real browsers (CI, `scripts/bench/chat-switch/steady.mjs`)
Chromium and WebKit, against `bridged` and the built app. Every check reads
the page after each painted frame and reports the largest movement. It runs
on the merge base and on the branch; only the branch must pass.
- `nudge`: at the bottom with replies streaming, three small wheel moves up.
  The reader is not pulled back. Wheel down to the bottom: following resumes.
- `resize-bottom`: idle at the bottom, narrower, shorter, then back.
- `composer`: idle at the bottom, the message box grows by several lines.
- `open-following`: replies streaming, open a group; its toggle stays put.
- `open-reading`: open and close a group halfway up; per frame.
- `media`: scroll through images, diagrams and visuals, stop at each: the row
  on screen holds, and no row changes height after it is first painted the
  second time it is seen. Images hold from the first time.
- `page`: an earlier page lands above the reader.
- `return`: leave halfway up a chat, come back; first painted frame on.
- `entrance`: no restored row below full opacity or shifted.
- `reduced`: the same with reduced motion, for new rows and an opened group.

### Component (Vitest, jsdom)
- Following ends on a small upward scroll and survives the app's own scrolls.
- Following resumes at the bottom.
- A scroller resize at the bottom of an idle chat pins again.
- A click on a toggle pauses following; content that fits resumes it.
- A remembered row that was joined to an earlier one reopens at the same place.
- Sending from further up follows the new message.

- With rows swapped and the offset cut in between, a reader at the bottom stays
  there, and one near the bottom keeps their row and is not made to follow.
- A visual that mounts again holds its height through a shorter first report.

### Unit (Vitest)
- Image size from PNG, JPEG (with metadata first, and rotated by EXIF), GIF
  and WebP headers; damaged, cut short, SVG and unknown data give nothing.
- The diagram cache is bounded and distinguishes colors.

## Evidence
- Before and after recordings and screenshots, light and dark, in the PR.

## Out of scope
- Whole-window rubber-banding (#1655).
- Wire changes.
