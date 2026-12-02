# feat: chat create and start return one session (#1040)

## What must stay true

- `submitNewChatDraft` and `deliverPrompt` / `sendPrompt` still select the new chat, show its reviewed configuration, render the sidebar row, and send the first message.
- Create failure rolls back with no chat row; trail carry failure still archives via `TrailStartError`.
- `state-changed` still publishes after create.
- `retryCompaction` keeps `startChat` (compatibility / non-send start).
- Protocol 1.73 clients still receive byte-identical `create_configured_chat` and `start_chat` results.

## Version gate

Sibling methods at protocol 1.74 (`create_configured_chat_session`, `start_chat_session`). A 1.74 app refuses a 1.73 daemon; a 1.73 client still pairs with a 1.74 daemon.

## Tests

- `sessionState.test.ts`: upsert by id; a created chat is added to the state the app holds now, and a copy a refresh already delivered is kept.
- `chat_defaults` — no `store::state` inside create txn; lean paths build no aggregate state.
- `bridged/tests/chat_session_response.rs`: legacy vs lean wire shapes and size bound; the lean methods leave `latency.rpc` rows like the legacy ones.
- `handshake::lean_chat_create_and_start_are_additive_over_1_73` — pairing.
- The new chat is added with a functional state update, so a refresh that lands while create awaits is not overwritten by an older snapshot.
