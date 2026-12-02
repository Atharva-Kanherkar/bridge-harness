# fix/chrome-text-selection — Test Contract

A double click on empty chat canvas, on the composer placeholder, or on other
UI chrome must not paint a text-selection highlight. Content people read, copy
or edit stays selectable.

## Functional Behavior

Policy: chrome is non-selectable by default; content opts back in.

- The app shell root (`.u-app-shell` in `src/App.tsx`) carries `select-none`.
  Everything inside it that does not opt in (labels, headings, buttons, chips,
  toolbars, the composer controls row, the row under the composer, empty
  canvas) cannot start or show a selection.
- Editing surfaces always stay selectable, whatever their ancestors say. A
  base-layer rule in `src/index.css` sets `user-select: text` on `input`,
  `textarea`, `[contenteditable]` (except `contenteditable="false"`),
  `.cm-editor` (CodeMirror, read-only included) and `.note-editor`.
- Content surfaces opt in with `select-text`:
  - transcript user bubbles (`BUBBLE`, sent and optimistic)
  - rendered markdown (`Markdown` root `.md`: assistant replies, reasoning,
    subagent output, PR bodies, anywhere markdown is shown)
  - tool output (`CappedOutput` `<pre>`), command wells (`WELL`)
  - `CommandOutput` blocks
  - diffs (`PatchView`: transcript patches, Changes panel, file diffs); the
    line-number gutter stays `select-none`
  - transcript error cards (the error text people paste into issues)
  - observability transcript pane stream, entries and export path
  - alert messages (`AlertDescription`), since error text in alerts is what
    people paste into bug reports; alert titles stay chrome
- The composer's invisible height mirror and its suggestion overlay carry
  `select-none`, so the placeholder text they hold can never be part of a
  selection. The composer `textarea` keeps native selection (explicit
  `select-text`).
- The floating aside chat (rendered in a dialog portal, outside the shell)
  gets `select-none` on its root so it behaves like the docked one; its
  transcript and composer opt back in the same way.
- Buttons inside content (copy, quote, retry) stay `select-none` (the
  `Button` primitive already sets it).
- Terminal (xterm draws its own selection), dialogs (portaled outside the
  shell) keep their current behavior.

Edge cases:
- Empty composer: the placeholder appears only in the textarea's native
  placeholder and the `select-none` mirror; neither can be highlighted.
- Composer with text: double click, triple click, drag and Cmd+A select the
  typed text.
- Double click on whitespace between two messages selects nothing.

## Unit Tests

- `src/components/ComposerPill.test.tsx`
  - `keeps the height mirror and suggestion overlay out of text selection`:
    mirror and overlay carry `select-none`; the textarea does not carry
    `select-none` and carries `select-text`.
- `src/components/AgentConversation.test.tsx`
  - `lets people select message text but not the chrome around it`: user
    bubble and assistant markdown carry `select-text` (directly or via the
    nearest ancestor with a select class); tool output and error card text
    resolve to `select-text`; action buttons resolve to `select-none`.
- `src/components/Markdown.test.tsx`: the `.md` root carries `select-text`.
- `src/components/DiffView.test.tsx`: the patch body carries `select-text`
  and the gutter stays `select-none`.
- `src/components/ui/selection.test.tsx`: `Button`, `RowButton` and
  `BlockAction` labels resolve to `select-none` inside `select-text` content;
  `AlertDescription` resolves to `select-text` inside a `select-none` shell.
- `src/designSystem.test.ts`: `index.css` base layer keeps the editing
  surface rule (`input`, `textarea`, `[contenteditable]`, `.cm-editor`,
  `.note-editor` -> `user-select: text`).

## Integration / Functional Tests

- `src/App.test.tsx`: `makes chrome non-selectable by default at the shell
  root`: after mounting the real App, `.u-app-shell` carries `select-none`,
  and an open chat's composer textarea does not carry `select-none`.
- `src/components/AsideChat.test.tsx`: the floating aside root carries
  `select-none`; its composer textarea does not.

## Smoke Tests

- `bun run build` is green.
- `bun run lint` is green (no ratchet increase).
- Focused vitest suites above pass, then `bun run test` (vitest part) in CI.

## E2E Tests

Real browser, real App, sandboxed `bridged` (web-link), Playwright WebKit
(the WKWebView engine) and Chromium:

1. Open a chat with at least one user message and one assistant reply, composer
   empty.
2. Double click empty canvas (gap between last message and composer, margin
   beside the composer): `getSelection().isCollapsed === true`.
3. Double click the composer placeholder area: no selection outside the
   textarea (`isCollapsed` true, and `textarea.selectionStart ===
   selectionEnd`).
4. Double click the composer controls row and the row under the composer:
   `isCollapsed === true`.
5. Type `hello world` in the composer; double click a word selects it
   (`selectionEnd - selectionStart > 0`); Cmd/Ctrl+A selects all of it.
6. Double click a word in an assistant reply and in a user bubble: selection
   is not collapsed and its text is that word.
7. Before/after screenshots of the double-click-on-empty-canvas case, dark and
   light.

## Manual / cURL Tests

N/A for cURL (no API change). Manual in `bun run tauri dev`:
- Repeat the E2E steps 2 to 6 in the desktop window.
- Notes editor: double click a word selects it.
- Changes pane diff: drag-select a code line.
- Terminal pane: drag-select output (xterm selection) still works.
