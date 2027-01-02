// The rail search: one query over every page and every row.
//
// The index is built from the page registry (`sections.ts`) and the row list
// below. Each row's `id` is the `anchor` a page renders on that row through
// the kit, and a test mounts every page to prove each id is really there, so
// the index cannot drift from what the pages draw. Rows that only exist
// because of the user's data (a harness, an agent) are contributed at render
// time and open that item's own detail page.

import { ALL_PAGES, PAGES, type PageId } from "./sections";

export type SearchTarget = { kind: "harness" | "agent"; id: string };

export type SearchableRow = {
  page: PageId;
  label: string;
  description?: string;
  /** The `anchor` the page renders on this row. Absent: the hit opens the page. */
  id?: string;
  /** Opens a harness or agent detail page instead of a row. */
  target?: SearchTarget;
};

export type SearchGroup = {
  page: PageId;
  pageLabel: string;
  rows: SearchableRow[];
};

/** A row the page always renders, whatever the user has configured. */
export type RegistryRow = SearchableRow & { id: string };

export const SETTINGS_ROWS: RegistryRow[] = [
  { page: "account", id: "bridge-account", label: "Bridge account", description: "Sign in or sign out of Bridge, and who is signed in" },

  { page: "general", id: "mode", label: "Mode", description: "Match macOS, light, or dark" },
  { page: "general", id: "window-background", label: "Window background", description: "Solid or tinted by your desktop" },
  { page: "general", id: "zoom", label: "Window zoom", description: "Scale the whole window" },
  { page: "general", id: "show-thinking", label: "Show thinking", description: "Draw or hide the model's reasoning text in the transcript" },
  { page: "general", id: "edit-activity", label: "Open edit activity automatically", description: "Open short Activity sections with file diffs in the transcript" },
  { page: "general", id: "rotating-headline", label: "Rotating headline", description: "Cycle through different prompts above the message box in a new chat" },
  { page: "general", id: "tool-calls", label: "Tool calls in chat", description: "Show all, hide successful, hide all, or Zen: final answers only" },
  { page: "general", id: "caret", label: "Caret", description: "The composer cursor: type, blinking, smooth motion, width and color" },
  { page: "general", id: "caret-type", label: "Caret type", description: "Cursor shape: line, thin line, block, block outline, underline, thin underline" },
  { page: "general", id: "caret-blinking", label: "Caret blinking", description: "Cursor blink: blink, smooth, phase, expand, solid" },
  { page: "general", id: "caret-motion", label: "Caret smooth motion", description: "Glide the cursor when it moves: off, explicit, on" },
  { page: "general", id: "mission-control", label: "Show worker chats in Mission Control", description: "Also show chats for background tasks" },

  { page: "themes", id: "theme", label: "Theme", description: "Colors and a picture behind Bridge: describe one, use your own picture, or try on Monochrome, Blue, Grove and others. Share, edit and export yours" },

  { page: "notifications", id: "notices", label: "Notices", description: "Toast, banner and sound for needs you, a waiting result, failed and completed turns" },
  { page: "notifications", id: "quiet-hours", label: "Quiet hours", description: "No banners or sounds between two times" },

  { page: "voice", id: "local-dictation", label: "Local dictation", description: "Download or remove the private on-device English speech model" },

  { page: "composer", id: "inline-suggestions", label: "Inline suggestions", description: "Ghost-text continuations of your draft, accepted with Tab" },
  { page: "composer", id: "suggestion-model", label: "Suggestion model", description: "Which model writes the inline continuation" },
  { page: "composer", id: "search-deeper", label: "Search deeper", description: "Let chat search ask a small model when the index is unsure" },
  { page: "composer", id: "search-model", label: "Search model", description: "Which Claude model chat search uses" },

  { page: "shortcuts", id: "hold-space", label: "Hold Space to dictate", description: "Press and hold the space bar to talk, let go to finish" },
  { page: "shortcuts", id: "escape-to-stop", label: "Stop with Esc", description: "Press Escape twice, once, or never to stop or interrupt the agent" },
  { page: "shortcuts", id: "chords", label: "Change a shortcut", description: "Rebind, customize or reset the keys for new chat, search, the sidebar, zoom and other commands" },

  { page: "everywhere", id: "everywhere-status", label: "Bridge Everywhere", description: "Turn suggestions in every app on or off, and pause them" },
  { page: "everywhere", id: "everywhere-last-try", label: "Last try", description: "Why a suggestion did or did not appear the last time you paused" },
  { page: "everywhere", id: "everywhere-practice", label: "Practice field", description: "Try a suggestion, Tab twice and Ask in a Bridge window" },
  { page: "everywhere", id: "everywhere-today", label: "Everywhere today", description: "Suggestions shown and accepted, replies written, questions asked" },
  { page: "everywhere", id: "everywhere-recent", label: "Recent suggestions", description: "What Everywhere suggested and where each one came from" },
  { page: "everywhere", id: "everywhere-tab-twice", label: "Tab twice", description: "Write a reply, expand notes or rewrite a selection in any app" },
  { page: "everywhere", id: "everywhere-ask", label: "Ask about your work", description: "Hold Option and Command to ask from any app" },
  { page: "everywhere", id: "everywhere-appshots-switch", label: "Appshots", description: "Press both Option keys to attach the front window to a chat. Needs Screen Recording for the picture" },
  { page: "everywhere", id: "everywhere-appshot-destination", label: "Appshot destination", description: "Which chat an appshot goes to" },
  { page: "everywhere", id: "everywhere-model", label: "Everywhere model", description: "Which model writes suggestions in other apps" },
  { page: "everywhere", id: "everywhere-default-access", label: "Apps Everywhere reads", description: "Which apps get suggestions and which are remembered" },
  { page: "everywhere", id: "everywhere-capture", label: "What Everywhere remembers", description: "Window titles only, or text from the apps you choose" },
  { page: "everywhere", id: "everywhere-screen-share", label: "Hide in screen shares", description: "Ask macOS to keep suggestions out of screen shares and recordings" },
  { page: "everywhere", id: "everywhere-lookups", label: "Connectors in Everywhere", description: "Let Ask read Linear, Slack, Gmail and your other connectors, and use Codex's at your own risk" },
  { page: "everywhere", id: "everywhere-history", label: "Everywhere history", description: "Delete work sessions and remembered activity, for one app or all" },

  { page: "menuBar", id: "menu-display", label: "Show in menu bar", description: "Show the icon, quota used or remaining, and today's spend" },
  { page: "menuBar", id: "menu-favorites", label: "Favorite providers", description: "Which providers appear first in the menu" },
  { page: "menuBar", id: "menu-providers", label: "Providers & accounts", description: "Read usage for each provider account" },
  { page: "menuBar", id: "menu-usage", label: "Usage & spend", description: "Account, overview, daily history, tokens and spend" },
  { page: "menuBar", id: "menu-refresh", label: "Refresh account usage", description: "How often the menu bar refreshes usage" },

  { page: "iphone", id: "iphone-devices", label: "Connect your iPhone", description: "Pair an iPhone with a QR code, or remove one" },
  { page: "iphone", id: "iphone-limits", label: "Agent limits on the Dynamic Island", description: "Claude, Codex and other limits as a Live Activity on your iPhone" },
  { page: "iphone", id: "iphone-notifications", label: "Notifications on iPhone", description: "Which notices this Mac sends to your iPhone" },

  { page: "slack", id: "slack-connect", label: "Connect Slack", description: "Ask Bridge from Slack, and choose the channels and teammates it answers" },

  { page: "chatDefaults", id: "default-target", label: "Agent or chat mode", description: "Which agent a new chat starts with" },
  { page: "chatDefaults", id: "default-model", label: "Default model", description: "The model a new chat starts on" },
  { page: "chatDefaults", id: "default-effort", label: "Default thinking effort", description: "Thinking effort for new chats" },
  { page: "chatDefaults", id: "default-access", label: "Access", description: "User approval or full access for new chats" },
  { page: "chatDefaults", id: "default-location", label: "Work location", description: "Project checkout or a new isolated worktree" },
  { page: "chatDefaults", id: "input-while-running", label: "Input while running", description: "Steer or queue messages sent while an agent is working" },
  { page: "chatDefaults", id: "limit-recovery", label: "When a usage limit stops a chat", description: "Resume automatically when the limit resets, or switch to a backup model" },

  { page: "codingAgents", id: "installed-agents", label: "Installed coding agents", description: "Coding agents Bridge can start right now, and ones it can install" },
  { page: "codingAgents", id: "bridge-command", label: "Bridge command in other agents", description: "Type /bridge in Claude Code or OpenCode, or $bridge in Codex, to open that chat in Bridge" },
  { page: "codingAgents", id: "early-compaction", label: "Early compaction", description: "Smaller context for an idle chat above 300,000 tokens, on by default" },

  { page: "models", id: "model-catalog", label: "Available models", description: "Provider model catalogs and their freshness, for chats, background tasks and verification" },

  { page: "agents", id: "your-agents", label: "New agent", description: "Create an agent with reusable instructions" },

  { page: "permissions", id: "auto-approve", label: "Let agents act without asking", description: "Accept provider permission requests automatically" },
  { page: "permissions", id: "instruction-proposals", label: "Suggested instruction changes", description: "Let background agents suggest improvements to their instructions" },
  { page: "permissions", id: "device-tools", label: "Let chats use Android devices", description: "Off by default" },
  { page: "permissions", id: "folder-trust", label: "Trusted folders", description: "Whether Claude loads a project's CLAUDE.md, settings and hooks" },
  { page: "permissions", id: "personal-apps", label: "Allow personal apps through OpenCode", description: "Off by default, less safe" },
  { page: "permissions", id: "always-asks", label: "Sending or publishing from a browser", description: "Always asks, whatever the switch says" },
  { page: "permissions", id: "auto-approvals", label: "Recent auto-approvals", description: "The audit log of automatic decisions" },

  { page: "keys", id: "saved-keys", label: "Saved keys", description: "API keys agents can use on the sites you allow, without seeing them" },
  { page: "keys", id: "pasted-keys", label: "Pasted in chats", description: "Keys you pasted into a chat, and where each may be sent" },

  { page: "machines", id: "machines", label: "Remote machines", description: "Add, use or forget a Linux machine over SSH" },

  { page: "cloud", id: "cloud-github", label: "Cloud projects", description: "The GitHub repositories cloud chats work on, with their keys, websites and agent sign-ins" },

  { page: "data", id: "worktree-storage", label: "Worktree storage", description: "Project copies, safe cleanup, repositories and retention" },

  { page: "workers", id: "preferred-agent", label: "Preferred coding agent", description: "Which coding agent background tasks use first" },
  { page: "workers", id: "task-limits", label: "Background task limits", description: "Tasks running at once, per message, and wait time" },
  { page: "workers", id: "orchestrator-notices", label: "Orchestrator notices", description: "Which worker notices cost an orchestrator a model turn" },


  { page: "updates", id: "beta-builds", label: "Beta nightly builds", description: "Opt in to signed nightly updates" },
  { page: "updates", id: "check-updates", label: "Check for updates", description: "Check the selected channel now" },
];

/** Rows the Models page draws only while Bridge Bench, a beta, is on. */
export const BENCH_ROWS: RegistryRow[] = [
  { page: "models", id: "bench-search", label: "Search for counterexamples", description: "Benchmarks, experimental, off by default" },
];

/** Rows the Account page draws only while signed in with sync available, so
 *  the page test that mounts every page signed out does not expect them. */
export const SYNC_ROWS: RegistryRow[] = [
  { page: "account", id: "account-sync", label: "Sync", description: "Choose what Bridge Cloud keeps in sync across your Macs" },
  { page: "account", id: "account-organizations", label: "Organizations & teams", description: "Organizations and teams you belong to, your role, and leaving one" },
  { page: "account", id: "account-devices", label: "Devices", description: "The Macs and browsers signed in to your Bridge account, and removing one" },
  { page: "account", id: "account-delete-cloud-data", label: "Delete my cloud data", description: "Delete cloud data that Bridge Cloud holds about you. This Mac is not changed" },
];

/** Each page itself is a hit, found by its name or what it is for. */
export const PAGE_ROWS: SearchableRow[] = ALL_PAGES.map(page => ({ page, label: PAGES[page].label, description: PAGES[page].description }));

function matches(row: SearchableRow, needle: string): boolean {
  return row.label.toLowerCase().includes(needle)
    || (row.description?.toLowerCase().includes(needle) ?? false);
}

/**
 * Rows that match `query`, grouped by the page that owns them, in rail order.
 * An empty query returns every row.
 */
export function filterSettingsRows(query: string, rows: SearchableRow[]): SearchGroup[] {
  const needle = query.trim().toLowerCase();
  const hits = needle ? rows.filter(row => matches(row, needle)) : rows;
  const byPage = new Map<PageId, SearchableRow[]>();
  for (const row of hits) {
    const existing = byPage.get(row.page);
    if (existing) existing.push(row); else byPage.set(row.page, [row]);
  }
  return ALL_PAGES.filter(page => byPage.has(page)).map(page => ({
    page,
    pageLabel: PAGES[page].label,
    rows: byPage.get(page) ?? [],
  }));
}

/** A ranked search: rows named for the query first, then rows that only
 *  mention it in their description. */
export type RankedSettings = {
  named: SearchableRow[];
  mentioned: SearchableRow[];
};

/**
 * Rows for a typed query, best match first: an exact name, then a name that
 * contains the query, then a description that does. Page order breaks ties
 * within a tier, and a page keeps its own row order. Dynamic rows (a harness,
 * an agent) rank like any other.
 */
export function rankSettingsRows(query: string, rows: SearchableRow[]): RankedSettings {
  const needle = query.trim().toLowerCase();
  if (!needle) return { named: [], mentioned: [] };
  const pageOrder = new Map(ALL_PAGES.map((page, index) => [page, index]));
  const scored = rows.flatMap((row, index) => {
    const label = row.label.toLowerCase();
    const tier = label === needle ? 0 : label.includes(needle) ? 1 : row.description?.toLowerCase().includes(needle) ? 2 : -1;
    return tier < 0 ? [] : [{ row, tier, page: pageOrder.get(row.page) ?? ALL_PAGES.length, index }];
  });
  scored.sort((left, right) => left.tier - right.tier || left.page - right.page || left.index - right.index);
  return {
    named: scored.filter(entry => entry.tier < 2).map(entry => entry.row),
    mentioned: scored.filter(entry => entry.tier === 2).map(entry => entry.row),
  };
}

/** Where a hit lands, said under its name: the page, and whether the hit is
 *  that page itself. */
export function searchDestination(row: SearchableRow): string {
  const page = PAGES[row.page].label;
  return row.id || row.target ? page : `${page} · Page`;
}
