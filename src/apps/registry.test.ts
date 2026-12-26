import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { APP_VIEWS } from "../navigationHistory";
import { AppWindow, ChartLine, Cpu, FileCheck2, FilePenLine, Folders, Gauge, GitPullRequestArrow, Grid2X2, Layers3, Package, PanelsTopLeft, Spline, Terminal, Waypoints } from "lucide-react";
import { APP_GLYPHS, APPS_GLYPH, appForView, appMatches, appsBadge, appById, badgeText, builtinEntry, BUILTIN_APPS, CARD_APPS, isAppId, NON_APP_VIEWS, personalEntry } from "./registry";

describe("built-in apps", () => {
  // The launcher is the only way into these screens now. A new screen that
  // lands without an app entry would be unreachable, so this fails first.
  it("makes every screen an app or names it as not one", () => {
    const appViews = new Set(BUILTIN_APPS.map(app => app.view));
    for (const view of APP_VIEWS) {
      const covered = appViews.has(view) || NON_APP_VIEWS.includes(view);
      expect(covered, `${view} has no app and is not listed as a non-app view`).toBe(true);
    }
  });

  it("never lists a view as both an app and a non-app", () => {
    for (const app of BUILTIN_APPS) expect(NON_APP_VIEWS).not.toContain(app.view);
  });

  it("gives every app its own id and its own view", () => {
    expect(new Set(BUILTIN_APPS.map(app => app.id)).size).toBe(BUILTIN_APPS.length);
    expect(new Set(BUILTIN_APPS.map(app => app.view)).size).toBe(BUILTIN_APPS.length);
  });

  it("keeps every screen the old sidebar opened", () => {
    const views = BUILTIN_APPS.map(app => app.view);
    for (const view of ["marketplace", "workflows", "projects", "notes", "agent-fleet", "mission-control", "memory", "usage", "pulls", "saved-setups"] as const) {
      expect(views).toContain(view);
    }
  });

  it("finds the app on screen, counting the grid as Mission Control", () => {
    expect(appForView("notes")).toBe("notes");
    expect(appForView("agent-fleet")).toBe("terminals");
    expect(appForView("workspace", "grid")).toBe("mission-control");
    expect(appForView("workspace", "single")).toBeNull();
    expect(appForView("settings")).toBeNull();
  });

  it("checks ids", () => {
    expect(isAppId("notes")).toBe(true);
    expect(isAppId("marketplace")).toBe(false);
    expect(isAppId(3)).toBe(false);
    expect(appById("store").view).toBe("marketplace");
  });

  it("matches names and keywords, case-insensitively", () => {
    expect(appMatches(appById("usage"), "USA")).toBe(true);
    expect(appMatches(appById("usage"), "quota")).toBe(true);
    expect(appMatches(appById("store"), "plugins")).toBe(true);
    expect(appMatches(appById("notes"), "quota")).toBe(false);
    expect(appMatches(appById("notes"), "  ")).toBe(true);
  });
});

describe("badges", () => {
  it("hides a zero and reads a capped count with a plus", () => {
    expect(badgeText(undefined)).toBeUndefined();
    expect(badgeText({ count: 0 })).toBeUndefined();
    expect(badgeText({ count: 2 })).toEqual({ count: "2", label: "2 waiting for you" });
    expect(badgeText({ count: 50, capped: true })?.count).toBe("50+");
  });

  it("sums every app into the Apps row and carries the cap", () => {
    expect(appsBadge({})).toBeUndefined();
    expect(appsBadge({ workflows: { count: 0 }, memory: { count: 0 } })).toBeUndefined();
    expect(appsBadge({ workflows: { count: 2 }, memory: { count: 3 } })?.count).toBe("5");
    expect(appsBadge({ workflows: { count: 2 }, memory: { count: 50, capped: true } })?.count).toBe("52+");
  });
});

describe("the mock and the frontend agree on the apps (core is pinned to both by apps::builtin::tests::frontend_and_mock_list_exactly_the_builtin_ids)", () => {
  it("serves every app the frontend draws and draws every app it serves", async () => {
    const { MOCK_APP_IDS } = await import("../appsMock");
    const drawn = [...BUILTIN_APPS.map(app => app.id as string), ...CARD_APPS.map(app => app.id)];
    expect([...MOCK_APP_IDS].sort()).toEqual([...drawn].sort());
  });
});

describe("app glyphs", () => {
  it("maps every app id to the line mark issue #1490 names", () => {
    expect(APP_GLYPHS).toEqual({
      notes: FilePenLine, trails: Spline, pulls: GitPullRequestArrow, reviews: FileCheck2, bench: Gauge,
      workflows: Waypoints, memory: Layers3, "mission-control": PanelsTopLeft, terminals: Terminal,
      usage: ChartLine, projects: Folders, agents: Cpu, store: Package,
    });
    expect(APPS_GLYPH).toBe(Grid2X2);
    expect(Object.keys(APP_GLYPHS).sort()).toEqual(BUILTIN_APPS.map(app => app.id).sort());
  });

  it("gives an app the same mark everywhere, and a personal app its own", () => {
    for (const app of BUILTIN_APPS) {
      expect(app.icon, app.id).toBe(APP_GLYPHS[app.id]);
      expect(builtinEntry(app).icon, app.id).toBe(APP_GLYPHS[app.id]);
    }
    expect(personalEntry({ id: "dm", name: "Slack DM", intent: "Message a teammate", server: "Slack" }).icon).toBe(AppWindow);
  });

  // The marks apps wore before #1490. Importing one again means a screen drew
  // an app's icon by hand instead of reading APP_GLYPHS.
  it("has no screen still drawing a retired app mark", () => {
    const retired = /\b(Blocks|NotebookPen|Route|Library|LayoutGrid|TerminalSquare|SquareTerminal|ChartNoAxesColumn|BarChart3|Store)\b/;
    const offenders = readdirSync("src", { recursive: true, encoding: "utf8" })
      .filter(path => /\.tsx?$/.test(path) && !path.includes(".test."))
      .filter(path => [...readFileSync(join("src", path), "utf8").matchAll(/import \{([^}]*)\} from "lucide-react"/g)].some(match => retired.test(match[1])));
    expect(offenders).toEqual([]);
  });
});

describe("finding a personal app", () => {
  const slack = { id: "slack-dm", name: "Slack DM", intent: "Find and message a teammate", server: "claude.ai Slack", harness: "codex", account: "work", cwd: "/Users/me/billing" };

  it("matches the name, intent, server, agent, account and project, and nothing else", async () => {
    const { personalMatches } = await import("./registry");
    for (const query of ["slack dm", "TEAMMATE", "claude.ai", "codex", "work", "billing", "my apps", ""]) {
      expect(personalMatches(slack, query), query).toBe(true);
    }
    expect(personalMatches(slack, "linear")).toBe(false);
    expect(personalMatches({ id: "a", name: "A", intent: "b", server: "c" }, "codex"), "an app with no stated agent").toBe(false);
  });

  it("tells apps that share a name apart by their connection", async () => {
    const { personalEntries } = await import("./registry");
    const other = { ...slack, id: "slack-dm-2", harness: "claude", account: undefined, cwd: undefined };
    const [first, second] = personalEntries([slack, other]);
    expect(first.name).toBe(second.name);
    expect(first.description).toBe("claude.ai Slack via codex work account project billing · Find and message a teammate");
    expect(second.description).toBe("claude.ai Slack via claude code · Find and message a teammate");
    expect(personalEntries([slack])[0].description, "a unique name keeps its intent").toBe("Find and message a teammate");
  });
});

describe("restoring a saved app's connection for Edit in chat", () => {
  const workspaces = [{ id: "w-billing", path: "/Users/me/billing" }, { id: "w-web", path: "/Users/me/web" }];
  const harnesses = [{ id: "claude", available: true }, { id: "codex", available: false }];

  it("finds the project open at the app's folder and its agent", async () => {
    const { restoreConnection, missingConnectionNote } = await import("./navigation");
    const restored = restoreConnection({ harness: "claude", account: "work", cwd: "/Users/me/billing" }, workspaces, harnesses);
    expect(restored).toEqual({ workspaceId: "w-billing", harness: "claude", missing: [] });
    expect(missingConnectionNote(restored.missing)).toBe("");
    expect(restoreConnection({ harness: "claude" }, workspaces, harnesses)).toEqual({ workspaceId: null, harness: "claude", missing: [] });
  });

  it("names what is not here, so the chat asks before previewing", async () => {
    const { restoreConnection, missingConnectionNote } = await import("./navigation");
    const restored = restoreConnection({ harness: "codex", cwd: "/Users/me/gone" }, workspaces, harnesses);
    expect(restored).toEqual({ workspaceId: null, harness: null, missing: ["the project at /Users/me/gone", "the agent codex"] });
    expect(missingConnectionNote(restored.missing)).toContain("Before you call apps_draft, ask me which connection to use.");
  });
});
