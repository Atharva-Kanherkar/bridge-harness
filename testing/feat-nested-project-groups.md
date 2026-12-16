# feat/nested-project-groups: test contract

Nested project groups in the rail and on the Projects screen, with each
repository's main checkout and worktrees listed under it. Locked before the
frontend was written. Core's half (migration 137, `project_layout.rs`,
protocol 1.109) is tested in `bridge-core` and `bridge-protocol`; this
contract covers what the app draws and asks core to keep.

## Functional behavior

### Protocol, as the app reads it

- `workspaces/get_project_layout` → `ProjectLayout { groups, places }`.
- `workspaces/create_project_group { name, parentId?, index?, color? }` →
  `{ groupId, layout }`.
- `workspaces/update_project_group { id, name?, color? }`,
  `workspaces/delete_project_group { id }`,
  `workspaces/arrange_projects { container, children }`,
  `workspaces/set_project_collapsed { item, collapsed }` → `ProjectLayout`.
- `workspaces/project_layout_changed` (empty) means "read the layout again".
- `api.ts` serves all six plus `onProjectLayoutChanged`. Outside the desktop
  app a mock keeps the layout in memory with core's rules (the same refusals,
  the same messages) and fires the hint only when something changed. The mock
  starts with nested groups (Work › Apps holding the demo project, and an
  empty Personal group), so the dev server shows the feature.

### Rules the client mirrors (`projectLayoutRules.ts`)

- `arrange` puts `children` first in the container, in that order; what was
  arranged there and not named keeps its order after them. A moved item leaves
  its old container, which is renumbered. Duplicates keep their first place.
- Refused, with core's message, and nothing changes: an unknown group,
  project or workspace; a group into itself or a descendant; nesting deeper
  than 16; anything but a project's own checkouts into a project; a checkout
  out of its project; a plain folder into a project; more than 5,000 children.
- `create` refuses a blank name or one over 120 characters, and an unknown
  parent; it puts the group at `index` (default last) among the container's
  arranged children. `update` trims the name; an empty colour clears it.
  `delete` moves the group's children into its container at its place, in
  order, and deletes nothing else. `setCollapsed` on a never-arranged project
  or workspace records the fold without giving it a position.

### The tree (`projectTree.ts`)

- `buildProjectTree({ layout, projects, workspaces, activity })` returns
  root nodes: groups, projects and plain folders.
- A container lists its arranged children by position (groups, projects and
  folders share one order). Unarranged ones are ordered by most recent chat
  activity, newest first, then by name. They follow when only groups have a
  place; once a project or folder there has one, they come first, so a project
  opened after someone arranged the rail is not under everything else.
- A project lists its checkouts. The main checkout (path equals the project's
  path, ignoring a trailing slash) is first unless it was arranged; then the
  arranged checkouts by position; then the rest by activity.
- Every workspace shows, chats or not. A project with no workspace left does
  not. A workspace whose project the app does not know shows as a folder.
  Places naming nothing the app knows are skipped; a group whose parent is
  gone sits at the top level; a group in a parent cycle is still shown once.
- Each node carries its container (for arrange), its depth (`aria-level`) and
  its folded flag.

### The rail (Project grouping, the default)

- A `role="tree"` labelled "Projects": group → project or plain folder →
  checkouts → chats. Rows are `treeitem`s with `aria-level`; foldable rows
  carry `aria-expanded`; children sit in a `role="group"`.
- Project rows show the project's name. Checkout rows show the workspace
  title only, with the branch in the row's hover; a title that is empty or
  repeats the branch gives way to the branch. Folder rows show the workspace
  title.
- Each level indents 12px, chats under a checkout too. A row's chat count,
  menu and "+" take no width until the row is hovered or has keyboard focus
  (or its menu is open), so the name has the row at rest; Tab from a row
  still reaches its buttons.
- Workspaces with no chats show, with their New chat action. A project row's
  New chat goes to its main checkout (else its first checkout).
- "No project" (chats with no workspace) is last. Chats whose workspace is
  unknown show under "Unknown project" before it.
- Chats inside a workspace follow the sort setting; the 12-row cap, pins,
  chat drag and Option+Up/Down work as before. Other groupings (date, agent,
  status, none) are unchanged.
- Clicking a row (or Enter) folds it and calls `set_project_collapsed`; with
  no host handler the fold is local.
- Keys on a tree row: Down/Up move to the next/previous row, Home/End to the
  first/last, Right unfolds a folded row or enters its first child, Left folds
  an open row or goes to the parent row. Enter opens a chat.
- Menus:
  - group row "Group actions for X": New subgroup…, Rename group…, Move to
    group…, Delete group.
  - project row "Project actions for X": Move to group…, Archive project,
    which asks once and puts away every checkout, the main one last. It stops
    at the first one core refuses and says why.
  - folder row "Project actions for X": Move to group…, Archive project.
  - checkout row "Workspace actions for X": Archive workspace.
  - Move to group… lists Top level and every group (indented), never the
    item itself or a group inside it, marks the current place, and offers New
    group…, which makes a top-level group and moves the item into it. Top
    level puts the item first and keeps the rest as it is on screen.
  - The Projects header offers New group (top level).
- Names are asked for in a small dialog (Input + Save); Enter saves, a blank
  name cannot be saved.
- Dragging a group, project or folder row onto another such row drops it
  before or after it (a line); onto the middle of a group row drops it into
  the group (the row is marked). A checkout moves only among its project's
  checkouts. No mark where core would refuse (a group into itself or below
  itself) or where nothing moves.
- A drop before/after sends `arrange { container, children: the container's
  full order on screen with the item moved }`; a drop into a group sends
  `arrange { container: group, children: [item] }`.
- Option+Up/Down on a structure row moves it one place in its container; at
  the edge nothing is sent.
- While a search or a filter is on: nothing can be dragged or moved; folding
  is ignored and every row that leads to a match is open; a row whose name
  matches shows with everything under it; rows leading to nothing are hidden.
- Search matches a chat on its workspace title, its project's name and every
  group above it.
- A refused call shows the app's error and core's layout again.
- Nothing can be moved until core's layout is on screen. A failed read is
  tried again after 1 s, then 2 s, up to 30 s apart, and moves stay off until
  one answers: a move sends the whole order on screen, so one made from a
  layout that never loaded would empty the person's groups.
- A daemon reconnect or a lagged stream rereads the layout, like the chat
  layout.
- After Option+Up/Down focus stays on the moved row, and is never taken back
  from a field the person has moved on to.

### Projects screen

- No groups: one grid of cards, as before.
- With groups: a section per top-level group (heading), nested groups as
  sub-headings inside it, then a last "Not in a group" section for root items.
- One card per project, titled with its name, listing its checkouts (main
  first) with branch, chat count and diff, and New agent / Archive workspace
  per checkout, and Archive project for all of them. A plain folder, and a
  project with one checkout, read like a single workspace.

### Archived items (core)

- An archived folder or checkout, and a project with no live checkout, is not
  on screen, so a move cannot name it. It stays right after the item it
  followed, so unarchiving puts it back beside its old neighbour.

## Unit tests

- `projectLayoutRules.test.ts`: arrange order and renumbering of the old
  container; every refusal; create at index and last; rename trim and colour
  clear; delete re-parents in place and keeps folded-only places;
  set-collapsed without a position; the mock fires the hint only on change.
- `projectTree.test.ts`: nested groups; arranged then unarranged by recency;
  main checkout first unless arranged; empty workspaces present; project with
  no workspace hidden; unknown project's workspace as a folder; orphaned and
  cyclic groups; depth and containers; a checkout's label (title, else
  branch, else folder name) and whether its branch goes in the hover.
- `projectLayout.test.ts` (store): loads on first use; one reread per burst of
  hints; an arrange shows at once then keeps core's answer; a refusal rereads
  and undoes; a newer answer wins over an older refusal; collapse is
  optimistic; create returns the new id; a failed read is retried and moves are
  refused until one lands; a later failed reread turns moves off again.
- `sidebarChats.test.ts`: search on group and project names; visible keys
  while filtering (name match shows the subtree, pruning, No project).

## Integration / functional tests

Vitest jsdom:
- `BridgeSidebar.projectTree.test.tsx`: tree roles and levels; project name,
  checkout title with the branch in the hover, or the branch when the title
  adds nothing; empty workspace with New chat; No project last;
  fold calls `onSetProjectCollapsed`; menu actions call the host with the
  right params (New subgroup, Rename, Delete, Move to group, Top level, New
  group from the picker); keyboard navigation; drag before/after/into sends
  the right arrange; no mark for a group onto its own child; Option+Arrow
  moves; search expands a folded group to a nested match.
- Existing sidebar suites keep passing against the tree (workspace fixtures
  without a known project render as folders).
- `ProjectsScreen.test.tsx`: group sections and sub-headings, project cards
  listing checkouts main first, ungrouped last.

## Smoke tests

- `bun run build`, `bun run lint`, `bunx vitest run` green.
- `cargo test -p bridge-protocol` and `-p bridge-core --lib project_layout`
  green (no Rust change expected).

## E2E tests

- Mock mode in a browser: the rail shows Work › Apps › Bridge › its three
  worktrees; fold, rename, drag and Move to group work for the page's life.
- Real daemon: arrange and fold, restart the daemon, the tree is the same.

## Manual tests

- Screenshots for the PR: dark and light rail with nested groups, a drag in
  progress, and the Projects screen with group sections.
