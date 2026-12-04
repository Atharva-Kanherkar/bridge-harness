# Superseded proof stops counting as verified

Adopting a worker's output can leave the parent chat holding a tree its gate
never verified. The attempt is marked `superseded`, but readiness counts
`Superseded` with `Verified` and `Waived`, so the chat turns ready with no proof
for the tree it holds. Locked before implementation.

## Behavior

- `completion_allows_ready` no longer treats `Superseded` as ready. The chat
  waits until a new attempt verifies its current tree, or a person waives.
- When every worker has reported, nothing is left to adopt and the latest
  proof is superseded, `reconcile_parent_readiness` starts one new attempt from
  the stored contract: the same checks, against the adopted tree.
- One attempt per superseded proof. A marker on the superseded attempt stops a
  second start and keeps rows from before this version out.
- No stored contract, or a spent attempt budget: the chat stays waiting and the
  reason is shown. Waiving works as today, repository check unchanged.
- One additive person method runs verification again on a superseded attempt,
  keeping its criteria. Additive protocol minor; artifacts regenerated.
- Chats already ready before the upgrade stay ready.
- A proof that goes stale while it is still being verified (the checkout
  changed under a running check) takes the same path as an adoption: one
  automatic rerun, the reason on the card, and the scoped waiver. It never
  leaves the chat waiting with nothing left to run it.
- Automatic reverification waits while the chat has a turn in flight, so a
  tree that is still moving does not spend the attempt budget.
- Unchanged: what a contract checks, the deadline release, adoption itself.

## Tests

1. An adoption that changes the tree leaves the parent waiting and starts one attempt.
2. An adoption that preserves the tree changes nothing.
3. Two adoptions in a row start one attempt, after the second.
4. A spent budget leaves the chat waiting with the reason.
5. A waiver releases the chat.
6. A gate that ran out of time still releases the parent (deadline release unchanged).
7. A chat that was ready before the upgrade stays ready.
8. The manual method on a superseded attempt opens a new attempt with the same criteria; on any other attempt it refuses.
9. Protocol drift test.
10. A check result that finds the checkout changed under a verifying attempt
    leaves a proof that can be rerun automatically and waived.
11. No automatic rerun starts while the chat has a turn in flight; it starts
    once the turn ends.
