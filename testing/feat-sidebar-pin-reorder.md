# feat/sidebar-pin-reorder: test contract

Pinned chats as a core primitive, and drag to reorder chats in the sidebar.
Locked before implementation. Plan note: "Plan: pinned chats and drag to
reorder the sidebar" in Bridge Notes.

## Functional behavior

### Core: the chat layout

- `chat_pins(session_id, position, pinned_at)` and `chat_order(session_id,
  position)` are created by schema migration 134. Both reference
  `sessions(id) ON DELETE CASCADE`, so a deleted or erased (incognito) chat
  takes its pin and its place with it.
- `layout(db)` returns `{ pinned: [ids by position], order: [ids by position] }`.
  A fresh store returns two empty lists.
- `arrange(db, pinned, order)`:
  - `pinned: Some(list)` replaces the pinned list with `list`, in that order.
    `Some([])` unpins everything. `None` leaves the pins alone.
  - `order: Some(list)` moves those ids to the front of the manual order, in
    that order. Ids already ranked but not in `list` keep their relative order
    after them. `None` leaves the order alone.
  - Duplicate ids keep their first place. Ids that name no session, a worker
    (`parent_session_id` set) or a hidden session kind are dropped, not
    refused, so a client holding a just-erased chat still succeeds.
  - More than 500 pinned ids or 20,000 ordered ids is `Invalid`, and nothing
    is written.
  - Positions are rewritten as 0..n, so they never gap.
  - Returns the new layout and whether anything changed. An arrange that
    changes nothing writes nothing.
- Archiving a chat keeps its pin and place, so unarchiving brings it back
  where it was. Clients draw only chats they list.

### Protocol (1.101)

- `sessions/get_chat_layout` (no params) → `ChatLayout { pinned, order }`.
- `sessions/arrange_chats` `ArrangeChatsParams { pinned?, order? }`
  (`deny_unknown_fields`) → `ChatLayout`. A change publishes the transient
  hint `sessions/chat_layout_changed` (empty payload). A no-op does not.
- `PROTOCOL_VERSION` is 1.101 with `CHAT_LAYOUT_MINOR = 101`, additive over
  1.100. Generated artifacts are regenerated, not hand-edited.
- bridged dispatch, the Tauri command and `generate_handler!` entry exist for
  both methods. `api.ts` serves both, plus `onChatLayoutChanged`, and a mock
  that keeps the layout in memory and fires the hint.

### Frontend: sort and grouping (`sidebarChats.ts`)

- `ChatSortBy` gains `"manual"`, labelled "Manual" in the filter menu.
  `readChatView` accepts it.
- With `sortBy: "manual"` and an `order` list, each group lists chats never
  arranged first, newest first, then arranged chats in saved order. Project
  groups still order by their newest chat.
- `chatGroupKey(chat, groupBy, liveAgents)` returns the key `groupChats`
  files the chat under, for every grouping.
- `splitPinned(chats, pinned)` returns the pinned chats in pin order (ids not
  in `chats` skipped) and the rest. Pinned chats never also appear in a group.
- `moveWithin(ids, id, toIndex)` returns `ids` with `id` moved to `toIndex`,
  unchanged when `id` is absent.

### Frontend: the sidebar

- A **Pinned** section, with a pin icon and the label "Pinned", sits above
  the Projects label inside the scroll area, listing pinned chats in pin
  order. It is absent when no listed chat is pinned and nothing is being
  dragged.
- Status, agent and text filters apply to pinned chats too. The section hides
  when none match.
- The row menu offers **Pin chat** (unpinned) or **Unpin chat** (pinned). Pin
  adds the chat at the end of the pins. Workers have no row, so they are never
  offered.
- The row menu offers **Move to top** on an unpinned chat that is not already
  first in its group, and on a pinned chat that is not first among the pins.
- Dragging a row shows a drop line above or below the row under the pointer,
  on rows where the drop is allowed:
  - inside the dragged chat's own group: reorder. The group's full new order
    goes to `onArrangeChats({ order })`. If the sort was not Manual it becomes
    Manual (saved view), starting from the order that was on screen.
  - onto a pinned row, or the empty "Drop here to pin" zone shown during a
    drag when nothing is pinned: pin at that place
    (`onArrangeChats({ pinned })`).
  - a pinned chat dropped inside its own group: unpinned and placed there
    (`onArrangeChats({ pinned, order })`, one call).
  - any other group: no drop line, and the drop does nothing.
- Dropping a row on itself, or where it already is, sends nothing.
- Option+ArrowUp and Option+ArrowDown on a focused chat row move it one place
  in its section, with the same rules as a drop. At the edge they do nothing.
- Reordering (drag, keys, Move to top) is off while a search, status filter or
  agent filter is on. Pin and Unpin stay available.
- Dragging a row into Mission Control still works: the drag keeps
  `SIDEBAR_CHAT_DRAG` with the chat id.
- A failed arrange shows the core's layout again, so the list never stays in
  a state core refused.

## Unit tests

Rust (`bridge-core`, `chat_layout::tests`):
- `fresh_store_has_an_empty_layout`
- `arrange_replaces_pins_in_order_and_unpins_with_an_empty_list`
- `arrange_moves_ordered_ids_to_the_front_and_keeps_the_rest`
- `arrange_drops_unknown_worker_and_hidden_ids_and_duplicates`
- `arrange_refuses_oversized_lists_and_writes_nothing`
- `arrange_that_changes_nothing_reports_no_change`
- `deleting_a_session_takes_its_pin_and_place`
- `incognito_erase_takes_the_pin_and_place` (or covered by the incognito
  table sweep through the FK cascade)
- migration test: a store at 133 migrates to 134 with both tables.

Rust (`bridge-protocol`):
- `chat_layout_is_additive_over_1_99`
- existing gates: params naming, `deny_unknown_fields` strictness, artifact
  drift, method registry and handler parity.

Vitest (`sidebarChats.test.ts`):
- manual sort: unarranged first newest-first, then saved order, per group.
- `chatGroupKey` matches the group `groupChats` puts the chat in, for every
  grouping.
- `splitPinned` order, missing ids, no duplicates.
- `moveWithin` moves, clamps, and ignores an absent id.
- `readChatView` round-trips `manual`.

Vitest (`chatLayout.test.ts`): the store loads, refetches on the hint, applies
an arrange answer, and reloads after a failed arrange.

## Integration / functional tests

Vitest jsdom (`BridgeSidebar.pins.test.tsx`):
- Pinned section renders pinned chats in pin order above Projects, and they
  leave their project group.
- Menu: Pin chat calls `onArrangeChats({ pinned: [...old, id] })`; Unpin chat
  removes it; Move to top sends the group order with the chat first.
- Drag within a project group: drop line placement, then `onArrangeChats` with
  the moved order, and the view switches to Manual.
- Drag across groups: no line, nothing sent.
- Drag onto a pinned row pins at that index; the empty pin zone shows only
  during a drag.
- Pinned chat dropped in its own group: one call with pinned and order.
- Option+ArrowUp/Down moves; at the edge nothing is sent.
- With a search or status filter on: no drop line, no Move to top, keys send
  nothing; Pin still works.
- Mission Control drag type is still set on drag start.

Rust (`bridged` dispatch or core API): `arrange_chats` publishes
`ChatLayoutChanged` on change and not on a no-op.

## Smoke tests

- `bun run build`, `bun run lint`, `bun run test` green.
- `cargo test -p bridge-protocol` and the touched `bridge-core` modules green.

## E2E tests

- Mock mode in a browser (`bunx vite`): pin a chat from the menu, see it in
  Pinned; drag a chat to the top of its project; reload and see both kept
  (mock keeps them for the page's life only, so the reload check is for the
  real app).
- Real daemon: `bridged` with a scratch data dir; `arrange_chats` over the
  socket, then `get_chat_layout` returns it after a daemon restart.

## Manual / cURL tests

- Screenshots for the PR: dark and light sidebar with a Pinned section, and a
  drag in progress with the drop line.
- Over the daemon socket (scratch data dir):
  `{"method":"sessions/arrange_chats","params":{"pinned":["<id>"]}}` returns
  `{"pinned":["<id>"],"order":[]}`;
  `{"method":"sessions/arrange_chats","params":{"bogus":1}}` is refused as
  invalid params.
