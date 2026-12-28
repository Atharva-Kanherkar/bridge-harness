# feat/memory-story: Test Contract

The Memory screen, organized like Settings, where each memory tells its story:
what you said, in which chat, and which chats knew it later. Locked before
implementation.

## Backend

### `memory/get_memory_story {recordId}`

- `source` is the chat the memory came from, and `said` the person's own
  message its rationale cites, shortened when long. `said` is absent when no
  message is cited, when the message holds a secret, or when the chat is gone.
- `chats` are the top-level chats whose packet carried the memory, newest
  first, at most 20. `chatCount` counts all of them.
- An edited memory keeps the words and the chats of the versions it replaced.
- The source chat, workers and incognito chats are never listed.
- An id spelled inside another memory's text is not a match.
- A deleted or unknown id is refused.

### `memory/get_new_chat_memories`

- Runs the same selection as a real packet, for a chat in no repository.
- Writes nothing: no audit row and no use.
- With memory in new chats off, `enabled` is false and `items` is empty.

Protocol 1.144, additive over 1.143.

## Screen

- Four tabs: Memories, Taste, Activity, Settings. A tab's count is what waits
  for the person, never a total.
- Memories has a rail: Learned from chats, New chats know, Waiting for you,
  About you, About your projects, Retired. Under 760 px the rail is a dropdown.
- One memory opens at a time, in place. Its story loads when it opens.
- A chat name in a story opens that chat.
- Search covers every saved and waiting memory, yours and every project's, on
  every page, and matches the text and the name of the source chat.
- Forget hides the row at once and offers Undo for 5 seconds. The delete is
  sent when the time ends, when another memory is forgotten, or when the
  screen closes. Undo sends nothing.
- Everything the old screen did stays: add, edit, move, approve and reject one
  or many, clean-up suggestions, the full notice, modes, memory model,
  retention, nightly clean-up with undo, work sessions, summary, taste rules
  with team rules, playbooks, rule files, sharing and learning from a chat.

## Motion and alignment

- Opening a row never changes the size, weight box or line breaks of its text.
- Every caret in a list sits in the same 16 px column, centred on the first
  line, and turns 90 degrees.
- Rows, menus and dropdowns open and close with a transition. A closing row
  stays mounted until it has closed.
- With reduced motion, nothing moves and content is there at once.
- No horizontal scroll at 390, 540, 760 and 1280 px.

## Tests

- Rust: `memory_story.rs`, the 1.144 handshake test, the protocol drift test.
- Frontend: `MemoryDialog.test.tsx`, `TasteRules.test.tsx`,
  `MemorySessions.test.tsx`, `ui/disclosure.test.tsx`, `useUndo.test.tsx`, `designSystem.test.ts`.
- Live: Playwright at the four widths, dark and light, measuring that a row's
  title keeps its box when it opens and that carets share one column.
