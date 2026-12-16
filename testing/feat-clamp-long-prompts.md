# feat/clamp-long-prompts: test contract

A long prompt the person sent shows 8 lines in the chat, with a button for the
rest. Display only.

## Functional Behavior

- L1. A sent prompt that takes more than 8 lines shows exactly 8, the last one
  ending in an ellipsis, and a "Show more" button.
- L2. "Show more" shows the whole prompt and a "Show less" button, which folds it
  back to 8 lines.
- L3. A prompt of 8 lines or fewer shows no button and no ellipsis.
- L4. One long line that wraps past 8 lines folds the same way.
- L5. The button comes and goes with the width, folded or open.
- L6. Every long prompt starts folded, the newest one too. Each opens on its own.
- L7. The clamp covers the person's own words. A reply's quote card, an attached
  page chip and attached images show in both states.
- L8. Copy, fork, rewind and reply use the whole text in both states.
- L9. The still-sending bubble behaves the same.
- L10. The button works from the keyboard and has `aria-expanded`.
- L11. Folding a prompt that started above the screen brings it back into view.

## Unit Tests

- `src/components/ClampedText.test.tsx`: L1 to L5, L10, L11.
- `src/components/AgentConversation.test.tsx`: L6 to L9.

jsdom has no layout, so the tests give `scrollHeight` and `clientHeight` values.

## E2E Tests

- Headless Chrome on the mock app: count the drawn lines at two widths, open and
  fold, dark and light.

## Manual / cURL Tests

N/A. There is no HTTP surface in this change.
