# feat/github-admin-merge — Test Contract

A repository admin can merge a pull request that branch protection blocks, the
way GitHub's own "Merge without waiting for requirements to be met (bypass
rules)" checkbox does. Bridge runs `gh pr merge --admin`; GitHub stays the
authority on whether the bypass is allowed.

Locked before implementation. The merge box (`src/components/github/MergeBox.tsx`)
and the server-issued approval (`github/github_prepare_act` then `github/github_act`)
are already on `main`; this adds one optional field to the merge action and one
field to the merge config read.

## Design decisions (locked)

- **No new method.** `GithubAction::Merge` gains optional `admin`; the existing
  `github/github_merge_config` result gains `viewerCanBypass`, read from
  `permissions.admin` in the same `gh api repos/{owner}/{repo}` response. No
  extra request.
- **`viewerCanBypass` means "may try", not "will succeed".** Branch protection
  with "Do not allow bypassing" or a ruleset without an admin bypass still
  refuses `--admin`; that refusal surfaces verbatim like any other.
- **The approval names the bypass.** `github_policy::summary` reads
  `merge PR #N (squash, bypassing rules)`, so the server-held approval and a
  declined message both say the bypass was part of what was approved.
- **Protocol 1.96.** `GithubAction` denies unknown fields, so a 1.95 daemon
  refuses a merge that carries `admin`. The bump makes a 1.96 client refuse a
  1.95 daemon at the handshake instead of failing at the click; a 1.95 client
  still pairs with a 1.96 daemon and never sends `admin`.
- **The checkbox is never sticky.** It starts unchecked on every open, Cancel
  clears it, and opening another pull request clears it. A refusal keeps it as
  it was, like the rest of the form.
- **Shown only when it can matter.** The checkbox appears when the viewer is an
  admin and the pull request is not clean (`mergeStateStatus` other than
  `CLEAN`), or after a merge GitHub refused for its rules. It is hidden on a
  draft and on a conflicting branch: bypass does not fix either.

## Functional behavior

- `merge_config` returns `viewerCanBypass: true` when `permissions.admin` is
  true, and `false` when the field is false or missing.
- `act(Merge { admin: Some(true) })` runs
  `gh pr merge N --repo o/r --squash --admin`; `admin: None` or `Some(false)`
  adds no `--admin`.
- The success message for an admin merge says the rules were bypassed.
- In the merge box confirm step, an admin sees an unchecked
  "Merge without waiting for requirements to be met (bypass rules)" checkbox.
  Checking it relabels the confirm button "Bypass rules and squash" (or
  "...and merge" / "...and rebase") and turns it destructive, and the lands row
  says branch protection is bypassed.
- Confirming sends `{ kind: "merge", ..., admin: true }` through
  `githubAct`. Unchecked sends `admin: undefined`.
- A merge refused for branch rules (branch protection, required reviews,
  required checks, repository rules, base branch policy) shows the reason
  verbatim, and for an admin the alert adds "Merge with admin rights", which
  checks the box. Merging still takes the confirm click.
- A non-admin never sees the checkbox or the retry.

## Unit tests

`bridge-core` `github_surface`:

- `merge_with_admin_sends_the_admin_flag`: the log has
  `pr merge 103 --repo fixture/project --squash --admin`.
- `merge_without_admin_omits_the_admin_flag`: `admin: None` and `Some(false)`
  leave no `--admin` in the log.
- `merge_config_reports_whether_the_viewer_can_bypass`: true with the default
  fixture, false with the `no-admin` toggle.
- `admin_merge_succeeds_where_a_plain_merge_is_blocked`: with
  `pr-merge-blocked`, the plain merge returns the refusal and the admin merge
  succeeds.

`bridge-core` `github_policy`:

- The summary and `describe` include `bypassing rules` only when `admin` is true.

`bridge-protocol`:

- A merge action without `admin` decodes to `None` and serializes without it;
  `admin: true` round-trips.
- `viewerCanBypass` round-trips on `GithubMergeConfigResult`.
- The 1.96 compatibility test: 1.96 accepts 1.95, 1.95 does not accept 1.96.

## Frontend tests (vitest, jsdom)

`src/components/GitHubPane.test.tsx`:

- Hidden when `viewerCanBypass` is false, even on a blocked PR.
- Hidden for an admin on a clean PR.
- Shown for an admin on a blocked PR; checking it relabels the confirm button,
  and confirming calls `githubAct` with `admin: true`.
- Cancel then reopen shows it unchecked.
- A refusal for branch rules shows "Merge with admin rights" to an admin;
  clicking it checks the box without calling `githubAct`; the next confirm
  sends `admin: true`. A non-admin sees the refusal without the retry.

`src/components/github/MergeBox` reducer: `admin` resets on `reset`,
`collapse` and `open`, and survives `fail`.

## Gates

- `cargo test -p bridge-core github_surface:: github_policy::`
- `cargo test -p bridge-protocol` (artifacts drift-clean after regeneration)
- `cargo test -p bridge-deck` command contract gates
- `bunx vitest run src/components/GitHubPane.test.tsx`
- `bun run lint`, `bun run build`

## Live check

Against a real repository with branch protection that requires a review:
an admin sees the checkbox, `--admin` merges the blocked PR, and a non-admin
account sees no checkbox.
