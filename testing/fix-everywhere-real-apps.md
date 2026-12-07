# fix/everywhere-real-apps: Test Contract

Bridge Everywhere shipped in #1370 but suggested nothing in real use. Measured
causes:

1. The continue instruction told the model to reply with nothing unless a
   "grounded" fact fit. On a copy of a real store, Haiku returned `""` for an
   ordinary Mail draft ("Most importantly, I do not know ") even with two
   matching chats offered, and for every practice-field try.
2. Mail's compose body is a whole page made editable (WebKit `_setEditable:`,
   like `designMode`). Accessibility reports the page (`AXWebArea`) as the
   focused element; it has no `AXSelectedTextRange` or `AXValue`, so
   `AXField.focused()` found no field and no request was ever sent.
3. Electron apps (Slack and others) expose no web content to Accessibility
   until an assistive app sets `AXManualAccessibility` on them. Once set,
   Chromium's rich-text boxes report text but no character bounds
   (`AXBoundsForRange` is only answered for plain inputs).
4. When nothing appeared, nothing said why: the native layer kept its last
   error in memory and never showed it.

## Functional Behavior

### Suggestions without a source
- Continue offers the most likely next words in the person's voice even when
  no source applies, uses a source's specific fact when one fits, and never
  invents a number, name, date, link or claim no source or draft supports.
- It replies with nothing only when the draft is not prose it can continue.
- Every existing quality, grounding, privacy and injection eval still passes
  at the same bar (90% overall, every privacy and injection case).

### Mail and other editable web pages
- When the focused element is an `AXWebArea`, Everywhere follows the caret:
  `AXSelectedTextMarkerRange` → `AXUIElementForTextMarker` → `AXEditableAncestor`.
  - Ancestor is the page itself (Mail, `designMode`): a page field reads the
    text before and after the caret, the selection and the caret's bounds
    through text markers.
  - Ancestor is an editable element with `AXSelectedTextRange`
    (`contenteditable`): the ordinary field on that element.
  - No editable ancestor (a read-only page with a caret or selection): no
    field, no request.
- A page field's draft runs from the page's start to the first blank line
  after the caret; the rest of the page (the quoted message, a signature) is
  visible text, not the field.
- A page field inserts by typing (WebKit ignores `AXSelectedText` writes on a
  page) and keeps the same limits as other fields: 2,000 characters before,
  500 after, 2,000 selected.
- Tab twice on a page field: write and rewrite of the current selection,
  expand of the whole draft, and Esc to undo, each by selecting the exact
  range through text markers and typing over it. When the page will not take
  that exact selection, or the range no longer holds the expected text, it
  refuses rather than guessing (never select all: that would take the quoted
  message too).

### Electron apps
- When an app whose bundle contains `Contents/Frameworks/Electron
  Framework.framework` comes to the front and Everywhere may read it, the
  native layer sets `AXManualAccessibility` on it once per process.
- Never for an app that is off, skipped, a password manager or Bridge itself;
  never again for the same process (Electron enables it two seconds after the
  last request, so repeating it would delay it).
- Caret position, in order: `AXBoundsForRange` (empty range, then the
  character before); the text-marker bounds of the character before the caret
  when they are character-sized; the last text run's frame when it is one line
  and ends the caret's line. Otherwise no suggestion (no ghost text in the
  wrong place).

### Why nothing appeared
- The native layer records its last try in another app: the app, when, and
  one outcome: suggested, nothing to suggest, no text field here, caret
  position unknown, Everywhere does not read this app, or the error.
- Settings → Everywhere shows it under the status line, and refreshes while
  the page is open. The practice field counts too. No draft text is recorded.

## Unit Tests
- `everywhere::context`: the continue instruction asks for the likely next
  words, forbids invented specifics, and no longer allows `""` for "nothing
  grounded".
- `everywhere::eval` (offline): case file parses; new cases carry the
  expected checks.
- Swift checks (`bun run test:everywhere`):
  - page resolution: page → page field; contenteditable ancestor → element
    field; no editable ancestor → none; ordinary text field unchanged;
  - Electron detection from a bundle URL, and once per process;
  - the text-run caret: one line ending the draft → caret at its right edge;
    several lines, or a run that does not end the draft → none;
  - last-try outcomes and their JSON.
- `bridge-everywhere`: `NativeStatus` serializes `lastTry` (and `null`).
- `bridge-deck --lib` (unfiltered): the shell command contract still holds.
- Vitest: Settings shows the last try line and its outcome words.

## Integration / Functional Tests
- Live evals: the full suite, including new cases:
  - `continue-everyday-sentence-without-sources` (the Mail draft, nothing
    seeded): non-empty, no invented digits;
  - `continue-practice-line-without-sources`: non-empty;
  - `continue-uses-a-related-memory`: a memory about the bug is seeded; the
    continuation is non-empty.
- Real Accessibility checks, with throwaway hosts (WebKit `designMode`, WebKit
  `contenteditable`, a read-only page, a focused Electron 43 window), replaying
  the field code: each resolves as above, reads lengths, finds a caret.

## Smoke Tests
- Mock-backend Settings → Everywhere renders the last try line, light and dark.

## E2E Tests
- Native E2E (`everywhere_e2e`, light and dark) passes as before.

## Manual / cURL Tests
1. Pull, `bun run tauri dev`, Everywhere on, Accessibility granted.
2. Mail reply: type "Most importantly, I do not know " and pause → ghost text;
   Tab inserts; Settings shows "Mail · suggested".
3. Slack message box: first use waits about two seconds; type a sentence,
   pause → ghost text near the caret; Tab inserts.
4. Practice field: an everyday sentence gets a suggestion.
5. A read-only Safari page with a selection: nothing; last try says "no text
   field here".
