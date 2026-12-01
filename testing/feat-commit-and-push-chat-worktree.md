# feat/commit-and-push-chat-worktree — Test Contract

Locked before implementation. Host methods that let a person commit what a chat
changed in its checkout and push that branch, the push behind a single-use,
server-held approval. No UI in this slice.

## Problem

A chat works in a checkout (its `cwd`, else its workspace's folder). Today the
person has to leave Bridge to commit that work and push the branch. Committing is
local and undoable; pushing publishes to a remote and cannot be taken back, so it
must name exactly what will be sent and refuse if anything moved after the
person agreed.

## Functional behaviour

1. `workspaces/commit_session_changes { sessionId, message, paths? }` resolves the
   chat's checkout the same way `workspaces/session_changes` does (`sessions.cwd`,
   else the workspace path; the directory must exist and be a Git repository).
2. Without `paths`, the commit stages everything (`git add -A`) and commits it.
3. With `paths`, exactly those paths are staged and committed (`git commit` with
   the paths after `--`, under `--literal-pathspecs`); other staged or unstaged
   changes stay out of the commit.
4. The message reaches Git on stdin (`git commit -F -`), never on a command line.
   It is committed verbatim; no trailer or attribution line is added (the
   `attribution_settings` toggle only shapes model prompts and does not apply to
   text the person typed).
5. The commit runs the repository's `pre-commit` and `commit-msg` hooks, under the
   person's own Git identity.
6. A successful commit answers `{ status: "committed", sha, branch, filesChanged,
   insertions, deletions }`, counted from the new commit.
7. `workspaces/prepare_push_session_branch { sessionId }` chooses the remote: the
   branch's upstream remote, else `origin`, else the only remote.
8. It records the session, branch, HEAD sha, remote name and remote push URL in a
   push approval store and answers `{ status: "prepared", approvalId, expiresAt,
   statement, remote, branch, headSha }`. `expiresAt` is RFC 3339, two minutes out.
9. `statement` is the host's own sentence, for example "Push 2 commits on `feat/x`
   (head 1a2b3c4) to `origin` at github.com/owner/repo." The commit count is
   measured against the remote-tracking branch, else the remote's default branch;
   when neither is known the count is left out.
10. Credentials are stripped from a remote URL before it is shown: the scheme,
    any `user[:password]@` and a trailing `.git` are dropped; an scp-style
    `git@host:owner/repo` reads `host/owner/repo`.
11. `workspaces/push_session_branch { sessionId, approvalId }` spends the approval
    first (removed from the store, then checked) and only then looks at the checkout.
12. It requires the branch, HEAD sha and remote push URL to equal what prepare
    recorded, then runs `git push --porcelain -u <remote>
    refs/heads/<branch>:refs/heads/<branch>` with `GIT_TERMINAL_PROMPT=0`, no askpass,
    a closed stdin and a 120 s bound. Never `--force` in any form.
13. A successful push answers `{ status: "pushed", remote, branch, headSha,
    upToDate, setUpstream }`. "Already up to date" is a success with `upToDate: true`.
    `setUpstream` is true when the branch had no upstream on that remote branch before.
14. The approval store (`bridge_core::approvals`) is generic: issue and consume,
    remove before check, sweep expired entries on every insert, a capacity bound
    (the soonest-to-expire entry is evicted when full), two-minute lifetime. The push
    store hangs on the runtime next to `github_approvals`; `github_policy` is unchanged.
15. The three methods are additive at protocol 1.69 (`SESSION_PUSH_MINOR`): a 1.68
    client still pairs with a 1.69 daemon. Artifacts are regenerated, never hand-edited.
16. `bridged` dispatches the three methods; the Tauri shell runs them on
    `spawn_blocking`; the bodies live in `bridge_core::api`.
17. `src/api.ts` binds the three methods; in mock mode push approvals are
    single-use, like the GitHub mock. These are person-initiated host methods: no
    agent tool, MCP server or slash command exposes them.

## Refusals

Every refusal is `{ status: "refused", reason, message }`: `reason` is a stable
snake_case code, `message` a readable sentence. No refusal runs a write.

Commit (`reason`):

- R1 `turn_active` — a turn is running in this chat, or another session (a worker)
  is running on the same checkout.
- R2 `detached_head` — HEAD is not on a branch.
- R3 `nothing_to_commit` — nothing changed (in the given paths).
- R4 `empty_message` — the message is empty or whitespace only.
- R5 `path_outside_checkout` — a path is absolute, contains `..`, is inside `.git`,
  or resolves through a symlink to outside the checkout.
- R6 `identity_missing` — `user.name` or `user.email` is not set.
- R7 `hook_failed` — a hook refused; carries `hookOutput`, the last 4 KiB of its output.
- R8 `timed_out` — the commit did not finish within its bound.
- R9 `no_checkout` — the chat has no folder, or it is not a Git repository.

Prepare (`reason`):

- R10 `turn_active`, `detached_head`, `no_checkout` as above.
- R11 `no_remote` — the repository has no remote.
- R12 `ambiguous_remote` — several remotes, no upstream, no `origin`.
- R13 `default_branch` — the branch is the remote's default branch (from
  `refs/remotes/<remote>/HEAD` when present, else `main` or `master`).

Push (`reason`):

- R14 `approval_unknown`, `approval_expired`, `approval_wrong_session` — no git runs.
- R15 `branch_changed`, `head_moved`, `remote_changed` — the message names what changed.
- R16 `turn_active` — a turn started after prepare.
- R17 `non_fast_forward`, `auth_failed`, `timed_out`, `remote_unreachable`.

All three methods:

- R18 `worker_checkout` — the session is a worker (non-zero `depth`, or a
  `worker_runtime` row, the test `dispatch_agent_shortcut` uses). A worker's
  worktree is committed by adoption. Checked first: before any git command and,
  for push, before the approval is consumed, so a valid id does not get past it.

## Known limits

- A failing hook or timeout leaves the paths it staged staged; the working tree is
  untouched.
- Hook output is classified by the presence of an executable `pre-commit` or
  `commit-msg` hook; any other non-zero commit is reported as a Git error.
- SSH transports may still consult the person's SSH agent; Bridge does not override
  `core.sshCommand`. An SSH passphrase prompt fails as `auth_failed` only when SSH
  itself gives up without a terminal.
- `turn_active` reads session status rows; a process that is not a Bridge session
  (a terminal the person opened) is not detected.
- The push approval store is in memory: a daemon restart forgets prepared pushes.
- Push sends only the chat's current branch to a same-named remote branch.

## Tests

- T1 `git.rs`: commit all; commit selected paths only; nothing to commit; detached
  HEAD; failing hook carries bounded output; identity missing; path escape (absolute,
  `..`, symlinked directory).
- T2 `git.rs`, local bare remote only: push sets upstream; push rejected as
  non-fast-forward; no remote; ambiguous remote; default-branch refusal; already up
  to date; credentials stripped from the display URL.
- T3 `approvals.rs`: happy path; used twice; expired; wrong session; capacity.
- T4 `api.rs`: commit refused during an active turn; push without a valid id never
  runs git; push after HEAD moved is refused; push after the remote URL changed is
  refused; commit, prepare and push each refuse a worker session (by depth and by
  worker runtime row) with `worker_checkout` and start no git process; a worker's
  push attempt leaves the chat's approval unspent; a top-level chat in the same
  checkout still commits and pushes.
- T5 `bridge-protocol`: drift test and the 1.69 handshake test.
- T6 Vitest `src/api.test.ts`: mock commit answers, mock push approvals are single-use.
