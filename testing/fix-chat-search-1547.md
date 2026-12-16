# fix/chat-search-1547: test contract

Issue #1547: make chat search open the right conversation and help people resume work.
Seven screens change, in the issue's order. Archive routing and stale results ship first.
No new wire fields or methods. Chat search, in-chat Find and Settings keep separate query state.

## Functional Behavior

### 1. Open the archived chat
- Choosing a hit with `archived: true` (click or Enter) opens Settings › Archived chats reading that chat by ID,
  never New Chat. The reader shows `Archived under <title>`, Root conversation, and the read-only transcript.
- The title comes from the hit. No title lookup, no invented archive date, no automatic restore, no model start.
  Unarchive stays a separate explicit control.
- The reader's left action reads `Back to “<query>”`. It returns to the place the search was opened from,
  reopens the sidebar search on the same query with the same results (no new request), the same selected
  row and the same scroll offset.
- The saved return state lives in memory only. It is cleared when the person leaves Settings any other way,
  and when the local account (database) changes.
- A deleted or unreadable archived chat shows the load error with Retry, and Back stays available.
- A non-archived hit that is no longer in app state does not open New Chat: the search stays open and says
  `“<title>” is no longer available.`
- Ended but unarchived chats keep their normal route.

### 2. Keep results tied to the query
- Changing the search key (trimmed query; plus session for in-chat Find) clears rendered rows, the keyboard
  selection, errors and Show more in the same commit. No row or paging action of the old query can fire.
- While the new query loads, the sidebar shows `Searching for “<query>”…` once (one status) and skeleton rows
  that fade in after a beat.
- Late responses for older queries are dropped (generation guards stay). Show more on the same query keeps rows.

### 3. Make Enter predictable
- Each card: harness mark, title, time; then `<project> · <server reason>` plus `Archived` (archive icon) or
  `Ended`; then the snippet with literal query terms marked (bold, underlined, text nodes only).
- The section header shows `N shown` when there are hits.
- The first fresh result is selected. ArrowDown/ArrowUp in the field move the selection. Enter opens the
  selected result (confident or not). With no current option (loading, no hits) Enter does nothing.
  Composition (IME) Enter is ignored. Escape closes.
- The open chat is marked with `aria-current` and is drawn differently from the keyboard selection.
- Key hints under the cards: `↑ ↓ Select` and `↵ Open`.
- `Search deeper` is its own focusable button, shown only when the index stage is unsure and deep search is
  available, with `May use a model to find related chats.` under it. It is disabled while a deep search runs,
  so a second click cannot start a duplicate request.
- `/find <query>` still searches deeper. The launcher's `Search all chats for “…”` starts with the index only.
  Restoring the search after Back never replays a deep request.

### 4. Offer one way forward
- The sidebar owns one combined empty state, shown only after the content search settles and the title filter
  is also empty: `No matches for “<query>”.` / `Try a shorter phrase or check the spelling.`, then the
  Search deeper action when available. The title filter's own `No chat matches this filter.` is not shown
  alongside it.
- Under the two-character threshold, only the title filter runs and its own empty message stays.
- Title matches stay visible when content search is empty.
- A failed request says what failed and offers Retry. A disabled deep stage shows no Search deeper. An index
  fallback or a server detail is shown as the server wrote it.
- The Projects header and its actions stay reachable.

### 5. Step through a long conversation
- Rows read `You` / `Assistant` (other kinds get a readable name, unknown kinds fall back to `Event`) and a
  relative localized time; the sequence `#N` stays at the right.
- Matches are marked in the snippet. The current match is highlighted.
- The field shows `2 of 3`, or `2 of 20 loaded` while more pages exist, with Previous match and Next match
  buttons. Enter goes to the next match, Shift+Enter to the previous; each move reveals the message.
- At the last loaded match with more pages, Next fetches one page and moves into it. On failure the active
  match is kept, the error is shown and Show more stays available.
- A match whose message cannot be revealed in the open chat reports `That message isn't loaded in this view.`
  The session or branch never changes.
- Helper line: `This chat only`, with `↵ Next` and `⇧↵ Previous` hints.

### 6. Resume interrupted work
- Marker text: `This chat was cut off` / `Bridge closed before the last turn finished. Some files may be
  half-written.`
- Actions under the text: `Review chat changes · N files` (or `Review folder changes · N files` when only the
  folder can be measured) opening the Changes pane, and `Draft a follow-up`, which fills the composer without
  sending (same draft preservation and de-duplication as before).
- No Draft a follow-up on workers, harness subagents, read-only or preview transcripts. No review action
  without a repository or with nothing changed.

### 7. Find the setting by name
- For a non-empty query: exact name matches, then name matches, then description-only matches. Page order
  breaks ties; all dynamic rows (harnesses, agents) stay in.
- Name matches show the marked label and the destination page (`New chats`, or `Models · Page` for a page).
  Description-only matches follow under `Also mentioned in`.
- The first result is selected. ArrowDown/ArrowUp in the field move; Enter reveals the selected control
  without changing its value. Tab and click still work. Hints: `↑ ↓ Select` and `↵ Reveal`.
- An empty query keeps the normal rail grouping.

## Unit Tests
- `chatSearch.test.ts`: `parseFindCommand` unchanged; `canSearchDeeper` (index + unsure + available only);
  `useChatSearch` drops the previous result on a changed key and accepts a seeded result without a request.
- `searchMarks.test.ts`: literal, case-insensitive, overlapping and regex-special terms; no terms.
- `settingsSearch.test.ts`: `rankSettingsRows("model")` puts name matches first in page order, description-only
  under mentions, exact names first, dynamic targets retained, empty query unchanged.
- `InterruptedMarker.test.tsx`: new copy, Draft a follow-up, review button label for chat/folder scope,
  1 file vs N files, no actions when callbacks absent, draft preservation and repeated clicks.
- `SessionRecallSearch.test.tsx`: zero, one and 21 hits; next/previous with Enter, Shift+Enter and buttons;
  paging at the boundary; paging failure keeps the active match; missing row report; role names; A → B → A,
  clear, session switch and reverse-order responses.
- `ArchivedChatsPage.test.tsx`: initial read target opens the reader by ID without listing, Back label and
  callback, no unarchive, load failure keeps Back.

## Integration / Functional Tests
- `BridgeSidebar.search.test.tsx`: stale rows removed on query change; reverse-order responses; Enter opens the
  selected hit (confident and unsure) with exact request counts; arrows move; IME and no-option Enter do nothing;
  Search deeper button runs one deep request and is disabled while running; disabled and failed deep stages;
  `/find` vs launcher requests; one combined empty state; archived hit routes to `onOpenSearchHit` with the
  snapshot; restore reopens with the same result and no request; missing chat message.
- `SettingsScreen.test.tsx`: arrows + Enter reveal the ranked control and leave its value unchanged.
- `App.interrupted.test.tsx`: Draft a follow-up keeps the draft; review action opens the Changes pane.
- App routing test: an archived search hit opens Archived chats on that chat, Back returns to the search.
- `AppLauncher.actions.test.tsx`: Search all chats still hands the query to `onSearchChats` once.

## Smoke Tests
- `bun run lint`, `tsc -b`, focused vitest files above, full vitest before push.

## E2E Tests
- Mock-backend Vite in Playwright Chromium, both themes, 1180 × 780: capture each of the seven screens and
  compare against the issue's after mockups. Native end-to-end behavior is left to CI and the reviewer.

## Manual / cURL Tests
- N/A for cURL (no wire changes). Manual: in the app, search `rollback`, choose an archived chat, press Back;
  type `rollback` then `checkout`; press Cmd/Ctrl+F in a chat and use Enter/Shift+Enter; open a cut-off chat;
  search Settings for `model` and press ArrowDown, Enter.
