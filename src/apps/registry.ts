import { AppWindow, ChartLine, Cpu, FileCheck2, FilePenLine, Folders, GitPullRequestArrow, Grid2X2, Layers3, Package, PanelsTopLeft, Send, Spline, Terminal, Waypoints, type LucideIcon } from "lucide-react";
import type { AppView } from "../navigationHistory";
import type { PersonalAppSummary } from "../protocol/generated/protocol";

export type AppId =
  | "notes"
  | "trails"
  | "pulls"
  | "reviews"
  | "workflows"
  | "memory"
  | "mission-control"
  | "terminals"
  | "usage"
  | "projects"
  | "agents"
  | "store";

export type AppSlot = "screen" | "dock";

export type BuiltinApp = {
  id: AppId;
  name: string;
  description: string;
  icon: LucideIcon;
  view: AppView;
  slots: readonly AppSlot[];
  keywords: readonly string[];
};

export const APP_GLYPHS: Readonly<Record<AppId, LucideIcon>> = {
  notes: FilePenLine,
  trails: Spline,
  pulls: GitPullRequestArrow,
  reviews: FileCheck2,
  workflows: Waypoints,
  memory: Layers3,
  "mission-control": PanelsTopLeft,
  terminals: Terminal,
  usage: ChartLine,
  projects: Folders,
  agents: Cpu,
  store: Package,
};

export const BUILTIN_APPS: readonly BuiltinApp[] = [
  { id: "notes", name: "Notes", description: "Pages, tasks and quick captures", icon: APP_GLYPHS.notes, view: "notes", slots: ["screen"], keywords: ["pages", "tasks", "capture", "write"] },
  { id: "trails", name: "Trails", description: "One page per piece of work: its chats, notes, PRs and drafts", icon: APP_GLYPHS.trails, view: "trails", slots: ["screen"], keywords: ["work", "issue", "plan", "continuity"] },
  { id: "pulls", name: "Pulls", description: "Pull requests across your repositories", icon: APP_GLYPHS.pulls, view: "pulls", slots: ["screen", "dock"], keywords: ["github", "pr", "review", "source control"] },
  { id: "reviews", name: "Reviews", description: "Every PR review, what needs you, and how each reviewer does", icon: APP_GLYPHS.reviews, view: "reviews", slots: ["screen"], keywords: ["code review", "pull request", "findings", "reviewer", "greptile"] },
  { id: "workflows", name: "Workflows", description: "Runs that repeat on a schedule", icon: APP_GLYPHS.workflows, view: "workflows", slots: ["screen"], keywords: ["automation", "schedule", "runs"] },
  { id: "memory", name: "Memory", description: "What Bridge remembers about you", icon: APP_GLYPHS.memory, view: "memory", slots: ["screen"], keywords: ["remember", "proposals", "facts"] },
  { id: "mission-control", name: "Mission Control", description: "Every agent on one board", icon: APP_GLYPHS["mission-control"], view: "mission-control", slots: ["screen"], keywords: ["board", "grid", "overview"] },
  { id: "terminals", name: "Terminals", description: "A shell for each stream of work", icon: APP_GLYPHS.terminals, view: "agent-fleet", slots: ["screen", "dock"], keywords: ["shell", "fleet", "console"] },
  { id: "usage", name: "Usage", description: "Spend and limits per provider", icon: APP_GLYPHS.usage, view: "usage", slots: ["screen"], keywords: ["cost", "tokens", "limits", "quota"] },
  { id: "projects", name: "Projects", description: "Your repositories and folders", icon: APP_GLYPHS.projects, view: "projects", slots: ["screen"], keywords: ["repositories", "folders", "workspaces"] },
  { id: "agents", name: "Agents", description: "Your own agents and Bridge's built-in ones", icon: APP_GLYPHS.agents, view: "saved-setups", slots: ["screen"], keywords: ["setups", "orchestrator", "presets"] },
  { id: "store", name: "Store", description: "Apps, plugins and skills", icon: APP_GLYPHS.store, view: "marketplace", slots: ["screen"], keywords: ["marketplace", "plugins", "skills", "install"] },
];

export const APPS_GLYPH: LucideIcon = Grid2X2;

export const CARD_APPS: readonly { id: string; name: string; description: string; icon: LucideIcon }[] = [
  { id: "outgoing", name: "Outgoing", description: "Messages a chat drafts for you to send", icon: Send },
];

export const NON_APP_VIEWS: readonly AppView[] = ["workspace", "work", "settings", "archives", "briefing-settings", "personal-app"];

export const SLOT_LABELS: Record<AppSlot, string> = { screen: "Full screen", dock: "Dock" };

const BY_ID = new Map(BUILTIN_APPS.map(app => [app.id, app]));

export function isAppId(value: unknown): value is AppId {
  return typeof value === "string" && BY_ID.has(value as AppId);
}

export function appById(id: AppId): BuiltinApp {
  return BY_ID.get(id)!;
}

export function appForView(view: AppView, paradigm?: "single" | "grid"): AppId | null {
  if (view === "workspace") return paradigm === "grid" ? "mission-control" : null;
  return BUILTIN_APPS.find(app => app.view === view)?.id ?? null;
}

export type AppBadgeCount = { count: number; capped?: boolean };
export type AppBadges = Partial<Record<AppId, AppBadgeCount>>;
export type BadgeText = { count: string; label: string };

export function badgeText(badge: AppBadgeCount | undefined): BadgeText | undefined {
  if (!badge || badge.count <= 0) return undefined;
  const count = `${badge.count}${badge.capped ? "+" : ""}`;
  return { count, label: `${count} waiting for you` };
}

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

export type PersonalKey = `personal:${string}`;
export type AppKey = AppId | PersonalKey;

export function personalKey(appId: string): PersonalKey {
  return `personal:${appId}`;
}

export function personalIdOf(key: AppKey): string | null {
  return key.startsWith("personal:") ? key.slice("personal:".length) : null;
}

export function coreIdOf(key: AppKey): string {
  return personalIdOf(key) ?? key;
}

export function keyOfCoreId(id: string, personal: ReadonlySet<string>): AppKey | null {
  if (isAppId(id)) return id;
  return personal.has(id) ? personalKey(id) : null;
}

export type LaunchEntry = {
  key: AppKey;
  name: string;
  description: string;
  icon: LucideIcon;
  keywords: readonly string[];
  distinction?: string;
};

export function builtinEntry(app: BuiltinApp): LaunchEntry {
  return { key: app.id, name: app.name, description: app.description, icon: app.icon, keywords: app.keywords };
}

const AGENT_WORDS: Record<string, string> = { claude: "claude code", codex: "codex", opencode: "opencode", cursor: "cursor" };

type Findable = Pick<PersonalAppSummary, "id" | "name" | "intent" | "server"> & Partial<Pick<PersonalAppSummary, "harness" | "account" | "cwd">>;

export function personalEntry(app: Findable): LaunchEntry {
  const words = [app.intent, app.server, app.harness ? AGENT_WORDS[app.harness] ?? app.harness : "", app.account ?? "", app.cwd ?? "", "my apps"];
  return { key: personalKey(app.id), name: app.name, description: app.intent, icon: AppWindow, keywords: words.filter(Boolean).map(word => word.toLowerCase()) };
}

export function personalMatches(app: Findable, query: string): boolean {
  return appMatches(personalEntry(app), query);
}

export function personalEntries(apps: readonly Findable[]): LaunchEntry[] {
  const key = (app: Findable) => app.name.trim().toLowerCase();
  const groups = new Map<string, Findable[]>();
  for (const app of apps) groups.set(key(app), [...(groups.get(key(app)) ?? []), app]);
  const agent = (app: Findable) => app.harness ? `via ${AGENT_WORDS[app.harness] ?? app.harness}` : "";
  const project = (app: Findable) => app.cwd ? `project ${app.cwd.split("/").filter(Boolean).pop() ?? app.cwd}` : "";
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

export function appMatches(app: Pick<BuiltinApp, "name" | "keywords">, query: string): boolean {
  const needle = query.trim().toLowerCase();
  if (!needle) return true;
  return app.name.toLowerCase().includes(needle) || app.keywords.some(word => word.includes(needle));
}
