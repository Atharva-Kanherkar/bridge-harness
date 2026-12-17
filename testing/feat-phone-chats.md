# feat-phone-chats: Test Contract

Chats on the phone (#1413): a Mac's projects and chats with live status, one
chat's transcript as it streams, send, stop, approvals, questions, and a new
chat. Builds on the phone link (P1), the Mac's listener (P2) and the app
foundation (P3). The terminal (P5) and notifications (P7) are not here.

## One transcript, not two

- The phone draws the desktop's own projection. `src/phoneShared.ts` re-exports
  the pure modules (reducer, grouping, live/stored merge, questions, approvals,
  errors); Metro, vitest and tsc reach it as `@bridge/shared`.
- What it re-exports, and everything those modules import, uses no DOM, no
  Tauri and no `import.meta`. A test walks the import graph and fails on one.
- `react` resolves to the phone's copy, never a second one.

## The Mac's side

- The phone allowlist gains four methods: `sessions/get_session_forest` (the
  stored transcript), `state/get_app_state_delta` (the same document as
  `get_app_state`, as changes), `sessions/resolve_chat_settings` and
  `sessions/create_configured_chat_session` (a new chat).
- Still refused: settings writes, accounts, keys, sync, pairing, workflows.
- No wire change and no protocol bump.

## Methods

- Every call goes through `src/transport/rpc/methods.ts` with a zod reply
  schema. A reply that does not parse fails that call and nothing else.
- A test checks each method name against the daemon's phone allowlist, and
  each schema's fields against `docs/protocol/schemas/`.

## The list of chats

- Grouped by project, newest first, chats with no project last. Worker chats,
  imported subagents and Bridge's own background runs are not listed.
- Each row: title, agent, age, and a status: working, waiting on you, failed.
- The first read is the whole state, later ones only what changed. A burst of
  `state-changed` makes one read, not one each.
- Disconnected: the last list stays, with the connection state above it.

## The transcript

- Opening a chat reads its newest entries, then follows `agent-event`. Text
  appears as it streams. Frames are batched; a burst draws once.
- Events from other chats are ignored. A repeated durable event is drawn once.
- A gap in the durable sequence, `stream-lagged`, or a reconnect makes one
  re-read. Many at once make one, and at most one more after it.
- Scrolling up loads earlier entries, one page at a time, with no repeats, and
  stops at the first message.
- Markdown: headings, lists, quotes, code blocks that scroll sideways, tables,
  inline code, links. Only `http`, `https` and `mailto` links open. Raw HTML is
  shown as text. Images in markdown are never fetched.
- Tool work in a turn is one card: what it did, how it went; open it for each
  call, its command, output or diff. Added and removed lines are tinted.

## Sending

- Send shows the message at once. It is replaced by the stored one, not
  doubled, also when the same text was sent before.
- A send that fails puts the text back in the composer and says why. A send
  with no answer says it may have gone through, and does not resend.
- Stop shows while a turn runs and calls `interrupt_turn`.
- Send is off with nothing to send, or while the Mac is not connected.
- Drafts are kept per chat across restarts and dropped when sent or when the
  Mac is forgotten.
- Up to four photos per message, sent as the desktop sends them, within its
  size limit.
- A slow call (an agent's cold start) must not make the liveness check drop
  the connection.

## Approvals and questions

- A pending approval or question shows above the composer, oldest first, and
  in its place in the transcript.
- Only the actions the Mac offered are shown. One tap answers once; the
  buttons are off until the Mac replies. A failure says so and can be retried.
- Questions: one choice, many, a typed answer, secrets hidden; Send is off
  until each required one is answered; Skip declines.

## A new chat

- Pick a project (or none) and a model; the default model is the Mac's own.
- The Mac resolves the settings. The phone sends no access level.
- The first message is sent into the created chat. If that send fails the chat
  still opens with the text in its composer.

## Out of scope

Terminal, notifications, editing past turns, forking, tools and other chat
settings.

## Manual

- On a real iPhone and Mac over Wi-Fi: stream, stop, approve, answer, new chat,
  photo, keyboard over the composer.
