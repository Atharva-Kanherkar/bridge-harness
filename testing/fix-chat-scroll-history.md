# fix-chat-scroll-history: Test Contract

Scrolling up a long chat stopped at the top of its newest 1,500 entries, the
snapshot window. The rest of the chat must page in as the reader nears the
top, with a visible loading state, and without moving the reader.

## Functional behavior

- A chat longer than the snapshot window scrolls all the way to its first
  message. No "kept in history but not rendered here" notice in the main chat.
- When the reader is within three screens of the top of what is mounted and
  more history exists, the next page (400 entries) is requested once.
- While more history exists or a page is in flight, skeleton rows sit above
  the oldest row (the existing "Loading earlier messages" region). The head of
  the chat (`leading`) appears only once the real first entry is mounted.
- A page landing above the reader keeps the row they were reading at the same
  offset, whether the transcript was windowed (hydrating) or fully mounted (a
  chat reopened at a remembered offset).
- A failed page shows "Couldn't load earlier messages." with Try again, and is
  not retried behind the reader's back.
- Pages follow the entry's own branch. Sibling branches never appear.
- A live chat whose snapshot window slides forward keeps every held page
  connected to the window: no gap, no rows vanishing above the reader.
- Switching chats drops a page that arrives for the chat the reader left.

## Wire contract

- `sessions/get_earlier_entries { sessionId, beforeEntryId, limit? }`
  returns `{ entries (oldest first, ending at beforeEntryId's parent),
  hasMore, trimmedPayloads }`. `limit` defaults to 400, clamps to 1..=1500.
  Unknown fields are rejected. Same payload budget and trim ladder as the
  snapshot. Protocol 1.75, additive over 1.74.

## Tests

- Rust `store::tests::earlier_*`: paging to the root without gaps, sibling
  isolation, unknown/foreign entry ids, limit clamp, trim ladder under budget.
- `protocol_mirror`: `GetEarlierEntriesResult` mirrors the core DTO.
- `handshake::tests::earlier_entries_are_additive_over_1_73`.
- `src/earlierHistory.test.tsx`: anchor, merge, paging, single flight, sliding
  window, empty page, failure and retry, session switch, foreign window.
- `AgentConversation.history.test.tsx`: notice replaced, request gated on
  hydration, rows kept mounted when a page lands, retry, head after the end.
- `AgentConversation.scroll.test.tsx`: near-top trigger, parked-at-top trigger,
  compensation when a page lands above a fully mounted transcript.
- Live: scratch `bridged` with a seeded 2,200-entry chat, web client in
  headless Chromium, scroll to the top until the first message renders.
