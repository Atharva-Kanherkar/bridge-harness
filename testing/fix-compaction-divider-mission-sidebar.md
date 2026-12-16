# fix/compaction-divider-mission-sidebar: test contract

Two fixes in one branch.

1. One harness compaction draws one "Context compacted" divider.
2. Mission Control can open the chat sidebar and can take a chat that is not
   running.

## Functional Behavior

### Compaction divider

- C1. A stored `context.compacted` event carries its forest entry id in
  `providerMeta.bridgeEntryId`, on the live event and on replay. The stored
  payload itself is not changed, so history written before this fix gets the id
  on replay too.
- C2. The live copy and the stored copy of one compaction merge into one row.
  The stored row survives (`entryId` is set).
- C3. Two compactions in one chat stay two rows, even with the same token
  figures.
- C4. A compaction with no token figures (Codex, OpenCode) also shows once.
- C5. Errors keep the identity they already had. No other event kind gains a
  stamp.

### Mission Control sidebar

- S1. Mission Control still opens full screen, with the chat sidebar closed.
- S2. ⌘B opens the sidebar in Mission Control, and closes it again. So does a
  panel button in the toolbar ("Show sidebar") and the one in the sidebar's own
  header ("Hide sidebar").
- S3. Home ("Back to chats") stays in the toolbar whether the sidebar is open or
  closed. The history chevrons show once: in the toolbar while the sidebar is
  closed, in the sidebar's header while it is open.
- S4. Mission Control's sidebar state is its own. Opening or closing it never
  changes whether chats show their sidebar, on screen or in the saved
  preference (`bridge.sidebar.collapsed`).
- S5. Leaving Mission Control and coming back in the same run keeps its sidebar
  as it was left.
- S6. Below 640 px the toolbar button and ⌘B open the sidebar as a drawer.
- S7. Every other app is unchanged: no sidebar, and ⌘B does what it did.

### Add chat

- A1. Mission Control's toolbar has an **Add chat** button beside New chat, with
  an empty board and with a full one.
- A2. It lists top-level chats that are not on the board, newest first: idle
  chats, and running chats the person closed on the board. It leaves out chats
  already on the board, workers, subagents and shells.
- A3. Typing filters by chat name, project, agent and model.
- A4. Choosing a chat puts it on the board and pins it, the same as dropping it
  from the sidebar. The list closes. Nothing is sent to the chat.
- A5. Keyboard: the search field has focus on open, arrows move the choice,
  Enter adds it, Escape closes and returns focus to the button.
- A6. With nothing to add, or nothing that matches, the list says so.
- A7. The empty board tells the person they can add a chat.
- A8. A long list does not slow the screen: at most 50 rows are drawn, and the
  list says when there are more to search for.

## Unit Tests

- `store.rs` `harness_compactions_keep_their_forest_identity_live_and_on_replay`
  (C1, C5).
- `src/transcript/codec.test.ts`: the live event takes its entry id from the
  stamp, and has none without it (C1).
- `src/conversation.test.ts`: one compaction across the two projections (C2,
  C4); two compactions with the same figures (C3).
- `src/components/missionControl/layout.test.ts`: `addableChats` (A2).

## Integration / Functional Tests

- `src/components/MissionControl.test.tsx`: A1, A3 to A8.
- `src/App.test.tsx`: S1 to S5, S7. Drag from the open sidebar onto the board.
- `src/components/BridgeSidebar.test.tsx`: a sidebar whose state is owned by its
  host does not write the saved preference (S4).

## Smoke Tests

- `bun run build`, `bun run lint` and `bun run test` pass.

## E2E Tests

- Headless Chrome on the mock app: open Mission Control, open the sidebar, add an
  idle chat from the menu and by dragging, in dark and light, and at 600 px wide.

## Manual / cURL Tests

N/A. There is no HTTP surface in this change.
