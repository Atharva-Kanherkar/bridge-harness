# A Full access chat takes in verified worker changes by itself

- A1. A worker's changes are merged into the chat's worktree without a click
  when the chat has Full access, works in a linked worktree, has no turn
  running, and the worker's latest checks passed on exactly what its checkout
  still holds.
- A2. A chat without Full access, a chat in the project's own folder, a running
  turn, and checks that are pending, failed or waived all leave the card.
- A3. A refused merge (a conflict, uncommitted files, an open terminal) is tried
  once, changes nothing on either side, and leaves the card.
- A4. The chat says what was merged, once. The merge is a normal merge commit,
  so it can be undone in Git.
- A5. The result note tells the orchestrator that Bridge merges, so it does not
  ask the person.
