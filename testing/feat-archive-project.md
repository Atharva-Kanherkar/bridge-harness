# Archive a project contract

A person can put a whole project away, with every chat in it, and bring it back.
Archiving a project is soft: it never deletes a session, a forest entry or the
project's folder. It reuses the per-chat archive for each chat, so each chat's
own worktree is reclaimed only when nothing unsaved is in it, exactly as the
chat-level Archive does. The destructive `workspaces/archive_workspace` stays
as it is and is not wired to this action.

## Functional behavior and tests

- `workspaces/archive_project` archives every visible top-level chat in the
  project (workers and asides go with their root), then marks the project
  archived. Running chats are stopped by the chat archive. Test: two chats, one
  with a worker, all hidden from app state afterwards; the project is gone from
  `state.workspaces`; every session row and forest entry still exists.
- The result says how many chats were archived, how many bytes their worktrees
  freed and how many worktrees were kept. A kept worktree does not fail the
  archive. Test the counts with one reclaimable and one dirty worktree.
- Chats the person archived before the project archive are not counted and are
  not brought back by restoring the project. Test it.
- Archiving an already archived project changes nothing and succeeds.
- An unknown project id is an error and changes nothing.
- A project with an open project terminal is refused with a readable message,
  as `archive_workspace` does.
- If a chat fails to archive, the project is not marked archived, and the chats
  archived so far stay archived with their project marker. A retry finishes.
- New chats cannot start in an archived project (`create_workspace_session` and
  `start_session` refuse with "This project is archived"). The archive marks the
  project under the same workspace operation lock those paths hold, and refuses
  if a chat appeared after the chat pass.
- `workspaces/list_archived_projects` lists archived projects, newest first,
  with title, folder, archived time and how many chats came with them.
- `workspaces/unarchive_project` clears the project's archived mark and returns
  only the chats its archive put away. No worktree is restored, no model starts.
  Test: restored chats are back in app state, the earlier archived chat is not.
- Unarchiving one chat from an archived project brings the project back into
  view (without its other chats), so a restored chat is never orphaned.
- Connecting a folder that belongs to an archived project fails with a message
  that names it and says where to restore it, instead of a UNIQUE error.
- Migration 117 adds `workspaces.archived_at` and
  `sessions.archived_with_workspace` to an existing database.

## UI

- Sidebar, grouped by project: each project header gets a `⋯` menu with
  "Archive project". Projects screen: each card gets an Archive button.
- Both ask first, naming the project and its chat count, and say that history
  is kept, running chats stop, worktrees are reclaimed only when clean and the
  folder is never touched.
- After archiving, the project and its chats leave the sidebar and the Projects
  screen; an open chat from it is closed; a notice reports the counts.
- Settings > Archived chats lists archived projects above conversations with a
  Restore button; restoring reports how many chats came back.
- New project on a folder of an archived project restores that project instead
  of failing.
- Mock mode (`bun run dev`) supports all of it.

## Verification

- Focused Rust tests for the api functions and migration, Vitest for the
  sidebar, Projects screen, Archived page and App flow.
- Regenerate protocol artifacts; protocol drift and command-signature gates.
- `bun run build`, `bun run lint`, `bun run test`.
- Dark and light screenshots of the menu, the card button, the confirm notice
  and the Archived projects list.
