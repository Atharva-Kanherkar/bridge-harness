# feat/tool-calls-in-chat: test contract

One app-wide setting decides how much of the agent's tool work a chat draws.
Display only: the forest, the model's context, copy and search do not change.

## Functional Behavior

- T1. Show all (the default) draws exactly what it draws today.
- T2. Hide successful draws a tool call only when it failed. A run with none
  left draws no row.
- T3. Hide all draws no tool call row, and no thought or plan folded into one.
  The agent's words between them stay.
- T4. Zen draws the person's messages and the last assistant message of each
  settled turn. A subagent's words are never the final answer.
- T5. In every mode these show: approvals, permissions, questions, errors, auto
  plans, stale-base cards, a failed compaction, a worker that failed, did not
  start or needs approval, and the cards made for the person (visual reply,
  drafted message, app draft, share request, `!` command).
- T6. While a turn runs and nothing drawn is moving, a live "Working" row stays
  at the end. It gives way to a drawn stream and to an open question.
- T7. Sending does not hide the last answer: the turn before it stays settled
  until the new message has its row.
- T8. A turn left with no agent row keeps its changes card and caption, under the
  person's message. Show all keeps today's rule.
- T9. A row a search or a reply card jumps to is drawn, whatever the mode.
- T10. The stall notice reads the real work, so a long hidden call is not "quiet".
- T11. Settings, General, Activity shows "Tool calls in chat" with the four modes.
  Reset appears once it is not Show all, and returns it there.
- T12. A change applies at once to open chats, survives a restart, follows the
  core's record, and syncs when settings sync is on. An unknown stored value
  reads as Show all.
- T13. `settings_change` does not offer it: an agent cannot hide its own calls.
- T14. A 1.109 client still pairs with this daemon; a 1.109 daemon refuses this
  client, which would save a field it does not know.

## Unit Tests

- `src/transcript/toolCallsInChat.test.ts`: T1 to T5, T9 on one fixture turn.
- `src/startupNarration.test.ts`: T6 labels.
- `src/turnChanges.test.ts`: T8.
- `src/transcriptSettings.test.ts`, `src/appPreferences.test.ts`: T12.
- `bridge-protocol`: T14, the wire names. `bridge-core`: `app_preferences` merge,
  `cloud_sync/settings` list, `settings_tools` (T13).

## Integration / Functional Tests

- `src/components/AgentConversation.toolCalls.test.tsx`: T2 to T4, T6 to T8 and
  T12 (a live switch) through the real transcript.
- `src/components/settings/AppearancePage.test.tsx`: T11.

## E2E Tests

- Headless Chrome on the mock app, dark and light: each mode on a chat with tool
  calls, the setting, the reset, the select's focus ring (mouse and Tab).

## Manual / cURL Tests

- A scratch `bridged`: save the preference, read it back, restart, read again.
