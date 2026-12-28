# feat/cite-several-passages: test contract

One message can cite several passages. Cite text adds a passage to a list
above the composer; it no longer replaces the one already there.

## Functional Behavior

- C1. Cite text on passage A, then on passage B, shows both rows above the
  composer, A first. (`App.reply.test.tsx`)
- C2. Each row has its own ✕. Removing A leaves B and the typed words.
  (`App.reply.test.tsx`)
- C3. Citing the same passage of the same message twice adds nothing. Reply on
  a whole message takes the place of an earlier Reply and never removes a
  cited passage. (`replyTo.test.ts`)
- C4. Each passage keeps the 1,500-character excerpt limit. The quotes in one
  message total at most `REPLY_TOTAL_LIMIT` (6,000). A citation past it adds
  nothing, the banner says why, and the existing ones stay. (`replyTo.test.ts`)
- C5. The prompt carries one marker and quote block per target, in order, with
  no blank line between blocks, then a blank line and the person's words. One
  target gives exactly the old prompt. (`replyTo.test.ts`)
- C6. A stored prompt reads back to the same list and words, including old
  single-quote prompts and words that start with `>` or look like a marker.
  A seeded generator checks 500 random lists. (`replyTo.test.ts`)
- C7. The sent bubble draws one card per target. A card with an entry jumps to
  its own message. Copy gives every quote, then the words.
  (`AgentConversation.reply.test.tsx`)
- C8. Switching chats keeps each chat's list with its draft. A failed send puts
  its list back first, without duplicates, beside targets chosen while it was
  in flight. A send consumes only the targets it carried.
  (`composerDrafts.test.ts`, `App.reply.test.tsx`)
- C9. Escape in an empty composer clears the whole list. (`App.reply.test.tsx`)
- C10. Past four rows the banner scrolls, so it never pushes the composer off
  screen.

## Out of scope

A comment on each citation, inline chips inside the composer text, and citing
text from another chat.
