# fix-incognito-entry

Pressing the sidebar mask button opens an incognito draft, but the new-chat page
looked the same: only the composer placeholder changed. This contract locks a
draft that says what incognito is and drops the controls it cannot use.

## Expectations

1. With an incognito draft open, the new-chat page shows an `Incognito chat`
   heading (`[data-incognito-intro]`) instead of the usual greeting, and a line
   saying Bridge erases the chat when it ends or Bridge quits and that search,
   memory and other chats never see it.
2. The same intro says whether the chosen harness keeps its own transcript,
   using the existing `harnessKeepsNothing` rule.
3. The incognito draft hides the Normal/Auto toggle, the project, branch,
   worktree and agent strip under the composer, and the project list. None of
   them apply to an incognito chat, and picking one used to turn incognito off
   without a word.
4. A `Leave incognito` button in the intro returns to an ordinary new chat:
   the intro goes away, the greeting and the hidden controls come back, and the
   sidebar button is no longer pressed.
5. Pressing the sidebar mask button while an incognito draft is open does the
   same as `Leave incognito`. Its tooltip reads `Leave incognito` while pressed.
6. An ordinary new chat shows no intro, and its controls are unchanged.
7. The existing incognito tests still pass: the first message still creates
   the chat with `workspaceId: null` and `incognito: true`.
