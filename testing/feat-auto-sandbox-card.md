# The plan card can run a plan in a closed sandbox

## Must hold

### Choosing
1. A pending plan shows **Run in**: Closed sandbox or This Mac. Closed sandbox
   is picked when this chat can use one.
2. When it cannot, This Mac is picked, the other choice is off, and the card
   says why.
3. The card shows the install commands and the sites that installing may
   reach. Both can be edited, one per line. Nothing has to be filled in.
4. Approve waits until Bridge knows whether a sandbox can be used, so a plan
   never runs on the Mac because the answer was late. If the question fails,
   the card says so and offers This Mac.
5. Uncommitted files that stay out are named before the approval.
6. Approving with Closed sandbox sends exactly what the card shows. Approving
   with This Mac sends no sandbox.
7. A refused approval keeps the choice and the edits, and shows the reason.

### While it runs
8. The card shows the current stage, with a way to cancel.
9. A stage event never shows up as an unknown item.
10. A reply starts a new run with its own card at the end of the chat. The
    first run's card keeps its result.

### After
11. The card shows the branch, the commits and the pull request, and why there
    is no pull request when one could not be opened.
12. It names install commands that failed and sites that were blocked.
13. A cancelled run stops showing a stage.

## Tests

Component and reducer tests per rule. Screenshots in dark and light. One real
run in the app, from plan to branch.
