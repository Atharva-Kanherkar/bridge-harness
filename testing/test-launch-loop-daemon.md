# A daemon-level test of the launch loop

One test, `src-tauri/bridged/tests/launch_loop.rs`, walks the launch bar's
eight steps against a real `bridged` on a throwaway data directory, a
throwaway repository and a local bare remote. Each step asserts what the
protocol answers, never a database row. No product code changes. Locked
before implementation.

## What is real and what is scripted

- Real: the daemon, the Claude sidecar, the permission order, worktrees, the
  version control calls, the check runner.
- Scripted: only the model's replies, from a new script under
  `testing/fixtures/launch-loop/`. It picks a reply from a marker in the
  prompt; the parent's delegation writes a marker into each worker's objective.
- Stand-ins first on `PATH`: `claude` and `gh`. The `gh` stand-in records how
  it was called.
- Process environment is set before the daemon starts, so the loop is one test
  in its own test binary.

## Steps and assertions

1. Auth: `health/health` reports the Claude adapter available and signed in.
2. Two isolated workers: one message makes the agent delegate twice; two worker
   sessions exist, each in its own worktree with separate owned paths.
3. Approve a write: the held delegation does not start its worker until
   `approvals/resolve_approval` answers it.
4. Peek and steer: the parent peeks and steers one worker; the test steers the
   other through `sessions/submit_input`; the text arrives in each session.
5. Typed result: each worker ends with a typed result, held as typed (status,
   files, checks) in the parent's history.
6. Review the diff: `workspaces/session_changes` lists each worker's files.
7. Open a pull request: commit, push to the bare remote, open, each behind its
   single-use approval.
8. Verification state: one worker's check passes and the other's fails; two
   different verdicts are read from the completion summary.

## Rules for the test itself

- Every wait polls with a deadline (60 to 90 seconds a step). A watchdog fails
  with the name of the step it waited on, so a hang is a failure with a cause.
- Timing it lives with: worker tick 1 s, check runner tick 5 s, steer settles
  after 1.5 s, each session is its own Node process.
- Each step's assertion is shown to fail when its scripted reply is removed.
- The CI workflow file is not changed. Needs the version control tool and Node
  on `PATH`.
