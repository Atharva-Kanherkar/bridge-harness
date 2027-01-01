# feat-access-signal

Full access is the usual mode, so its words should not take up the composer
row in every chat. But a person must learn at least once that agents act
without asking.

## Functional behavior

- Under Full access the composer's access control is only its shield.
- Until a message has been sent under Full access, it also says "Full access ·
  agents act without asking". Sending folds the words into the shield.
- The answer is kept on this computer (`bridge.access.fullNoticed.v1`), so
  later chats and windows start folded. Without storage it lasts the visit.
- Choosing Full access in the menu brings the words back until the next send.
- User approval always shows its name.
- In a composer under 32rem (512px) there is no room for words, so only the
  shield shows in either mode.
- The menu opens beside the shield and never covers it.
- A failed send, a local command, or a send under User approval does not count.
- The accessible name ("Access: Full access") and the tooltip never change.
- With reduced motion the words disappear without the fold.

## Tests

- `AccessControl.test.tsx`: shown, folded after a send, folded in a later
  window, User approval named, words back after choosing Full access.
- `App.deferNewChat.test.tsx`: the first message of a new chat settles it.
- `scripts/check-composer-row.mjs`: no overlap from 320px to 720px with the
  words shown, folded, and naming User approval.
