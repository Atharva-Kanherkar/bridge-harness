<h1 align="center">Bridge</h1>

<p align="center">
  <strong>The last coding agent you'll ever need.</strong><br/>
  Claude Code, Codex, Cursor, OpenCode, Grok, and Pi, running as one team in one window, on your own subscriptions.<br/>
  Your rules gate every write, every worker returns a structured result, and the evidence behind each result is kept.
</p>

<p align="center">
  <a href="https://bridge.agentclash.dev/download"><strong>Download for macOS</strong></a>
  ·
  <a href="https://bridge.agentclash.dev">Website</a>
  ·
  <a href="https://bridge.agentclash.dev/changelog">Changelog</a>
</p>

<p align="center">
  <sub>macOS 12+ · Apple Silicon · Early-stage, under active development</sub>
</p>

<p align="center">
  <a href="https://github.com/Atharva-Kanherkar/bridge-harness/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/Atharva-Kanherkar/bridge-harness/ci.yml?branch=main&label=CI" alt="CI status"></a>
  <a href="LICENSE"><img src="https://img.shields.io/github/license/Atharva-Kanherkar/bridge-harness" alt="MIT License"></a>
  <a href="https://github.com/Atharva-Kanherkar/bridge-harness/issues"><img src="https://img.shields.io/github/issues/Atharva-Kanherkar/bridge-harness" alt="Open issues"></a>
</p>

<p align="center">
  <img src="docs/media/mission-control.webp" alt="Bridge Mission Control: four live agent conversations side by side, each with its own transcript and composer" width="900" />
</p>

---

## Ship more, babysit less.

Bridge is a native desktop app for running AI coding agents on real projects. Point it at a Git repository, start the agents you want, and let them work in parallel while you review what lands. Your code and your credentials stay on your machine.

### Every agent on its own branch

Run as many agents as you like on one repo. Every chat gets its own Git worktree and branch, so they never step on each other's files. Mission Control shows them side by side and flags the one waiting on you.

<p align="center">
  <img src="docs/media/feature-parallel.webp" alt="Mission Control with six chats live, each on its own branch, moving from working to verifying to done" width="680" />
</p>

### Switch harness mid-chat

Change model or provider inside one conversation, Codex to Claude Code to Cursor, without starting over. The provider session restarts; your history stays where it is. Nobody else lets you do this.

<p align="center">
  <img src="docs/media/feature-switch-harness.webp" alt="A Codex reply, then the model picker moving to Claude Opus, and Claude carrying on in the same thread" width="680" />
</p>

### A real browser, signed in as you

When an agent needs a site you're logged into, it asks. Approve it and the agent drives a throwaway copy of your session: it can click through a deploy preview or a dashboard, and you can take over at any point. The copy is thrown away when the turn ends.

<p align="center">
  <img src="docs/media/feature-browser.webp" alt="An approval card, then the agent's cursor opening a pull request, clicking Checks, and waiting for them to pass" width="680" />
</p>

### Nothing gets lost

Every message, plan, tool call, and delegation lands in a local log that only ever grows. When the context window fills, Bridge compacts the model's view and leaves the log alone, so a restart picks up from a verified checkpoint instead of a blank page.

<p align="center">
  <img src="docs/media/feature-history.webp" alt="Events streaming into the transcript, the context meter filling, compaction dropping it to 23k, and a resume from checkpoint" width="680" />
</p>

### No agent grades its own homework

Tests run first. A check can then require a reviewer from a different model family, and when it does, a review from the family that wrote the code does not count. Claude's work can be checked by Codex, and the other way round.

<p align="center">
  <img src="docs/media/feature-verify.webp" alt="Tests streaming to a pass, a Claude review rejected as same family, and a Codex review approving before Ready to merge" width="680" />
</p>

### Tell it once

Preferences, decisions, and constraints get saved as you work and come back in any later chat, whichever agent is running and whichever repo it's in. Every reply shows which memories it used.

<p align="center">
  <img src="docs/media/feature-memory.webp" alt="A preference saved in a Claude chat, then a Codex chat in another repo using it" width="680" />
</p>

### Spend less by delegating

Narrow work goes to a cheap tier and only the hard parts reach an expensive one. Tokens, cost, and cache savings break out per harness and per model, so the routing pays for itself visibly.

<p align="center">
  <img src="docs/media/feature-cost.webp" alt="The usage screen with the daily cost chart drawing in and live totals per harness ticking up" width="680" />
</p>

### And the rest of the app

- **Set up in one screen.** First launch finds the agents you already have, installs the ones you want, and runs each provider's own sign-in.
- **You approve the risky parts.** Commands, writes outside the agreed scope, and delegation pause for one click.
- **Review every diff where it happened**, ranked by blast radius, before anything lands.
- **Agent Fleet** runs the CLIs themselves in a terminal grid per checkout.
- **Stay connected to GitHub.** Browse issues and pull requests and keep the conversation tied to the code under review.

<p align="center">
  <img src="docs/media/review-diffs.webp" alt="An inline diff in the transcript beside the changes dock listing four changed files with risk labels" width="900" />
</p>

<p align="center">
  <img src="docs/media/agent-fleet.webp" alt="Agent Fleet: a shell split into a grid alongside Claude Code, Codex, and OpenCode terminals" width="900" />
</p>

## Works with your subscriptions

| Agent | CLI | Bridge can install it |
| --- | --- | --- |
| Codex | `codex` | Yes |
| Claude Code | `claude` (needs Node.js 18+) | Yes |
| OpenCode | `opencode` | Yes |
| Cursor | `cursor-agent` | Yes |
| Grok | `grok` | Install it yourself |
| Pi | `pi` (Pi 1.1+, from `@earendil-works/pi-coding-agent`) | Install it yourself |

Any other agent in the [ACP Registry](https://agentclientprotocol.com/get-started/registry) can be added from **Settings, Coding agents, More agents**. See [docs/managed-agent-runtimes.md](docs/managed-agent-runtimes.md#agents-from-the-acp-registry) and, for Pi's provider setup and permission scope, [docs/pi-harness.md](docs/pi-harness.md).

Sign-in always runs the vendor's own login command. Bridge never collects, stores, or logs your provider credentials.

Missing an agent? It simply shows as unavailable — Bridge still starts and everything else keeps working. Your own installs always take precedence over the ones Bridge manages.

## Get started

1. **Download Bridge** from [the download page](https://bridge.agentclash.dev/download) or [GitHub Releases](https://github.com/Atharva-Kanherkar/bridge-harness/releases) — open the `.dmg`, drag **Bridge** into Applications, and launch it.
2. **Pick your agents** — first launch shows what's already on your machine and installs or signs in to the rest.
3. **Add a Git project** — choose a folder that is a Git repository. A plain folder opens too, but an isolated worktree needs a repository.
4. **Describe a first task** — write it in the composer and send it. While the guide below is open, the first chat starts with Isolated worktree selected: it runs in its own worktree, a separate checkout of your repository, so its edits go there instead of your own checkout. Switching it off, or dismissing the guide, leaves later drafts on your stored default.
5. **Changes ready to review** — when a turn ends with file changes, its Review button opens them.

After the agent setup, a short guide on the new-chat screen walks through steps 3 to 5 and ticks each one as it happens. Dismiss it at any time.

Approvals, history, and usage tracking are on from the start.

## Download

- **Release builds:** [GitHub Releases](https://github.com/Atharva-Kanherkar/bridge-harness/releases) — the current macOS build is an ad-hoc signed pre-release and is not notarized; the [download page](https://bridge.agentclash.dev/download) has the first-launch step
- **Requirements:** macOS 12 or later (Apple Silicon), Git, and Node.js 18+ (only needed for Claude sessions)
- **Platforms:** Bridge runs on macOS 12 or later, on Apple Silicon. A CI workflow builds Debian, AppImage and Arch packages for x86_64 Linux as release candidates, but no Linux download is published. There is no Windows build. See [docs/linux-release.md](docs/linux-release.md). On [Omarchy](https://omarchy.org), Bridge follows your theme and adds a bar widget, notifications with actions, and a quick prompt. See [docs/omarchy.md](docs/omarchy.md).
- **Updates:** signed macOS builds check GitHub Releases on launch and offer to download, install, and restart when a newer signed update is available. You can always install a DMG manually; see the [CHANGELOG](CHANGELOG.md) for what's new.

> [!NOTE]
> Bridge is early-stage software. Expect rough edges and frequent improvements. macOS may ask for file access the first time Bridge touches `Desktop`, `Documents`, or `Downloads` — keeping repos in a folder like `~/Code` avoids repeated prompts.

## Learn more

- [CHANGELOG](CHANGELOG.md) — what shipped in each release
- [docs/session-forest.md](docs/session-forest.md) — how history, rewind, and resume behave
- [docs/delegation-policy.md](docs/delegation-policy.md) — how supervised multi-agent work stays bounded
- [docs/compaction-and-resume.md](docs/compaction-and-resume.md) — checkpoints and session restoration
- [docs/managed-agent-runtimes.md](docs/managed-agent-runtimes.md) — how Bridge installs and verifies agent runtimes
- [docs/worktree-lifecycle.md](docs/worktree-lifecycle.md) — how task workspaces are created and reclaimed
- [docs/phone-link.md](docs/phone-link.md): how the phone app pairs with a Mac and stays end-to-end encrypted
- [mobile/README.md](mobile/README.md): the Bridge iPhone app, and running it against a mock Mac
- [docs/protocol/README.md](docs/protocol/README.md) — the RPC contract between the app and the runtime
- [docs/work-brief.md](docs/work-brief.md) — the daily work briefing

## Contributing

Bridge is a **Tauri 2** app with a **Rust** workspace under `src-tauri/` and a **React + TypeScript + Vite** frontend styled with **Tailwind CSS v4**, managed with **Bun**.

See **[CONTRIBUTING.md](CONTRIBUTING.md)** for prerequisites, the full command table (`bun run dev`, `bun run tauri dev`, `bun run check`, `bun run build`, `bun run test`), pull request expectations, and issue etiquette ([`docs/issue-format.md`](docs/issue-format.md) — every issue needs **For humans** and **For agents** sections).

Agent and UI conventions: **[AGENTS.md](AGENTS.md)**.

<details>
<summary><strong>Quickstart (from source)</strong></summary>

```sh
git clone https://github.com/Atharva-Kanherkar/bridge-harness.git
cd bridge-harness
bun install
bun run dev        # fast frontend iteration (mock data, no Rust shell)
bun run tauri dev  # full desktop app
```

Before opening a PR:

```sh
bun run build
bun run test
```

Keep changes focused and follow [AGENTS.md](AGENTS.md) (Tailwind CSS v4 only,
colocated tests). PR titles must use Conventional Commit syntax (`feat:`,
`fix:`, `docs:`, `chore:`), and PRs are squash-merged so that title becomes the
release commit. `fix:` releases a patch, `feat:` a minor, and `!` marks a major
version.

Release Please maintains one release PR. Squash-merging that PR creates a
version tag and draft release; production CI signs and notarizes the exact tagged
build, runs the packaged app and its bundled daemon from the mounted DMG in a
credential-free job, and publishes only after every gate passes. See the
[macOS release guide](docs/macos-release.md) for credentials, verification, and
recovery.

</details>

## Credits

Huge thanks to [Excalidraw](https://github.com/excalidraw/excalidraw). Every drawing in Bridge Notes and on shared note pages is drawn with it. It is a wonderful open source project, and Bridge would look a lot plainer without it. If you like the hand-drawn look, go give them a star.

## License

Bridge is open source under the [MIT License](LICENSE). Use it, fork it, ship it.

Third-party code carries its own terms; see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
