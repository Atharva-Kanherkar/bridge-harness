# Commit, push and open a pull request from the Changes pane

The host already has commit, push and open-pull-request methods with
server-issued, single-use approvals. This slice puts them on the screen where
the diff is read. The implementation adds a read-only protocol method for
checkout-specific branch, tracking and dirty-file evidence.

## Behavior

- One action row under the Changes pane's diff basis: Commit, Push, Open pull
  request. Three separate controls, no one-click chain.
- A disabled control says why: "Nothing to commit", "Push first",
  "A turn is running".
- Commit: a message field; commits every uncommitted file in the checkout and
  says so with the count ("Commits all 7 uncommitted files on `feat/x`,
  including any this chat did not make"). Then shows the short id and diffstat,
  and the pane reads "Committed abc1234", not "No changes". No approval.
- Push: prepare first, show the host's statement (remote, branch, head commit),
  then send with the approval. An expired or used approval asks again; never a
  silent retry.
- Open pull request: title, body, base (default branch unless changed), draft
  switch, then the host's statement, then act. An existing pull request for the
  branch is linked, not duplicated. The result appears in the Work pane list.
- The Work pane offers "Open pull request" beside Attach once the branch is on
  the remote.
- Every refusal shows its own message; a failed commit hook shows its output.
- The row is absent in a worker chat (the core refusal is the real gate) and in
  a chat with no checkout.
- Copy never says the work is verified.

## Tests

1. Each step's happy path.
2. Each refusal reason, rendered on its control.
3. An expired approval asks the person to confirm again.
4. A second click while busy does nothing.
5. The confirm button is enabled only after the host's statement is shown.
6. The row is absent in a worker chat and in a chat with no checkout.
7. Workspace stats and the pull request list refresh after each step.
8. Existing Changes pane and Work pane cases stay green.
