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
   person's own Git identity. The workspace operation lock is held for the busy
   check and staging only; `git commit` and its hooks run without it.
5a. Commit and push run in their own process group with a 120 s bound. On timeout
   the group gets SIGTERM, about 2 s to exit (so Git removes `index.lock`), then
   SIGKILL. After git exits Bridge waits at most a moment for its output pipes, so a
   hook's background child cannot hold the call. Only the end of the output is kept.
5b. If the commit timed out but HEAD moved from the sha recorded before it (a slow
   `post-commit` hook), the answer is `committed`.
6. A successful commit answers `{ status: "committed", sha, branch, filesChanged,
   insertions, deletions }`, counted from the new commit.
7. `workspaces/prepare_push_session_branch { sessionId }` chooses the remote: the
   branch's upstream remote, else `origin`, else the only remote.
7a. The remote must have exactly one push URL (`git remote get-url --push --all`)
   and must not be a mirror (`remote.<name>.mirror`).
7b. `main` and `master` are always refused. So is the remote's default branch: from
   `refs/remotes/<remote>/HEAD` when recorded, else from `git ls-remote --symref
   <remote> HEAD` (no prompt, 15 s bound; the answer is not written anywhere).
8. It records the session, branch, HEAD sha, remote name and remote push URL in a
   push approval store and answers `{ status: "prepared", approvalId, expiresAt,
   statement, remote, branch, headSha }`. `expiresAt` is RFC 3339, two minutes out.
9. `statement` is the host's own sentence, for example "Push 2 commits on `feat/x`
   (head 1a2b3c4) to `origin` at github.com/owner/repo." The commit count is
   measured against the remote-tracking branch, else the remote's default branch;
   when neither is known the count is left out. When the branch already tracks a
   different upstream, the statement adds "Its upstream changes from `<old>` to
   `<remote>/<branch>`." The branch is read with `git symbolic-ref -q HEAD`, minus
   `refs/heads/`.
10. Credentials are stripped from a remote URL before it is shown: the scheme,
    any `user[:password]@` and a trailing `.git` are dropped; an scp-style
    `git@host:owner/repo` reads `host/owner/repo`.
11. `workspaces/push_session_branch { sessionId, approvalId }` spends the approval
    first (removed from the store, then checked) and only then looks at the checkout.
12. It requires the branch, HEAD sha and the remote's push URL set to equal what
    prepare recorded and the remote not to be a mirror, then runs `git push
    --porcelain --no-follow-tags --recurse-submodules=no <remote>
    <approved sha>:refs/heads/<branch>` with `GIT_TERMINAL_PROMPT=0`, no askpass, a
    closed stdin and a 120 s bound. The approved commit is what is sent, even if the
    branch moves after the check. The `pre-push` hook runs. The workspace lock is
    not taken. Never `--force` in any form. Any porcelain `!` line is a failure,
    whatever the exit status.
13. A successful push answers `{ status: "pushed", remote, branch, headSha,
    upToDate, setUpstream }`. "Already up to date" is a success with `upToDate: true`.
    After the push the upstream is set with `git branch --set-upstream-to=<remote>/<branch>`
    when the tracking ref exists, else by writing `branch.<b>.remote` and
    `branch.<b>.merge`. `setUpstream` is true when it was set now; an upstream
    failure after a successful push still answers `pushed`, with `setUpstream: false`.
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
  is running in the checkout or a folder inside it (canonical paths, whole
  components). Running means `active_turn_id IS NOT NULL` or a status of
  `starting`, `working`, `waiting`, `resuming` or `checkpointing`, on a session not ended.
- R2 `detached_head` — HEAD is not on a branch.
- R3 `nothing_to_commit` — nothing changed (in the given paths).
- R4 `empty_message` — the message is empty or whitespace only.
- R5 `path_outside_checkout` — a path is absolute, contains `..`, is inside `.git`,
  or resolves through a symlink to outside the checkout.
- R6 `identity_missing` — `user.name` or `user.email` is not set.
- R7 `hook_failed` — a hook refused; carries `hookOutput`, the last 4 KiB of its
  output (stdout and stderr in arrival order). Reported only after the causes below
  are ruled out.
- R7a `repository_busy` — "Another git process seems to be running" or `index.lock`.
- R7b `signing_failed` — GPG or SSH signing failed.
- R8 `timed_out` — the commit did not finish within its bound and no commit was made.
- R9 `no_checkout` — the chat has no folder, or it is not a Git repository.

Prepare (`reason`):

- R10 `turn_active`, `detached_head`, `no_checkout` as above.
- R11 `no_remote` — the repository has no remote.
- R12 `ambiguous_remote` — several remotes, no upstream, no `origin`.
- R13 `default_branch` — the branch is `main`, `master`, or the remote's default
  branch (recorded, else asked with `ls-remote`). `default_branch_unknown` — nothing
  recorded and the remote answered without naming a default. If the remote cannot
  be asked: `auth_failed`, `remote_unreachable` or `timed_out`.
- R13a `multiple_push_urls` — the remote has more than one push URL.
- R13b `mirror_remote` — `remote.<name>.mirror` is true.

Push (`reason`):

- R14 `approval_unknown`, `approval_expired`, `approval_wrong_session` — no git runs.
- R15 `branch_changed`, `head_moved`, `remote_changed` (the push URL set changed) —
  the message names what changed; `mirror_remote` if the remote became a mirror.
- R16 `turn_active` — a turn started after prepare.
- R17 `non_fast_forward`, `auth_failed`, `remote_unreachable`.
- R17a `timed_out` — the message says whether the remote took the push is unknown,
  and to check the remote branch before pushing again.
- R17b `remote_rejected` — a porcelain `[remote rejected]` line; `detail` carries the
  remote's reason and its `remote:` lines, at most 1 KiB, credentials stripped.
- R17c `hook_failed` — the push failed for no classified reason and an executable
  `pre-push` hook exists; carries `hookOutput` (the ends of stdout and stderr).

All three methods:

- R18 `worker_checkout` — the session is a worker (non-zero `depth`, or a
  `worker_runtime` row, the test `dispatch_agent_shortcut` uses). A worker's
  worktree is committed by adoption. Checked first: before any git command and,
  for push, before the approval is consumed, so a valid id does not get past it.

## Known limits

- A failing hook or timeout leaves the paths it staged staged; the working tree is
  untouched.
- A message sent while the commit's hooks run starts its turn: the lock covers only
  the busy check and staging.
- Hook output is classified by the presence of an executable `pre-commit`,
  `prepare-commit-msg` or `commit-msg` hook (`pre-push` for a push), after identity,
  a held index lock and signing are ruled out; any other non-zero exit is a Git error.
- An approval proves that a client holding the daemon token called prepare, the
  same property as the GitHub action approval.
- `branch.<b>.pushRemote` and `remote.pushDefault` are not consulted; the statement
  names the remote that will be used.
- A protected branch other than the default is only known when the server rejects
  the push (`remote_rejected`).
- SSH transports may still consult the person's SSH agent; Bridge does not override
  `core.sshCommand`. An SSH passphrase prompt fails as `auth_failed` only when SSH
  itself gives up without a terminal.
- `turn_active` reads session status rows; a process that is not a Bridge session
  (a terminal the person opened) is not detected.
- The push approval store is in memory: a daemon restart forgets prepared pushes.
- Push sends only the chat's current branch to a same-named remote branch.

## Tests

- T1 `git.rs`: commit all; commit selected paths only; files named `:!x`, `:(top)x`
  and `-dash` commit as themselves; nothing to commit; detached HEAD; the branch is
  read as its full ref; failing hook carries the end of its output; identity missing;
  path escape (absolute, `..`, symlinked directory); index lock is `repository_busy`
  before staging and before the commit; a failing signer is `signing_failed`; a
  timed-out commit leaves no `index.lock` and no commit; a commit that exists when
  the deadline passes is `committed`; a hook's background child does not hold the call.
- Every fixture sets `core.hooksPath` to a folder inside its temp directory, turns
  off `commit.gpgsign`, `tag.gpgsign` and `push.followTags`, sets an identity, and
  runs its own git with `GIT_CONFIG_GLOBAL=/dev/null` and `GIT_CONFIG_NOSYSTEM=1`.
- T2 `git.rs`, local bare remotes only: push sets upstream; push rejected as
  non-fast-forward; no remote; ambiguous remote; `main` refused even when the
  recorded default is another branch; with no recorded default `main` and `master`
  are refused, a non-default branch is allowed after `ls-remote`, the remote's own
  default is refused, a remote with a detached HEAD is `default_branch_unknown`, a
  missing remote is `remote_unreachable`, and nothing is recorded; two push URLs and
  a mirror are refused at prepare and at push; the approved sha is sent when a newer
  commit lands after the head check; the upstream-change sentence and `setUpstream`;
  `push.followTags=true` sends no tag; `push.recurseSubmodules=on-demand` sends no
  submodule commit; a timed-out push says the result is unknown; a failing `pre-push`
  is `hook_failed`; a `pre-receive` rejection is `remote_rejected`; the classifier
  (auth, unreachable, rejected, non-fast-forward, credentials stripped, bounded);
  already up to date; credentials stripped from the display URL.
- T3 `approvals.rs`: happy path; used twice; expired; wrong session; capacity.
- T4 `api.rs`: commit refused during an active turn; push without a valid id never
  runs git; push after HEAD moved is refused; push after the remote URL changed is
  refused; commit, prepare and push each refuse a worker session (by depth and by
  worker runtime row) with `worker_checkout` and start no git process; a worker's
  push attempt leaves the chat's approval unspent; a top-level chat in the same
  checkout still commits and pushes; prepare and push refuse `turn_active` (by status
  and by `active_turn_id`); a session running in a folder inside the checkout counts
  and a sibling folder does not; `approval_expired` starts no git; `branch_changed`;
  `default_branch`; `no_remote`.
- T5 `bridge-protocol`: drift test and the 1.69 handshake test.
- T6 Vitest `src/api.test.ts`: mock commit answers, mock push approvals are
  single-use and expire after two minutes.
