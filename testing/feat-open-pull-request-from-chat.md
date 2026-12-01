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
3. The remote is chosen by the rule a Bridge push uses, in Git's own order: the
   branch's `pushRemote`, else `remote.pushDefault`, else its upstream remote
   (`branch.<head>.remote`), when that remote exists; else `origin`, else the
   only remote. One function makes the choice for both. The remote must have
   exactly one push URL (after Git's own rewriting) and must not be a mirror.
4. The repository (`host/owner/repo`) is parsed from that one push URL and from
   nothing else: no `gh repo set-default`, no other remote. Its host must be
   `github.com` (any letter case) or `ssh.github.com` (SSH over port 443), and is
   then written `github.com`. Any other host is refused, look-alikes included
   (`github.com.evil.example`, `evil.example/github.com/...`, userinfo such as
   `github.com@evil.example`, a trailing dot), as is a push URL that is not a
   repository address (a local folder, a `file://` URL). Bridge has no
   configured list of GitHub Enterprise hosts, so none is accepted. When the remote's fetch URL names another repository than its push
   URL, prepare refuses: a head in another repository (a fork) is out of scope.
5. One `git ls-remote --symref -- <push URL> HEAD refs/heads/<head>` (no prompt,
   15 s bound) only checks the address can be reached. Nothing relies on it for
   a commit or a branch name: Git runs with the checkout's own configuration
   (`core.sshCommand`, `url.*.insteadOf`), which the agent working there can
   change. The head branch's commit and the base's existence and commit are read
   from GitHub through `gh`, the channel that opens the pull request:
   `gh api --hostname github.com repos/<owner>/<repo>/branches/<branch>`, the
   branch name percent-encoded as one path segment. GitHub's head must be the
   checkout's head commit; a 404 is a missing branch, and the message says the
   signed-in account may also be unable to see the repository. When no base was
   given, the base is the `default_branch` of `gh api --hostname github.com
   repos/<owner>/<repo>`, through the same pinned call.
5a. Every base, named or GitHub's default, must be a branch name Git accepts,
   must not start with `-`, and must hold no Unicode format character (category
   Cf: bidirectional overrides and isolates, zero-width spaces and joiners);
   otherwise `invalid_base`. A head branch name holding a format character is
   `invalid_head`.
6. When GitHub's base commit is present locally, `git rev-list --count <base>..HEAD`
   must be at least 1. When it is not present locally the check is left to GitHub
   (behaviour 16).
7. Prepare records, in an approval store keyed by the session: the repository,
   the remote's name and its push URL, the head branch, the head commit, the base branch, the title, the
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
    the same remote name must be chosen with the same push URL (and so the same
    repository).
11a. Then, under the lock of behaviour 12 and immediately before the lookup and
    the create, GitHub must still have the head branch at the approved commit and
    still have the base (behaviour 5, read again).
12. Then, holding one host-wide lock until the link is written (so two approvals
    for one branch cannot both create), the open pull requests for that head
    branch are looked up: `gh pr list --repo github.com/<owner>/<repo> --head=<branch> --state
    open --json number,title,url,isDraft,headRefName,headRefOid,baseRefName,
    isCrossRepository`. A pull request whose head is in another repository is
    ignored. One into the approved base is linked with GitHub's head commit and
    the answer is `{ status: "existing", pullRequest }`; nothing is created.
    When the only ones go into another base, the answer is the refusal
    `already_open_into_another_base`, naming that base, with the pull request's
    URL in `detail`; nothing is linked or created.
13. Otherwise `gh pr create --repo github.com/<owner>/<repo> --head=<branch>
    --base=<base> --title=<title> --body-file - [--draft]` runs with the body on
    stdin, `GH_PROMPT_DISABLED=1`, and a 60 s bound. The title and body are never
    part of a shell string; no shell is involved. Every `gh` call on this path
    names the repository with its host and runs with `GH_HOST` and `GH_REPO`
    removed from its environment. The URL `gh` prints is parsed:
    - in the approved repository: behaviour 13a;
    - in another repository: `{ status: "openedElsewhere", url, repository,
      approvedRepository, notice }`, never linked and never read back;
    - none at all: the open pull requests for the branch are looked up again. One
      into the approved base is the one just opened (the first lookup, under the
      same lock, found none) and continues as 13a. Otherwise `{ status:
      "openedUnconfirmed", repository, head, base, readBack: unconfirmed,
      recorded: false, notice, detail? }`: the notice says to check GitHub before
      preparing again. Neither answer reads as "not opened".
13a. After a create, `gh pr view <n> --repo github.com/<owner>/<repo> --json
    headRefOid,baseRefName` reads the pull request back. When GitHub's head
    commit or base is not the approved one (a push raced the create), the answer
    is `{ status: "openedDiffers", url, repository, head, approvedHeadSha,
    githubHeadSha, approvedBase, githubBase, recorded: false, notice }`: nothing
    is linked, so no row says Bridge opened it, and the pull request is not
    turned into a draft or edited; the notice says it may hold commits nobody
    approved. Otherwise the answer is `{ status: "created", pullRequest,
    readBack, recorded, notice? }`: `readBack` is `confirmed` (GitHub's commit
    and base are the approved ones) or `unconfirmed` (the read-back failed; a
    `notice` says the commit is not confirmed). The row records GitHub's head
    commit, or none when unconfirmed; never the approved commit unconfirmed.
13b. When the link cannot be written after GitHub opened the pull request, the
    answer is still `created`, with `recorded: false`, the pull request as
    Bridge knows it, and a `notice` that it was not recorded; the failure is
    logged.
14. The link is a row in `session_pull_requests`, the table the Work pane and the
    chat's pull-request card read. A created pull request carries the attribution
    `bridgeOpened` (Bridge opened it at a person's request). An existing one keeps
    the attribution of a row the chat already had, and is otherwise `manual`.
    So a pull request Bridge opened in a create that timed out (behaviour 17) is
    labelled `manual` when preparing again links it.
    Linking publishes `GithubSessionPrsChanged` and asks the poller to watch it.
15. `pullRequest` is the chat-attached pull request shape the chat already reads
    (`SessionPullRequest`), built from what Bridge knows without another `gh` call.
16. A `gh pr create` failure is classified: "No commits between" is
    `nothing_to_open`; "already exists" is looked up once more with the same
    rules as behaviour 12 (`existing` into the same base, the refusal
    `already_open_into_another_base` into another, and `github_refused` saying
    Bridge could not find it open when the second look finds none); anything else is `github_refused` with `gh`'s own words
    in `detail` (at most 1 KiB, credentials stripped).
17. A `gh pr create` that does not finish in time is `timed_out`, and the message
    says the pull request may have been opened and that preparing again is safe:
    the lookup in behaviour 12 links it instead of opening a second one.
18. The two methods are additive at protocol 1.72 (`OPEN_PULL_REQUEST_MINOR`):
    `main` took 1.70 for archiving a project and another open branch holds 1.71.
    A 1.70 or 1.71 client still pairs with a 1.72 daemon. Artifacts are
    regenerated, never hand-edited.
19. `bridged` dispatches both methods; the Tauri shell runs them on
    `spawn_blocking`; the bodies live in `bridge_core::api`.
20. `src/api.ts` binds both methods; in mock mode approvals are single-use, expire
    after two minutes, belong to one chat, a worker or unknown chat is refused, a
    base like `-x` is `invalid_base`, a commit after the approval is `head_moved`,
    and open pull requests are kept per chat and per base: a second open into the
    same base answers `existing`, one into another base is
    `already_open_into_another_base`. A created answer carries a confirmed
    `readBack` and `recorded: true`; the page address parameter
    `?mockOpenPullRequest=unconfirmed|openedDiffers|openedUnconfirmed|openedElsewhere`
    makes the mock's creates answer that way instead. These are person-initiated host methods: no agent tool,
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
- R7 `invalid_base`: the base, named or GitHub's default, is not a valid branch
  name or holds a format character (behaviour 5a). `invalid_head`: the branch
  name holds a format character.
- R8 `github_unavailable`: `gh` is not installed or not signed in; `availability`
  carries the existing `GithubAvailability` value (`notInstalled`, or
  `notAuthenticated` with its remediation).
- R9 `remote_not_github`: the chosen remote's push URL is not a repository on
  `github.com` (behaviour 4). Checked before the remote is read or `gh` is asked.
- R10 `no_remote`, `ambiguous_remote`: as for a push. `unsupported_remote`: the
  remote has several push URLs or is a mirror.
- R11 `repository_mismatch`: the remote reads from one repository and pushes to
  another.
- R12 `auth_failed`, `remote_unreachable`, `timed_out`: the remote could not be read.
- R13 `branch_not_on_remote`: GitHub has no branch of that name, or the signed-in
  account cannot see the repository. Push first.
- R14 `remote_branch_not_at_head`: the branch on GitHub is not at the local head,
  whatever Git's own reading of the remote says. The message says to push first.
- R15 `default_branch_unknown`: no base was given and GitHub named no default.
- R16 `base_missing`: GitHub has no branch of the base's name.
- R17 `head_is_base`: the head branch is the base branch.
- R18 `nothing_to_open`: the head has no commit the base lacks.

Act only:

- R19 `approval_unknown`, `approval_expired`, `approval_wrong_session`: nothing
  else runs (no git, no `gh`).
- R20 `title_changed`, `body_changed`, `base_changed`, `draft_changed`: what the
  client sent differs from what was approved.
- R21 `branch_changed`, `head_moved`: the checkout left the branch, or its head
  moved, after approval.
- R22 `repository_changed`: the branch now pushes to another repository.
  `remote_changed`: the same repository, but another remote name or push URL.
  R9 to R11 are checked again here.
- R23 R13 to R16 again, read fresh from GitHub under the lock (behaviour 11a): a
  branch pushed again after approval is `remote_branch_not_at_head`.
- R24 `github_refused`: `gh pr create` failed for another reason; `detail` carries
  its words. Also: GitHub said one exists and none was found open, or a `gh`
  read on this path failed.
- R25 `already_open_into_another_base`: an open pull request for the branch goes
  into another base (behaviour 12); `detail` is its URL.

## Known limits

- An approval proves that a client holding the daemon token called prepare, the
  same property as the GitHub action and push approvals.
- When the base commit is not present locally (never fetched), "nothing to open"
  is only known when GitHub refuses the create (behaviour 16).
- The lookup in behaviour 12 is by branch name in the same repository; a closed
  or merged pull request for the branch is not reused, a new one is opened.
- The approval store is in memory: a daemon restart forgets prepared opens.
- Expiry is wall-clock time, read the same way as the push approvals in the same
  store. An act from the wrong chat spends the approval.
- Only `github.com` is accepted; a GitHub Enterprise remote is `remote_not_github`.
- Read-back (behaviour 13a) remains the defence for the race between the last
  check on GitHub and the create: a push in that window is `openedDiffers`, and
  the pull request stays open on GitHub for the person to review or close.
- A repository renamed or transferred on GitHub prints an address in the new
  name, which reads as `openedElsewhere`: never linked, so it fails safe.
- In a fork workflow the pull request opens inside the fork, against the fork's
  base, never upstream (`--head owner:branch` is not used).
- One lock serialises opening across all chats.
- Bridge runs `git ls-remote` with the checkout's own Git configuration, which the
  agent can write (the push path has the same property); nothing on this path
  trusts it for a commit or a branch name. The remote choice still reads that
  configuration. A follow-up can run these without repository-local config.
- A pull request Bridge opened in a timed-out create is labelled `manual` when
  preparing again links it (behaviour 14).
- No reviewers, labels, assignees or milestones; no title or body written by a
  model; no head in a fork.
- Screen time counts pull requests agents opened; one Bridge opened at a person's
  request is not counted there.

## Tests

- T1 `api.rs`, local bare remotes and a stubbed `gh` only. The remotes keep
  GitHub addresses (`git@github.com:o/r.git`): the fixture sets `core.sshCommand` (with `ssh.variant=simple`) to a script
  that serves the address from a local bare repository, so the code under test
  parses a real GitHub URL and nothing leaves the machine. The stubbed `gh api`
  answers a branch's commit from the same bare repositories, as GitHub's view. Prepare then act creates
  the pull request, reads it back as confirmed and links it with `bridgeOpened`; the title is passed as one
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
  the slow create made as `manual`; a "No commits between" refusal from `gh` is
  `nothing_to_open`. Also: a push URL that is not a repository address is
  refused at prepare and at act with no `gh pr` call; in a fork workflow
  (upstream `origin`, `pushRemote` another remote) the push remote names both
  the repository and the commit checked, the same remote `plan_push` picks; a remote URL, remote name, fetch URL or repository
  changed between prepare and act; a push that lands on GitHub during the create
  is `openedDiffers` with no row linked, and so is a read-back naming another
  base; a read-back that fails;
  an open pull request into another base, before the create and on the
  "already exists" second look; "already exists" with nothing found; a created
  URL in another repository is `openedElsewhere`; a create that names no pull
  request is found by head and base, or is `openedUnconfirmed`; a push URL on
  any host but github.com (GitHub Enterprise and look-alikes) is refused with no
  `gh` call, and an upper-case `GitHub.COM` is sent as `github.com`; with
  `GH_HOST` and `GH_REPO` set in the test's environment every `gh` call still
  receives `github.com/o/r` and neither variable; a checkout whose Git
  configuration (`core.sshCommand`) reports the old head while GitHub has
  another is refused at prepare and act before any `gh pr create`; the default
  base is GitHub's `default_branch` even when `ls-remote` reports another, and
  one that is `-x`, `bad..name` or holds U+202E or U+200B is `invalid_base`; a
  named base and a head branch holding a format character are refused before
  any `gh` call; the 404 message names the account's access; two acts on two
  approvals at once create one pull request; a link that cannot be written
  still answers `created` with `recorded: false`.
- T2 `github_policy.rs`: the statement for a ready and a draft pull request.
- T3 `session_prs.rs`: linking keeps an existing row's attribution and writes
  `bridgeOpened` for a created one.
- T4 `bridge-protocol`: payload round trips (including `openedDiffers` and
  `invalid_head`, and a read-back `differs` that no longer decodes), the drift
  test and the 1.72 handshake test (1.70 and 1.71 clients pair).
- T5 Vitest `src/api.test.ts`: mock prepare and open, single use, a different
  title is refused, wrong chat, expiry at two minutes, a second open answers
  `existing`, a worker and an unknown chat, `invalid_base`, `head_moved`,
  another base, and the four outcomes the mock address parameter asks for.
