# feat/first-run-path: Test Contract

Locked before implementation. Frontend only: no backend method, no wire change,
no Rust, no change to stored chat defaults, access or approvals.

## Functional Behavior

### When the guide exists
- One local key, `bridge.first-run.v1`, beside the setup key
  (`bridge.agent-onboarding.v1`). Values: `armed`, `dismissed`, `done`.
- The key is written `armed` only when the setup wizard is completed on this
  machine (`finishAgentOnboarding`). It never overwrites `dismissed` or `done`.
- Someone who already had Bridge data never sees the wizard, so the key is never
  armed for them and the guide never shows. Default mock data never shows it.
- Nothing is stored in `app_preferences`, the chat defaults or sync.

### Where
- On the new-chat screen, between the product line and the composer. It is not
  drawn in an open chat.
- Built from the primitives (`Button`, `Alert`); a container `section` holds
  layout and surface classes only. No `title` attribute.

### Steps, ticked from recorded state, never from a click
1. "Add a Git project": ticked when a workspace with a project id (a Git
   repository) exists.
2. "Describe a first task": ticked when a top-level chat exists in a workspace
   with a project id. Workers and nested chats do not count. Its line says
   where the chat runs: "in its own worktree" when the chat's folder differs from
   the project's folder, otherwise "in your own checkout".
3. "Changes ready to review": ticked when Bridge's own measure of that chat's
   changes (`sessionChanges`) is available, counts at least one file, and the
   chat has no running turn. Never worded as "Reviewed".

### Step 1 and the one "Add project"
- Until a project exists the guide says a project comes first.
- With no workspace at all, the screen's single "Add project" button sits in the
  guide's first step and is not drawn under the composer. The screen still has
  exactly one "Add project" button in every state.

### Plain folder
- A folder with no repository is still accepted.
- While the guide is armed and step 2 is not ticked, if the new-chat screen's
  selected folder has no project, the guide shows a notice that an isolated
  worktree needs a Git repository, with "Choose another folder", which opens the
  same folder picker.
- Connecting a folder from the new-chat screen moves an existing draft to that
  folder (as choosing a project from the list already does). Moving a draft to a
  folder with no project drops an explicit "Isolated worktree" choice, which the
  core refuses there.

### First chat isolation
- While the guide is armed and step 2 is not ticked, the new-chat draft for a
  project with a repository gets "Isolated worktree" selected once, through the
  per-draft override. It is not set again after the person switches it off,
  on re-render, or on a project switch, for the life of the window.
- Later chats keep the stored default.

### Example task
- "Use an example" puts "Read this project and suggest one small improvement.
  Then make it." in the composer and does not send it.
- Offered only while a project exists, step 2 is not ticked and the composer is
  empty, so it never replaces typed text.

### Review
- When step 3 ticks, the guide shows a short done state that points at the
  chat's Review action and offers "Open chat" and "Close".
- In that chat, while the guide is armed, the first finished turn with changes
  shows its Review button filled (`variant="default"`) and carries
  `data-first-run-review`. Other turns keep the outline button.
- "Close" stores `done`; "Dismiss", at any step, stores `dismissed`. Neither
  comes back.

### Copy
- A worktree is "a separate checkout of your repository"; "your own checkout is
  not touched". Never "sandbox", never "verified", no promise of workers, no
  mention of commit or pull request controls.

### Mock mode
- `?mockFirstRun` starts with no projects, workspaces, sessions or events, and
  model setup incomplete, so the wizard shows first.
- In that scenario every connected folder is a repository, except with
  `?mockFirstRun=plain`, where the default demo folder
  (`/Users/you/Developer/project`) is a plain folder and any other is a
  repository. "Choose another folder" picks a different demo folder.
- In that scenario a mock turn records one file change, and the mock
  `sessionChanges` counts only the chat's recorded file changes, so step 3 can be
  reached in a browser.
- With no flag the mock data is unchanged.

## Known limits
- Step 3 is measured over the chat's turns, not per turn: a running turn holds it
  back, and a later turn without changes does not untick it.
- The one-time isolation choice lives on the draft. Leaving the new-chat screen
  discards a draft (existing behaviour), and the choice is not set again in that
  window.
- The key is per browser profile: the web client in another browser does not see
  the guide.

## Tests
- `src/firstRun.test.ts`: storage (read, arm, arm never overwrites dismissed or
  done, write, unavailable storage); step derivation (no workspace, plain folder
  only, repository, a chat in a repository isolated and not, a worker or a chat
  with no project ignored, changes ready); `firstRunChangesReady` (available with
  files and idle, running, unavailable, no files).
- `src/App.firstRun.test.tsx`, through the real App on `?mockFirstRun`:
  - the wizard shows first; completing it arms the key and shows the guide with
    "A project comes first" and exactly one "Add project";
  - with the setup key already complete and no first-run key, no guide;
  - with default mock data (no flag) and empty storage: no wizard and no guide;
  - `?mockFirstRun=plain`: the notice and "Choose another folder"; choosing
    another folder ticks step 1 and the notice goes; still one "Add project";
  - the first draft shows "Work mode: Isolated worktree"; switched off it stays
    off after a project switch and the chat is created with
    `createWorktree: false`;
  - after the first chat, a new chat keeps the stored default (Work on branch);
  - "Use an example" fills the composer and creates nothing; with typed text it
    is not offered and the text is kept;
  - Dismiss stores `dismissed` and the guide stays gone after a remount;
  - a turn with changes marks the chat's Review button; the guide's done state
    shows "Open chat"; "Close" stores `done`.
- Existing: `src/App.deferNewChat.test.tsx` (one "Add project"),
  `src/App.composer.test.tsx`, `src/App.workspaceFolder.test.tsx`,
  `src/onboarding.test.ts`, `src/components/ModelSetupWizard.test.tsx`,
  `src/components/TurnChangesCard.test.tsx` stay green.
