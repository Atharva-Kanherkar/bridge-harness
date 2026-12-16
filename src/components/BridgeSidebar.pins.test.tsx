// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ArrangeChatsParams } from "../protocol/generated/protocol";
import type { Session, Workspace } from "../types";
import { BridgeSidebar, type BridgeSidebarProps } from "./BridgeSidebar";
import { SIDEBAR_CHAT_DRAG } from "./missionControl/drag";
import { CHAT_VIEW_KEY, readChatView } from "./sidebarChats";

// Pinned chats and dragging chats into place: what the rail draws and what it
// asks the host to keep. Core's rules are tested in `chat_layout.rs`.

const HOUR = 3_600_000;
const session = (id: string, title: string, hoursAgo: number, workspaceId: string | null): Session => ({
  id,
  workspaceId,
  harness: "codex",
  label: id,
  title,
  model: null,
  status: "idle",
  startedAt: new Date(Date.now() - hoursAgo * HOUR).toISOString(),
  endedAt: null,
  contextPercent: null,
  usagePercent: null,
  metricSource: "reported",
  restorationMode: "fresh",
  continuationFidelity: "native",
} as Session);

const workspaces = [
  { id: "ws-1", title: "harness", branch: "main", status: "ready", dirtyFiles: 0 },
  { id: "ws-2", title: "bridge", branch: "main", status: "ready", dirtyFiles: 0 },
] as Workspace[];

// harness: p1, p2, p3 (newest first); bridge: q1; No project: loose.
const chats = [
  session("p1", "Plan A", 1, "ws-1"),
  session("p2", "Plan B", 2, "ws-1"),
  session("p3", "Plan C", 3, "ws-1"),
  session("q1", "Other", 4, "ws-2"),
  session("loose", "Loose", 5, null),
];

const noop = () => {};
let container: HTMLDivElement;
let root: Root;
let arrange: ReturnType<typeof vi.fn<(params: ArrangeChatsParams) => void>>;

function mount(overrides: Partial<BridgeSidebarProps> = {}) {
  act(() => {
    root.render(<BridgeSidebar
      chats={chats}
      workspaces={workspaces}
      settingsActive={false}
      accountName="ada"
      onOpenNewChat={noop}
      onOpenProjects={noop}
      onOpenApps={noop}
      onOpenApp={noop}
      onOpenSettings={noop}
      onOpenSession={noop}
      onArrangeChats={arrange}
      {...overrides}
    />);
  });
}

const rowButton = (title: string) => container.querySelector<HTMLButtonElement>(`button[data-tip^='${title} —']`)!;
const item = (id: string, scope: ParentNode = container) => scope.querySelector<HTMLElement>(`[data-chat-row="${id}"]`)!;
const pinnedSection = () => container.querySelector<HTMLElement>("[data-sidebar-pinned]");
const pinnedIds = () => [...(pinnedSection()?.querySelectorAll<HTMLElement>("[data-chat-row]") ?? [])].map(row => row.dataset.chatRow);
const dropLine = () => container.querySelector<HTMLElement>("[data-drop-line]");

function menuItem(title: string, label: string): HTMLElement | undefined {
  const trigger = container.querySelector<HTMLButtonElement>(`button[aria-label="Chat actions for ${title}"]`)!;
  if (trigger.getAttribute("aria-expanded") !== "true") act(() => { trigger.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
  return [...document.querySelectorAll<HTMLElement>('[role="menu"] [role="menuitem"]')].find(button => button.getAttribute("aria-label") === label);
}
/** The host was asked exactly once, with `params`. */
function expectOneCall(params: ArrangeChatsParams) {
  expect(arrange).toHaveBeenCalledTimes(1);
  expect(arrange).toHaveBeenCalledWith(params);
}
const click = (element: Element) => act(() => { element.dispatchEvent(new MouseEvent("click", { bubbles: true })); });

const transfer = () => ({ setData: vi.fn(), effectAllowed: "none", dropEffect: "none", types: [SIDEBAR_CHAT_DRAG] });
let dataTransfer = transfer();

/** A drag event the way React reads one: its transfer and its pointer height.
 *  jsdom lays nothing out, so every row's middle is at 0: `clientY` 0 lands
 *  before a row and 1 after it. */
function fire(type: string, target: Element, clientY = 0): Event {
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(event, "dataTransfer", { value: dataTransfer });
  Object.defineProperty(event, "clientY", { value: clientY });
  act(() => { target.dispatchEvent(event); });
  return event;
}

/** Start dragging a row and let the drag state land. */
async function startDrag(title: string) {
  fire("dragstart", rowButton(title));
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
}

function pressAlt(title: string, key: "ArrowUp" | "ArrowDown") {
  act(() => { rowButton(title).dispatchEvent(new KeyboardEvent("keydown", { key, altKey: true, bubbles: true, cancelable: true })); });
}

beforeEach(() => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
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
  arrange = vi.fn<(params: ArrangeChatsParams) => void>();
  dataTransfer = transfer();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.restoreAllMocks();
});

describe("pinned chats", () => {
  it("lists pinned chats above Projects in pin order, and only there", () => {
    mount({ pinnedChatIds: ["q1", "p2"] });
    expect(pinnedIds()).toEqual(["q1", "p2"]);
    expect(container.querySelectorAll('[data-chat-row="p2"]')).toHaveLength(1);
    // q1 was bridge's only chat: bridge still shows, as an empty workspace
    // with nothing under it to fold.
    expect(container.querySelectorAll('[data-chat-row="q1"]')).toHaveLength(1);
    const bridge = container.querySelector<HTMLElement>('[data-tree-key="workspace:ws-2"]')!;
    expect(bridge.textContent).toContain("bridge");
    expect(bridge.hasAttribute("aria-expanded")).toBe(false);
    const projects = [...container.querySelectorAll("span")].find(span => span.textContent === "Projects")!;
    expect(pinnedSection()!.compareDocumentPosition(projects) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("draws no Pinned section while nothing listed is pinned", () => {
    mount({ pinnedChatIds: ["archived-chat"] });
    expect(pinnedSection()).toBeNull();
  });

  it("pins at the end and unpins from the row menu", () => {
    mount({ pinnedChatIds: ["q1"] });
    click(menuItem("Plan A", "Pin Plan A")!);
    expect(arrange).toHaveBeenLastCalledWith({ pinned: ["q1", "p1"] });
    click(menuItem("Other", "Unpin Other")!);
    expect(arrange).toHaveBeenLastCalledWith({ pinned: [] });
  });

  it("offers no pin when the host cannot arrange chats", () => {
    mount({ onArrangeChats: undefined });
    expect(menuItem("Plan A", "Pin Plan A")).toBeUndefined();
  });

  it("applies the filters to pinned chats too", () => {
    localStorage.setItem(CHAT_VIEW_KEY, JSON.stringify({ status: "active", agent: "all", groupBy: "project", sortBy: "recency" }));
    mount({ pinnedChatIds: ["q1"] });
    expect(pinnedSection()).toBeNull();
  });
});

describe("moving a chat from the menu and the keyboard", () => {
  it("moves a chat to the top of its group and turns the Manual sort on", () => {
    mount();
    expect(menuItem("Plan A", "Move Plan A to the top")).toBeUndefined();
    click(menuItem("Plan C", "Move Plan C to the top")!);
    expectOneCall({ order: ["p3", "p1", "p2"] });
    expect(readChatView().sortBy).toBe("manual");
  });

  it("moves a pinned chat to the top of the pins", () => {
    mount({ pinnedChatIds: ["q1", "p2"] });
    click(menuItem("Plan B", "Move Plan B to the top")!);
    expectOneCall({ pinned: ["p2", "q1"] });
  });

  it("moves a focused row one place with Option and the arrows, and stops at the edges", () => {
    mount();
    expect(rowButton("Plan B").getAttribute("aria-keyshortcuts")).toBe("Alt+ArrowUp Alt+ArrowDown");
    pressAlt("Plan B", "ArrowUp");
    expect(arrange).toHaveBeenLastCalledWith({ order: ["p2", "p1", "p3"] });
    pressAlt("Plan B", "ArrowDown");
    expect(arrange).toHaveBeenLastCalledWith({ order: ["p1", "p3", "p2"] });
    arrange.mockClear();
    pressAlt("Plan A", "ArrowUp");
    pressAlt("Plan C", "ArrowDown");
    pressAlt("Other", "ArrowUp");
    expect(arrange).not.toHaveBeenCalled();
  });

  it("keeps the order still while a filter is on, but still pins", () => {
    localStorage.setItem(CHAT_VIEW_KEY, JSON.stringify({ status: "all", agent: "codex", groupBy: "project", sortBy: "recency" }));
    mount();
    expect(menuItem("Plan C", "Move Plan C to the top")).toBeUndefined();
    pressAlt("Plan B", "ArrowUp");
    expect(arrange).not.toHaveBeenCalled();
    expect(rowButton("Plan B").getAttribute("aria-description")).toBe("Drag into Mission Control to keep this chat in the grid");
    click(menuItem("Plan C", "Pin Plan C")!);
    expectOneCall({ pinned: ["p3"] });
  });
});

describe("dragging a chat into place", () => {
  it("keeps the Mission Control drag and reorders within the group", async () => {
    mount();
    await startDrag("Plan C");
    expect(dataTransfer.setData).toHaveBeenCalledWith(SIDEBAR_CHAT_DRAG, "p3");
    expect(dataTransfer.effectAllowed).toBe("copyMove");

    const over = fire("dragover", item("p1"));
    expect(over.defaultPrevented).toBe(true);
    expect(dropLine()?.dataset.dropLine).toBe("before");
    expect(item("p1").contains(dropLine())).toBe(true);

    fire("drop", item("p1"));
    expectOneCall({ order: ["p3", "p1", "p2"] });
    expect(readChatView().sortBy).toBe("manual");
    expect(dropLine()).toBeNull();
  });

  it("drops after the last row", async () => {
    mount();
    await startDrag("Plan A");
    fire("dragover", item("p3"), 1);
    expect(dropLine()?.dataset.dropLine).toBe("after");
    fire("drop", item("p3"), 1);
    expectOneCall({ order: ["p2", "p3", "p1"] });
  });

  it("refuses another group and draws nothing where the row already is", async () => {
    mount();
    await startDrag("Plan A");
    const other = fire("dragover", item("q1"));
    expect(other.defaultPrevented).toBe(false);
    expect(dropLine()).toBeNull();
    fire("drop", item("q1"));

    await startDrag("Plan A");
    fire("dragover", item("p2"));
    expect(dropLine()).toBeNull();
    fire("drop", item("p2"));
    expect(arrange).not.toHaveBeenCalled();
  });

  it("shows a place to pin only while a drag is on, and pins there", async () => {
    mount();
    expect(container.querySelector("[data-pin-zone]")).toBeNull();
    await startDrag("Plan B");
    const zone = container.querySelector<HTMLElement>("[data-pin-zone]")!;
    expect(zone.textContent).toContain("Drop here to pin");
    expect(fire("dragover", zone).defaultPrevented).toBe(true);
    fire("drop", zone);
    expectOneCall({ pinned: ["p2"] });
    expect(container.querySelector("[data-pin-zone]")).toBeNull();
  });

  it("hides the pin zone when the drag ends without a drop", async () => {
    mount();
    await startDrag("Plan B");
    fire("dragend", rowButton("Plan B"));
    expect(container.querySelector("[data-pin-zone]")).toBeNull();
  });

  it("pins at the spot it is dropped among the pins", async () => {
    mount({ pinnedChatIds: ["q1"] });
    await startDrag("Plan A");
    fire("dragover", item("q1", pinnedSection()!));
    fire("drop", item("q1", pinnedSection()!));
    expectOneCall({ pinned: ["p1", "q1"] });
  });

  it("reorders the pins", async () => {
    mount({ pinnedChatIds: ["q1", "p2", "loose"] });
    await startDrag("Loose");
    fire("dragover", item("q1"));
    fire("drop", item("q1"));
    expectOneCall({ pinned: ["loose", "q1", "p2"] });
  });

  it("unpins a pinned chat dropped into its own group, in one call", async () => {
    mount({ pinnedChatIds: ["p2"] });
    await startDrag("Plan B");
    // harness now lists p1, p3; dropping before p3 puts p2 between them.
    fire("dragover", item("p3"));
    fire("drop", item("p3"));
    expectOneCall({ pinned: [], order: ["p1", "p2", "p3"] });
  });

  it("does not start an arranging drag while a filter is on", async () => {
    localStorage.setItem(CHAT_VIEW_KEY, JSON.stringify({ status: "all", agent: "codex", groupBy: "project", sortBy: "recency" }));
    mount();
    await startDrag("Plan C");
    expect(dataTransfer.setData).toHaveBeenCalledWith(SIDEBAR_CHAT_DRAG, "p3");
    expect(fire("dragover", item("p1")).defaultPrevented).toBe(false);
    expect(container.querySelector("[data-pin-zone]")).toBeNull();
  });
});
