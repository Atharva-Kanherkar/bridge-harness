# feat/app-chrome-launcher-workflows: Test Contract

First implementation slice of the app redesign in issue #1490: the app icon
map, a shared app toolbar, the ⌘K launcher and Workflows (library, details,
900 px). The reference images are the issue's v3 mockups:
`v3/01-launcher.png`, `v3/02-workflows.png`, `v3/03-workflow-menu.png`,
`v3/compact.png` and `v3/icons.png`. Other screens in the issue follow in
later PRs.

## Functional Behavior

### Icons

- Every built-in app keeps its original `icon` for chat. A new `glyph` per app
  id is resolved at render time from `APP_GLYPHS`:
  Notes `FilePenLine`, Trails `Spline`, Pulls `GitPullRequestArrow`, Reviews
  `FileCheck2`, Workflows `Waypoints`, Memory `Layers3`, Mission Control
  `PanelsTopLeft`, Terminals `Terminal`, Usage `ChartLine`, Projects
  `Folders`, Agents `Cpu`, Store `Package`. Apps `Grid2X2`.
- Workflow actions: Edit `PencilLine`, Share `Users`, Dry run `ScanLine`,
  Draft `WandSparkles`, Workflow settings `SlidersHorizontal`.
- Glyphs are drawn at 16 to 18 px with `strokeWidth` 1.6 in compact rows and
  toolbars.
- The launcher, the Store and the sidebar pins on every non-chat view use the
  glyphs. The sidebar in a chat (view `workspace`, single paradigm) keeps the
  original icons, sizes, colors and row corners, pixel for pixel.

### Shared app toolbar

- `AppToolbar` renders at the top of an app screen, outside its scroll area:
  48 px tall, a hairline under it, the app glyph and name on the left, an
  optional breadcrumb (chevron + muted link), actions on the right.
- It keeps the old title bar's duties: drags the window, carries the panel and
  history controls when the sidebar is hidden, keeps clear of the traffic
  lights, and shows the Open navigation button below `sm`.
- Only Workflows opts in for now. Every other view keeps `AppTitleBar`
  unchanged.

### Launcher (⌘K)

- Panel 680 px wide, 8 px corners, hairline border, popover surface.
- Search row: glyph, input with the placeholder "Search apps, chats and
  actions" (or "Search apps and chats" without actions), `esc` key hint.
- A waiting app appears once, in Needs you, as one row: glyph, name,
  "48 waiting for you" (capped counts read "50+ waiting for you"), chevron. Its
  grid tile carries no second count. The section keeps an accessible name.
- Apps: a "Pinned" legend at the right of the section label; a 3-column grid
  (2 below `sm`, 1 below 400 px); each tile is glyph + name, with a pin mark
  aligned at the right of a pinned tile. The highlighted tile is filled and
  ringed. Tiles keep their option role, accessible name
  ("Usage, pinned, 48 waiting for you") and the pointer pin button that never
  opens the app.
- Recent chats: under a hairline, at most three while nothing is typed (the
  mockup's resting panel fits without scrolling) and at most five matches for
  a query, each with its detail (project name) at the right.
- Footer names only what applies to the highlighted item: ↑ ↓ Move always;
  ⌘P Pin or Unpin on an app; → Open submenu on a command with a submenu;
  ⌫ Back inside a submenu; ↵ then a bold "Open Workflows" (an app),
  "Open chat", "Run" (a command), "Search" (search rows). A pin result
  replaces the hints while it speaks.
- Search, commands, submenus, personal apps, flat keyboard order, wrap,
  Return, Escape and ⌘P all behave as before.

### Workflows library

- Toolbar: Workflow settings (sliders icon button), a separator, New workflow
  (primary).
- Heading "Library" with Search (icon button that opens a field), Filter
  (menu of states) and Import (outlined).
- The draft box: wand icon, "Describe a workflow, like “Summarize open issues
  every Friday”" (shorter "Describe a job to automate" below 760 px), Draft
  button (Return glyph). Drafting, import and the import list behave as before.
- Underline tabs: All (count of workflows), Inbox (needs-you count),
  Templates, Native schedules. The indicator slides between tabs; reduced
  motion turns the slide off. Counts ignore search and filter.
- Rows share one grid: Workflow (glyph from what starts it, name, agent mark
  and "Claude · Bridge"), Trigger ("New email", "Fridays at 16:00",
  "Weekdays at 09:00", "Review requested", "Daily at 18:00"), Last run (status
  icon and label, then "3 min ago" / "Yesterday" / "4 days ago"), Next run
  ("On event", "Next Friday", "Mon, 09:00", "Today, 18:00", "Paused" with a
  pause icon, "Needs approval"), and a run button.
- Below 760 px the Trigger column folds under the name; below 540 px the
  fields stack with labels. No horizontal scroll.
- Clicking a row opens its details. The run button and Reconnect never open
  the row. Run is disabled (dimmed) for a paused, unapproved or busy workflow.
- Errors stay visible on the row: connector trouble ("Slack needs sign-in in
  Claude.") with Reconnect in place of run, and repo file export errors.
- Search narrows by name; Filter narrows by state (All, Needs you, Failed,
  Active, Paused). An empty result says so and offers Clear filters, which
  resets both.

### Workflow details

- Toolbar: "Workflows › Library" (Library returns to the list), Dry run
  (scan icon), Run now (primary), More (ellipsis). An unapproved workflow
  shows Approve (or "Approve for me" when shared) as the primary action and
  Run now stays disabled.
- More menu, 208 px wide, 6 px corners: Edit workflow, Pause or Resume,
  Share with team (personal, when the person has a writable team) or Copy to
  personal (shared), a divider, then Delete workflow in red (labelled
  "Delete workflow for the team" when shared). Read-only hides Edit and
  Delete. Escape and choosing an item return focus to More.
- Heading: the workflow name; under it a status dot and
  "Active · Bridge · Next run Monday at 09:00".
- Steps: numbered, a rail between them, a heading from the first line of the
  instructions (or "Step N" when there is none), the agent mark with
  "Codex · GPT-5" at the right, the rest of the instructions below.
- Recent runs: status, "Today, 09:00", duration, chevron; manual, dry, event
  and catch-up runs say how they started after the time.
- Right column: Schedule (or Trigger), Access (grants as "GitHub · Read",
  "Notion · Ask before writing"; worktree; always-allowed tools with revoke),
  Budget per run ("10 minutes · 20 tool calls"), Repo file when present.
- Shared, read-only and team rules, confirmation dialogs, the run view and the
  editor behave as before.

## Unit Tests

- `registry.test.ts`: every app id has a glyph; glyphs never replace `icon`.
- `format.test.ts`: `shortTrigger`, `runAgo`, `nextRunLabel`, `runStamp`,
  `nextRunSentence` for the sample times above, plus tomorrow, next-week and
  missing values.
- `workflowGlyph`: event apps, schedule shapes, archive names.

## Integration / Functional Tests

- `AppLauncher.test.tsx`: one waiting row, no tile badge, capped count, three
  columns, footer hints per item kind (app, chat, command with submenu, inside
  a submenu), pin feedback replaces hints, Pinned legend.
- `AppLauncher.actions.test.tsx`: unchanged behavior still passes.
- `BridgeSidebar` tests: glyphs and `rounded-app` rows on an app view, the
  original icons in chat.
- `WorkflowsScreen.test.tsx`: toolbar actions, tab counts, row cells, run
  button does not open the row, search and filter with reset, Inbox count
  unaffected by filter, narrow and stacked classes present.
- `WorkflowDetail.test.tsx`, `TeamShared.test.tsx`, `RepoFile.test.tsx`,
  `Phase2.test.tsx`, `MultiStep.test.tsx`: actions through the More menu,
  approval precedence, delete confirmation, focus return.

## Smoke Tests

- `bun run build`, `bun run lint`, `bunx vitest run` all green.

## E2E Tests

- Screenshot rig (`~/.cache/feat-app-chrome-shots`): the real app in mock
  mode with the issue's sample data, Chrome at device scale 2, fixed clock
  2025-01-10 16:24 Asia/Tokyo, animations off. Diff against the v3 mockups:
  launcher panel, Workflows at 1176 x 764, details with More open, Workflows at
  900 px. Target: no differing pixel beyond anti-aliasing noise in any region
  the mockup draws; every residual difference is listed in the PR.
- Chat before and after: New Chat and a populated chat, Graphite and Paper,
  screenshots identical to main before opening and after closing ⌘K.

## Manual / cURL Tests

- `bun run dev`, open http://127.0.0.1:1420, ⌘K: walk the grid with arrows,
  ⌘P on an app, → into Jump to chat, ⌫ back, Escape.
- Open Workflows: search, filter Failed, Clear filters, open a row, More menu
  with keyboard, Escape returns focus, Delete asks for confirmation.
- Resize to 900 px and to 500 px: no horizontal scroll.
- No cURL: no wire changes.
