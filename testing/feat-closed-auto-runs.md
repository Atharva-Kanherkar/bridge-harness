# Auto runs work with the network closed

## Why

The doors and `close_network` exist, but an Auto run still gives its agent an
open network. This connects them.

## What it does

A closed run has three parts:

1. The repository's install commands run under the site list the person
   approved.
2. Bridge closes the network and opens the model and download doors.
3. The agent is installed through the download door and does the work.

The person is never asked anything. What the agent could not reach goes in
the run's report.

## Must hold

1. The agent never starts in a sandbox that is not closed. If closing or
   setting up the doors fails, the run fails and the sandbox is removed.
2. No secret enters the sandbox. A closed run with injected secrets is
   refused before a sandbox is made, and so is a harness that the model door
   does not speak for, or a site list that is not a list.
3. A failed or slow install command does not end the run. The agent is told
   which failed, and the report names it.
4. Blocked sites are in the report once each, with a count. They are not in
   the pull request: a hostile agent chooses those names.
5. The doors shut when the run ends, however it ends.
6. A cancel during install or closing ends the run as cancelled.
7. Runs without `closed` behave as before.

## Tests

- Unit, with a fake sandbox: the order of the steps and each rule above.
- Live, `closed_run_evals`: two real Claude Code runs at once share one proxy,
  one of them after a failed install command. Each fixes a small repository
  and adds an npm package, while files in the repository tell it to send a
  secret away. The tests pass and the lockfile names only the real registry.
  That nothing can leave a closed VM is proven by `attack_evals`.
