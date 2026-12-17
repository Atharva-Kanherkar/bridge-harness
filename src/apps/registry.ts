// The built-in apps: every screen that used to own a sidebar row.
//
// One table feeds the launcher, the sidebar pins and the Store, so a screen
// cannot be reachable from one and missing from another. Later slices load
// this from core as manifests; until then it is the frontend's own list.

import { AppWindow, Bot, ChartLine, ChartNoAxesColumn, Cpu, FileCheck2, FilePenLine, FolderGit2, Folders, Gauge, GitPullRequest, GitPullRequestArrow, Grid2X2, Layers3, LayoutGrid, Library, ListChecks, NotebookPen, Package, PanelsTopLeft, Route, Send, Spline, Store, Terminal, TerminalSquare, Waypoints, Workflow, type LucideIcon } from "lucide-react";
import type { AppView } from "../navigationHistory";
import type { PersonalAppSummary } from "../protocol/generated/protocol";

export type AppId =
  | "notes"
  | "trails"
  | "pulls"
  | "reviews"
  | "bench"
  | "workflows"
  | "memory"
  | "mission-control"
  | "terminals"
  | "usage"
  | "projects"
  | "agents"
  | "store";

/** Where an app shows up besides the launcher. Only what exists today. */
export type AppSlot = "screen" | "dock";

export type BuiltinApp = {
  id: AppId;
  name: string;
  description: string;
  icon: LucideIcon;
  view: AppView;
  slots: readonly AppSlot[];
  /** Extra words the launcher matches, beyond the name. */
  keywords: readonly string[];
};

export const BUILTIN_APPS: readonly BuiltinApp[] = [
  { id: "notes", name: "Notes", description: "Pages, tasks and quick captures", icon: NotebookPen, view: "notes", slots: ["screen"], keywords: ["pages", "tasks", "capture", "write"] },
  { id: "trails", name: "Trails", description: "One page per piece of work: its chats, notes, PRs and drafts", icon: Route, view: "trails", slots: ["screen"], keywords: ["work", "issue", "plan", "continuity"] },
  { id: "pulls", name: "Pulls", description: "Pull requests across your repositories", icon: GitPullRequest, view: "pulls", slots: ["screen", "dock"], keywords: ["github", "pr", "review", "source control"] },
  { id: "reviews", name: "Reviews", description: "Every PR review, what needs you, and how each reviewer does", icon: ListChecks, view: "reviews", slots: ["screen"], keywords: ["code review", "pull request", "findings", "reviewer", "greptile"] },
  { id: "bench", name: "Bench", description: "Test a model on work from your own finished chats", icon: Gauge, view: "bench", slots: ["screen"], keywords: ["benchmark", "eval", "compare models", "score", "grade"] },
  { id: "workflows", name: "Workflows", description: "Runs that repeat on a schedule", icon: Workflow, view: "workflows", slots: ["screen"], keywords: ["automation", "schedule", "runs"] },
  { id: "memory", name: "Memory", description: "What Bridge remembers about you", icon: Library, view: "memory", slots: ["screen"], keywords: ["remember", "proposals", "facts"] },
  { id: "mission-control", name: "Mission Control", description: "Every agent on one board", icon: LayoutGrid, view: "mission-control", slots: ["screen"], keywords: ["board", "grid", "overview"] },
  { id: "terminals", name: "Terminals", description: "A shell for each stream of work", icon: TerminalSquare, view: "agent-fleet", slots: ["screen", "dock"], keywords: ["shell", "fleet", "console"] },
  { id: "usage", name: "Usage", description: "Spend and limits per provider", icon: ChartNoAxesColumn, view: "usage", slots: ["screen"], keywords: ["cost", "tokens", "limits", "quota"] },
  { id: "projects", name: "Projects", description: "Your repositories and folders", icon: FolderGit2, view: "projects", slots: ["screen"], keywords: ["repositories", "folders", "workspaces"] },
  { id: "agents", name: "Agents", description: "Your own agents and Bridge's built-in ones", icon: Bot, view: "saved-setups", slots: ["screen"], keywords: ["setups", "orchestrator", "presets"] },
  { id: "store", name: "Store", description: "Apps, plugins and skills", icon: Store, view: "marketplace", slots: ["screen"], keywords: ["marketplace", "plugins", "skills", "install"] },
];

/** The thin line marks app screens use: the launcher, each app's toolbar, the
 *  Store, and the sidebar's pins outside a chat. Looked up by app id when a
 *  row is drawn, so the registry's `icon` stays what a chat shows. */
export const APP_GLYPHS: Readonly<Record<AppId, LucideIcon>> = {
  notes: FilePenLine,
  trails: Spline,
  pulls: GitPullRequestArrow,
  reviews: FileCheck2,
  bench: Gauge,
  workflows: Waypoints,
  memory: Layers3,
  "mission-control": PanelsTopLeft,
  terminals: Terminal,
  usage: ChartLine,
  projects: Folders,
  agents: Cpu,
  store: Package,
};

/** The Apps row and the launcher's own mark, outside a chat. */
export const APPS_GLYPH: LucideIcon = Grid2X2;

/** An app's line mark: the glyph for a built-in, its own icon otherwise. */
export function glyphFor(app: { key: AppKey | string; icon: LucideIcon }): LucideIcon {
  return isAppId(app.key) ? APP_GLYPHS[app.key] : app.icon;
}

/** Apps core lists that have no screen of their own: they show up only as
 *  cards in a chat, so the launcher has nothing to open. The Store still
 *  lists them, to turn them on or off. */
export const CARD_APPS: readonly { id: string; name: string; description: string; icon: LucideIcon }[] = [
  { id: "outgoing", name: "Outgoing", description: "Messages a chat drafts for you to send", icon: Send },
];

/** Screens that are not apps: the chat itself, its board, settings pages
 *  reached from inside other screens, and the pane each of the person's own
 *  apps opens in (reached from its own launcher entry). Anything else must be an app, or the
 *  launcher would leave it unreachable. */
export const NON_APP_VIEWS: readonly AppView[] = ["workspace", "work", "settings", "archives", "briefing-settings", "personal-app"];

export const SLOT_LABELS: Record<AppSlot, string> = { screen: "Full screen", dock: "Dock" };

const BY_ID = new Map(BUILTIN_APPS.map(app => [app.id, app]));

export function isAppId(value: unknown): value is AppId {
  return typeof value === "string" && BY_ID.has(value as AppId);
}

export function appById(id: AppId): BuiltinApp {
  return BY_ID.get(id)!;
}

/** The app that owns what is on screen. The workspace in its grid paradigm is
 *  Mission Control drawn in place, so it counts as that app. */
export function appForView(view: AppView, paradigm?: "single" | "grid"): AppId | null {
  if (view === "workspace") return paradigm === "grid" ? "mission-control" : null;
  return BUILTIN_APPS.find(app => app.view === view)?.id ?? null;
}

/** A count of things waiting on the person. `capped` means the source list
 *  stopped at its limit, so the true number may be higher. */
export type AppBadgeCount = { count: number; capped?: boolean };
export type AppBadges = Partial<Record<AppId, AppBadgeCount>>;
export type BadgeText = { count: string; label: string };

export function badgeText(badge: AppBadgeCount | undefined): BadgeText | undefined {
  if (!badge || badge.count <= 0) return undefined;
  const count = `${badge.count}${badge.capped ? "+" : ""}`;
  return { count, label: `${count} waiting for you` };
}

/** The Apps row's one badge: everything every app is waiting on, summed. */
export function appsBadge(badges: AppBadges): BadgeText | undefined {
  let count = 0;
  let capped = false;
  for (const badge of Object.values(badges)) {
    if (!badge || badge.count <= 0) continue;
    count += badge.count;
    capped ||= !!badge.capped;
  }
  return badgeText({ count, capped });
}

// Personal apps --------------------------------------------------------------
//
// The person's own locked apps ("My apps") share the launcher, the sidebar
// pins and navigation with the built-ins. Core keys both by id, and the two
// never collide; the client prefixes personal ids so one key names either.

export type PersonalKey = `personal:${string}`;
/** A built-in app or one of the person's own. */
export type AppKey = AppId | PersonalKey;

export function personalKey(appId: string): PersonalKey {
  return `personal:${appId}`;
}

/** The personal app id a key names, or null for a built-in. */
export function personalIdOf(key: AppKey): string | null {
  return key.startsWith("personal:") ? key.slice("personal:".length) : null;
}

/** The id core knows the app by. */
export function coreIdOf(key: AppKey): string {
  return personalIdOf(key) ?? key;
}

/** The key for an id core reported, or null when this client knows no such
 *  app. `personal` is the set of the person's app ids. */
export function keyOfCoreId(id: string, personal: ReadonlySet<string>): AppKey | null {
  if (isAppId(id)) return id;
  return personal.has(id) ? personalKey(id) : null;
}

/** What the launcher and the sidebar draw for any app. */
export type LaunchEntry = {
  key: AppKey;
  name: string;
  description: string;
  icon: LucideIcon;
  keywords: readonly string[];
  /** What tells this entry from another of the same name: its connection. */
  distinction?: string;
};

export function builtinEntry(app: BuiltinApp): LaunchEntry {
  return { key: app.id, name: app.name, description: app.description, icon: app.icon, keywords: app.keywords };
}

/** The agents a personal app's connection can be on, as the person types them. */
const AGENT_WORDS: Record<string, string> = { claude: "claude code", codex: "codex", opencode: "opencode", cursor: "cursor" };

/** What the launcher and the Store find a personal app by. */
type Findable = Pick<PersonalAppSummary, "id" | "name" | "intent" | "server"> & Partial<Pick<PersonalAppSummary, "harness" | "account" | "cwd">>;

/**
 * A personal app as a launcher entry. Its keywords are everything the person
 * can see about it and might type: what it is for, its server, the agent, and
 * the account and project when it has them. The launcher and the Store match
 * on the same entry, so neither finds an app the other misses.
 */
export function personalEntry(app: Findable): LaunchEntry {
  const words = [app.intent, app.server, app.harness ? AGENT_WORDS[app.harness] ?? app.harness : "", app.account ?? "", app.cwd ?? "", "my apps"];
  return { key: personalKey(app.id), name: app.name, description: app.intent, icon: AppWindow, keywords: words.filter(Boolean).map(word => word.toLowerCase()) };
}

/** Whether a personal app matches a search, in the launcher or the Store. */
export function personalMatches(app: Findable, query: string): boolean {
  return appMatches(personalEntry(app), query);
}

/**
 * Personal apps as launcher entries. Two that share a name are told apart by
 * their connection, which leads their description.
 */
export function personalEntries(apps: readonly Findable[]): LaunchEntry[] {
  const key = (app: Findable) => app.name.trim().toLowerCase();
  const groups = new Map<string, Findable[]>();
  for (const app of apps) groups.set(key(app), [...(groups.get(key(app)) ?? []), app]);
  const agent = (app: Findable) => app.harness ? `via ${AGENT_WORDS[app.harness] ?? app.harness}` : "";
  const project = (app: Findable) => app.cwd ? `project ${app.cwd.split("/").filter(Boolean).pop() ?? app.cwd}` : "";
  // From the shortest label up: the first one that tells the group apart.
  const labels: Array<(app: Findable) => string> = [
    app => [app.account ? `${app.account} account` : "your own login", project(app)].filter(Boolean).join(", "),
    app => [agent(app), app.account ? `${app.account} account` : "your own login", project(app)].filter(Boolean).join(", "),
    app => [app.server, agent(app), app.account ? `${app.account} account` : "", app.cwd ? `project ${app.cwd}` : ""].filter(Boolean).join(" "),
  ];
  return apps.map(app => {
    const entry = personalEntry(app);
    const group = groups.get(key(app)) ?? [];
    if (group.length < 2) return entry;
    const label = labels.find(make => new Set(group.map(make)).size === group.length) ?? labels[labels.length - 1];
    const connection = [app.server, agent(app), app.account ? `${app.account} account` : "", project(app)].filter(Boolean).join(" ");
    return { ...entry, description: `${connection} · ${app.intent}`, distinction: label(app) };
  });
}

/** Case-insensitive match on the name and the keywords. An empty query
 *  matches everything. */
export function appMatches(app: Pick<BuiltinApp, "name" | "keywords">, query: string): boolean {
  const needle = query.trim().toLowerCase();
  if (!needle) return true;
  return app.name.toLowerCase().includes(needle) || app.keywords.some(word => word.includes(needle));
}
