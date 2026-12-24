// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Code2, FileCode2, GitPullRequest, TerminalSquare } from "lucide-react";
import { SessionToolbar, type SessionToolbarProps } from "./SessionToolbar";
import type { DockPaneDescriptor } from "./SessionDock";

let container: HTMLDivElement;
let root: Root;

const noop = () => {};

const props = (overrides: Partial<SessionToolbarProps> = {}): SessionToolbarProps => ({
  title: "Orchestrator",
  modelControl: <span>Claude Opus</span>,
  dockOpen: false,
  onToggleDock: noop,
  browserOpen: false,
  onToggleBrowser: noop,
  fullscreen: false,
  onToggleFullscreen: noop,
  ...overrides,
});

function mount(overrides: Partial<SessionToolbarProps> = {}) {
  act(() => {
    root.render(<SessionToolbar {...props(overrides)} />);
  });
}

const overflow = () => container.querySelector<HTMLButtonElement>('button[aria-haspopup="menu"]')!;
const menu = () => document.querySelector<HTMLElement>('[role="menu"]');
const click = (element: Element) => {
  act(() => {
    element.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
};

beforeEach(() => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  document.querySelectorAll('[role="menu"]').forEach(node => node.remove());
  vi.restoreAllMocks();
});

describe("SessionToolbar", () => {
  it("states the title once, with no second meta line under it", () => {
    mount();
    expect(container.querySelectorAll("h1")).toHaveLength(1);
    expect(container.querySelector("h1")!.textContent).toBe("Orchestrator");
    // The old header printed the harness twice: "Orchestrator · Claude · Claude Opus".
    expect(container.textContent).not.toContain("Orchestrator · Claude");
  });

  it("carries no tablist — the pane switcher stays a tablist only on the open dock", () => {
    mount();
    expect(container.querySelector('[role="tablist"]')).toBeNull();
  });

  it("offers the dock toggle and reflects its state", () => {
    const onToggleDock = vi.fn();
    mount({ onToggleDock });
    const toggle = container.querySelector<HTMLButtonElement>('button[aria-label="Toggle dock"]')!;
    expect(toggle.getAttribute("aria-pressed")).toBe("false");
    click(toggle);
    expect(onToggleDock).toHaveBeenCalledTimes(1);
    mount({ dockOpen: true });
    expect(container.querySelector('button[aria-label="Toggle dock"]')!.getAttribute("aria-pressed")).toBe("true");
  });

  it("carries the model and nothing else as quiet context", () => {
    mount();
    expect(container.textContent).toContain("Claude Opus");
    // The branch and its dirty count were the line the user asked to lose; the
    // count rides on the dock's Changes tab.
    expect(container.textContent).not.toContain("isolated worktree");
    expect(container.textContent).not.toContain("changed");
    expect(container.textContent).not.toMatch(/codex\/|feat\//);
  });

  it("renders the tier label when provided", () => {
    mount({ tierLabel: "STRONG TIER · high · runtime Fable" });
    const label = container.querySelector('[data-testid="tier-label"]');
    expect(label).not.toBeNull();
    expect(label!.textContent).toBe("STRONG TIER · high · runtime Fable");
  });

  it("omits the tier label when not provided", () => {
    mount({ tierLabel: null });
    expect(container.querySelector('[data-testid="tier-label"]')).toBeNull();
  });

  it("keeps imported historical provenance visible in the session chrome", () => {
    mount({ sourceBadge: "Imported · Claude Code" });
    expect(container.querySelector('[data-testid="import-source-badge"]')?.textContent).toBe("Imported · Claude Code");
  });

  it("offers search for this chat when the callback exists", () => {
    mount();
    expect(container.querySelector('button[aria-label="Search this chat"]')).toBeNull();
    mount({ onToggleRecall: noop, recallOpen: true });
    const search = container.querySelector<HTMLButtonElement>('button[aria-label="Search this chat"]')!;
    expect(search.getAttribute("aria-pressed")).toBe("true");
  });

  it("collects the window actions behind one overflow control", () => {
    mount();
    expect(menu()).toBeNull();
    click(overflow());
    const text = menu()!.textContent ?? "";
    expect(text).toContain("Browser");
    expect(text).toContain("Fullscreen");
    // No End for a session that is not live, and no router entry without a repo.
    expect(text).not.toContain("End session");
    expect(text).not.toContain("Learning router");
  });

  it("offers End and the router only when those callbacks exist", () => {
    mount({ onEnd: noop, onOpenRouterSettings: noop });
    click(overflow());
    expect(menu()!.textContent).toContain("End session");
    expect(menu()!.textContent).toContain("Learning router");
  });

  it("disables End while a turn is in flight", () => {
    mount({ onEnd: noop, busy: true });
    click(overflow());
    const end = [...menu()!.querySelectorAll("button")].find(button => button.textContent?.includes("End session"))!;
    expect(end.disabled).toBe(true);
  });

  it("checks Browser in the menu while the browser is open", () => {
    mount({ browserOpen: true });
    click(overflow());
    const browser = [...menu()!.querySelectorAll('[role="menuitemcheckbox"]')].find(item => item.textContent?.includes("Browser"))!;
    expect(browser.getAttribute("aria-checked")).toBe("true");
  });

  it("does not reserve the traffic-light corner; the title bar above owns it", () => {
    mount({ fullscreen: true });
    const row = container.firstElementChild as HTMLElement;
    expect(row.className).not.toContain("u-traffic-inset");
    expect(row.getAttribute("data-tauri-drag-region")).toBe("deep");
  });

  it("takes the traffic-light corner, and the sidebar's controls, while the rail is hidden", () => {
    mount({ sidebarHidden: true, leading: <button type="button">Show sidebar</button> });
    const row = container.firstElementChild as HTMLElement;
    expect(row.className).toContain("u-traffic-inset");
    expect(row.className).not.toContain("pl-4");
    // Leading edge of the row, ahead of the title, and desktop-only.
    const cluster = row.firstElementChild as HTMLElement;
    expect(cluster.textContent).toBe("Show sidebar");
    expect(cluster.className).toContain("sm:flex");
    expect(row.getAttribute("data-tauri-drag-region")).toBe("deep");
  });

  it("keeps its ordinary gutter while the sidebar is on screen", () => {
    mount();
    const row = container.firstElementChild as HTMLElement;
    expect(row.className).toContain("pl-4");
    expect(row.className).toContain("sm:pl-6");
    expect(row.className).not.toContain("u-traffic-inset");
    expect(row.className).toContain("u-drawer-traffic-inset");
    expect(row.className).toContain("traffic:h-13");
  });

  it("stays a whole-row window drag handle when windowed", () => {
    mount();
    const row = container.firstElementChild as HTMLElement;
    expect(row.getAttribute("data-tauri-drag-region")).toBe("deep");
  });

  it("carries select-none so a mis-started drag never selects the title", () => {
    mount();
    const row = container.firstElementChild as HTMLElement;
    expect(row.className).toContain("select-none");
  });

  it("renders actions children in the right cluster", () => {
    mount({ actions: <button type="button">Usage</button> });
    expect(container.textContent).toContain("Usage");
  });

  it("hides the mobile nav button when no handler is given", () => {
    mount();
    expect(container.querySelector('button[aria-label="Open navigation"]')).toBeNull();
  });

  it("shows the mobile-only nav button when onOpenNav is provided", () => {
    const onOpenNav = vi.fn();
    mount({ onOpenNav, navOpen: true });
    const toggle = container.querySelector<HTMLButtonElement>('button[aria-label="Open navigation"]')!;
    expect(toggle.className).toContain("sm:hidden");
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    click(toggle);
    expect(onOpenNav).toHaveBeenCalledTimes(1);
  });

  // Issue #1252: the panes moved to the Overview card, so the strip keeps no
  // pane buttons of its own.
  it("folds dock panes into the overflow menu and leaves no pane buttons on the strip", () => {
    const onOpenPane = vi.fn();
    const dockPanes: DockPaneDescriptor[] = [
      { id: "changes", label: "Changes", icon: FileCode2, available: true, badge: 4 },
      { id: "code", label: "Code", icon: Code2, available: true },
      { id: "terminal", label: "Terminal", icon: TerminalSquare, available: true, alert: true },
      { id: "github", label: "GitHub", icon: GitPullRequest, available: true },
    ];
    mount({
      onToggleRecall: noop,
      dockPanes,
      activePane: "changes",
      dockOpen: true,
      onOpenPane,
    });
    const search = container.querySelector<HTMLButtonElement>('button[aria-label="Search this chat"]')!;
    expect(container.querySelector('button[aria-label="Changes"]')).toBeNull();
    expect(container.querySelector('button[aria-label="Code"]')).toBeNull();
    expect(container.querySelector('button[aria-label="GitHub"]')).toBeNull();
    expect(search.nextElementSibling?.getAttribute("aria-label")).toBe("Session actions");
    expect(container.querySelector('[data-testid="dock-alert-overflow"]')).not.toBeNull();
    click(overflow());
    expect(menu()!.textContent).toContain("Changes");
    expect(menu()!.textContent).toContain("Code");
    expect(menu()!.textContent).toContain("Terminal");
    expect(menu()!.querySelector('[data-testid="dock-alert-rail-terminal"]')).not.toBeNull();
    click([...menu()!.querySelectorAll("button")].find(button => button.textContent?.includes("Code"))!);
    expect(onOpenPane).toHaveBeenCalledWith("code");
  });

  it("shows each pane's own chord, whatever order the panes come in", () => {
    mount({
      dockPanes: [
        { id: "work", label: "Work", icon: Code2, available: true },
        { id: "changes", label: "Changes", icon: FileCode2, available: true },
        { id: "device", label: "Device", icon: Code2, available: true },
      ],
    });
    click(overflow());
    const item = (label: string) => [...menu()!.querySelectorAll('[role="menuitemcheckbox"]')].find(row => row.textContent?.startsWith(label))!;
    expect(item("Changes").textContent).toMatch(/1$/);
    expect(item("Device").textContent).toBe("Device");
  });

  it("marks the dock toggle while a pane needs you and neither card nor dock shows it", () => {
    const dockPanes: DockPaneDescriptor[] = [
      { id: "github", label: "GitHub", icon: GitPullRequest, available: true, alert: true },
    ];
    mount({ dockPanes, dockOpen: false });
    const toggle = container.querySelector<HTMLButtonElement>('button[aria-label="Toggle dock"]')!;
    expect(toggle.getAttribute("aria-pressed")).toBe("false");
    expect(container.querySelector('[data-testid="dock-alert-toggle"]')).not.toBeNull();
    // The open card already shows the alert on the pane's own row.
    mount({ dockPanes, dockOpen: false, overviewOpen: true });
    expect(container.querySelector('[data-testid="dock-alert-toggle"]')).toBeNull();
  });

  // Contract: testing/feat-dock-clone.md §3.
  it("lists an alerting overflow pane in the menu, opens it, and marks it when it needs you", () => {
    const onOpenPane = vi.fn();
    const dockPanes: DockPaneDescriptor[] = [
      { id: "code", label: "Code", icon: Code2, available: true },
      { id: "tasks", label: "Agents", icon: Code2, available: true, alert: true },
    ];
    mount({ dockPanes, activePane: "code", dockOpen: true, onOpenPane });
    expect(container.querySelector('button[aria-label="Agents"]')).toBeNull();
    expect(container.querySelector('[data-testid="dock-alert-overflow"]')).not.toBeNull();
    click(overflow());
    expect(menu()!.querySelector('[data-testid="dock-alert-rail-tasks"]')).not.toBeNull();
    click([...menu()!.querySelectorAll("button")].find(button => button.textContent?.includes("Agents"))!);
    expect(onOpenPane).toHaveBeenCalledWith("tasks");
  });
});

describe("SessionToolbar trail chip", () => {
  const trail = {
    id: "trail-1", title: "Archive a chat", state: "inProgress", stage: 2, harnesses: [], sessionIds: ["s1"], memberCount: 2,
    createdAt: "2026-11-20T00:00:00Z", updatedAt: "2026-11-20T00:00:00Z",
  } as const;

  it("opens the trail on click and offers no Add to trail while on one", () => {
    const onOpenTrail = vi.fn();
    mount({ trail: { ...trail, harnesses: [], sessionIds: ["s1"] }, onOpenTrail, onAddToTrail: vi.fn() });
    const chip = container.querySelector<HTMLButtonElement>('[data-testid="trail-chip"]')!;
    expect(chip.textContent).toBe("Archive a chat");
    expect(chip.getAttribute("aria-label")).toBe("Open trail Archive a chat");
    click(chip);
    expect(onOpenTrail).toHaveBeenCalledWith("trail-1");
    click(overflow());
    expect(menu()!.textContent).not.toContain("Add to trail");
  });

  it("lets the trail chip give way before the title does", () => {
    mount({ trail: { ...trail, harnesses: [], sessionIds: ["s1"] }, onOpenTrail: vi.fn() });
    const chip = container.querySelector<HTMLButtonElement>('[data-testid="trail-chip"]')!;
    const classes = chip.className.split(/\s+/);
    // Sized by the toolbar's own width, not the window's, and shrinkable: a
    // rigid chip left the title one letter wide beside the sidebar.
    expect(classes).toContain("shrink");
    expect(classes).not.toContain("shrink-0");
    expect(classes.some(name => name.endsWith("/toolbar:inline-flex"))).toBe(true);
    expect(classes).not.toContain("sm:inline-flex");
    expect(chip.closest('[class*="@container/toolbar"]')).not.toBeNull();
    expect(container.querySelector("h1")!.parentElement!.className).toContain("min-w-12");
  });

  it("offers Add to trail when the chat is on none", () => {
    mount({ onOpenTrail: vi.fn(), onAddToTrail: vi.fn() });
    expect(container.querySelector('[data-testid="trail-chip"]')).toBeNull();
    click(overflow());
    expect(menu()!.textContent).toContain("Add to trail");
  });
});
