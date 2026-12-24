// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Code2, FileCode2, TerminalSquare } from "lucide-react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_DOCK_WIDTH, defaultDockState, MIN_CONVERSATION_WIDTH, MIN_DOCK_WIDTH, type DockAction, type DockState } from "../dockLayout";
import { DOCK_TAB_LABEL_MIN_WIDTH, dockBadgeText, SessionDock, type DockPaneDescriptor } from "./SessionDock";
import type { SessionPullRequest } from "../protocol/generated/protocol";
import { LookProvider } from "@/components/ui/look";

// Contract: testing/feat-dock-shell.md §3.

let container: HTMLDivElement;
let root: Root;

const PANES: DockPaneDescriptor[] = [
  { id: "changes", label: "Changes", icon: FileCode2, available: true, badge: 4 },
  { id: "code", label: "Code", icon: Code2, available: true },
  { id: "terminal", label: "Terminal", icon: TerminalSquare, available: true },
];

// The shipped switcher: seven panes, so the active tab's inline label is the
// last thing that fits beside the Expand and Close buttons. Icons are reused
// from the three above — only the labels and the count matter here.
const ALL_PANES: DockPaneDescriptor[] = [
  { id: "changes", label: "Changes", icon: FileCode2, available: true },
  { id: "code", label: "Code", icon: Code2, available: true },
  { id: "terminal", label: "Terminal", icon: TerminalSquare, available: true },
  { id: "browser", label: "Browser", icon: Code2, available: true },
  { id: "transcript", label: "Transcript", icon: Code2, available: true },
  { id: "tasks", label: "Tasks", icon: Code2, available: true },
  { id: "github", label: "GitHub", icon: Code2, available: true },
];

const open = (overrides: Partial<DockState> = {}): DockState => ({
  ...defaultDockState(),
  open: true,
  pane: "changes",
  visited: ["changes"],
  ...overrides,
});

type MountOptions = {
  state?: DockState;
  panes?: DockPaneDescriptor[];
  sheet?: boolean;
  availableWidth?: number;
  concealed?: boolean;
  onAction?: (action: DockAction) => void;
  onConnectFolder?: () => void;
  hiddenPanes?: DockPaneDescriptor[];
  onAddPane?: (pane: DockPaneDescriptor["id"]) => void;
  overview?: boolean;
  onHideOverview?: () => void;
  pullRequests?: SessionPullRequest[];
  onOpenPullRequest?: (number: number) => void;
};

function mount(options: MountOptions = {}) {
  act(() => {
    root.render(
      <LookProvider look="chat"><SessionDock
        state={options.state ?? open()}
        panes={options.panes ?? PANES}
        availableWidth={options.availableWidth ?? 1280}
        sheet={options.sheet ?? false}
        concealed={options.concealed ?? false}
        onAction={options.onAction ?? (() => {})}
        onConnectFolder={options.onConnectFolder}
        hiddenPanes={options.hiddenPanes}
        onAddPane={options.onAddPane}
        overview={options.overview}
        onHideOverview={options.onHideOverview}
        pullRequests={options.pullRequests}
        onOpenPullRequest={options.onOpenPullRequest}
      >
        {pane => <output data-pane={pane}>{pane} body</output>}
      </SessionDock></LookProvider>,
    );
  });
}

const tabs = () => [...container.querySelectorAll<HTMLButtonElement>('[role="tab"]')];
const activeTab = () => tabs().find(tab => tab.getAttribute("aria-selected") === "true")!;
const body = (pane: string) => container.querySelector<HTMLElement>(`output[data-pane="${pane}"]`);
const hidden = (element: HTMLElement | null) => !!element?.closest(".hidden");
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
  vi.restoreAllMocks();
});

describe("SessionDock", () => {
  it("renders the switcher as a tablist and the active pane body", () => {
    mount();
    const list = container.querySelector('[role="tablist"][aria-label="Dock panes"]');
    expect(list).not.toBeNull();
    expect(tabs().find(tab => tab.getAttribute("aria-selected") === "true")?.getAttribute("aria-label")).toBe("Changes");
    expect(body("changes")).not.toBeNull();
    expect(hidden(body("changes"))).toBe(false);
  });

  it("hides, never unmounts, a visited pane when switching away", () => {
    mount({ state: open({ pane: "code", visited: ["changes", "code"] }) });
    expect(hidden(body("changes"))).toBe(true);
    expect(body("changes")).not.toBeNull();
    expect(hidden(body("code"))).toBe(false);
  });

  it("does not mount an unvisited pane", () => {
    mount();
    expect(body("code")).toBeNull();
    expect(body("terminal")).toBeNull();
  });

  it("hides the collapsed dock without unmounting visited pane bodies", () => {
    const onAction = vi.fn();
    mount({ state: { ...defaultDockState(), visited: [] }, onAction });
    expect(container.querySelector('[role="tablist"]')).toBeNull();
    expect(container.querySelector("aside")!.classList.contains("hidden")).toBe(true);
    expect(container.querySelectorAll("aside button")).toHaveLength(0);
  });

  it("keeps visited pane bodies mounted while collapsed", () => {
    mount({ state: { ...defaultDockState(), pane: "changes", visited: ["changes"] } });
    expect(body("changes")).not.toBeNull();
    expect(hidden(body("changes"))).toBe(true);
  });

  it("keeps the same body node across expand and restore", () => {
    const state = open();
    mount({ state });
    const before = body("changes");
    mount({ state: { ...state, expanded: true } });
    expect(body("changes")).toBe(before);
    expect(hidden(body("changes"))).toBe(false);
    mount({ state });
    expect(body("changes")).toBe(before);
  });

  it("keeps the same body node across collapse and reopen", () => {
    const state = open();
    mount({ state });
    const before = body("changes");
    mount({ state: { ...state, open: false } });
    expect(body("changes")).toBe(before);
    mount({ state });
    expect(body("changes")).toBe(before);
  });

  it("offers the divider as a real affordance", () => {
    const onAction = vi.fn();
    mount({ onAction });
    const divider = container.querySelector<HTMLElement>('[role="separator"][aria-orientation="vertical"]')!;
    expect(divider.tabIndex).toBe(0);
    expect(divider.getAttribute("aria-valuenow")).toBe(String(DEFAULT_DOCK_WIDTH));
    expect(divider.getAttribute("aria-valuemin")).toBe(String(MIN_DOCK_WIDTH));
    expect(Number(divider.getAttribute("aria-valuemax"))).toBeGreaterThanOrEqual(DEFAULT_DOCK_WIDTH);
    act(() => {
      divider.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true }));
    });
    expect(onAction).toHaveBeenCalledWith({ type: "set-width", width: DEFAULT_DOCK_WIDTH + 16, available: 1280 });
    act(() => {
      divider.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    });
    expect(onAction).toHaveBeenCalledWith({ type: "set-width", width: DEFAULT_DOCK_WIDTH, available: 1280 });
  });

  it("never renders a stored width that starves the conversation", () => {
    // A width dragged on a large window, restored into a smaller one.
    const onAction = vi.fn();
    mount({ state: open({ width: 1080 }), availableWidth: 900, onAction });
    const dock = container.querySelector<HTMLElement>('aside[aria-label="Dock"]')!;
    expect(dock.style.width).toBe(`${900 - MIN_CONVERSATION_WIDTH}px`);
    const divider = container.querySelector<HTMLElement>('[role="separator"]')!;
    expect(divider.getAttribute("aria-valuenow")).toBe(String(900 - MIN_CONVERSATION_WIDTH));
    // Resizing starts from what is on screen, not from the stale record.
    act(() => {
      divider.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    });
    expect(onAction).toHaveBeenCalledWith({ type: "set-width", width: 900 - MIN_CONVERSATION_WIDTH - 16, available: 900 });
  });

  it("shows a drag as it goes and saves it once, on release", () => {
    const onAction = vi.fn();
    const frames: FrameRequestCallback[] = [];
    const raf = vi.spyOn(window, "requestAnimationFrame").mockImplementation(callback => frames.push(callback));
    mount({ state: open({ width: 440 }), onAction });
    const divider = container.querySelector<HTMLElement>('[role="separator"]')!;
    const send = (type: string, clientX: number, buttons: number) => act(() => {
      divider.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true, pointerId: 1, button: 0, buttons, clientX }));
    });
    send("pointerdown", 500, 1);
    send("pointermove", 480, 1);
    act(() => frames.forEach(frame => frame(0)));
    expect(onAction).toHaveBeenLastCalledWith({ type: "set-width", width: 460, available: 1280, live: true });
    send("pointerup", 470, 0);
    expect(onAction).toHaveBeenLastCalledWith({ type: "set-width", width: 470, available: 1280 });
    raf.mockRestore();
  });

  it("leaves a strip of the chat beside a sheet wider than the window", () => {
    mount({ state: open({ width: 1080 }), availableWidth: 700, sheet: true });
    expect(container.querySelector<HTMLElement>('aside[aria-label="Dock"]')!.style.width).toBe("652px");
  });

  it("hides the divider in sheet mode and offers the scrim instead", () => {
    const onAction = vi.fn();
    mount({ sheet: true, onAction });
    expect(container.querySelector('[role="separator"]')).toBeNull();
    const scrim = container.querySelector<HTMLButtonElement>('button[aria-label="Close dock"].bg-scrim')!;
    click(scrim);
    expect(onAction).toHaveBeenCalledWith({ type: "toggle" });
  });

  it("explains an unavailable pane instead of rendering it", () => {
    const onConnectFolder = vi.fn();
    const panes: DockPaneDescriptor[] = PANES.map(pane => ({
      ...pane,
      available: false,
      unavailableReason: `${pane.label} needs a repository.`,
    }));
    mount({ state: open(), panes, onConnectFolder });
    expect(body("changes")).toBeNull();
    expect(container.textContent).toContain("Changes needs a repository.");
    const connect = [...container.querySelectorAll("button")].find(button => button.textContent === "Connect a folder")!;
    click(connect);
    expect(onConnectFolder).toHaveBeenCalledTimes(1);
  });

  it("rides badges on the switcher whether or not the pane is active", () => {
    mount({ state: open({ pane: "code", visited: ["code"] }) });
    const changesTab = tabs().find(tab => tab.getAttribute("aria-label") === "Changes")!;
    expect(changesTab.textContent).toContain("4");
  });

  // A badge inside a fixed 28px square spilled past the tab and covered the
  // next tab's icon; a four-digit count covered two.
  it("grows a badged tab instead of spilling the count over its neighbours", () => {
    const panes = PANES.map(pane => pane.id === "changes" ? { ...pane, badge: 8047 } : pane);
    mount({ state: open({ pane: "code", visited: ["code"] }), panes });
    const changesTab = tabs().find(tab => tab.getAttribute("aria-label") === "Changes")!;
    const terminalTab = tabs().find(tab => tab.getAttribute("aria-label") === "Terminal")!;
    expect(changesTab.textContent).toBe("99+");
    expect(changesTab.className).not.toMatch(/\bsize-7\b/);
    expect(changesTab.className).toMatch(/\bh-7\b/);
    expect(terminalTab.className).toMatch(/\bsize-7\b/);
  });

  it("spells out counts up to the cap", () => {
    expect(dockBadgeText(4)).toBe("4");
    expect(dockBadgeText(99)).toBe("99");
    expect(dockBadgeText(100)).toBe("99+");
    expect(dockBadgeText(8047)).toBe("99+");
  });

  it("marks an alerting pane on the open switcher", () => {
    const panes = PANES.map(pane => pane.id === "terminal" ? { ...pane, alert: true } : pane);
    mount({ state: open(), panes });
    expect(container.querySelector('[data-testid="dock-alert-terminal"]')).not.toBeNull();
  });

  // Contract: testing/feat-unify-browser-pane.md §1.
  it("marks the browser tab while another pane is active and keeps its body mounted", () => {
    const panes: DockPaneDescriptor[] = [...PANES.filter(pane => pane.id !== "browser"), { id: "browser", label: "Browser", icon: Code2, available: true, alert: true }];
    mount({ state: open({ pane: "browser", visited: ["changes", "browser"] }), panes });
    const browserBody = body("browser");
    expect(browserBody).not.toBeNull();
    expect(container.querySelector('[data-testid="dock-alert-browser"]')).not.toBeNull();

    mount({ state: open({ pane: "changes", visited: ["changes", "browser"] }), panes });
    expect(body("browser")).toBe(browserBody);
    expect(hidden(body("browser"))).toBe(true);
    expect(container.querySelector('[data-testid="dock-alert-browser"]')).not.toBeNull();

    mount({ state: open({ pane: "changes", visited: ["changes", "browser"] }), panes: [...PANES.filter(pane => pane.id !== "browser"), { id: "browser", label: "Browser", icon: Code2, available: true }] });
    expect(container.querySelector('[data-testid="dock-alert-browser"]')).toBeNull();
  });

  it("conceals everything without unmounting when hidden by fullscreen", () => {
    const state = open();
    mount({ state });
    const before = body("changes");
    mount({ state, concealed: true });
    expect(body("changes")).toBe(before);
    expect(hidden(body("changes"))).toBe(true);
    expect(container.querySelector('[role="separator"]')).toBeNull();
  });
  // Seven icon tabs plus an inline label are wider than the room the header
  // leaves beside Expand and Close: at the dock's minimum the label used to
  // spill past the strip's own rounded border and over those buttons.
  it("drops the active tab's inline label at the dock's minimum width", () => {
    mount({ state: open({ pane: "github", visited: ["github"], width: MIN_DOCK_WIDTH }), panes: ALL_PANES });
    expect(activeTab().textContent).toBe("");
    expect(activeTab().getAttribute("aria-label")).toBe("GitHub");
    expect(activeTab().dataset.tip).toContain("GitHub");
  });

  it("shows the active tab's inline label at the default width", () => {
    mount({ state: open({ pane: "github", visited: ["github"], width: DEFAULT_DOCK_WIDTH }), panes: ALL_PANES });
    expect(activeTab().textContent).toContain("GitHub");
    expect(activeTab().getAttribute("aria-label")).toBe("GitHub");
  });

  it("flips the inline label at the width threshold, not before it", () => {
    const state = open({ pane: "transcript", visited: ["transcript"] });
    mount({ state: { ...state, width: DOCK_TAB_LABEL_MIN_WIDTH - 1 }, panes: ALL_PANES });
    expect(activeTab().textContent).not.toContain("Transcript");
    mount({ state: { ...state, width: DOCK_TAB_LABEL_MIN_WIDTH }, panes: ALL_PANES });
    expect(activeTab().textContent).toContain("Transcript");
  });

  it("keeps the inline label while expanded, where the dock owns the whole split", () => {
    mount({ state: open({ pane: "github", visited: ["github"], width: MIN_DOCK_WIDTH, expanded: true }), panes: ALL_PANES });
    expect(activeTab().textContent).toContain("GitHub");
  });

  it("scrolls the tab strip inside its own border and keeps the header buttons", () => {
    mount({ state: open({ pane: "github", visited: ["github"], width: MIN_DOCK_WIDTH }), panes: ALL_PANES });
    const list = container.querySelector<HTMLElement>('[role="tablist"]')!;
    expect(list.className).toContain("min-w-0");
    expect(list.className).toContain("overflow-x-auto");
    expect(container.querySelector('button[aria-label="Expand dock"]')).not.toBeNull();
    expect(container.querySelector('aside button[aria-label="Close dock"]')).not.toBeNull();
  });
});


describe("SessionDock over a theme's picture", () => {
  const glass = () => container.querySelector("[data-dock-glass]");

  it("lies on glass beside the chat, and is solid over it", () => {
    mount();
    expect(glass()!.className).toContain("u-picture-glass");
    expect(container.querySelector("aside")!.className).toContain("picture:bg-transparent");
    mount({ state: open({ expanded: true }) });
    expect(glass()).not.toBeNull();
    mount({ sheet: true });
    expect(glass()).toBeNull();
    expect(container.querySelector("aside")!.className).not.toContain("picture:bg-transparent");
  });

  it("keeps the panes out of the blurred layer, where fixed parts would move", () => {
    mount();
    expect(glass()!.childElementCount).toBe(0);
    expect(container.querySelector("[role=tabpanel]")!.closest(".u-picture-glass")).toBeNull();
  });
});

describe("dock keyboard navigation", () => {
  it("takes each tab's chord from DOCK_PANES, so a pane drawn first borrows no digit", () => {
    mount({ panes: [{ id: "work", label: "Work", icon: Code2, available: true }, ...ALL_PANES] });
    const title = (label: string) => tabs().find(tab => tab.getAttribute("aria-label") === label)!.dataset.tip;
    expect(title("Work")).toBe("Work");
    expect(title("Changes")).toMatch(/^Changes\s+\S*1$/);
    expect(title("GitHub")).toMatch(/^GitHub\s+\S*7$/);
  });

  it("roves through tabs and connects the active tab to its panel", () => {
    const onAction = vi.fn();
    mount({ onAction });
    expect(tabs().filter(tab => tab.tabIndex === 0)).toHaveLength(1);
    const changes = tabs()[0]; changes.focus();
    act(() => changes.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true })));
    expect(onAction).toHaveBeenLastCalledWith({ type: "open-pane", pane: "code" });
    expect(document.activeElement).toBe(tabs()[1]);
    act(() => tabs()[1].dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true })));
    expect(onAction).toHaveBeenLastCalledWith({ type: "open-pane", pane: "terminal" });
    expect(document.activeElement).toBe(tabs()[2]);
    act(() => tabs()[2].dispatchEvent(new KeyboardEvent("keydown", { key: "Home", bubbles: true })));
    expect(document.activeElement).toBe(changes);
    expect(document.getElementById(changes.getAttribute("aria-controls")!)?.getAttribute("role")).toBe("tabpanel");
  });
});

describe("SessionDock + menu", () => {
  const hidden: DockPaneDescriptor[] = [
    { id: "transcript", label: "Transcript", icon: Code2, available: true },
    { id: "github", label: "GitHub", icon: Code2, available: false, unavailableReason: "GitHub needs a repository." },
  ];
  const plus = () => container.querySelector<HTMLButtonElement>('button[aria-label="Add a pane to this chat"]');

  it("is absent when nothing is hidden", () => {
    mount({ onAddPane: () => {} });
    expect(plus()).toBeNull();
    mount({ hiddenPanes: hidden });
    expect(plus()).toBeNull();
  });

  it("lists the hidden panes and adds the one picked", () => {
    const onAddPane = vi.fn();
    mount({ hiddenPanes: hidden, onAddPane });
    act(() => plus()!.click());
    const items = [...document.body.querySelectorAll<HTMLButtonElement>('[role="menu"][aria-label="Add a pane to this chat"] [role="menuitem"]')];
    expect(items.map(item => item.textContent)).toEqual(["Transcript", "GitHubUnavailable here"]);
    expect(items[1].dataset.tip).toBe("GitHub needs a repository.");
    act(() => items[0].click());
    expect(onAddPane).toHaveBeenCalledWith("transcript");
    expect(document.body.querySelector('[role="menu"][aria-label="Add a pane to this chat"]')).toBeNull();
  });
});

describe("SessionDock hidden tabs", () => {
  it("keeps a visited pane's body mounted when its tab is hidden", () => {
    const hiddenCode = PANES.filter(pane => pane.id === "code");
    mount({ state: open({ pane: "changes", visited: ["changes", "code"] }), hiddenPanes: hiddenCode, onAddPane: () => {} });
    expect(tabs().map(tab => tab.getAttribute("aria-label"))).toEqual(["Changes", "Terminal"]);
    expect(body("code")).not.toBeNull();
    expect(hidden(body("code"))).toBe(true);
  });
});

// Contract: testing/feat-soft-graphite.md (issue #1252). The Overview card
// replaces the toolbar's pane buttons and the dock's strip while the dock is
// shut.
describe("SessionDock Overview card", () => {
  const OVERVIEW_PANES: DockPaneDescriptor[] = [
    { id: "work", label: "Work", icon: Code2, available: true, badge: 3 },
    ...ALL_PANES.map(pane => pane.id === "github"
      ? { ...pane, available: false, unavailableReason: "GitHub needs a repository." }
      : pane),
  ];
  const shut = () => ({ ...defaultDockState(), open: false });
  const card = () => container.querySelector<HTMLElement>('nav[aria-label="Overview"]');
  const stops = () => [...card()!.querySelectorAll<HTMLButtonElement>('[role="toolbar"] button')];
  const pr = (number: number, state: SessionPullRequest["state"] = "open") => ({
    number, title: `Change ${number}`, state, url: `https://example.test/pull/${number}`,
    checks: { total: 0, queued: 0, inProgress: 0, passed: 0, failed: 0, skipped: 0, cancelled: 0 },
  }) as unknown as SessionPullRequest;
  const press = (key: string) => act(() => {
    document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
  });

  it("lists every pane, tools first and activity last", () => {
    mount({ state: shut(), panes: OVERVIEW_PANES, overview: true });
    const labels = stops().map(stop => stop.getAttribute("aria-label"));
    expect([...labels].sort()).toEqual(OVERVIEW_PANES.map(pane => pane.label).sort());
    // Work and Agents (tasks) report activity, so they close the card.
    expect(labels.slice(-2)).toEqual(["Work", "Tasks"]);
    expect(card()!.textContent).toContain("3");
  });

  it("opens a pane on click, including one this chat cannot use yet", () => {
    const onAction = vi.fn();
    mount({ state: shut(), panes: OVERVIEW_PANES, overview: true, onAction });
    click(stops().find(stop => stop.getAttribute("aria-label") === "Terminal")!);
    expect(onAction).toHaveBeenCalledWith({ type: "open-pane", pane: "terminal" });
    const github = stops().find(stop => stop.getAttribute("aria-label") === "GitHub")!;
    expect(github.closest("[data-tip]")?.getAttribute("data-tip") ?? github.dataset.tip).toBe("GitHub needs a repository.");
    click(github);
    expect(onAction).toHaveBeenCalledWith({ type: "open-pane", pane: "github" });
  });

  it("moves one roving stop with the arrows, Home and End", () => {
    mount({ state: shut(), panes: OVERVIEW_PANES, overview: true });
    const all = stops();
    expect(all.filter(stop => stop.tabIndex === 0)).toHaveLength(1);
    act(() => all[0].focus());
    press("ArrowDown");
    expect(document.activeElement).toBe(all[1]);
    press("ArrowRight");
    expect(document.activeElement).toBe(all[2]);
    press("ArrowUp");
    expect(document.activeElement).toBe(all[1]);
    press("End");
    expect(document.activeElement).toBe(all[all.length - 1]);
    press("ArrowDown");
    expect(document.activeElement).toBe(all[0]);
    press("ArrowLeft");
    expect(document.activeElement).toBe(all[all.length - 1]);
    press("Home");
    expect(document.activeElement).toBe(all[0]);
    expect(stops().filter(stop => stop.tabIndex === 0)).toEqual([all[0]]);
  });

  it("lists this chat's pull requests with their state, and hands the rest to Work", () => {
    const onOpenPullRequest = vi.fn();
    const onAction = vi.fn();
    const prs = [pr(12), pr(11, "merged"), pr(10, "closed"), pr(9), pr(8)];
    mount({ state: shut(), panes: OVERVIEW_PANES, overview: true, pullRequests: prs, onOpenPullRequest, onAction });
    const section = card()!.querySelector<HTMLElement>('section[aria-label="Pull requests"]')!;
    expect(section.querySelectorAll("button[aria-label^='Pull request']")).toHaveLength(4);
    expect(section.textContent).toContain("5");
    expect(section.querySelector(".lucide-git-merge")!.getAttribute("class")).toContain("text-pr-merged");
    expect(section.querySelector(".lucide-git-pull-request-closed")!.getAttribute("class")).toContain("text-pr-closed");
    click(section.querySelector("button[aria-label='Pull request #11: Change 11']")!);
    expect(onOpenPullRequest).toHaveBeenCalledWith(11);
    click([...section.querySelectorAll("button")].find(button => button.textContent === "See all")!);
    expect(onAction).toHaveBeenCalledWith({ type: "open-pane", pane: "work" });
  });

  it("steps aside for an open dock, a sheet, fullscreen, or when hidden", () => {
    const onHideOverview = vi.fn();
    mount({ state: shut(), panes: OVERVIEW_PANES, overview: true, onHideOverview });
    click(card()!.querySelector('button[aria-label="Hide overview"]')!);
    expect(onHideOverview).toHaveBeenCalled();
    mount({ state: open(), panes: OVERVIEW_PANES, overview: true });
    expect(card()).toBeNull();
    mount({ state: shut(), panes: OVERVIEW_PANES, overview: true, sheet: true });
    expect(card()).toBeNull();
    mount({ state: shut(), panes: OVERVIEW_PANES, overview: true, concealed: true });
    expect(card()).toBeNull();
    mount({ state: shut(), panes: OVERVIEW_PANES, overview: false });
    expect(card()).toBeNull();
  });

  it("keeps the dock's pane container mounted while the card shows", () => {
    mount({ state: { ...open({ visited: ["changes"] }), open: false }, panes: OVERVIEW_PANES, overview: true });
    expect(card()).not.toBeNull();
    expect(body("changes")).not.toBeNull();
    expect(hidden(body("changes"))).toBe(true);
  });
});
