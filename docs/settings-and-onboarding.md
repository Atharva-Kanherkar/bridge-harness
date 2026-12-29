# Settings and first-run setup

Bridge uses **coding agent** for a tool such as Claude Code, Codex, Cursor, OpenCode, or Grok. A model is the AI model that tool uses. Bridge's internal roles are task instructions, not another coding agent to install.

On first launch, choose one or more coding agents. Bridge shows which installations it found and which are missing:

- **Your own install:** Bridge uses the copy already on your computer or at your chosen location. You manage its updates. Bridge cannot remove it.
- **Bridge-managed:** Bridge downloads a separate copy where a supported installation recipe exists. Bridge can update or remove that copy. You still use your provider account.
- **Not installed:** install with Bridge when offered, or follow the vendor's installation instructions. If Bridge has no supported download or repair, it says so.

The next step handles installation and sign-in. Every selected agent must have a usable installation, be available, and report signed-in before the workspace opens. Closing a sign-in pane does not establish success; Bridge checks again. Unknown sign-in status stays unresolved. You can return to agent selection to remove an unfinished choice.

For Cursor and Grok, Continue opens and closes a temporary session to check sign-in and read the models the agent actually reports. It sends no chat message, but the agent may start its configured tools. Bridge repeats this check before opening the workspace. Routine background discovery does not open sessions.

If installation detection fails, you can retry or choose **Use detected agents**. Bridge still checks availability and sign-in. It labels installation ownership as unknown and offers no managed-install actions until detection recovers.

Bridge checks local sign-in facts. It does not verify your subscription, credits, or access to every advertised model. Setup chooses model defaults from the selected agents' usable catalogs. A limited catalog can use the same actual model for several purposes; this does not give it additional capabilities. You can change model preferences later. Existing installations with saved Bridge data or completed setup retain their current onboarding state.

### From setup to a first chat

Finishing agent setup opens the new-chat screen with a short guide above the composer. It has three steps, and each one ticks from what Bridge has recorded, not from a click:

1. **Add a Git project.** Choose a folder that is a Git repository. A plain folder still opens, but the guide says it is not a Git repository, because an isolated worktree needs one, and offers **Choose another folder**. Nothing needs reopening if the folder becomes a repository later: see [A folder that becomes a repository](#a-folder-that-becomes-a-repository).
2. **Describe a first task.** Write it in the composer and send it. While the guide is open and there is no first chat yet, a new chat in a Git project starts with Isolated worktree selected: it runs in its own worktree, a separate checkout of your repository, so its edits go there instead of your own checkout. Turning Isolated worktree off in the project menu under the composer, or dismissing the guide, leaves later drafts on your stored default. **Use an example** fills an empty composer with a starter task and never sends it. Chats after the first one use your stored default.
3. **Changes ready to review.** When a turn of that first chat ends with file changes, the step ticks and the guide points you to that turn's Review button, which is marked in the chat. Pressing the marked Review ends the guide.

**Dismiss** hides the guide for good, and so do **Close** on the finished guide and pressing the marked Review. Only finishing agent setup shows it, so an existing install never sees it. The guide's state is kept in this app's local storage, not in the data folder.

### Bring any chat into Bridge

On the new-chat screen, Bridge asks one time whether to add a command to the other coding agents on this computer: `/bridge` in Claude Code and OpenCode, `$bridge` in Codex. **Yes** adds it to every agent whose config folder is there, and shows what to type in each. **Not now**, or closing the dialog, adds nothing. Either way Bridge does not ask again.

**Settings > Coding agents > Bridge command** turns it on or off at any time, shows each agent's state, and offers **Repair** when a file is missing or old. The desktop app does this for the computer it runs on, whichever machine the window shows, and the answer is kept in its data folder, so it never syncs. The question itself is off (`ASKS` in `src-tauri/src/continue_command.rs`) until the Mac checklist in the [test contract](../testing/feat-bridge-command.md) has passed; `BRIDGE_ASK_COMMAND=1` shows it before that. What is added is in [`/bridge` in other agents](bridge-command.md).

## A folder that becomes a repository

Bridge links a plain folder to Git on its own, in the same chat, once the folder is a repository with at least one commit. It checks every few seconds while a chat in the folder is open, or while the new-chat screen or the new-orchestrator dialog shows it. Choosing a branch and Isolated worktree turn on, and the folder keeps its place in the sidebar. It waits for the first commit because a repository without one has no branch to choose and nothing to start a worktree from. A folder inside another repository stays a plain folder.

**Connect a repository**, in the GitHub pane, does the same for a repository that is already on GitHub. If the folder has no commits of its own, Bridge also brings down the repository's files and checks out its default branch beside the files already there. It never replaces a local file, an ignored one included. When names clash it leaves the folder as it was and lists them. A folder that has commits keeps its own history; only `origin` changes.

## Where settings live

| Destination | Controls |
| --- | --- |
| General | Appearance, typing and history search, menu bar, updates |
| Coding agents | Installation, sign-in, agent defaults, model preferences, agents |
| Permissions | Action approvals and browser copies |
| Data & storage | Import history and local disk cleanup |

Background task limits, internal role instructions, and specialized display controls live under Advanced. Existing links still open their corresponding detail pages. Built-in role setups remain editable through Advanced; the ordinary saved-setup list shows your own setups.

Agents are also beside New Chat. Archived chats and scheduled tasks open from the sidebar.

## Changing settings from a chat

Any top-level chat can change some settings when you ask: "make the theme light", "hide thinking in chats", "make Sonnet my default model". The chat uses two tools on Bridge's own `bridge` tool server, `settings_read` and `settings_change`, on Claude and Codex. OpenCode 2.x reaches Bridge's tools through its own `execute` tool, so its calls do not show as Bridge's cards.

| Key | Values | Applies to |
| --- | --- | --- |
| `appearance.theme` | system, light, dark | every open window, at once |
| `appearance.skin` | graphite, vibrancy, omarchy | every open window, at once |
| `transcript.showThinking` | true, false | every open window, at once |
| `transcript.autoExpandEdits` | true, false | every open window, at once |
| `newChat.model` | a harness and model, or default | new chats |
| `newChat.effort` | a level the default model supports, or default | new chats |
| `newChat.createWorktree` | true, false, or default | new chats |
| `newChat.activeTurnInput` | steer, queue, or default | new chats |

The list is closed on purpose. A chat cannot change default access, permissions, API keys, accounts, budgets, worker limits or approvals: an agent must never widen what it may do. It cannot change **Tool calls in chat** either, which decides how much of its own work you see; that one is yours, in Settings, General. Workers get neither tool. New-chat changes go through the same checks as [New chat defaults](chat-defaults.md), and only the application-wide defaults change; a project with its own value keeps it, and the chat says so.

Appearance and transcript choices are stored by the core (`config/get_app_preferences`, `config/save_app_preferences`) and announced with `config/app_preferences_changed`, so a change from a chat, Settings or another window reaches every window. Each window keeps a copy in localStorage only to paint its first frame. The live eval is `settings_tools_eval` in bridge-core; the test contract is [feat-bridge-control-mcp](../testing/feat-bridge-control-mcp.md).

Saved color themes are their own records (`config/list_themes`, `config/save_theme`, `config/remove_theme`, `config/select_themes`, announced with `config/themes_changed`), not app preferences: an older Bridge resets the preferences record when it holds a field it does not know. A write names the revision it was based on; `stale` means read again and retry, and `exists` means another theme has that id and `replace` was not set. `bridge_core::themes::check` decides what is stored, `src/themes/check.ts` gives the same answers in the app, and `src/themes/open.ts` reads theme files, T3 Code's included. A new or changed rule goes in both checks and in the shared examples: edit `scripts/theme-fixtures.mjs`, run it, then run `UPDATE_THEME_DIGEST=1 bunx vitest run src/themes`. The test contract is [feat-themes-foundation](../testing/feat-themes-foundation.md).

A theme may have a **picture** behind the window (`picture` in the theme file): one of the scenes that ship with Bridge (`scene:monochrome`; the files are in `src/themes/scenes`) or a stored picture (`assets/<hash>.<ext>`, kept beside the notes). `src/components/ThemeBackdrop.tsx` draws it, the theme's own background is laid over it by `dim`, and what holds text is a panel on top. `drawnPicture` makes a panel more solid than the person asked for where text could drop under 4.5 to 1 on any picture. A person adds one with **Use a picture** (`src/themes/ownPicture.ts`): it is drawn anew as a JPEG, which leaves out where and when a photo was taken, and gives the theme its first colors. A theme with a person's own picture goes out by link and to a team or an organization, and not on the public list. Until a theme is chosen dark mode wears the first of `scenes` in `src/themes/palettes.json`, Monochrome (`wornTheme`), and light mode wears Paper. The test contract is [feat-theme-pictures](../testing/feat-theme-pictures.md).

A theme may also have **CSS** (`css` in the theme file, as in T3 Code). The check (`src/themes/css.ts`, and `check.rs` in the core) refuses whatever could load something. `wearableCss` (`src/themes/wornCss.ts`) then keeps only what changes a look and scopes it to the chat and the sidebar; what Bridge asks the person with is marked `data-own-look` and left alone. It is off in high contrast and with Omarchy. CSS is shared like a picture. The test contract is [feat-share-whole-themes](../testing/feat-share-whole-themes.md).

VS Code themes come from [Open VSX](https://open-vsx.org) through Settings > Themes > VS Code, or from a file. The core downloads and checks a package (`bridge_core::themes::open_vsx`: two fixed hosts, in memory only), the app turns its colors into Bridge themes (`src/themes/vscode.ts`), and `config/save_theme_pack` keeps them together. Search words and the name of a chosen extension go to Open VSX; nothing else does, and nothing is sent before that tab is opened. After a change to the reader, run `node scripts/theme-corpus.mjs` against the 60 most downloaded extensions. The test contract is [feat-themes-open-vsx](../testing/feat-themes-open-vsx.md).

A chat proposes a theme with two tools, `themes_read` and `themes_draft` (`bridge_core::themes::draft`). A draft is kept beside the themes and is only shown: neither tool saves or chooses anything, and `settings_change` has no key for it. A chat that has the tools is also told, in one sentence of its opening context (`SESSION_GUIDANCE`), that it runs inside Bridge and that "this app" is Bridge when it has no project. The card (`src/components/ThemeDraftCall.tsx`) reads the draft with `config/get_theme_draft`, works out its colors with the theme editor's functions, and **Try it on** (`src/themes/trying.ts`) shows it on all of Bridge until the person puts it back or keeps it. A tile on the Themes page does the same. With `scene` the chat also draws what lies behind the app: HTML that `html_render::preview::scene` renders once in the preview browser, with the functions of `themes/scene-kit.js`. The WebP is kept beside the notes, the page is not, and the chat gets a small copy back to look at. `themes_read` with `scene_guide` answers the style guide (`themes/scene-guide.md`). After a change to these tools, run the [theme evals](../testing/evals/themes/README.md). The test contract is [feat-themes-chat](../testing/feat-themes-chat.md).

A theme is shared through a page. **Share** (`config/share_theme`, `bridge_core::themes::share`) puts the theme on a page of Notes as one `bridge-theme` block, publishes that page and answers its artifact; the normal Share dialog then decides who can open it, and the first time that is nobody. The name, the colors and the credit leave the Mac, nothing else does, and only on Share. A reader's Bridge checks the block (`src/themes/shared.ts`), shows it, and **Add and use** saves a copy with an id of its own, which nothing done to the page reaches. In a browser the page has one button, **Add to Bridge**: a `bridge://theme/` link that opens Bridge, which fetches the theme (`config/take_linked_theme`, `bridge_core::themes::link`), saves it and wears it, with an Undo (`src/themes/fromLink.ts`). The test contracts are [feat-themes-share](../testing/feat-themes-share.md) and [feat-theme-add-to-bridge](../testing/feat-theme-add-to-bridge.md).

A theme is published for others to find through a **list** in Bridge Cloud ([Lists of themes](artifacts.md#lists-of-themes)): the public one, or a team's or organization's. **Share** in a saved theme's menu offers a link, a team and everyone in one dialog, and says up front which of them an organization has turned off. Publishing sends the fields that a link sends, without the pack it is filed under here, and the person's name only if they leave **Show my name with it** on. Settings > Themes shows the public list under Explore and the others under Your team. The public list is read without the account, so the cloud is not told who looks. Every theme a list sends passes `bridge_core::themes::check` before it is drawn, and `config/take_listed_theme` hands one on only when its text has the SHA-256 that was listed (`bridge_core::themes::lists`). The app then saves a copy as it does for a shared page (`src/themes/addShared.ts`). Nothing is asked of a list before a person opens the Themes page or Share. The test contract is [feat-themes-list](../testing/feat-themes-list.md).

## Marketplace

**Apps** connect services and tools to supported coding agents. **Skills** add reusable instructions and workflows. Coding-agent installation lives in Settings, under Coding agents. Scheduled tasks have their own sidebar destination.

The test contract and real-provider review steps are in [the setup test contract](../testing/feat-simple-settings-onboarding.md).
