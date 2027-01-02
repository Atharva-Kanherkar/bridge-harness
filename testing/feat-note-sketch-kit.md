# feat/note-sketch-kit: Test Contract

When an agent explains something in a note it draws it with Bridge's own pen: ink on warm paper, a
title that says the point, one accent color. The block holds only a short `sketch(...)` call; the
pen (`shared/interactive/sketch-kit.js`) draws it and checks it. The old `diagram` figure, dots
joined by lines on a grid, is no longer offered to agents.

## Functional Behavior

### The pen
- A block whose source calls `sketch("...")` gets the pen in its document: in the app, on a shared
  page, in an export and in the picture `notes_html` checks. Any other block's document is the same
  byte for byte. Rust and TypeScript use one pattern to decide and one file to draw.
- The saved note keeps the call. The same call always draws the same picture.
- The pen makes no network request: its two fonts are inside it.
- Colors come from the theme variables and one accent. All text can be read in light and dark.
- The picture is 592 wide and as tall as what is drawn. In a narrow column it scrolls sideways
  before its smallest text goes under 9 px.
- Several arrows between the same two boxes run side by side.
- A screen reader gets the title, the line under it, and what joins what.

### The check
Each of these is a console error that starts with `sketch:` and says how to fix it: boxes that
overlap, words wider than their box, a box too low for its words, anything outside the picture, an
arrow without room, an arrow through a box, a label or remark on a box or on other words, two arrows
on one line, more than two accents, a label on the edge of a box its arrow passes, an arrow through
words, a box on the edge of the box around it, an unknown icon or tone. The guide's example reports
nothing.

### The guide
- `notes/sketch-guide.md` is part of the `notes_html` description, under 2,600 characters, and names
  only functions and icons that exist.
- "Draw" and "sketch" mean a sketch. `notes_draw` (Excalidraw) is for a drawing the person wants to
  edit by hand, or a page that already has one.

### Search
- The words in a sketch are found by search and shown by `notes_read`; its settings are not.

### The retired figure
- No prompt, skill, template or docs page tells anyone to write a `diagram` block.
- Chats and notes that already hold one still draw it, in the app, on the web and on the phone.

## Tests
- `src/components/interactive/sketch.test.ts`: the pen, one broken sketch for each check, the
  reference picture as SVG text, contrast in both themes, the guide's names.
- `bridge-core`: `html_render::tests::a_block_gets_the_pen_only_when_it_draws_a_sketch`,
  `notes::sketch::tests`, `notes::evals::sketch` (the grader), `mcp_apps::notes_tools`, `prompts`.
- Live, not in CI: `notes::evals::sketch::live_sketch`, 12 requests that should become a sketch and
  6 that should not. Gate: 11 of 12 and 6 of 6, or 9 of 12 on a small model.
- Live: `scripts/drawing-bench/judge.mjs <before> <after> --sketch`, a blind comparison.
