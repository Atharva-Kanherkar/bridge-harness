# feat/review-auto-repositories: Test Contract

Auto-review (`feat-review-auto-incremental.md`) watched every repository the person opened in the
GitHub pane or reviewed before. This branch lets them pick the repositories.

## Behavior

- `ReviewJobSettings` gains `autoReviewSelectedOnly` (default `false`: an update changes nothing) and
  `autoReviewRepositories` (host, owner, name; trimmed, each once, case ignored). Turning the choice
  off keeps the picks.
- With the choice on, a repository that is not picked is never listed and never reviewed. With
  nothing picked, nothing is.
- A picked repository is watched even when its GitHub pane was not opened since Bridge started, from
  the newest workspace of any live project that has it.
- Changing the picks does not reset the other repositories: a push already seen still gets its review.
- Removing a repository stops a review that is about to start: the pick is read again under the store
  lock.
- `reviews/list_review_repositories` lists the GitHub repositories of live projects and of reviews in
  live workspaces, each once. A project without a GitHub remote is not offered.
- Review settings show the choice, the picks with Remove, and Add a repository.

## Tests

- `reviews/auto_tests.rs`: not picked, picked, unopened, removed while starting, the picker's list.
- `reviews/settings.rs`: defaults, normalizing, refusals, picks kept.
- `ReviewSettings.test.tsx`: the choice, add, remove, a failed list.
- `handshake.rs`: 1.151 is additive over 1.150.
