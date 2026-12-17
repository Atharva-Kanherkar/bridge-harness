# fix/quiet-text-focus: test contract

A text field shows its focus with the caret. Only controls draw a focus ring,
and only for the keyboard.

## Functional Behavior

- F1. Clicking or typing in a text field changes no border colour, ring, outline
  or shadow. This covers the composer, the steer box, quick prompt, `Input`,
  `Textarea`, `InputGroup`, `SearchReveal`, the GitHub comment box, Settings
  search, the Notes search, capture box, copilot, captions and math editor, the
  Storage copilot, the microphone test and the trail title.
- F2. The same holds in the chat look and the app look, in dark and light.
- F3. Tab to a button, tab, switch, checkbox, radio, select or menu item still
  shows the 2px ring. So does a button inside a composer.
- F4. A mouse click on a button or a select shows no ring.
- F5. An invalid field keeps its red border, focused or not.
- F6. A read-only field has no caret, so it keeps the outline.

## Unit Tests

- `src/components/ui/textFocus.test.tsx`: the field primitives carry no focus
  ring or border in either look (F1, F2); invalid classes stay (F5); `Button`,
  `Checkbox`, `Switch`, `Radio`, `Select` and `RowButton` keep their ring (F3).
- The same file scans `src` for a focus ring or border on a frame around a text
  field, so a new one cannot come back.
- `src/components/ComposerPill.test.tsx`: the pill's form has no focus classes.

## E2E Tests

- Headless Chrome on the mock app: computed border, ring, outline and shadow of
  each surface before and after a click are equal; Tab shows the ring on
  buttons, including one inside the composer (F1 to F4, F6).

## Manual / cURL Tests

N/A. There is no HTTP surface in this change.
