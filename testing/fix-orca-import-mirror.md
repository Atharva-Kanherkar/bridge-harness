# fix/orca-import-mirror: Test Contract

The Orca import reproduces Orca's sidebar in Bridge's project layout: Orca's groups (nesting, names, colours, folded state), every live local repository as a project with its main checkout and worktrees, Orca's folder workspaces under their names, all in Orca's order, and the Claude Code and Codex sessions that ran in those places. It builds on the Orca import (`feat-import-orca.md`) and the project layout (`project_layout.rs`).

Facts this is built on (Orca 1.4.271's renderer, `out/renderer/assets`, and a real profile read read-only):
- `projectGroups` is a profile document: an array of `{id, name, parentGroupId|null, tabOrder, isCollapsed, color|null, connectionId|null, rootProjectOrder?}`.
  - Orca drops a group with no `id` or a repeated `id`, names an unnamed one "Untitled group", and moves a group whose parent is unknown or itself to the top level.
- `repos[]` carry `projectGroupId` and `projectGroupOrder`. `folderWorkspaces[]` carry `name`, `projectGroupId`, `sortOrder` (ms) and `isArchived`. `worktreeMeta` values carry `sortOrder` and optionally `manualOrder`.
- The sidebar's order:
  - **Top level:** groups and ungrouped repositories, by `rootProjectOrder` for a group (none sorts first) and `projectGroupOrder` for a repository (none: its index in `repos` × 1000). Ties keep groups first, groups by `tabOrder`, then name, then id.
  - **In a group:** its folder workspaces (newest `sortOrder` first, then name), then its repositories (`projectGroupOrder`, else index × 1000), then its child groups (`tabOrder`, name, id).
  - **In a repository:** worktrees by `manualOrder` or `sortOrder`, newest first. Bridge puts the main checkout first.
- Orca's bot folders are folder workspaces under `~/.orca/bots/<bot>` in a "Bots" group.

## Functional Behavior

- **Reading:**
  - `projectGroups` joins `PROFILE_DOCUMENTS`; `settings`, `sshTargets`, `workspaceSession`, `ui` and every other document stay unread.
  - A group whose parent is missing, itself, or in a cycle goes to the top level. Groups nest at most 15 deep under a profile; deeper ones sit beside their parent.
  - Names are trimmed and cut to Bridge's 120 characters; a colour Bridge cannot keep is dropped.
  - `orca-profile-index.json` is read for each profile's id and name only.
- **The tree:**
  - A project per live repository on this Mac whose folder exists. SSH repositories and missing folders are left out and counted.
  - A folder per live, unarchived folder workspace whose folder exists, titled with Orca's `name`.
  - A worktree is adopted only when its repository is in a profile's `repos`. Worktrees of repositories no longer in Orca are counted ("worktrees of repositories no longer in Orca"), and the chats that ran in them come over archived. So do chats of a folder workspace Orca no longer has.
  - That holds only when every profile was read. A profile Orca has not updated yet (one the index lists, with a folder but no `profile-state.db`, or any with only the old `orca-data.json`) may list the repository or folder, so nothing counts as removed, its chats stay unarchived, and the report asks to open Orca once. The next import, with every profile there, places those chats.
  - An empty group (nothing came over inside it) is left out.
  - With more than one profile holding something, each profile's tree goes in a top-level group named after the profile.
  - Temporary folders and Bridge's own folders are never a project or folder.
- **Writing:**
  - A project's main checkout is made exactly as Bridge's own "open a folder" flow makes it (a workspace connected to the folder), never marked `external`. Worktrees are adopted in place as before (`external`).
  - A folder Orca made a workspace of is made even inside a hidden home folder (`~/.orca/bots/<bot>`).
  - Groups, projects, folders and checkouts are arranged in Orca's order; a group is folded when Orca folds it. Containers are written from the top down, so a group is in its final place before anything moves into it and any re-nesting in Orca comes over in one import.
  - On its first import, a project or folder the person already put in a group of their own stays there with its name and order, and the report counts it. Later imports leave it alone too. A project at the top level or never arranged takes Orca's place and name.
  - A group with nothing to hold is not made.
  - `import_orca_layout(kind, orca_id, bridge_id)` records what each Orca group, repository and folder became. A second import updates names and order and adds nothing twice. A group, project or folder the person deleted in Bridge is not made again; a deleted group's contents take its place.
  - A repository counts as deleted only when its project is gone or has no live workspace left. Archiving the main checkout alone leaves the project, its worktrees and new ones coming over; the archived checkout stays archived.
  - Nothing on disk is created, moved or deleted.
- **Chats:**
  - The tree is written before chats, so chats land under it.
  - Claude Code and Codex sessions whose folder is inside an imported repository, worktree or folder are imported, read by their own readers. A session inside a git repository nested in a plain folder is not that folder's. Temporary folders and Bridge's own stay out. No other session is opened.
  - Each imported chat with no workspace is filed under the deepest imported place holding its folder: its worktree or folder, else its repository's main checkout.
  - Placement never makes a new project for a folder where only archived chats ran.
- **Detection** counts what the import makes: chats (Orca's and the Claude Code and Codex sessions run in its places, each once, found by the same listing the import uses), projects (live local repositories whose folder exists), workspaces (worktrees whose folder exists, not archived, plus folders).

## Unit Tests

- **Reader:** groups with names, parents, colours, folded state and order; repository and folder fields; worktree `sortOrder`/`manualOrder`; a group with no id, a repeated id, a missing parent, itself as parent, and a two-group cycle; profile names from the index. `workspaceSession`, `settings` and `sshTargets` canaries never reach anything built, and only named documents are selected.
- **Tree (pure, folder existence injected):**
  - top-level order of groups and ungrouped repositories, with and without `rootProjectOrder`;
  - in a group: folders newest first, then repositories by order, then child groups;
  - worktrees newest first, main checkout excluded;
  - a removed repository's worktrees left out and counted; its chats archived;
  - missing and SSH repositories counted; archived and missing folders counted;
  - empty groups pruned; depth capped;
  - two profiles each under a group named after it.
- **Places matcher:** deepest place wins; a session in a nested repository under a plain folder is not the folder's; temporary and Bridge folders never match.
- **Adoption:** a repository becomes a project with a direct main checkout (not `external`, same title, path and branch as `connect_workspace_folder`); adopting again reuses it; a plain folder becomes a project-less workspace.
- **Placement:** archived-only chats never make a project; a live chat still does.
- **Unread profile:** with one profile's database missing nothing is archived or counted as removed; with it back, the removed repository's chats are.
- **Layout writer:** a chain of nested groups re-nested in reverse comes over in one import, every time.

## Fuzz and Mutation

- **proptest:** random `projectGroups`, `repos` and `folderWorkspaces` documents (garbage types, missing fields, cycles, deep chains) read without panicking, and the tree has every group once, no group inside itself, depth within the limit, each project and folder once.
- **cargo-mutants** on the tree, the reader's new fields, the places matcher and the layout writer: each surviving mutant is killed by a test or shown equivalent.

## E2E (core job, fixture home)

- Fixture `testing/fixtures/import/orca/1.4.271/sidebar.sql` (profile documents, paths under `{HOME}`) and `terminal-session.jsonl`, loaded by `orca_import/fixture.rs` onto real git repositories:
  - groups Work › Web, Work › Services (folded, coloured), Personal, Bots;
  - web-app with three worktrees (one with `sortOrder`), api, a gone repository, blog (main checkout only), cli at the top level;
  - a plain folder "Notes" in Web, a bot folder under `~/.orca/bots` in Bots;
  - a repository removed from `repos` whose worktree still has chats;
  - a `claude` session run in a terminal in api, one in a folder outside Orca.
- The job's layout equals Orca's tree; counts match detection; the removed repository's worktree is not adopted and is counted; its chat is archived; the bot chat sits under its folder; the terminal session is imported under api and the outside one is not; no main checkout is `external`.
- A second run adds nothing, keeps the layout, and a group and project deleted in Bridge stay deleted.
- Chats: what detection counts is what the job reads, terminal sessions included.
- A profile with no database: its chats come over unarchived; once it is back, a second run files them and archives only the removed repository's.
- Main checkout archived in Bridge, then a new worktree with a terminal session in Orca: both come over, and the checkout stays archived.
- A project already in the person's own group: the first and second import leave its group, name and checkout order alone.
