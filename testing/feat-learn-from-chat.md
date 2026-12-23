# feat/learn-from-chat: Test Contract

A person can have Bridge read one chat for memory and taste now, instead of
waiting for it to go quiet, and sees what it learned in the same window.

## Functional Behavior

1. **Asking.** `memory/learn_from_chat` starts a reading of one chat at once and
   answers without waiting for it. `memory/get_chat_learning` tells how it is
   going, and what it learned.
2. **Same reading.** It uses the automatic run's prompt, model, gate and spend
   record. A chat being read already is not read twice at the same time: asking
   again answers with the reading under way.
3. **Read again.** It covers the latest part of the chat that fits in one
   reading, even when an automatic run has read it. Messages no run has read
   come first when they reach further back, and the answer says when more is
   left.
4. **Nothing twice.** What is known already is counted, not saved again. A rule
   or memory the person removed does not come back.
5. **Setting.** In Automatic, what is learned is active as it would be from an
   automatic run. In Review first and Manual only it waits. Manual only still
   runs nothing by itself, a follow-up of an asked reading included.
6. **Refusals.** A private chat, a worker's chat, a missing chat, no memory
   model, and a full review queue are each refused with a reason to show.
7. **Automatic runs** are unchanged: same wait, same start, same claim order.
8. **Screen.** "Learn from this chat" is in the chat's menu, except for private
   and worker chats. Memory > Taste has "Learn from a chat", which lists recent
   chats. The window shows progress, then each rule with what the person said,
   and each memory. Each can be removed, and approved when it waits. Closing the
   window does not stop the reading.

## Unit Tests

`memory_learn_tests.rs` covers 1 to 7 without a model. `LearnFromChat.test.tsx`
and `BridgeSidebar` tests cover 8. The protocol tests cover the two methods.

## Not covered

A real provider turn: the prompt and gate are the automatic run's, which the
live evals measure.
