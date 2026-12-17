// @vitest-environment jsdom
import { appById, builtinEntry } from "../apps/registry";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { bridgeApi } from "../api";
import type { Session, Workspace } from "../types";
import { BridgeSidebar, type BridgeSidebarProps } from "./BridgeSidebar";
import { chordLabel } from "../keymap";
import { LookProvider } from "@/components/ui/look";
import { CHAT_VIEW_KEY } from "./sidebarChats";

const session = (id: string, overrides: Partial<Session> = {}): Session => ({
  id,
  workspaceId: null,
  harness: "codex",
  label: id,
  status: "working",
  startedAt: "2026-08-18T10:00:00Z",
  endedAt: null,
  contextPercent: null,
  usagePercent: null,
  metricSource: "reported",
  restorationMode: "fresh",
  continuationFidelity: "native",
  ...overrides,
} as Session);

const workspace: Workspace = {
  id: "workspace-1",
  title: "harness",
  branch: "main",
  status: "ready",
  dirtyFiles: 0,
} as Workspace;

const noop = () => {};

const DATE_VIEW = JSON.stringify({ status: "all", agent: "all", groupBy: "date", sortBy: "recency" });

const props = (overrides: Partial<BridgeSidebarProps> = {}): BridgeSidebarProps => ({
  chats: [session("chat-1", { title: "Policy engine budget" })],
  workspaces: [workspace],
  activeSessionId: undefined,
  settingsActive: false,
  accountName: "cestercian",
  onOpenNewChat: noop,
  onOpenProjects: noop,
  onOpenApps: noop,
  onOpenApp: noop,
  onOpenSettings: noop,
  onOpenSession: noop,
  ...overrides,
});

const render = (overrides: Partial<BridgeSidebarProps> = {}) =>
  renderToStaticMarkup(<LookProvider look="chat"><BridgeSidebar {...props(overrides)} /></LookProvider>);

/** A project group's header: the frame around the toggle that folds it. */
const groupHeader = (html: string, label: string) =>
  html.split("<div").find(chunk => chunk.includes('aria-expanded="true"') && chunk.includes(`>${label}</span>`)) ?? "";

/** The aside's own opening tag — its classes and style, without the markup of
 *  everything it contains. */
const asideTag = (html: string) => {
  const start = html.indexOf("<aside");
  return html.slice(start, html.indexOf(">", start) + 1);
};

/** Chats stamped relative to now, so day headers are stable whenever this runs. */
const daysAgo = (days: number, hour = 12) => {
  const date = new Date();
  date.setDate(date.getDate() - days);
  date.setHours(hour, 0, 0, 0);
  return date.toISOString();
};

// The chat menu test mounts in jsdom. The static renders then see a window, so
// some components pick useLayoutEffect, and the server renderer warns about it.
// Only that warning is muted.
beforeAll(() => {
  const consoleError = console.error.bind(console);
  vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
    if (String(args[0]).includes("useLayoutEffect does nothing on the server")) return;
    consoleError(...args);
  });
});

// The rail reads persisted width, collapse and view state during render, so it
// needs a minimal storage stub.
beforeEach(() => {
  const store = new Map<string, string>();
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => { store.set(key, value); },
      removeItem: (key: string) => { store.delete(key); },
      clear: () => store.clear(),
    },
  });
});

describe("BridgeSidebar responsive rail", () => {
  it("keeps Trails off the nav unless pinned, and badges it when pinned", () => {
    expect(render()).not.toContain('aria-label="Trails');
    const html = render({ pinnedApps: [{ app: builtinEntry(appById("trails")), badge: { count: "2", label: "2 waiting for you" } }] });
    expect(html).toContain('aria-label="Trails, 2 waiting for you"');
    expect(html.indexOf('aria-label="Apps"')).toBeLessThan(html.indexOf('aria-label="Trails'));
  });

  it("draws the rail's trailing slot after Settings, with no Pulls button left in the rail", () => {
    const html = render({ railTrailing: <button type="button" aria-label="Open usage, test">u</button> });
    const settings = html.indexOf('aria-label="Open settings for cestercian"');
    const usage = html.indexOf('aria-label="Open usage, test"');
    expect(settings).toBeGreaterThan(-1);
    expect(usage).toBeGreaterThan(settings);
    expect(html).not.toContain('aria-label="Pulls"');
  });

  it("marks a chat whose agents are still working after its own turn ended", () => {
    const html = render({
      chats: [session("idle-orchestrator", { status: "ready" }), session("busy-orchestrator", { status: "working" })],
      liveAgents: new Map([["idle-orchestrator", ["w1", "w2"]], ["busy-orchestrator", ["w3"]]]),
    });
    expect(html).toContain("2 agents working");
    expect(html).toContain("bg-info");
    // The orchestrator's own turn keeps the green working signal.
    expect(html).not.toContain("1 agent working");
    expect(html).toContain("bg-success");
  });

  it("marks a chat whose agent left background tasks running after its turn ended", () => {
    const html = render({
      chats: [
        session("bg-one", { status: "ready", backgroundTasks: 1 }),
        session("bg-many", { status: "ready", backgroundTasks: 3 }),
        session("idle", { status: "ready" }),
      ],
    });
    // Once on the chat's row in its project, once in the Running group.
    expect(html.match(/1 task in background/g)).toHaveLength(2);
    expect(html.match(/3 tasks in background/g)).toHaveLength(2);
    expect(html).toContain('data-running-row="bg-one"');
    expect(html).toContain("bg-info");
    // A chat with nothing left running still reads idle.
    expect(html).not.toContain('data-running-row="idle"');
  });

  it("lets a turn in flight, a request and live agents outrank background tasks", () => {
    const html = render({
      chats: [
        session("turning", { status: "working", activeTurnId: "turn-1", backgroundTasks: 2 }),
        session("asking", { status: "waiting", backgroundTasks: 2 }),
        session("delegating", { status: "ready", backgroundTasks: 2 }),
      ],
      liveAgents: new Map([["delegating", ["w1"]]]),
    });
    expect(html).toContain("working");
    expect(html).toContain("needs you");
    expect(html).toContain("1 agent working");
    expect(html).not.toContain("in background");
  });

  it("shows a linked pull request's state on the chat's row, and nothing for chats without one", () => {
    const at = "2026-11-14T00:00:00Z";
    const merged = {
      number: 985, title: "PR", url: "https://github.com/o/r/pull/985", state: "merged" as const, isDraft: false,
      headBranch: "feat/x", headSha: "abc", checks: { total: 1, queued: 0, inProgress: 0, passed: 1, failed: 0, skipped: 0, cancelled: 0 },
      checkDetails: [], attribution: "toolCompletion", attachedAt: at, fetchedAt: at, stale: false, error: null,
    };
    const html = render({
      chats: [session("landed", { status: "ready", title: "Landed" }), session("plain", { status: "ready", title: "Plain" })],
      pullRequests: { landed: [merged, { ...merged, number: 990, state: "open", mergeability: "conflicting" }] },
    });
    expect(html).toContain('data-sidebar-pr="990"');
    expect(html).toContain("Pull request #990");
    expect(html).toContain("conflicts");
    expect(html).toContain("+1");
    expect(html).toContain("PR #990 · Merge conflicts\nPR #985 · Merged");
    expect(html.match(/data-sidebar-pr=/g)).toHaveLength(1);
  });

  it("says agent, not agents, for one", () => {
    const html = render({ chats: [session("solo", { status: "ready" })], liveAgents: new Map([["solo", ["w1"]]]) });
    expect(html).toContain("1 agent working");
  });

  it("stays off-canvas on narrow windows until it is opened", () => {
    const html = render({ mobileOpen: false });
    expect(html).toContain("left-0");
    expect(html).toContain("border-r border-sidebar-border");
    expect(html).toContain("-translate-x-full");
    expect(html).toContain("invisible -translate-x-full");
    expect(html).toContain("sm:visible");
    // It must still be laid out normally from the sm breakpoint up.
    expect(html).toContain("sm:translate-x-0");
    expect(html).toContain("sm:relative");
  });

  it("slides in and offers a dismiss target when opened", () => {
    const html = render({ mobileOpen: true });
    expect(html).toContain("translate-x-0");
    expect(html).not.toContain("-translate-x-full");
    expect(html).toContain("Close navigation");
  });

  it("does not render the dismiss scrim while closed", () => {
    expect(render({ mobileOpen: false })).not.toContain("Close navigation");
  });

  it("keeps the drag-to-resize handle on the right edge, pointer-capable widths only", () => {
    // The handle is meaningless in the drawer, where width is fixed.
    // Its hit area lives just outside the rail, leaving the edge scrollbar usable.
    expect(render()).toContain("absolute inset-y-0 -right-3");
    expect(render()).toContain("hidden w-3 cursor-col-resize touch-none select-none sm:block");
    expect(render()).toContain("after:left-0");
  });

  it("puts panel beside the traffic lights and chevrons on the right of that strip", () => {
    const html = render();
    expect(html).toContain("pl-24");
    expect(html).toContain("u-traffic-inset");
    expect(html).toContain("Hide sidebar");
    expect(html).toContain("ml-auto");
    expect(html).toContain("aria-label=\"Back\"");
    expect(html).toContain("aria-label=\"Forward\"");
  });

  it("hides those window controls when they live on the title bar", () => {
    const html = render({ showWindowNav: false });
    expect(html).not.toContain("Hide sidebar");
    expect(html).not.toContain("aria-label=\"Back\"");
  });
});

// Collapsing used to leave a 68px column of icons and status dots. It now takes
// the rail off the screen; the panel and history controls move to the canvas'
// chrome row, which App owns.
describe("BridgeSidebar hidden", () => {
  it("gives every pixel back instead of leaving an icon rail", () => {
    localStorage.setItem("bridge.sidebar.collapsed", "1");
    const aside = asideTag(render());
    expect(aside).toContain("--sidebar-w:0px");
    // Not even the seam survives, and nothing spills out of a zero-width box.
    expect(aside).not.toContain("border-r");
    expect(aside).toContain("overflow-hidden");
    expect(aside).not.toContain("68px");
  });

  it("puts the whole rail out of reach of the pointer and the screen reader", () => {
    localStorage.setItem("bridge.sidebar.collapsed", "1");
    const aside = asideTag(render());
    expect(aside).toContain("inert=\"\"");
    expect(aside).toContain("aria-hidden=\"true\"");
  });

  it("keeps the width it was left at, so reopening lands where the user had it", () => {
    localStorage.setItem("bridge.sidebar.width", "320");
    localStorage.setItem("bridge.sidebar.collapsed", "1");
    // The panel behind the clip stays full width, which is what makes the wipe
    // a wipe rather than a reflow — and what the rail reopens to.
    expect(asideTag(render())).toContain("--sidebar-panel-w:320px");

    localStorage.setItem("bridge.sidebar.collapsed", "0");
    expect(asideTag(render())).toContain("--sidebar-w:320px");
  });

  it("still fills the drawer below sm, which is a separate axis", () => {
    localStorage.setItem("bridge.sidebar.collapsed", "1");
    const html = render({ mobileOpen: true });
    expect(asideTag(html)).not.toContain("inert");
    expect(html).toContain("Policy engine budget");
    expect(html).toContain("Projects");
  });
});

// Below sm the rail is a drawer, and its own panel button is the one visible
// way to put it away. It used to flip the desktop collapse instead, which did
// nothing on screen and left the rail hidden once the window was widened.
describe("BridgeSidebar drawer", () => {
  let container: HTMLDivElement;
  let root: Root;
  let widthListeners: Array<() => void>;
  let wide: boolean;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    widthListeners = [];
    wide = false;
    vi.stubGlobal("matchMedia", (query: string) => ({
      get matches() { return query === "(width >= 40rem)" && wide; },
      media: query,
      addEventListener: (_: string, listener: () => void) => { widthListeners.push(listener); },
      removeEventListener: (_: string, listener: () => void) => { widthListeners = widthListeners.filter(item => item !== listener); },
    }));
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  });

  const mount = (overrides: Partial<BridgeSidebarProps> = {}) =>
    act(() => root.render(<BridgeSidebar {...props(overrides)} />));
  const panelButton = () =>
    container.querySelector<HTMLButtonElement>('button[aria-label="Hide sidebar"], button[aria-label="Show sidebar"]')!;

  it("closes the drawer from its panel button and leaves the desktop rail alone", () => {
    const onCloseMobile = vi.fn();
    const onCollapsedChange = vi.fn();
    mount({ mobileOpen: true, onCloseMobile, collapsed: false, onCollapsedChange });
    act(() => panelButton().click());
    expect(onCloseMobile).toHaveBeenCalledTimes(1);
    expect(onCollapsedChange).not.toHaveBeenCalled();
  });

  it("offers to hide, not show, an open drawer even while the desktop rail is put away", () => {
    mount({ mobileOpen: true, onCloseMobile: noop, collapsed: true, onCollapsedChange: noop });
    expect(panelButton().getAttribute("aria-label")).toBe("Hide sidebar");
  });

  it("still collapses the desktop rail when no drawer is open", () => {
    const onCloseMobile = vi.fn();
    const onCollapsedChange = vi.fn();
    mount({ mobileOpen: false, onCloseMobile, collapsed: false, onCollapsedChange });
    act(() => panelButton().click());
    expect(onCollapsedChange).toHaveBeenCalledWith(true);
    expect(onCloseMobile).not.toHaveBeenCalled();
  });

  it("saves its own collapse, and leaves a host's state for the host to save", () => {
    localStorage.setItem("bridge.sidebar.collapsed", "0");
    mount({ collapsed: true, onCollapsedChange: noop });
    expect(localStorage.getItem("bridge.sidebar.collapsed")).toBe("0");
    act(() => root.unmount());
    root = createRoot(container);
    mount({ collapsed: undefined, onCollapsedChange: undefined });
    act(() => panelButton().click());
    expect(localStorage.getItem("bridge.sidebar.collapsed")).toBe("1");
  });

  it("closes the drawer once the window widens past sm", () => {
    const onCloseMobile = vi.fn();
    mount({ mobileOpen: true, onCloseMobile });
    expect(onCloseMobile).not.toHaveBeenCalled();
    wide = true;
    act(() => widthListeners.forEach(listener => listener()));
    expect(onCloseMobile).toHaveBeenCalledTimes(1);
  });

  it("closes a drawer left open in a window that is already wide", () => {
    const onCloseMobile = vi.fn();
    wide = true;
    mount({ mobileOpen: true, onCloseMobile });
    expect(onCloseMobile).toHaveBeenCalledTimes(1);
  });

  it("stops listening for width changes while the drawer is shut", () => {
    mount({ mobileOpen: false, onCloseMobile: noop });
    expect(widthListeners).toHaveLength(0);
    mount({ mobileOpen: true, onCloseMobile: noop });
    expect(widthListeners).toHaveLength(1);
    mount({ mobileOpen: false, onCloseMobile: noop });
    expect(widthListeners).toHaveLength(0);
  });
});

describe("BridgeSidebar theming", () => {
  it("spaces folders and chat rows while letting the scrollbar reach the rail edge", () => {
    const html = render();
    expect(html).toContain("mb-2 flex flex-col gap-0.5");
    expect(html).not.toContain("border-b border-sidebar-border pr-2");
    expect(html).toContain("-mr-2 min-h-0 flex-1 overflow-y-auto pr-2");
  });

  it("paints the rail from the sidebar ladder tokens, never a literal", () => {
    const html = render();
    expect(html).toContain("bg-sidebar");
    expect(html).not.toMatch(/bg-\[#|bg-white\/|backdrop-blur/);
  });

  it("uses the chat-row accent for the active repository instead of an opaque black header", () => {
    localStorage.setItem(CHAT_VIEW_KEY, JSON.stringify({ status: "all", agent: "all", groupBy: "project", sortBy: "recency" }));
    const html = render({
      activeSessionId: "chat-1",
      chats: [session("chat-1", { workspaceId: "workspace-1" })],
    });
    const repository = groupHeader(html, "harness");
    expect(repository).toContain("bg-accent");
    expect(repository).not.toContain("bg-sidebar ");
  });

  it("fills only the repository that holds the open chat", () => {
    localStorage.setItem(CHAT_VIEW_KEY, JSON.stringify({ status: "all", agent: "all", groupBy: "project", sortBy: "recency" }));
    const other: Workspace = { ...workspace, id: "workspace-2", title: "deck-shell" };
    const html = render({
      workspaces: [workspace, other],
      activeSessionId: "chat-1",
      chats: [
        session("chat-1", { title: "Policy engine budget", workspaceId: "workspace-1" }),
        session("chat-2", { title: "Deck polish", workspaceId: "workspace-2" }),
      ],
    });
    const active = groupHeader(html, "harness");
    const idle = groupHeader(html, "deck-shell");
    expect(active).toContain("bg-accent font-medium");
    expect(idle).not.toContain("bg-accent font-medium");
    expect(idle).toContain("hover:bg-accent/70");
    expect(idle.split("hover:bg-accent/70").join("")).not.toContain("bg-accent/70");
  });

  it("lets repository groups scroll out instead of pinning the active repository", () => {
    localStorage.setItem(CHAT_VIEW_KEY, JSON.stringify({ status: "all", agent: "all", groupBy: "project", sortBy: "recency" }));
    const html = render({
      activeSessionId: "chat-1",
      chats: [session("chat-1", { workspaceId: "workspace-1" })],
    });
    const repository = groupHeader(html, "harness");
    expect(repository).not.toContain("sticky");
    expect(repository).not.toContain("top-0");
  });

  it("carries session status on semantic tokens", () => {
    // Status remains understandable without distinguishing the dot colors.
    const html = render({
      chats: [
        session("a", { status: "working" }),
        session("b", { status: "waiting" }),
        session("c", { status: "failed" }),
      ],
    });
    expect(html).toContain("bg-success");
    expect(html).toContain("bg-warning");
    expect(html).toContain("bg-destructive");
    expect(html).toContain(">working<");
    expect(html).toContain(">needs you<");
    expect(html).toContain(">failed<");
    expect(html).not.toMatch(/emerald-|amber-|sky-|red-4/);
  });

  it("marks an unread chat with a dot, a heavier title and an Unread name", () => {
    const html = render({
      chats: [session("seen", { status: "completed", title: "Read chat" }), session("new", { status: "completed", title: "Finished chat" })],
      unread: { new: "finished" },
    });
    const row = (title: string) => html.split("<button").find(chunk => chunk.includes(`>${title}<`)) ?? "";
    expect(row("Finished chat")).toContain(">Unread: <");
    expect(row("Finished chat")).toContain("rounded-full bg-foreground");
    expect(row("Finished chat")).toMatch(/font-medium[^"]*">Finished chat</);
    expect(row("Read chat")).not.toContain("Unread");
    expect(row("Read chat")).not.toContain("bg-foreground");
  });

  it("says needs you on a chat whose worker is waiting", () => {
    // The orchestrator is busy, but a request in its tree outranks that.
    const html = render({ chats: [session("orchestrator", { status: "working" })], unread: { orchestrator: "needsYou" } });
    expect(html).toContain(">needs you<");
    expect(html).not.toContain(">working<");
  });

  it("leaves an idle chat without a status dot", () => {
    // An idle chat falls back to a muted time and never wears an active-status ink.
    const html = render({ chats: [session("idle", { status: "completed" })] });
    expect(html).not.toContain("bg-success");
    expect(html).not.toContain("bg-warning");
    expect(html).not.toContain("bg-destructive");
  });
});

describe("BridgeSidebar history", () => {
  it("groups chats under day headers", () => {
    localStorage.setItem(CHAT_VIEW_KEY, DATE_VIEW);
    const html = render({
      chats: [
        session("now", { title: "Today chat", startedAt: daysAgo(0) }),
        session("prev", { title: "Yesterday chat", startedAt: daysAgo(1) }),
      ],
    });
    expect(html).toContain("Today");
    expect(html).toContain("Yesterday");
  });

  it("lists plain chats and project chats together", () => {
    const chats = [
      session("plain", { title: "Japan relocation planning" }),
      session("in-project", { title: "Inside harness", workspaceId: "workspace-1" }),
    ];
    const html = render({ chats });
    expect(html).toContain("Japan relocation planning");
    expect(html).toContain("Inside harness");
    expect(html).toContain("Projects");
    expect(html).toContain("No project");
    expect(html).toContain("harness");
  });

  it("keeps harness and model out of the row text but in its tooltip", () => {
    const html = render({
      chats: [session("a", { title: "Policy engine budget", harness: "opencode", model: "qwen3.7-plus" })],
    });
    expect(html).toContain('data-tip="Policy engine budget — OpenCode · qwen3.7-plus"');
    expect(html).not.toMatch(/>OpenCode · qwen3\.7-plus</);
  });

  it("caps a group and offers the rest behind one control", () => {
    localStorage.setItem(CHAT_VIEW_KEY, DATE_VIEW);
    const chats = Array.from({ length: 15 }, (_, index) =>
      session(`c${index}`, { title: `Chat ${index}`, startedAt: daysAgo(0, 1 + index) }));
    const html = render({ chats });
    expect(html).toContain("Show 3 more");
    expect(html).not.toContain("Chat 0");
  });

  it("offers no control to a group that fits under the cap", () => {
    localStorage.setItem(CHAT_VIEW_KEY, DATE_VIEW);
    const chats = Array.from({ length: 12 }, (_, index) =>
      session(`c${index}`, { title: `Chat ${index}`, startedAt: daysAgo(0, 1 + index) }));
    const html = render({ chats });
    expect(html).toContain("Chat 0");
    expect(html).not.toContain("Show less");
    expect(html).not.toMatch(/Show \d+ more/);
  });

  it("honours a persisted grouping choice", () => {
    localStorage.setItem(CHAT_VIEW_KEY, JSON.stringify({ status: "all", agent: "all", groupBy: "status", sortBy: "recency" }));
    const html = render({ chats: [session("w", { status: "waiting" }), session("f", { status: "failed" })] });
    expect(html).toContain("Waiting on you");
    expect(html).toContain("Failed");
    expect(html).not.toContain("Yesterday");
  });

  it("says so when a filter empties the list", () => {
    localStorage.setItem(CHAT_VIEW_KEY, JSON.stringify({ status: "failed", agent: "all", groupBy: "date", sortBy: "recency" }));
    expect(render({ chats: [session("a", { status: "working" })] })).toContain("No chat matches this filter");
  });

  it("labels the list Projects, the same noun as the nav", () => {
    expect(render()).not.toContain("Repositories");
    expect(render()).toContain("Projects");
    expect(render()).not.toContain(">Chats<");
  });

  it("indents rows under a group and shows a compact time", () => {
    localStorage.setItem(CHAT_VIEW_KEY, DATE_VIEW);
    // An at-rest chat shows its age on the second line; an active one shows a
    // status dot instead, so the time check uses a settled session.
    const html = render({
      chats: [session("now", { title: "Today chat", status: "completed", startedAt: new Date(Date.now() - 2_000).toISOString() })],
    });
    expect(html).toContain("pl-7");
    expect(html).toMatch(/>now</);
  });

  it("never shows a git branch on a chat row", () => {
    // The row's second line is a status dot and a time — no repo branch.
    const chats = [session("branched", { title: "On main", workspaceId: "workspace-1" })];
    expect(render({ chats })).not.toContain("On a git branch");
  });

  it("never renders a cloud/sync badge", () => {
    expect(render()).not.toContain("Synced");
    expect(render()).not.toContain("aria-label=\"Synced\"");
  });

  it("offers a per-project new-chat action on a real project group", () => {
    const html = render({
      chats: [session("in-project", { title: "Inside harness", workspaceId: "workspace-1" })],
      onNewChatInProject: noop,
    });
    expect(html).toContain('aria-label="New chat in harness"');
  });

  it("omits the per-project new-chat action without a handler, on No project, and off project grouping", () => {
    const chats = [
      session("plain", { title: "Japan relocation planning" }),
      session("in-project", { title: "Inside harness", workspaceId: "workspace-1" }),
    ];
    expect(render({ chats })).not.toContain("New chat in");

    localStorage.setItem(CHAT_VIEW_KEY, JSON.stringify({ status: "all", agent: "all", groupBy: "project", sortBy: "recency" }));
    const noProjectHtml = render({ chats, onNewChatInProject: noop });
    expect(noProjectHtml).not.toContain('aria-label="New chat in No project"');

    localStorage.setItem(CHAT_VIEW_KEY, DATE_VIEW);
    expect(render({ chats, onNewChatInProject: noop })).not.toContain("New chat in");
  });
});

describe("BridgeSidebar without the projects tree", () => {
  it("carries no project rows and no new-project control", () => {
    const html = render({
      workspaces: [workspace],
      chats: [session("a", { title: "Inside harness", workspaceId: "workspace-1" })],
    });
    // Under Code the chat is listed flat; what is gone is the tree around it.
    expect(html).toContain("Inside harness");
    expect(html).not.toContain("New project");
    expect(html).not.toContain("New agent");
    expect(html).not.toContain("Connect folder");
  });

  it("draws pinned apps under Apps, in pin order, and marks the one on screen current", () => {
    const rows = (html: string) => [...html.matchAll(/<button[^>]*aria-label="([^"]+)"[^>]*>/g)].map(match => match[1]);
    const html = render({ pinnedApps: [{ app: builtinEntry(appById("usage")) }, { app: builtinEntry(appById("notes")) }], activeApp: "notes" });
    const labels = rows(html);
    expect(labels.indexOf("Usage")).toBe(labels.indexOf("Apps") + 1);
    expect(labels.indexOf("Notes")).toBe(labels.indexOf("Apps") + 2);
    const notes = html.split("<button").find(chunk => chunk.includes('aria-label="Notes"')) ?? "";
    const usage = html.split("<button").find(chunk => chunk.includes('aria-label="Usage"')) ?? "";
    expect(notes).toContain('aria-current="page"');
    expect(usage).not.toContain("aria-current");
  });

  it("badges a pinned app and the Apps row, and shows nothing at zero", () => {
    const apps = (html: string) => html.split("<button").find(chunk => chunk.includes('aria-label="Apps')) ?? "";
    expect(apps(render())).toContain('aria-label="Apps"');
    const badged = render({ appsBadge: { count: "5", label: "5 waiting for you" }, pinnedApps: [{ app: builtinEntry(appById("memory")), badge: { count: "3", label: "3 waiting for you" } }] });
    expect(apps(badged)).toContain('aria-label="Apps, 5 waiting for you"');
    expect(apps(badged)).toContain(">5</span>");
    expect(badged).toContain('aria-label="Memory, 3 waiting for you"');
  });

  it("uses a real local account row as the settings entry", () => {
    const html = render();
    expect(html).toContain("Projects");
    expect(html).toContain("Apps");
    expect(html).toContain("cestercian");
    expect(html).toContain('aria-label="Open settings for cestercian"');
    expect(html).not.toContain("Yashaswi");
  });

  it("still labels project groups, which is why it keeps the workspaces prop", () => {
    localStorage.setItem(CHAT_VIEW_KEY, JSON.stringify({ status: "all", agent: "all", groupBy: "project", sortBy: "recency" }));
    const html = render({ chats: [session("a", { workspaceId: "workspace-1" })] });
    expect(html).toContain("harness");
  });
});

describe("BridgeSidebar list", () => {
  it("has no Work / Code switch", () => {
    const html = render();
    expect(html).not.toContain('aria-label="Work"');
    expect(html).not.toContain('aria-label="Code"');
    expect(html).not.toContain("Needs you");
    // Hidden until v2 (#458) — see "BridgeSidebar action rows" below.
    expect(html).not.toContain('aria-label="Work board"');
  });

  it("says how New Chat picks a repo when the list is empty", () => {
    expect(render({ chats: [] })).toContain("No chats yet. New Chat opens in the repo you were last in.");
    expect(render({ chats: [] })).not.toContain("New chat asks which project");
  });
});

describe("BridgeSidebar search", () => {
  it("keeps the field closed until the search control is used", () => {
    const html = render();
    expect(html).toContain('aria-label="Search"');
    expect(html).not.toContain("Search chats");
    expect(html).not.toContain("Filter chats and projects");
  });

  it("advertises ⌘K on the Apps row only: that chord opens the launcher, not this field", () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    act(() => root.render(<BridgeSidebar {...props()} />));
    const chord = chordLabel("open-launcher");
    // The hint a control shows on keyboard focus.
    const hint = (label: string) => {
      const control = container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!;
      act(() => control.focus());
      const shown = document.querySelector('[data-slot="tooltip-popup"]')?.textContent ?? "";
      act(() => control.blur());
      return shown;
    };
    expect(hint("Apps")).toContain(chord);
    expect(hint("Search")).toBe("Search");
    expect(hint("New Chat")).not.toContain(chord);
    expect(container.textContent).not.toContain(chord);
    act(() => root.unmount());
    container.remove();
  });
});

describe("BridgeSidebar harness marks", () => {
  it("mutes the mark at rest and tints only the active row", () => {
    const chats = [session("quiet", { title: "Quiet row", harness: "claude" }), session("loud", { title: "Loud row", harness: "claude" })];
    const html = render({ chats, activeSessionId: "loud" });
    // Scope to the whole row wrapper, not to the first button in it: a row
    // carries several buttons (copy id, archive) and the harness mark renders
    // after them.
    const row = (title: string) => html.split("group/row").find(chunk => chunk.includes(title)) ?? "";
    expect(row("Quiet row")).toContain("text-muted-foreground");
    expect(row("Quiet row")).not.toContain("text-harness-claude");
    expect(row("Loud row")).toContain("text-harness-claude");
  });
});

describe("BridgeSidebar action rows", () => {
  it("offers New Chat, Search and one Apps row, and no other nav rows", () => {
    const html = render();
    expect(html.indexOf('aria-label="New Chat"')).toBeLessThan(html.indexOf('aria-label="Apps"'));
    const nav = html.slice(html.indexOf('aria-label="Main navigation"'), html.indexOf("</nav>"));
    expect([...nav.matchAll(/aria-label="([^"]+)"/g)].map(match => match[1])).toEqual(["Main navigation", "Apps"]);
    for (const gone of ["Marketplace", "Workflows", "Notes", "Terminals", "Mission Control", "Memory", "Usage", "Pulls", "Agents", "Work board"]) {
      expect(html, gone).not.toContain(`aria-label="${gone}"`);
    }
    expect(html).not.toContain("Customize");
    expect(html).not.toContain("Needs you");
  });

  it("keeps New Chat a labeled action beside a compact Search control", () => {
    const html = render();
    const compose = html.split("<button").find(chunk => chunk.includes('aria-label="New Chat"')) ?? "";
    const search = html.split("<button").find(chunk => chunk.includes('aria-label="Search"')) ?? "";
    expect(compose).toContain("bg-popover");
    expect(compose).toContain(">New Chat</span>");
    expect(search).not.toContain(">Search</span>");
    expect(html.indexOf('aria-label="New Chat"')).toBeLessThan(html.indexOf('aria-label="Search"'));
  });

  it("gives every action an accessible name rather than a bare unlabeled icon", () => {
    const html = render();
    // Every control is named, including the compact search control.
    for (const label of ["New Chat", "Search", "Apps"]) {
      expect(html).toContain(`aria-label="${label}"`);
    }
    // The nav row still carries its visible text.
    expect(html).toContain(">Apps</span></button>");
    // The icon-rail squares are gone with the rail itself.
    expect(html).not.toContain("mx-auto size-9");
    expect(html).not.toContain("mx-auto size-10");
  });

  it("marks a pinned app and account settings current", () => {
    const store = (html: string) => html.split("<button").find(chunk => chunk.includes('aria-label="Store"')) ?? "";
    const account = (html: string) => html.split("<button").find(chunk => chunk.includes('aria-label="Open settings for cestercian"')) ?? "";
    expect(store(render({ pinnedApps: [{ app: builtinEntry(appById("store")) }], activeApp: "store" }))).toContain('aria-current="page"');
    expect(account(render({ settingsActive: true }))).toContain('aria-current="page"');
    expect(store(render({ pinnedApps: [{ app: builtinEntry(appById("store")) }] }))).not.toContain("aria-current");
  });
});

describe("BridgeSidebar without the worker panel", () => {
  it("shows no live-worker strip in the expanded rail", () => {
    const html = render({ chats: [session("a", { status: "working" })] });
    expect(html).not.toContain("Live workers");
    expect(html).not.toContain("NEEDS DELEGATION");
  });

  it("keeps the Apps row with no workspace at all", () => {
    // Apps such as Memory are about the account, so no project gates them.
    expect(render({ workspaces: [] })).toContain('aria-label="Apps"');
  });
});

describe("fork breadcrumbs in the session rail", () => {
  // A fork is a top-level chat with `forkParentSessionId` set. It must never
  // carry `parentSessionId` — App's chat list filters those out as workers —
  // so these fixtures are shaped the way the backend actually writes a fork.
  const forkOf = (id: string, source: string, label: string) =>
    session(id, { label, forkParentSessionId: source, forkParentEntryId: "entry-7", depth: 0 });

  it("labels a forked chat with its source and offers a jump target", () => {
    const chats = [session("parent-1", { label: "Kyoto" }), forkOf("fork-1", "parent-1", "Alternate path")];
    const html = render({ chats });
    expect(html).toContain("forked from Kyoto");
    // The jump lives in the row's actions menu now; the row still advertises it.
    expect(html).toContain("Chat actions for Alternate path");
  });

  it("falls back to a generic label when the source row is unknown", () => {
    const html = render({ chats: [forkOf("fork-1", "gone", "Orphan")] });
    expect(html).toContain("forked from session");
  });

  it("leaves ordinary chats unchanged", () => {
    const html = render({ chats: [session("chat-1", { label: "Plain" })] });
    expect(html).not.toContain("forked from");
  });

  it("never treats a delegated worker as a fork", () => {
    const chats = [session("parent-1", { label: "Kyoto" }), session("worker-1", { label: "Worker", parentSessionId: "parent-1", depth: 1 })];
    const html = render({ chats });
    expect(html).not.toContain("forked from");
  });

  it("keeps the status and timestamp a fork row would otherwise lose", () => {
    const chats = [session("parent-1", { label: "Kyoto" }), forkOf("fork-1", "parent-1", "Alternate path")];
    const html = render({ chats, activeSessionId: "fork-1" });
    const row = html.split("group/row").find(chunk => chunk.includes("Alternate path")) ?? "";
    expect(row).toContain("forked from Kyoto");
    // The status dot and the relative time still render on the fork's row.
    expect(row).toMatch(/rounded-full/);
    expect(row).toMatch(/tabular-nums/);
  });

  it("puts the jump control beside the row button, not inside it", () => {
    const chats = [session("parent-1", { label: "Kyoto" }), forkOf("fork-1", "parent-1", "Alternate path")];
    const html = render({ chats });
    // A <button> may not contain another <button>. Walk the row's markup and
    // assert the nesting never exceeds one.
    let depth = 0;
    let deepest = 0;
    for (const token of html.match(/<button|<\/button>/g) ?? []) {
      if (token === "<button") { depth += 1; deepest = Math.max(deepest, depth); } else { depth -= 1; }
    }
    expect(deepest).toBe(1);
  });
});

describe("portable chat ids", () => {
  it("offers a chat-actions menu on every row instead of a bare copy icon", () => {
    const html = render({ chats: [session("chat-1", { label: "Kyoto" })] });
    expect(html).toContain('Chat actions for Kyoto');
    expect(html).toContain('aria-haspopup="menu"');
    expect(html).not.toContain('Copy chat ID chat-1');
  });
});

describe("BridgeSidebar chat menu early compaction", () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  let container: HTMLDivElement, root: Root;
  beforeEach(() => { container = document.createElement("div"); document.body.append(container); root = createRoot(container); });
  afterEach(async () => {
    act(() => root.unmount());
    container.remove();
    await bridgeApi.saveEarlyCompactionSettings(null, false);
  });
  const settle = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
  const optOut = () => document.body.querySelector<HTMLButtonElement>('[role="menuitemcheckbox"]');
  const openMenu = async (chat: Session) => {
    act(() => root.render(<BridgeSidebar {...props({ chats: [chat] })} />));
    await settle();
    act(() => container.querySelector<HTMLButtonElement>('button[aria-label^="Chat actions for"]')!.click());
    await settle();
  };
  const closeMenu = async () => {
    act(() => container.querySelector<HTMLButtonElement>('button[aria-label^="Chat actions for"]')!.click());
    await settle();
  };
  /** A chat of the mock data, so the mock answers for its scope. */
  const mockChat = async (harness: Session["harness"], title: string): Promise<Session> => {
    const state = await bridgeApi.createChat(harness, null, title);
    return { ...state.sessions[state.sessions.length - 1], status: "ready" };
  };

  it("the chat menu shows the opt-out only when the global switch is on", async () => {
    const direct = await mockChat("claude", "Policy engine budget");
    await bridgeApi.saveEarlyCompactionSettings(null, false);
    await openMenu(direct);
    expect(document.body.querySelector('[role="menu"]')).not.toBeNull();
    expect(optOut()).toBeNull();
    await closeMenu();

    await bridgeApi.saveEarlyCompactionSettings(null, true);
    await openMenu(direct);
    expect(optOut()?.getAttribute("aria-checked")).toBe("true");
    expect(optOut()?.textContent).toContain("Compact early");
    expect(optOut()?.textContent).toContain("context smaller at an idle turn end");
    expect(optOut()?.textContent).toContain("Clear the tick to keep this chat out.");
    expect(optOut()?.textContent, "the item shows only while the switch is on").not.toContain("On by default");

    act(() => optOut()!.click()); await settle();
    expect(optOut()?.getAttribute("aria-checked")).toBe("false");
    expect(await bridgeApi.earlyCompactionSettings(direct.id)).toEqual({ enabled: false, globalEnabled: true, sessionOptedOut: true, sessionEligible: true });
    act(() => optOut()!.click()); await settle();
    expect(optOut()?.getAttribute("aria-checked")).toBe("true");
    expect((await bridgeApi.earlyCompactionSettings(direct.id)).sessionOptedOut).toBe(false);
    await closeMenu();
  });

  it("shows a refused opt-out in the menu and keeps the last value", async () => {
    const direct = await mockChat("codex", "Refused chat");
    await bridgeApi.saveEarlyCompactionSettings(null, true);
    await openMenu(direct);
    const alert = () => document.body.querySelector('[role="menu"] [role="alert"]');
    const save = vi.spyOn(bridgeApi, "saveEarlyCompactionSettings").mockRejectedValueOnce(new Error("the store is read-only"));
    act(() => optOut()!.click()); await settle();
    expect(save).toHaveBeenCalledWith(direct.id, false);
    expect(alert()?.textContent).toBe("The store is read-only.");
    expect(alert()?.className).toContain("text-destructive");
    expect(optOut()?.getAttribute("aria-checked"), "a refused save keeps the confirmed value").toBe("true");

    // A save that works clears the error.
    act(() => optOut()!.click()); await settle();
    expect(alert()).toBeNull();
    expect(optOut()?.getAttribute("aria-checked")).toBe("false");
    save.mockRestore();
    await bridgeApi.saveEarlyCompactionSettings(direct.id, null);
    await closeMenu();
  });

  it("the host decides which chat gets the opt-out", async () => {
    await bridgeApi.saveEarlyCompactionSettings(null, true);
    const outside = [
      session("session-2", { title: "Orchestrator", harness: "codex", kind: "orchestrator", status: "ready" }),
      session("session-1w2", { title: "Worker", harness: "codex", kind: "worker", parentSessionId: "session-1", depth: 1, status: "ready" }),
      session("chat-unknown", { title: "Unknown chat", harness: "claude", kind: "direct", status: "ready" }),
    ];
    for (const chat of outside) {
      await openMenu(chat);
      expect(document.body.querySelector('[role="menu"]')).not.toBeNull();
      expect(optOut(), chat.id).toBeNull();
      await closeMenu();
    }

    // The row tests no harness: the item follows the answer of the host.
    const read = vi.spyOn(bridgeApi, "earlyCompactionSettings")
      .mockResolvedValue({ enabled: true, globalEnabled: true, sessionOptedOut: false, sessionEligible: true });
    await openMenu(session("chat-5", { title: "Any chat", harness: "opencode", kind: "direct", status: "ready" }));
    expect(read).toHaveBeenCalledWith("chat-5");
    expect(optOut()).not.toBeNull();
    await closeMenu();
    read.mockResolvedValue({ enabled: true, globalEnabled: true, sessionOptedOut: false, sessionEligible: false });
    await openMenu(session("chat-6", { title: "Claude chat", harness: "claude", kind: "direct", status: "ready" }));
    expect(optOut()).toBeNull();
    await closeMenu();
    read.mockRestore();
  });

  it("the mock reports the scope of each chat of its data", async () => {
    const claude = await mockChat("claude", "Claude chat");
    const codex = await mockChat("codex", "Codex chat");
    const opencode = await mockChat("opencode", "OpenCode chat");
    const cases: Array<[string, boolean]> = [
      [claude.id, true], [codex.id, true], [opencode.id, true], ["session-2", false], ["session-1w", false], ["chat-unknown", false],
    ];
    for (const [id, eligible] of cases) {
      expect((await bridgeApi.earlyCompactionSettings(id)).sessionEligible, id).toBe(eligible);
    }
    expect((await bridgeApi.earlyCompactionSettings()).sessionEligible).toBe(false);

    await bridgeApi.saveEarlyCompactionSettings(null, true);
    await expect(bridgeApi.saveEarlyCompactionSettings("session-1w", false)).rejects.toThrow("cannot opt out");
    expect((await bridgeApi.earlyCompactionSettings("session-1w")).sessionOptedOut).toBe(false);
    expect((await bridgeApi.saveEarlyCompactionSettings("session-1w", null)).sessionOptedOut).toBe(false);
    expect((await bridgeApi.saveEarlyCompactionSettings(claude.id, false)).sessionOptedOut).toBe(true);
    await bridgeApi.saveEarlyCompactionSettings(claude.id, null);
  });
});

describe("picking chats for a benchmark", () => {
  let host: HTMLDivElement;
  let root: Root;
  beforeEach(() => {
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    localStorage.setItem(CHAT_VIEW_KEY, DATE_VIEW);
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
  });
  const chats = [session("one", { title: "First" }), session("two", { title: "Second" }), session("hidden", { title: "Quiet", incognito: true })];
  const mount = (over: Partial<BridgeSidebarProps>) => act(async () => root.render(<LookProvider look="chat"><BridgeSidebar {...props({ chats, ...over })} /></LookProvider>));
  const button = (name: string) => [...document.querySelectorAll<HTMLButtonElement>("button")].find(item => (item.getAttribute("aria-label") ?? item.textContent)?.trim() === name);
  const row = (id: string) => host.querySelector<HTMLButtonElement>(`[data-chat-row="${id}"] button`)!;
  const menu = async (title: string) => { await act(async () => button(`Chat actions for ${title}`)!.click()); return [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find(item => item.textContent?.startsWith("Select for a benchmark")); };
  const begin = async (title: string) => { const item = await menu(title); await act(async () => item!.click()); };

  it("toggles rows instead of opening them, then hands over the picked ones", async () => {
    const onBenchmarkChats = vi.fn(), onOpenSession = vi.fn();
    await mount({ onBenchmarkChats, onOpenSession });
    await begin("First");
    expect(row("one").getAttribute("aria-checked")).toBe("true");
    expect(row("two").getAttribute("aria-checked")).toBe("false");
    expect(button("Chat actions for First")).toBeUndefined();
    await act(async () => row("two").click());
    await act(async () => row("one").click());
    await act(async () => row("one").click());
    expect(onOpenSession).not.toHaveBeenCalled();
    expect(host.textContent).toContain("2 picked");
    await act(async () => button("Benchmark")!.click());
    expect(onBenchmarkChats).toHaveBeenCalledWith(["two", "one"]);
    // Back to a list that opens chats.
    await act(async () => row("two").click());
    expect(onOpenSession).toHaveBeenCalledWith("two");
  });

  it("leaves on Escape, and cannot start with nothing picked", async () => {
    const onBenchmarkChats = vi.fn();
    await mount({ onBenchmarkChats });
    await begin("First");
    await act(async () => row("one").click());
    expect(button("Benchmark")!.disabled).toBe(true);
    await act(async () => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    expect(button("Benchmark")).toBeUndefined();
    expect(row("one").hasAttribute("aria-checked")).toBe(false);
    expect(onBenchmarkChats).not.toHaveBeenCalled();
  });

  it("is not offered on an incognito chat, or where the host has no benchmarks", async () => {
    await mount({ onBenchmarkChats: vi.fn() });
    expect(await menu("Quiet")).toBeUndefined();
    await mount({ onBenchmarkChats: undefined });
    expect(await menu("Second")).toBeUndefined();
  });
});
