# feat/learn-from-chat: Test Contract

A person can have Bridge read one chat for memory and taste now, instead of
waiting for it to go quiet, and sees what it learned in the same window.

## Functional Behavior

1. **Asking.** `memory/learn_from_chat` starts a reading of one chat at once and
   answers without waiting for it. `memory/get_chat_learning` tells how it is
   going, and what it learned.
2. **Same reading.** It uses the automatic run's prompt, model, gate and spend
   record. A chat being read already is not read twice at the same time: asking
   again answers with the reading under way. After a crash the reading that lost
   its lease is the one that starts again. No run, queued or interrupted, starts
   beside another reading of its chat that holds its lease.
3. **Read again.** It covers the latest part of the chat that fits in one
   reading, even when an automatic run has read it. Messages no run has read
   come first when they reach further back, and the answer says when more is
   left.
   a. "Read the rest" names the reading it goes on from and starts right after
      its last entry, so each click reads further until nothing is left.
   b. A part with nothing to cite in it is passed over without a model turn. The
      reading goes on to the next user message, in every mode.
   c. When that rest was read already, by an automatic run or an earlier click,
      the answer is what that reading learned, without another model turn. It
      still says when more is left, messages sent since included. What it shows
      follows this contract, not the automatic run's: a memory the person removed
      is counted as known, not offered, though the run may keep it for review.
4. **Nothing twice.** What is known already is counted, not saved again. A rule
   or memory the person removed does not come back, not even to wait for review,
   whether it was removed while active or rejected while waiting. The opposite of
   a removed or rejected memory is another claim: the same words in another
   order, or one word swapped, are not dropped. For what comes close to one that
   was removed while active, that means it waits.
   Automatic runs keep their own rule: there a removed memory may be suggested,
   never active.
5. **Setting.** In Automatic, what is learned is active as it would be from an
   automatic run. In Review first and Manual only it waits. Manual only still
   runs nothing by itself, a follow-up of an asked reading included. A reading
   asked for keeps the strictest setting it met: from when it was queued, from
   the click, from any change while it waits or runs, even one taken back before
   the answer, and from when its answer arrives.
6. **Refusals.** A private chat, a worker's chat, a missing chat, no memory
   model, and a full review queue are each refused with a reason to show.
7. **Automatic runs** are unchanged: same wait, same start, same claim order.
8. **Screen.** "Learn from this chat" is in the chat's menu, except for private
   and worker chats. Memory > Taste has "Learn from a chat", which lists recent
   chats. The window shows progress, then each rule with what the person said,
   and each memory. Each can be removed, and approved when it waits. A rule the
   person has paused since says so, and can be removed too. Closing the
   window does not stop the reading. When the window cannot ask how a reading is
   going, it says so and keeps asking about that reading; it never starts
   another.

## Unit Tests

`memory_learn_tests.rs` covers 1 to 7 without a model. `LearnFromChat.test.tsx`
and `BridgeSidebar` tests cover 8. The protocol tests cover the two methods.

## Not covered

A real provider turn: the prompt and gate are the automatic run's, which the
live evals measure.
