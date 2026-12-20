# Files tab and branch-aware Changes

Locked before implementation. Branch `feat-files-panel`.

## Backend: `workspaces/workspace_source_control`

1. A path staged and then edited again comes back twice: one `staged` row and one `unstaged` row, each with its own line counts.
2. An untracked file is an `untracked` row with its added-line count. A path holding a space survives parsing.
3. A staged rename is one `renamed` row at the new path carrying `previousPath`; the old path is not a row of its own.
4. On a branch cut from `origin/main` with one commit, `compare.baseRef` is `origin/main`, ahead 1, behind 0, and the committed file is a `committed` row with counts. Committed files are not repeated as uncommitted rows.
5. Before the first commit: `repositoryState` is `unborn`, no compare, and `compareUnavailable` says why. With no remote default branch: no compare, reason mentions the default branch.
6. Ignored files are listed by name, and a wholly ignored folder once as `dir/`, never its contents. Ignored paths are not change rows.
7. A folder that is not a repository answers `not_git` with nothing else.
8. Porcelain parsing: a `u` record is a `conflicted` unstaged row; `(detached)` leaves `branch` empty and keeps `head`.

## Backend: `workspaces/workspace_file_diff`

9. `staged` shows only the index change, `unstaged` only the working tree change, `untracked` the whole new file, `committed` the merge base to HEAD change.
10. `..`, absolute paths, and an escaping `previousPath` are refused.

## Protocol

11. Both methods are in the registry, typed table, daemon dispatch and Tauri handler; minor 1.122 is additive over 1.121; core results mirror the wire types; artifacts regenerate clean.

## Changes pane

12. The header names the current branch and the base (`feature → origin/main`) with ahead/behind marks when non-zero; when there is no compare it shows the reason instead.
13. "All changes" shows sections Staged, Changes, Committed on branch (with `vs origin/main`), each with a count. Empty Staged is hidden; Changes always shows.
14. The scope menu switches to Uncommitted (no committed section) and This chat (the chat's own files, from `session_changes`).
15. Clicking a row opens its diff, read with the row's own area; Open in Files and Reference in composer act on the path.
16. Section headers collapse and expand.
17. A clean checkout with nothing on the branch shows one "No changes" state.
18. A repeated poll with the same state does not re-render rows.

## Files pane

19. The dock tab and every "open in" link say Files, not Code.
20. Changed files take their status colour and letter; a folder takes the loudest status inside it; deletions do not tint folders.
21. Ignored files are drawn dimmed; an ignored folder is shown but cannot be expanded.
22. The header names the current branch.
