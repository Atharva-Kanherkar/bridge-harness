# feat/open-pull-request-from-chat — Test Contract

Locked before implementation. A host method pair that lets a person open a pull
request for a chat's own branch, behind a single-use, server-held approval, and
links the pull request to the chat. No UI in this slice.

## Problem

The host can merge, review, reply, label, comment, close, reopen and mark ready,
but it cannot open a pull request. Today a pull request reaches a chat only when
the agent runs `gh pr create` in a tool call or when a person attaches one by URL.
Opening one publishes the person's work under their name and cannot be taken
back, so it must name exactly what will be opened and refuse if anything moved
after the person agreed.

## Functional behaviour

1. `github/github_prepare_open_pull_request { sessionId, title, body, draft, base? }`
   resolves the chat's checkout the same way `workspaces/prepare_push_session_branch`
   does (`sessions.cwd`, else the workspace path; it must be a Git repository and
   the chat must belong to a workspace).
2. The head is always the chat's current branch in that checkout
   (`git symbolic-ref -q HEAD`, minus `refs/heads/`). The client never names it.
3. The remote is chosen as for a push: the branch's upstream remote, else
   `origin`, else the only remote.
4. The repository (`host/owner/repo`) is resolved fresh from the checkout by the
   GitHub surface, the same resolution every GitHub write uses. When the chosen
   remote's URL is a GitHub URL for a different repository, prepare refuses: a
   head in another repository (a fork) is out of scope.
5. One `git ls-remote --symref <remote> HEAD refs/heads/<head> [refs/heads/<base>]`
   (no prompt, 15 s bound) reads the remote: the head branch's commit, the base's
   commit and, when no base was given, the remote's default branch, which becomes
   the base.
6. When the base commit is present locally, `git rev-list --count <base>..HEAD`
   must be at least 1. When it is not present locally the check is left to GitHub
   (behaviour 16).
7. Prepare records, in an approval store keyed by the session: the repository,
   the remote, the head branch, the head commit, the base branch, the title, the
   SHA-256 of the body and the draft flag. It answers `{ status: "prepared",
   approvalId, expiresAt, statement, repository, head, headSha, base, draft }`.
   `expiresAt` is RFC 3339, two minutes out. Nothing is written anywhere.
8. `statement` is the host's own sentence, for example: Open a pull request in
   owner/repo: `feat/x` into `main` (head 1a2b3c4), titled "Add the thing".
   A draft reads "Open a draft pull request in ...".
9. `github/github_open_pull_request { sessionId, approvalId, title, body, draft, base }`
   refuses a worker's session first (before the approval is spent, before any
   process), then spends the approval (removed from the store, then checked),
   and only then looks at anything else.
10. The title, the SHA-256 of the body, the draft flag and the base sent at act
    must equal what prepare recorded; each difference has its own reason.
11. Then the checkout must still be on the approved branch at the approved commit,
    the repository must still resolve to the approved one, and the remote must
    still have the head branch at the approved commit and still have the base.
12. Then the open pull requests for that head branch are looked up:
    `gh pr list --repo <owner/repo> --head=<branch> --state open --json
    number,title,url,isDraft,headRefName,headRefOid,isCrossRepository`.
    A pull request whose head is in another repository is ignored. If one is
    found, nothing is created: it is linked to the chat and the answer is
    `{ status: "existing", pullRequest }`.
13. Otherwise `gh pr create --repo <owner/repo> --head=<branch> --base=<base>
    --title=<title> --body-file - [--draft]` runs with the body on stdin,
    `GH_PROMPT_DISABLED=1`, and a 60 s bound. The title and body are never part
    of a shell string; no shell is involved. The URL `gh` prints is parsed, it
    must name the approved repository, and the answer is `{ status: "created",
    pullRequest }`.
14. The link is a row in `session_pull_requests`, the table the Work pane and the
    chat's pull-request card read. A created pull request carries the attribution
    `bridgeOpened` (Bridge opened it at a person's request). An existing one keeps
    the attribution of a row the chat already had, and is otherwise `manual`.
    Linking publishes `GithubSessionPrsChanged` and asks the poller to watch it.
15. `pullRequest` is the chat-attached pull request shape the chat already reads
    (`SessionPullRequest`), built from what Bridge knows without another `gh` call.
16. A `gh pr create` failure is classified: "No commits between" is
    `nothing_to_open`; "already exists" is looked up once more and linked as
    `existing` when found; anything else is `github_refused` with `gh`'s own words
    in `detail` (at most 1 KiB, credentials stripped).
17. A `gh pr create` that does not finish in time is `timed_out`, and the message
    says the pull request may have been opened and that preparing again is safe:
    the lookup in behaviour 12 links it instead of opening a second one.
18. The two methods are additive at protocol 1.70 (`OPEN_PULL_REQUEST_MINOR`): a
    1.69 client still pairs with a 1.70 daemon. Artifacts are regenerated, never
    hand-edited.
19. `bridged` dispatches both methods; the Tauri shell runs them on
    `spawn_blocking`; the bodies live in `bridge_core::api`.
20. `src/api.ts` binds both methods; in mock mode approvals are single-use, expire
    after two minutes, belong to one chat, and a second open for the same branch
    answers `existing`. These are person-initiated host methods: no agent tool,
    MCP server or slash command exposes them.

## Refusals

Every refusal is `{ status: "refused", reason, message }`, sometimes with
`detail` (Git's or `gh`'s words) or `availability` (why `gh` cannot be used).
`reason` is a stable snake_case code. No refusal runs a GitHub write.

Prepare and act:

- R1 `worker_checkout`: the session is a worker (non-zero `depth`, or a
  `worker_runtime` row). Checked first, before any process starts.
- R2 `no_checkout`: no folder, not a Git repository, or no workspace.
- R3 `detached_head`: the checkout is not on a branch.
- R4 `empty_title`: the title is empty or whitespace only.
- R5 `title_too_long`: more than 256 characters. `invalid_title`: it contains a
  line break or another control character.
- R6 `body_too_long`: more than 65,536 bytes.
- R7 `invalid_base`: the base is not a valid branch name.
- R8 `github_unavailable`: `gh` is not installed or not signed in; `availability`
  carries the existing `GithubAvailability` value (`notInstalled`, or
  `notAuthenticated` with its remediation).
- R9 `no_github_repository`: the checkout does not resolve to a GitHub repository.
- R10 `no_remote`, `ambiguous_remote`: as for a push.
- R11 `repository_mismatch`: the chosen remote is a GitHub URL for another repository.
- R12 `auth_failed`, `remote_unreachable`, `timed_out`: the remote could not be read.
- R13 `branch_not_on_remote`: the remote has no branch of that name. Push first.
- R14 `remote_branch_not_at_head`: the remote branch is not at the local head. The
  message says to push first.
- R15 `default_branch_unknown`: no base was given and the remote named no default.
- R16 `base_missing`: the base branch is not on the remote.
- R17 `head_is_base`: the head branch is the base branch.
- R18 `nothing_to_open`: the head has no commit the base lacks.

Act only:

- R19 `approval_unknown`, `approval_expired`, `approval_wrong_session`: nothing
  else runs (no git, no `gh`).
- R20 `title_changed`, `body_changed`, `base_changed`, `draft_changed`: what the
  client sent differs from what was approved.
- R21 `branch_changed`, `head_moved`: the checkout left the branch, or its head
  moved, after approval.
- R22 `repository_changed`: the checkout now resolves to another repository.
- R23 R13 to R16 again, read fresh from the remote: a branch pushed again after
  approval is `remote_branch_not_at_head`.
- R24 `github_refused`: `gh pr create` failed for another reason; `detail` carries
  its words.

## Known limits

- An approval proves that a client holding the daemon token called prepare, the
  same property as the GitHub action and push approvals.
- When the base commit is not present locally (never fetched), "nothing to open"
  is only known when GitHub refuses the create (behaviour 16).
- The lookup in behaviour 12 is by branch name in the same repository; a closed
  or merged pull request for the branch is not reused, a new one is opened.
- The approval store is in memory: a daemon restart forgets prepared opens.
- No reviewers, labels, assignees or milestones; no title or body written by a
  model; no head in a fork.
- Screen time counts pull requests agents opened; one Bridge opened at a person's
  request is not counted there.

## Tests

- T1 `api.rs`, local bare remotes and a stubbed `gh` only: prepare then act creates
  the pull request and links it with `bridgeOpened`; the title is passed as one
  argument and the body arrives on stdin byte for byte, including shell
  metacharacters; an existing open pull request is linked and none is created; a
  cross-repository pull request with the same branch name is ignored; each
  prepare refusal R2 to R18 that does not need the network; an approval used
  twice; an approval used with a different title, body, base and draft; a head
  that moved after prepare; the remote branch pushed again after prepare; an
  expired approval starts no process; a worker's session (by depth and by worker
  runtime row) is refused by both methods before any process and leaves the
  chat's approval unspent; a `gh` that is missing or signed out; a timed-out
  create says preparing again is safe, and preparing again links the pull request
  the slow create made; a "No commits between" refusal from `gh` is
  `nothing_to_open`.
- T2 `github_policy.rs`: the statement for a ready and a draft pull request.
- T3 `session_prs.rs`: linking keeps an existing row's attribution and writes
  `bridgeOpened` for a created one.
- T4 `bridge-protocol`: payload round trips, the drift test and the 1.70 handshake
  test (a 1.69 client pairs).
- T5 Vitest `src/api.test.ts`: mock prepare and open, single use, a different
  title is refused, wrong chat, expiry at two minutes, and a second open answers
  `existing`.
