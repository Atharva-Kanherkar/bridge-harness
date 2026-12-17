# feat/cite-selected-text: test contract

Selecting text in a chat offers two actions: **Cite text** quotes it in the
composer, **Ask in side chat** opens a side chat with it.

## Functional Behavior

- S1. A non-empty selection in the transcript shows one bar with two labelled
  buttons, "Cite text" then "Ask in side chat".
- S2. The bar sits at the end of the selection, inside the window, also at the
  right and bottom edges.
- S3. Cite text puts the selection in the composer's reply banner, focuses the
  composer, clears the selection and sends nothing. A second Cite or Reply
  replaces the first.
- S4. The target carries the entry of the message that holds every selected
  word. A triple click, whose range ends at the start of the next row, still
  belongs to the row it was made in. Words from two messages carry no entry.
- S5. A selection over `REPLY_EXCERPT_LIMIT` is cut with the ellipsis line.
- S6. The agent is told it is a passage of the conversation, not "your earlier
  response": the words may be the person's own or tool output. Reply's own
  wording does not change. A cited prompt reads back as cited.
- S7. The banner and the card show cited words as they were drawn, so
  `snake_case` keeps its underscores.
- S8. Ask in side chat opens a side chat whose first message is the quote, as
  before.
- S9. Tab goes from the selection to Cite text, then to Ask in side chat. Enter
  and Space press them. The bar stays while focus is inside it.
- S10. Escape, a scroll of the transcript and a press outside hide the bar.
  Escape does only that. A scroll in another pane leaves it.
- S11. The bar waits for the mouse to come up, so a drag never selects the bar.
- S12. A read-only transcript shows no bar. Without `onCite` only Ask in side
  chat shows, without `onAskAside` only Cite text, without both no bar.
- S13. A collapsed or blank selection, and one outside the transcript (the side
  chat panel, the title), shows nothing.
- S14. A subagent's transcript does not offer Cite text: it has no composer.

## Unit Tests

- `src/replyTo.test.ts`: S4 (keeps or drops the entry), S5, S6.
- `src/components/SelectionActions.test.tsx`: S1, S3, S4, S9 to S13.
- `src/components/AgentConversation.reply.test.tsx`: S7.

## Integration / Functional Tests

- `src/App.reply.test.tsx`: S3 and S6 through to `submitInput`.
- `src/App.test.tsx`: S8 and S13, the cases that exist, with the new label.

## E2E Tests

- Headless Chrome on the mock app: S2 at four window edges, S4 with a real
  triple click, S9, S10, then cite, send, card, jump. Dark and light.

## Manual / cURL Tests

N/A. There is no HTTP surface in this change.
