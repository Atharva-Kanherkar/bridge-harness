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
- On the new-chat screen, between the headline and the composer. It is not
  drawn in an open chat.
- Built from the primitives: the frame is `Card` (rendered as a `section`
  labelled by its heading through `aria-labelledby`) with layout classes only,
  in both the steps state and the finished state; `Button` and `Alert` inside.
  No `title` attribute.
- A folder or project name inside a guide sentence is set apart in the stronger
  text colour, as the headline sets the project name.
- One polite `sr-only` live region announces a step when it ticks, for example
  "Step 1 done. Added bridge-harness.". When the guide moves back a step, the
  region drops the old tick: it speaks the plain-folder notice when that is
  why, and is empty otherwise.
- Focus goes to the composer after Dismiss, after Close, after "Use an example",
  and after the guide's "Add project" or "Choose another folder" has finished
  and its button is gone.

### The changes poll
- The guide measures its chat's changes only while that can still tick step 3:
  guide armed, a first chat exists, its changes not yet measured, the new-chat
  screen showing and no chat open. It stops for good at `dismissed` or `done`,
  once changes are measured, and while any other screen shows.

### Steps, ticked from recorded state, never from a click
1. "Add a Git project": ticked when a workspace with a project id (a Git
   repository) exists. Before the first chat the guide describes the draft it
   sits above: when the draft's folder has no project, step 1 is not ticked and
   the notice names that folder, even if another repository is connected.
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
  guide's first step and is not drawn under the composer. Once any folder
  exists, the one "Add project" is the Projects list's. The screen has exactly
  one "Add project" button in every state.

### Plain folder
- A folder with no repository is still accepted.
- While the guide is armed and step 2 is not ticked, if the new-chat screen's
  selected folder has no project, the guide shows "The folder {name} is not a
  Git repository. Bridge opened it, but an isolated worktree needs a Git
  repository." with "Choose another folder", which opens the same folder picker.
- Connecting a folder from the new-chat screen moves an existing draft to that
  folder (as choosing a project from the list already does). Moving a draft to a
  folder with no project drops an explicit "Isolated worktree" choice, which the
  core refuses there.

### First chat isolation
- While the guide is armed and no first chat exists, every new-chat draft on a
  project with a repository starts with "Isolated worktree" selected, through
  the per-draft override, including after leaving the screen and coming back.
- If the person switched it off on a draft in this window, later drafts stay on
  the stored default, across project switches. Switching it back on restores
  the isolated start. A draft that already carries an explicit choice keeps it.
- Chats after the first one keep the stored default.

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
- Pressing the marked Review opens the Changes pane and stores `done`: the mark
  goes at once and the finished card does not show again. The finished card
  stays for someone who has not pressed Review.
- "Open chat" opens the first chat.
- "Close" stores `done`; "Dismiss", at any step, stores `dismissed`. Neither
  comes back.

### Copy
- A worktree is "a separate checkout of your repository, so its edits go there
  instead of your own checkout". No stronger claim: never "not touched", never
  "sandbox", never "verified", no promise of workers, no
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
- The person's "switched off" choice is remembered for the window only. After a
  restart, with no first chat yet, drafts start isolated again.
- An archived first chat no longer counts, so after a restart step 2 and the
  isolated start can come back. Accepted.
- The key is per browser profile: the web client in another browser does not see
  the guide.

## Tests
- `src/firstRun.test.ts`: storage (read, arm, arm never overwrites dismissed or
  done, write, unavailable storage); step derivation (no workspace, plain folder
  only, repository, a chat in a repository isolated and not, a worker or a chat
  with no project ignored, changes ready, the draft on a plain folder while a
  repository exists); `firstRunChangesReady` (available with files and idle,
  running, unavailable, no files); `firstRunChangesMeasured`.
- `src/App.firstRun.test.tsx`, through the real App on `?mockFirstRun`, with
  the folder picker answering from a queue:
  - the wizard shows first; completing it arms the key and shows the guide, a
    `Card` labelled by its heading, with exactly one "Add project";
  - with the setup key already complete and no first-run key, no guide;
  - with default mock data (no flag) and empty storage: no wizard and no guide;
  - `?mockFirstRun=plain`: the notice names the folder in the stronger colour,
    exactly one "Add project" (the Projects list's), focus on the composer;
    "Choose another folder" ticks step 1, the notice goes, focus on the
    composer, and the live region says "Step 1 done. Added another-project.";
  - selecting the plain folder again while the repository exists puts the guide
    back on step 1 with the notice, and the live region speaks the notice
    instead of the old "Step 1 done";
  - isolation comes back on a new draft after leaving for Settings and back;
  - switched off, it stays off across a project switch and a new draft, and the
    chat is created with `createWorktree: false`;
  - after a first chat that ran isolated, a new chat keeps the stored default;
  - connecting a plain folder moves an open draft with text and a non-default
    model: text and model kept, the explicit isolated choice dropped;
  - "Use an example" fills the composer and creates nothing; with typed text it
    is not offered and the text is kept;
  - with two turns that changed files only the first Review is marked; pressing
    it stores `done` and the mark and guide go;
  - the finished card shows until Review is pressed; "Open chat" opens the
    first chat; "Close" stores `done` and focuses the composer;
  - Dismiss stores `dismissed`, focuses the composer, and stays after a remount;
  - the poll: not started when not armed; started on the review step; stopped
    on another screen, at `dismissed`, and once the changes are measured.
- Existing: `src/App.deferNewChat.test.tsx` (one "Add project"),
  `src/App.composer.test.tsx`, `src/App.workspaceFolder.test.tsx`,
  `src/onboarding.test.ts`, `src/components/ModelSetupWizard.test.tsx`,
  `src/components/TurnChangesCard.test.tsx` stay green.
