# feat/terminal-tabs — test contract

Locked before implementation. One workstream: the Terminals page (Agent
Fleet, `src/components/TerminalWorkspace.tsx`) takes Orca's tab-first
structure. Reference: stablyai/orca `b2d547757`, `tab-bar/strip`,
`tab-bar/terminal-tabs`, `tab-group/panel`, `terminal-pane/titles`.

The data model, the protocol and process lifetime do not change. A tab is
still a split tree of terminals in `src/terminal/layout.ts`; only the active
tab is mounted, so hidden tabs hold no GPU context.

## Shape of the thing

One strip at the top of the page replaces the toolbar row and the old tab
row. It holds the tabs, a "+" new-tab menu right after the last tab, and on
the right the actions for the focused pane: split right, split down, move to
a new tab, search, shortcuts.

A tab shows the shell or agent icon, its title, the pane count when it has
more than one pane, and a close button. The active tab is lifted and carries
an underline when there is more than one tab. Double-click renames,
middle-click closes, right-click opens the tab menu.

A tab with one pane draws no pane header: the tab is the header. A tab with
several panes gives each pane a slim header (grip, icon, title, status,
split, maximize, close) so panes in a split can be told apart, dragged and
closed. A maximized pane draws alone with no header; its tab shows a
"Restore panes" button. Right-click a pane header for its menu. One footer under
the panes states the focused pane's cwd and branch.

## Cases

### Strip and tabs
- [ ] T1 The page renders one `role="tablist"` labelled "Terminal tabs" and
  no "New Terminal" / "New Agent" toolbar buttons.
- [ ] T2 Each tab is `role="tab"` with `aria-selected` on the active one only;
  its accessible text is the display title (agent ids become labels:
  `claude` → "Claude Code").
- [ ] T3 A tab with N > 1 panes shows N; a one-pane tab shows no count.
- [ ] T4 Clicking a tab selects it, focuses its first pane, clears maximize,
  and mounts only that tab's panes.
- [ ] T5 ArrowRight / ArrowLeft / Home / End on a focused tab select the
  next / previous / first / last tab, wrapping at the ends.
- [ ] T6 Double-clicking a tab opens an inline title field; Enter commits
  through `renameTerminal` for the tab's first pane and the tab shows the new
  title; Escape cancels without a call; a blank title is not sent.
- [ ] T7 Middle-click (auxclick button 1) closes the tab.

### New-tab menu
- [ ] N1 "New tab" opens a menu: "Terminal", then every agent CLI.
- [ ] N2 "Terminal" creates a shell in a **new tab** (never a split), with
  no `cwd` override, and focuses it.
- [ ] N3 An agent item creates that agent in a new tab with
  `agentId` set and `restart: false`.
- [ ] N4 A missing CLI reports through `onError` with the readable message
  and adds no tab and no error row; a retry then succeeds.
- [ ] N5 With an empty layout the empty state's "Open a terminal" creates the
  first tab.

### Closing
- [ ] C1 The tab close button closes every terminal in the tab (one
  `closeTerminal` per pane) and removes the tab; the neighbour becomes
  active.
- [ ] C2 If one close fails, panes that closed are removed, the failed one
  stays, and the error row shows the readable message.
- [ ] C3 Tab menu "Close other tabs" closes every terminal outside the tab;
  "Close tabs to the right" closes only tabs after it; both are disabled when
  there is nothing to close.
- [ ] C4 Closing a pane from its header closes only that terminal
  (`closeTerminal(workspace, id)`), and a failure keeps the pane.

### Splits and panes
- [ ] S1 Strip "Split right" / "Split down" split the focused pane with the
  focused pane's observed cwd; repeated splits make distinct terminals and
  nested separators.
- [ ] S2 A one-pane tab renders no pane header; a split tab renders one
  header per pane with grip, title, split, maximize and close.
- [ ] S3 Tab menu "Split right" / "Split down" split that tab's focused pane
  (or its first pane when the tab is not active) and make it active.
- [ ] S4 Pane menu (right-click a split pane's header): Split right, Split
  down, Maximize / Restore, Move to new tab, Restart (only when ended), Close
  pane; each does what it says. The terminal body keeps the platform's own
  right-click (copy, paste), so the menu lives on the header, and rename stays
  on the header's title.
- [ ] S5 Maximizing shows only that pane without a header; the active tab
  shows "Restore panes", which brings every pane back without spawning.
- [ ] S6 "Move focused pane to a new tab" moves without spawning and blurs
  the terminal input before it leaves the DOM.
- [ ] S7 An ended pane shows "Process ended" with Restart; Restart calls
  `createTerminal({ restart: true })` and nothing launches on restore.
- [ ] S8 The footer shows the focused pane's cwd and the branch.

### Drag and drop
- [ ] D1 Dragging a tab over another shows an insertion bar on the side it
  will land; dropping reorders the tabs.
- [ ] D2 Dropping a pane on a tab moves the pane into that tab.
- [ ] D3 Dropping a pane on the panel background appends it beside the last
  leaf; a drop on a pane itself is ignored by the background handler.

### Persistence and shortcuts
- [ ] P1 Every layout change saves through `saveTerminalLayout`; navigating
  away flushes the full split tree.
- [ ] P2 The keyboard shortcuts in `src/terminal/shortcuts.ts` keep working;
  Cmd+T opens a new tab.

## Gates

- `bunx vitest run src/components/TerminalWorkspace.test.tsx src/components/ui`
  and the full `bun run test` frontend suite.
- `bun run lint`, `bun run build`.
- Fault injection: each new handler (tab close, close others, close to the
  right, tab keyboard nav, tab drop side, rename commit, new-tab placement)
  mutated by hand; every mutant must fail a test.
- Dark and light screenshots before and after, plus the tab menu and a split
  tab.
