# Approving a plan can start a closed sandbox run

## Why

Closed Auto runs are built and tested, but only tests start them. Approving a
plan has to be able to start one, and nothing about the chat may then start an
agent on the computer itself.

## Must hold

### Start
1. Approving with a sandbox setup starts the run in the background and returns
   at once. Approving without one works as before.
2. What cannot run is refused before the plan is approved, with a reason the
   person can act on: another harness than Claude Code, no repository or no
   commit, no sandbox on this computer, an invalid site, no usable login. The
   plan stays pending.
3. The sandbox starts from the chat's own commit. Uncommitted files stay out,
   and the approval says how many there were.
4. The agent works on a new branch. It never touches the chat's checkout.

### Nothing on the host
5. After such an approval no agent of this chat launches with write access on
   the host, whatever state the run ends in.
6. A reply after the run continues on the same branch in a new closed sandbox.
   It never reaches a host agent. Without an earlier result it starts over
   from the same commit.
7. A message during a run, or one with images, is refused with a reason.

### Login
8. The model door reads the current login for each request. A login that was
   renewed during the run is picked up, also when the provider refuses the old
   one in the middle of it.
9. No login reaches the sandbox, an event, the database or the pull request.
10. A deployment that forbids subscription logins does not get one used.

### End
11. A finished run leaves the chat `completed`, with the agent's last message,
    the branch, the pull request and the closed-network report.
12. A pull request that cannot be opened does not lose the work: the run is
    `completed`, the branch exists, and the reason is shown.
13. A failed run says why. A run out of time is `failed` and keeps its branch.
14. Cancel and Stop end the sandbox, also right after the approval. A late
    result never overwrites `cancelled`.
15. Quitting ends the sandboxes. A run a crash left behind is `failed` at the
    next start.
16. The stage of a run is recorded as it changes: waiting for memory, creating,
    installing, closing, working, saving.

## Tests

Unit tests against a fake sandbox and a real store for each rule. A live run
of the whole path comes with the card.
