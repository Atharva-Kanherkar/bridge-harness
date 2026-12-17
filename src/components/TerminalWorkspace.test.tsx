// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { TerminalWorkspace } from "./TerminalWorkspace";
import { bridgeApi } from "../api";
import type { TerminalRecord } from "../terminal/types";
import { addTab, emptyLayout, insertSplit, leafIds, type TerminalLayout } from "../terminal/layout";

vi.mock("./TerminalSurface", () => ({ TerminalSurface: ({ record, focused }: { record: TerminalRecord; focused: boolean }) => <div data-terminal={record.terminalId} data-focused={focused} /> }));
vi.mock("./harnessMarks", () => ({ HarnessMark: ({ harness }: { harness: string }) => <span data-mark={harness} /> }));
vi.mock("../api", () => ({ bridgeApi: { terminalWorkspace: vi.fn(), terminalSnapshot: vi.fn(), createTerminal: vi.fn(), saveTerminalLayout: vi.fn(), closeTerminal: vi.fn(), renameTerminal: vi.fn(),
  listTerminalHistory: vi.fn().mockResolvedValue([]), reopenTerminal: vi.fn(), deleteTerminalHistory: vi.fn().mockResolvedValue(undefined),
  onTerminal: vi.fn().mockResolvedValue(() => undefined), onTerminalExited: vi.fn().mockResolvedValue(() => undefined), onTerminalChanged: vi.fn().mockResolvedValue(() => undefined) } }));
const api = vi.mocked(bridgeApi);
const record = (id: string, overrides: Partial<TerminalRecord> = {}): TerminalRecord => ({ workspaceId: "w", terminalId: id, generation: id, title: id, cwd: "/tmp/checkout", rows: 24, cols: 80, createdAt: "now", status: "running", ...overrides });
let host: HTMLDivElement, root: Root;
const onError = vi.fn<(message: string) => void>();

// Menus are portalled to the body, so look there rather than in the host.
const name = (element: Element) => (element.getAttribute("aria-label") ?? element.textContent ?? "").trim();
const button = (label: string) => [...document.body.querySelectorAll<HTMLButtonElement>("button")].find(b => name(b).startsWith(label));
const click = async (label: string) => {
  const target = button(label);
  if (!target) throw new Error(`No button "${label}" among: ${[...document.body.querySelectorAll("button")].map(name).join(" | ")}`);
  await act(async () => { target.click(); });
};
const tabs = () => [...host.querySelectorAll<HTMLElement>('[role="tab"]')];
const tabNames = () => tabs().map(name);
const selected = () => tabs().find(t => t.getAttribute("aria-selected") === "true");
const tabShell = (label: string) => tabs().find(t => name(t) === label)!.closest<HTMLElement>("[data-tab-id]")!;
const terminals = () => [...host.querySelectorAll("[data-terminal]")].map(e => e.getAttribute("data-terminal"));
const focusedTerminal = () => host.querySelector('[data-terminal][data-focused="true"]')?.getAttribute("data-terminal");
const fire = async (target: Element, event: Event) => { await act(async () => { target.dispatchEvent(event); }); };
const mouse = (type: string, init: MouseEventInit = {}) => new MouseEvent(type, { bubbles: true, cancelable: true, ...init });
const key = (value: string) => new KeyboardEvent("keydown", { key: value, bubbles: true, cancelable: true });
const menuItems = (label: string) => [...document.body.querySelectorAll<HTMLButtonElement>(`[role="menu"][aria-label="${label}"] [role="menuitem"]`)];
const itemLabels = (menu: string) => menuItems(menu).map(item => item.querySelector(".truncate")?.textContent);
const item = (menu: string, label: string) => menuItems(menu).find(entry => entry.querySelector(".truncate")?.textContent === label);
/** Pick from an open menu; the strip may carry a control with the same name. */
const pick = async (menu: string, label: string) => {
  const target = item(menu, label);
  if (!target) throw new Error(`No "${label}" in ${menu}: ${itemLabels(menu).join(" | ")}`);
  await act(async () => { target.click(); });
};
const type = async (input: HTMLInputElement, value: string) => {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
};
const drag = (kind: "pane" | "tab", type: string, value: string, init: { clientX?: number } = {}) => {
  const event = new Event(type, { bubbles: true, cancelable: true });
  const mime = kind === "pane" ? "application/x-bridge-terminal-pane" : "application/x-bridge-terminal-tab";
  const payload = kind === "pane" ? JSON.stringify({ workspaceId: "w", id: value }) : value;
  Object.defineProperty(event, "dataTransfer", { value: { types: [mime], getData: (asked: string) => asked === mime ? payload : "", setData: () => {}, dropEffect: "none", effectAllowed: "all" } });
  Object.defineProperty(event, "clientX", { value: init.clientX ?? 0 });
  return event;
};
const layoutOf = (...ids: string[]) => ids.reduce<TerminalLayout>((layout, id) => addTab(layout, id, id), emptyLayout());
const mount = async () => { await act(async () => { root.render(<TerminalWorkspace name="Bridge" workspaceId="w" branch="main" onError={onError} />); }); };
const split = async () => { await click("Split right"); return api.createTerminal.mock.calls.at(-1)![0].terminalId; };

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => { callback(0); return 0; });
  vi.clearAllMocks();
  api.terminalWorkspace.mockResolvedValue({ terminals: [record("a")], layout: layoutOf("a") });
  api.terminalSnapshot.mockImplementation(async (_workspace, id) => ({ record: record(id, { cwd: "/tmp/observed" }), sequence: 0, ansi: "" }));
  // The host titles an agent terminal with the agent's id.
  api.createTerminal.mockImplementation(async params => record(params.terminalId, { agentId: params.agentId, title: params.agentId ?? params.terminalId, generation: "new" }));
  api.renameTerminal.mockImplementation(async (_workspace, id, title) => record(id, { title }));
  api.saveTerminalLayout.mockResolvedValue(undefined); api.closeTerminal.mockResolvedValue(undefined);
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals(); });

// ── Strip and tabs ────────────────────────────────────────────────────────

it("T1 draws one tab strip in place of the old toolbar", async () => {
  await mount();
  expect(host.querySelectorAll('[role="tablist"][aria-label="Terminal tabs"]')).toHaveLength(1);
  expect(button("New Terminal")).toBeUndefined();
  expect(button("New Agent")).toBeUndefined();
  expect(button("New tab")).toBeDefined();
  // A lone tab needs no underline to say which one is active.
  expect(host.querySelectorAll("[data-tab-underline]")).toHaveLength(0);
  await click("New tab"); await pick("New tab", "Terminal");
  expect(host.querySelectorAll("[data-tab-underline]")).toHaveLength(1);
  expect(selected()!.closest("[data-tab-id]")!.querySelector("[data-tab-underline]")).not.toBeNull();
});

it("T2 marks only the active tab selected and labels agents by name", async () => {
  api.terminalWorkspace.mockResolvedValue({ terminals: [record("a"), record("x", { agentId: "claude", title: "claude" })], layout: null });
  await mount();
  expect(tabNames()).toEqual(["a", "Claude Code"]);
  expect(tabs().map(t => t.getAttribute("aria-selected"))).toEqual(["true", "false"]);
  await act(async () => { tabs()[1].click(); });
  expect(tabs().map(t => t.getAttribute("aria-selected"))).toEqual(["false", "true"]);
  expect(tabs().map(t => t.tabIndex)).toEqual([-1, 0]);
  expect(tabShell("Claude Code").querySelector("[data-mark=claude]")).not.toBeNull();
});

it("T3 shows a pane count only on a split tab", async () => {
  await mount();
  expect(tabShell("a").textContent).toBe("a");
  await split();
  expect(tabShell("a").querySelector('[role="tab"]')!.textContent).toBe("a2");
});

it("T4 selecting a tab mounts only its panes and focuses its first pane", async () => {
  let layout = layoutOf("a", "b");
  layout = insertSplit(layout, "b", "b2", "horizontal");
  layout = { ...layout, expandedLeafId: "b2" };
  api.terminalWorkspace.mockResolvedValue({ terminals: [record("a"), record("b"), record("b2")], layout });
  await mount();
  expect(terminals()).toEqual(["b2"]);
  await act(async () => { tabs()[0].click(); });
  expect(terminals()).toEqual(["a"]);
  expect(focusedTerminal()).toBe("a");
  await act(async () => { tabs()[1].click(); });
  expect(terminals()).toEqual(["b", "b2"]);
  expect(focusedTerminal()).toBe("b");
});

it("T5 walks the tabs with the arrow keys, Home and End, wrapping", async () => {
  api.terminalWorkspace.mockResolvedValue({ terminals: [record("a"), record("b"), record("c")], layout: { ...layoutOf("a", "b", "c") } });
  await mount();
  await act(async () => { tabs()[0].click(); });
  await fire(selected()!, key("ArrowRight")); expect(name(selected()!)).toBe("b");
  expect(document.activeElement).toBe(selected());
  await fire(selected()!, key("ArrowLeft")); expect(name(selected()!)).toBe("a");
  await fire(selected()!, key("ArrowLeft")); expect(name(selected()!)).toBe("c");
  await fire(selected()!, key("ArrowRight")); expect(name(selected()!)).toBe("a");
  await fire(selected()!, key("End")); expect(name(selected()!)).toBe("c");
  await fire(selected()!, key("Home")); expect(name(selected()!)).toBe("a");
  await fire(selected()!, key("Enter")); expect(name(selected()!)).toBe("a");
});

it("T6 renames a tab inline through its first pane and cancels on Escape", async () => {
  await mount();
  await fire(tabs()[0], mouse("dblclick"));
  const input = host.querySelector<HTMLInputElement>('input[aria-label="Rename tab a"]')!;
  expect(input.value).toBe("a");
  await type(input, "dev server");
  await fire(input, key("Enter"));
  expect(api.renameTerminal).toHaveBeenCalledWith("w", "a", "dev server");
  expect(tabNames()).toEqual(["dev server"]);

  await fire(tabs()[0], mouse("dblclick"));
  const again = host.querySelector<HTMLInputElement>('input[aria-label^="Rename tab"]')!;
  await type(again, "ignored");
  await fire(again, key("Escape"));
  expect(api.renameTerminal).toHaveBeenCalledTimes(1);
  expect(tabNames()).toEqual(["dev server"]);

  await fire(tabs()[0], mouse("dblclick"));
  await fire(host.querySelector<HTMLInputElement>('input[aria-label^="Rename tab"]')!, key("Enter"));
  expect(api.renameTerminal).toHaveBeenCalledTimes(1);

  await fire(tabs()[0], mouse("dblclick"));
  const blank = host.querySelector<HTMLInputElement>('input[aria-label^="Rename tab"]')!;
  await type(blank, "   ");
  await fire(blank, key("Enter"));
  expect(api.renameTerminal).toHaveBeenCalledTimes(1);
});

it("T7 closes a tab on middle-click but not on another button", async () => {
  api.terminalWorkspace.mockResolvedValue({ terminals: [record("a"), record("b")], layout: layoutOf("a", "b") });
  await mount();
  await fire(tabShell("a"), mouse("auxclick", { button: 2 }));
  expect(api.closeTerminal).not.toHaveBeenCalled();
  await fire(tabShell("a"), mouse("auxclick", { button: 1 }));
  expect(api.closeTerminal).toHaveBeenCalledWith("w", "a");
  expect(tabNames()).toEqual(["b"]);
});

// ── New-tab menu ──────────────────────────────────────────────────────────

it("N1 lists a terminal and every agent CLI in the new-tab menu", async () => {
  await mount(); await click("New tab");
  expect(itemLabels("New tab")).toEqual(["Terminal", "Codex", "Claude Code", "OpenCode", "Cursor", "Grok"]);
});

it("N2 opens a shell in a new tab at the checkout root and focuses it", async () => {
  await mount(); await click("New tab"); await pick("New tab", "Terminal");
  const created = api.createTerminal.mock.calls[0][0];
  expect(created).toMatchObject({ workspaceId: "w", restart: false, cwd: undefined, agentId: undefined });
  expect(api.terminalSnapshot).not.toHaveBeenCalled();
  expect(tabs()).toHaveLength(2);
  expect(terminals()).toEqual([created.terminalId]);
  expect(focusedTerminal()).toBe(created.terminalId);
  expect(document.body.querySelector('[role="menu"][aria-label="New tab"]')).toBeNull();
});

it("N3 opens an agent CLI in its own tab with a structured identity", async () => {
  await mount(); await click("New tab"); await pick("New tab", "Claude Code");
  expect(api.createTerminal.mock.calls[0][0]).toMatchObject({ workspaceId: "w", agentId: "claude", restart: false });
  expect(tabNames()).toEqual(["a", "Claude Code"]);
  expect(terminals()).toHaveLength(1);
});

it("N4 reports a missing CLI without adding a tab or an error row, then retries", async () => {
  await mount();
  api.createTerminal.mockRejectedValueOnce('{"code":1000,"kind":"invalid","message":"grok CLI is not installed on PATH. Install its interactive CLI, then try New Agent again."}');
  await click("New tab"); await pick("New tab", "Grok");
  expect(onError).toHaveBeenCalledWith("Grok CLI is not installed on PATH. Install its interactive CLI, then try New Agent again.");
  expect(host.querySelector('[role="alert"]')).toBeNull();
  expect(tabs()).toHaveLength(1);
  await click("New tab"); await pick("New tab", "Grok");
  expect(tabs()).toHaveLength(2);
});

it("N5 opens the first tab from the empty state", async () => {
  api.terminalWorkspace.mockResolvedValue({ terminals: [], layout: null });
  await mount(); expect(tabs()).toHaveLength(0);
  await click("Open terminal");
  expect(tabs()).toHaveLength(1);
  expect(terminals()).toHaveLength(1);
});

it("P2 opens a new tab, never a split, from the new-tab shortcut", async () => {
  await mount();
  await fire(host.querySelector("[data-terminal-workspace]")!, new KeyboardEvent("keydown", { key: "t", ctrlKey: true, altKey: true, bubbles: true, cancelable: true }));
  expect(tabs()).toHaveLength(2);
  expect(terminals()).toHaveLength(1);
  await fire(host.querySelector("[data-terminal-workspace]")!, new KeyboardEvent("keydown", { key: "d", ctrlKey: true, altKey: true, bubbles: true, cancelable: true }));
  expect(tabs()).toHaveLength(2);
  expect(terminals()).toHaveLength(2);
});

// ── Closing ───────────────────────────────────────────────────────────────

it("C1 closes every pane of a tab and hands focus to the right neighbour", async () => {
  let layout = layoutOf("a", "b", "c");
  layout = insertSplit(layout, "b", "b2", "vertical");
  api.terminalWorkspace.mockResolvedValue({ terminals: ["a", "b", "b2", "c"].map(id => record(id)), layout });
  await mount();
  await act(async () => { tabs()[1].click(); });
  await click("Close tab b");
  expect(api.closeTerminal.mock.calls.map(call => call[1]).sort()).toEqual(["b", "b2"]);
  expect(tabNames()).toEqual(["a", "c"]);
  expect(name(selected()!)).toBe("c");
  expect(terminals()).toEqual(["c"]);
});

it("C2 keeps the pane that failed to close and drops the ones that closed", async () => {
  let layout = layoutOf("a");
  layout = insertSplit(layout, "a", "a2", "horizontal");
  api.terminalWorkspace.mockResolvedValue({ terminals: [record("a"), record("a2")], layout });
  await mount();
  api.closeTerminal.mockImplementation(async (_workspace, id) => { if (id === "a2") throw new Error("host disconnected"); });
  await click("Close tab a");
  expect(terminals()).toEqual(["a2"]);
  expect(host.querySelector('[role="alert"]')?.textContent).toContain("Host disconnected.");
});

it("C3 closes other tabs and tabs to the right from the tab menu", async () => {
  api.terminalWorkspace.mockResolvedValue({ terminals: ["a", "b", "c", "d"].map(id => record(id)), layout: layoutOf("a", "b", "c", "d") });
  await mount();
  await fire(tabShell("b"), mouse("contextmenu", { clientX: 40, clientY: 10 }));
  expect(itemLabels("Tab actions")).toEqual(["Split right", "Split down", "Rename tab", "Close tab", "Close other tabs", "Close tabs to the right"]);
  await pick("Tab actions", "Close tabs to the right");
  expect(api.closeTerminal.mock.calls.map(call => call[1]).sort()).toEqual(["c", "d"]);
  expect(tabNames()).toEqual(["a", "b"]);
  expect(document.body.querySelector('[role="menu"][aria-label="Tab actions"]')).toBeNull();

  await fire(tabShell("b"), mouse("contextmenu"));
  expect(item("Tab actions", "Close tabs to the right")!.disabled).toBe(true);
  await pick("Tab actions", "Close other tabs");
  expect(api.closeTerminal.mock.calls.at(-1)![1]).toBe("a");
  expect(tabNames()).toEqual(["b"]);

  await fire(tabShell("b"), mouse("contextmenu"));
  expect(item("Tab actions", "Close other tabs")!.disabled).toBe(true);
  expect(item("Tab actions", "Close tabs to the right")!.disabled).toBe(true);
});

it("C4 closes only the addressed pane of a split and keeps it on failure", async () => {
  await mount(); const created = await split();
  api.closeTerminal.mockRejectedValueOnce(new Error("host disconnected"));
  await click("Close a");
  expect(terminals()).toEqual(["a", created]);
  expect(host.querySelector('[role="alert"]')?.textContent).toContain("Host disconnected.");
  await click("Close a");
  expect(api.closeTerminal).toHaveBeenLastCalledWith("w", "a");
  expect(terminals()).toEqual([created]);
  expect(tabs()).toHaveLength(1);
});

// ── Splits and panes ──────────────────────────────────────────────────────

it("S1 splits the focused pane with its cwd and nests distinct terminals", async () => {
  await mount(); expect(api.createTerminal).not.toHaveBeenCalled();
  await click("Split right"); await click("Split down");
  expect(new Set(terminals()).size).toBe(3);
  expect(api.createTerminal).toHaveBeenCalledTimes(2);
  expect(api.createTerminal.mock.calls[0][0].cwd).toBe("/tmp/observed");
  expect([...host.querySelectorAll('[role="separator"]')].map(s => s.getAttribute("aria-orientation"))).toEqual(["vertical", "horizontal"]);
});

it("S2 draws pane headers only once a tab holds more than one pane", async () => {
  await mount();
  expect(host.querySelectorAll("[data-pane-header]")).toHaveLength(0);
  expect(button("Close a")).toBeUndefined();
  await split();
  expect(host.querySelectorAll("[data-pane-header]")).toHaveLength(2);
  for (const label of ["Rename a", "Split a right", "Split a down", "Maximize a", "Close a"]) expect(button(label)).toBeDefined();
});

it("S3 splits from the tab menu at the tab's focused pane, or its first when inactive", async () => {
  let layout = layoutOf("a", "b");
  layout = insertSplit(layout, "b", "b2", "horizontal");
  api.terminalWorkspace.mockResolvedValue({ terminals: [record("a"), record("b"), record("b2")], layout });
  await mount();
  expect(focusedTerminal()).toBe("b2");
  await fire(tabShell("b"), mouse("contextmenu"));
  await pick("Tab actions", "Split down");
  expect(api.terminalSnapshot).toHaveBeenLastCalledWith("w", "b2");
  expect(terminals()).toEqual(["b", "b2", api.createTerminal.mock.calls[0][0].terminalId]);
  expect(host.querySelectorAll('[role="separator"][aria-orientation="horizontal"]')).toHaveLength(1);

  await fire(tabShell("a"), mouse("contextmenu"));
  await pick("Tab actions", "Split right");
  expect(api.terminalSnapshot).toHaveBeenLastCalledWith("w", "a");
  expect(name(selected()!)).toBe("a");
  expect(terminals()).toHaveLength(2);
});

it("S4 offers the pane menu on a pane header", async () => {
  await mount(); const created = await split();
  const header = host.querySelector(`[data-leaf-id="${created}"] [data-pane-header]`)!;
  await fire(header, mouse("contextmenu", { clientX: 30, clientY: 30 }));
  expect(itemLabels("Pane actions")).toEqual(["Split right", "Split down", "Maximize pane", "Move to new tab", "Close pane", "Delete history"]);
  await pick("Pane actions", "Maximize pane");
  expect(terminals()).toEqual([created]);
  await act(async () => { button("Restore panes")!.click(); });
  expect(terminals()).toHaveLength(2);

  await fire(host.querySelector(`[data-leaf-id="${created}"] [data-pane-header]`)!, mouse("contextmenu"));
  await pick("Pane actions", "Move to new tab");
  expect(tabs()).toHaveLength(2);
  expect(terminals()).toEqual([created]);

  await act(async () => { tabs()[0].click(); });
  expect(host.querySelectorAll("[data-pane-header]")).toHaveLength(0);
  expect(api.createTerminal).toHaveBeenCalledTimes(1);
});

it("S4 restarts and closes from the pane menu, offering Restart only when ended", async () => {
  let layout = layoutOf("a");
  layout = insertSplit(layout, "a", "e", "horizontal");
  api.terminalWorkspace.mockResolvedValue({ terminals: [record("a"), record("e", { status: "exited", exitCode: 1 })], layout });
  await mount();
  await fire(host.querySelector('[data-leaf-id="a"] [data-pane-header]')!, mouse("contextmenu"));
  expect(itemLabels("Pane actions")).not.toContain("Restart");
  await fire(host.querySelector('[data-leaf-id="e"] [data-pane-header]')!, mouse("contextmenu"));
  expect(itemLabels("Pane actions")).toContain("Restart");
  await pick("Pane actions", "Restart");
  expect(api.createTerminal).toHaveBeenCalledWith({ workspaceId: "w", terminalId: "e", restart: true });
  await fire(host.querySelector('[data-leaf-id="e"] [data-pane-header]')!, mouse("contextmenu"));
  await pick("Pane actions", "Close pane");
  expect(api.closeTerminal).toHaveBeenCalledWith("w", "e");
  expect(terminals()).toEqual(["a"]);
});

it("S5 maximizes a pane without chrome and restores from the tab", async () => {
  await mount(); await split();
  await click("Maximize a");
  expect(terminals()).toEqual(["a"]);
  expect(host.querySelectorAll("[data-pane-header]")).toHaveLength(0);
  expect(tabShell("a").querySelector('[aria-label="Restore panes"]')).not.toBeNull();
  await click("Restore panes");
  expect(terminals()).toHaveLength(2);
  expect(button("Restore panes")).toBeUndefined();
  expect(api.createTerminal).toHaveBeenCalledTimes(1);
});

it("S5 offers Restore panes only on the tab that holds the maximized pane", async () => {
  let layout = layoutOf("a", "b");
  layout = insertSplit(layout, "a", "a2", "horizontal");
  layout = { ...layout, expandedLeafId: "a2" };
  api.terminalWorkspace.mockResolvedValue({ terminals: [record("a"), record("a2"), record("b")], layout });
  await mount();
  expect(terminals()).toEqual(["a2"]);
  expect(tabShell("a").querySelector('[aria-label="Restore panes"]')).not.toBeNull();
  expect(tabShell("b").querySelector('[aria-label="Restore panes"]')).toBeNull();
});

it("S6 moves the focused pane to a new tab without spawning, blurring its input first", async () => {
  await mount(); await split();
  await act(async () => { host.querySelector<HTMLElement>('[data-leaf-id="a"]')!.dispatchEvent(new Event("pointerdown", { bubbles: true })); });
  const terminal = host.querySelector<HTMLElement>("[data-terminal=a]")!;
  terminal.classList.add("xterm");
  const input = document.createElement("textarea");
  terminal.append(input);
  let blurredBeforeRemoval = false;
  input.addEventListener("blur", () => { blurredBeforeRemoval = input.isConnected; });
  await act(async () => input.focus());
  await click("Move focused pane to a new tab");
  expect(blurredBeforeRemoval).toBe(true);
  expect(document.activeElement).not.toBe(input);
  expect(tabs()).toHaveLength(2);
  expect(terminals()).toEqual(["a"]);
  expect(button("Move focused pane to a new tab")).toBeUndefined();
  expect(api.createTerminal).toHaveBeenCalledTimes(1);
});

it("S7 starts an ended CLI only on explicit Restart", async () => {
  // Codex resumes its own conversation on restart (feat-terminal-history F7).
  api.terminalWorkspace.mockResolvedValue({ terminals: [record("a", { status: "exited", agentId: "codex" })], layout: null });
  await mount(); expect(api.createTerminal).not.toHaveBeenCalled();
  expect(host.textContent).toContain("Process ended");
  await click("Resume conversation"); expect(api.createTerminal).toHaveBeenCalledWith({ workspaceId: "w", terminalId: "a", agentId: "codex", restart: true });
});

it("S8 footers the focused pane's cwd and the branch", async () => {
  api.terminalWorkspace.mockResolvedValue({ terminals: [record("a", { cwd: "/repo/a", historyTruncated: true })], layout: layoutOf("a") });
  await mount();
  const footer = host.querySelector("[data-terminal-footer]")!;
  expect(footer.textContent).toContain("/repo/a");
  expect(footer.textContent).toContain("main");
  expect(footer.textContent).toContain("History trimmed");
});

// ── Drag and drop ─────────────────────────────────────────────────────────

it("D1 shows an insertion bar and reorders tabs on drop", async () => {
  api.terminalWorkspace.mockResolvedValue({ terminals: ["a", "b", "c"].map(id => record(id)), layout: layoutOf("a", "b", "c") });
  await mount();
  const target = tabShell("b");
  target.getBoundingClientRect = () => ({ left: 100, width: 100, top: 0, height: 36, right: 200, bottom: 36, x: 100, y: 0, toJSON: () => ({}) });
  const from = tabShell("c").getAttribute("data-tab-id")!;
  await fire(target, drag("tab", "dragover", from, { clientX: 120 }));
  expect(target.className).toContain("before:bg-ring");
  await fire(target, drag("tab", "dragover", from, { clientX: 180 }));
  expect(target.className).toContain("after:bg-ring");
  expect(target.className).not.toContain("before:bg-ring");
  await fire(target, drag("tab", "drop", from, { clientX: 180 }));
  expect(tabNames()).toEqual(["a", "b", "c"]);
  expect(target.className).not.toContain("after:bg-ring");

  await fire(target, drag("tab", "dragover", from, { clientX: 110 }));
  await fire(target, drag("tab", "drop", from, { clientX: 110 }));
  expect(tabNames()).toEqual(["a", "c", "b"]);

  const first = tabShell("a");
  first.getBoundingClientRect = target.getBoundingClientRect;
  await fire(first, drag("tab", "dragover", first.getAttribute("data-tab-id")!, { clientX: 190 }));
  await fire(first, drag("tab", "drop", first.getAttribute("data-tab-id")!, { clientX: 190 }));
  expect(tabNames()).toEqual(["a", "c", "b"]);
});

it("D2 moves a pane dropped on another tab into that tab", async () => {
  api.terminalWorkspace.mockResolvedValue({ terminals: ["a", "b"].map(id => record(id)), layout: layoutOf("a", "b") });
  await mount();
  await fire(tabShell("a"), drag("pane", "dragover", "b"));
  expect(tabShell("a").className).toContain("bg-selection/40");
  await fire(tabShell("a"), drag("pane", "drop", "b"));
  expect(tabNames()).toEqual(["a"]);
  expect(terminals()).toEqual(["a", "b"]);
  expect(api.createTerminal).not.toHaveBeenCalled();
});

it("D3 appends a pane dropped on the panel background beside the last leaf", async () => {
  await mount(); const created = await split();
  const panel = host.querySelector<HTMLElement>("[data-terminal-panel]")!;
  await fire(panel, drag("pane", "dragover", "a"));
  expect(panel.textContent).toContain("Drop to add beside the last pane");
  await fire(panel, drag("pane", "drop", "a"));
  expect(terminals()).toEqual([created, "a"]);
  expect(tabs()).toHaveLength(1);
  expect(api.createTerminal).toHaveBeenCalledTimes(1);
});

it("D3 ignores background drops that land on a pane", async () => {
  await mount(); await split();
  const before = terminals();
  await fire(host.querySelector("[data-terminal]")!, drag("pane", "drop", "a"));
  expect(terminals()).toEqual(before);
});

// ── Persistence ───────────────────────────────────────────────────────────

it("P1 flushes the complete split tree when navigating away", async () => {
  await mount(); await click("Split down");
  await act(async () => root.render(null));
  expect(api.saveTerminalLayout).toHaveBeenCalled();
  const saved = api.saveTerminalLayout.mock.calls.at(-1)!;
  expect(saved[0]).toBe("w");
  expect(leafIds((saved[1] as TerminalLayout).tabs[0].root)).toHaveLength(2);
});

// ── Adversarial regressions ───────────────────────────────────────────────

it("renames from the tab menu with the latest title, ignores right-click while editing, and restores focus", async () => {
  await mount();
  // First leave a blank draft via double-click, then rename through the tab menu.
  await fire(tabs()[0], mouse("dblclick"));
  const firstInput = host.querySelector<HTMLInputElement>('input[aria-label="Rename tab a"]')!;
  await type(firstInput, "   ");
  await fire(firstInput, key("Enter"));
  expect(api.renameTerminal).not.toHaveBeenCalled();

  await fire(tabShell("a"), mouse("contextmenu", { clientX: 20, clientY: 10 }));
  await pick("Tab actions", "Rename tab");
  const input = host.querySelector<HTMLInputElement>('input[aria-label="Rename tab a"]')!;
  expect(input.value).toBe("a");

  // Right-clicking while renaming keeps the native edit menu instead of opening Tab actions.
  await fire(input, mouse("contextmenu", { clientX: 20, clientY: 10 }));
  expect(document.body.querySelector('[role="menu"][aria-label="Tab actions"]')).toBeNull();

  await type(input, "api server");
  await fire(input, key("Enter"));
  expect(api.renameTerminal).toHaveBeenCalledWith("w", "a", "api server");
  expect(tabNames()).toEqual(["api server"]);
  expect(document.activeElement).toBe(tabs()[0]);
});

it("syncs a tab's title when its first pane is closed or detached", async () => {
  let layout = addTab(emptyLayout(), "c1", "Claude Code");
  layout = insertSplit(layout, "c1", "s1", "horizontal");
  api.terminalWorkspace.mockResolvedValue({
    terminals: [record("c1", { agentId: "claude", title: "claude" }), record("s1", { title: "zsh" })],
    layout,
  });
  await mount();
  expect(tabNames()).toEqual(["Claude Code"]);

  await click("Close Claude Code");
  expect(terminals()).toEqual(["s1"]);
  expect(tabNames()).toEqual(["zsh"]);

  // Detaching the first pane of a split gives the remaining tab its new first pane's title.
  const created = await split();
  await act(async () => { host.querySelector<HTMLElement>('[data-leaf-id="s1"]')!.dispatchEvent(new Event("pointerdown", { bubbles: true })); });
  await click("Move focused pane to a new tab");
  expect(tabNames()).toEqual([created, "zsh"]);
});

it("never shows Restore panes on a single-pane tab and clears maximize when its sibling closes", async () => {
  await mount();
  await fire(host.querySelector("[data-terminal-workspace]")!, new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, altKey: true, shiftKey: true, bubbles: true, cancelable: true }));
  expect(button("Restore panes")).toBeUndefined();

  const created = await split();
  await click("Maximize a");
  expect(button("Restore panes")).toBeDefined();
  await fire(tabShell("a"), mouse("contextmenu"));
  await pick("Tab actions", "Split right");
  expect(button("Restore panes")).toBeUndefined();

  // Maximize a, then close both siblings via pane menu/close until a is alone.
  await click("Maximize a");
  expect(button("Restore panes")).toBeDefined();
  await click("Restore panes");
  await click(`Close ${created}`);
  const third = terminals().find(id => id !== "a")!;
  await click("Maximize a");
  await click("Restore panes");
  await click("Maximize a");
  // Close the hidden sibling directly by simulating pane close via tab? Restore then close leaves one pane.
  await click("Restore panes");
  await click(`Close ${third}`);
  expect(terminals()).toEqual(["a"]);
  expect(button("Restore panes")).toBeUndefined();
});

it("clicking the already-active tab keeps the focused pane and maximized state", async () => {
  await mount();
  const created = await split();
  expect(focusedTerminal()).toBe(created);
  await click(`Maximize ${created}`);
  expect(terminals()).toEqual([created]);
  await act(async () => { tabs()[0].click(); });
  expect(terminals()).toEqual([created]);
  expect(focusedTerminal()).toBe(created);
  expect(button("Restore panes")).toBeDefined();
});

it("clears drag indicators on dragend, uses drop clientX for side, and skips self-drop highlights", async () => {
  api.terminalWorkspace.mockResolvedValue({ terminals: ["a", "b", "c"].map(id => record(id)), layout: layoutOf("a", "b", "c") });
  await mount();
  const target = tabShell("b");
  target.getBoundingClientRect = () => ({ left: 100, width: 100, top: 0, height: 36, right: 200, bottom: 36, x: 100, y: 0, toJSON: () => ({}) });
  const tabC = tabShell("c");
  const fromC = tabC.getAttribute("data-tab-id")!;

  // Dragging a tab over itself draws no insertion bar.
  await fire(tabC, drag("tab", "dragstart", fromC));
  await fire(tabC, drag("tab", "dragover", fromC, { clientX: 110 }));
  expect(tabC.className).not.toContain("before:bg-ring");
  expect(tabC.className).not.toContain("after:bg-ring");

  // Hovering another tab then canceling with dragend clears the insertion bar.
  await fire(target, drag("tab", "dragover", fromC, { clientX: 120 }));
  expect(target.className).toContain("before:bg-ring");
  await act(async () => { window.dispatchEvent(new Event("dragend")); });
  expect(target.className).not.toContain("before:bg-ring");

  // Dropping directly on the left half without a prior dragover still inserts before the target.
  await fire(target, drag("tab", "drop", fromC, { clientX: 110 }));
  expect(tabNames()).toEqual(["a", "c", "b"]);
});

it("deduplicates concurrent close requests on the same tab", async () => {
  let resolveClose!: () => void;
  api.closeTerminal.mockImplementation(() => new Promise<void>(resolve => { resolveClose = resolve; }));
  api.terminalWorkspace.mockResolvedValue({ terminals: [record("a"), record("b")], layout: layoutOf("a", "b") });
  await mount();
  await act(async () => {
    button("Close tab a")!.click();
    button("Close tab a")!.click();
  });
  expect(api.closeTerminal).toHaveBeenCalledTimes(1);
  await act(async () => { resolveClose(); });
  expect(tabNames()).toEqual(["b"]);
  expect(host.querySelector('[role="alert"]')).toBeNull();
});

it("focuses context menus from a focused terminal, closes sibling menus, and ignores modified tab arrow keys", async () => {
  api.terminalWorkspace.mockResolvedValue({ terminals: [record("a"), record("b")], layout: layoutOf("a", "b") });
  await mount();
  const terminal = host.querySelector<HTMLElement>("[data-terminal=b]")!;
  const input = document.createElement("textarea");
  terminal.append(input);
  await act(async () => input.focus());
  expect(document.activeElement).toBe(input);

  // Opening Tab actions while a terminal textarea is focused moves focus to the menu.
  await fire(tabShell("a"), mouse("contextmenu", { clientX: 20, clientY: 10 }));
  expect(document.activeElement?.textContent).toBe("Split right");

  // Opening New tab closes Tab actions so two menus are never open together.
  await click("New tab");
  expect(document.body.querySelector('[role="menu"][aria-label="Tab actions"]')).toBeNull();
  expect(document.body.querySelector('[role="menu"][aria-label="New tab"]')).not.toBeNull();

  // Modified ArrowRight on a focused tab does not switch tabs.
  await act(async () => { tabs()[0].click(); tabs()[0].focus(); });
  await fire(tabs()[0], new KeyboardEvent("keydown", { key: "ArrowRight", altKey: true, bubbles: true, cancelable: true }));
  expect(name(selected()!)).toBe("a");
});

it("shows the tab ended dot only when every pane in a split tab has ended", async () => {
  let layout = layoutOf("a");
  layout = insertSplit(layout, "a", "a2", "horizontal");
  api.terminalWorkspace.mockResolvedValue({
    terminals: [record("a", { status: "exited", exitCode: 0 }), record("a2", { status: "running" })],
    layout,
  });
  await mount();
  expect(tabShell("a").querySelector(".rounded-full")).toBeNull();

  await act(async () => { root.unmount(); root = createRoot(host); });
  api.terminalWorkspace.mockResolvedValue({
    terminals: [record("a", { status: "exited", exitCode: 0 }), record("a2", { status: "exited", exitCode: 1 })],
    layout,
  });
  await mount();
  expect(tabShell("a").querySelector(".rounded-full")).not.toBeNull();
});

// ── feat/terminal-history: testing/feat-terminal-history.md F5-F7 ─────────

const closedRecords = () => [
  record("old", { status: "closed", closedAt: "2026-12-01T00:00:00Z", title: "Shell", command: "npm test" }),
  record("newer", { status: "closed", closedAt: "2026-12-09T00:00:00Z", title: "Shell", command: "cargo test" }),
  record("elsewhere", { workspaceId: "other", status: "closed", closedAt: "2026-12-10T00:00:00Z", title: "Shell", command: "make" }),
];
const settle = async () => { await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); }); };
const reopenChord = () => new KeyboardEvent("keydown", { key: "T", ctrlKey: true, altKey: true, shiftKey: true, bubbles: true, cancelable: true });

it("F6 lists this workspace's closed terminals under Recently closed and reopens one as a tab", async () => {
  api.listTerminalHistory.mockResolvedValue(closedRecords());
  api.reopenTerminal.mockImplementation(async (_workspace, id) => ({ ...closedRecords().find(r => r.terminalId === id)!, status: "exited", closedAt: null }));
  await mount(); await settle();
  await click("New tab");
  expect(itemLabels("New tab")).toEqual(["Terminal", "Codex", "Claude Code", "OpenCode", "Cursor", "Grok", "cargo test", "npm test"]);
  await pick("New tab", "npm test");
  expect(api.reopenTerminal).toHaveBeenCalledWith("w", "old");
  expect(tabNames()).toEqual(["a", "npm test"]);
  expect(selected() && name(selected()!)).toBe("npm test");
  expect(terminals()).toEqual(["old"]);
  expect(api.createTerminal).not.toHaveBeenCalled();
});

it("F6 the reopen shortcut brings back the newest closed terminal, and does nothing with none", async () => {
  api.listTerminalHistory.mockResolvedValue([]);
  await mount(); await settle();
  await fire(host.querySelector("[data-terminal-workspace]")!, reopenChord());
  expect(api.reopenTerminal).not.toHaveBeenCalled();
  await act(async () => root.unmount());
  root = createRoot(host);
  api.listTerminalHistory.mockResolvedValue(closedRecords());
  api.reopenTerminal.mockImplementation(async (_workspace, id) => ({ ...closedRecords().find(r => r.terminalId === id)!, status: "exited", closedAt: null }));
  await mount(); await settle();
  await fire(host.querySelector("[data-terminal-workspace]")!, reopenChord());
  expect(api.reopenTerminal).toHaveBeenCalledWith("w", "newer");
  expect(tabNames()).toContain("cargo test");
});

it("F7 an ended shell offers Start shell here and Delete history", async () => {
  api.terminalWorkspace.mockResolvedValue({ terminals: [record("a", { status: "exited", exitCode: 1, title: "Shell", command: "npm test" })], layout: layoutOf("a") });
  await mount();
  const bar = host.querySelector("[data-ended-bar]")!;
  expect(bar.textContent).toContain("exit 1");
  expect(bar.textContent).toContain("history kept");
  const confirm = vi.spyOn(window, "confirm").mockReturnValueOnce(false).mockReturnValueOnce(true);
  await click("Delete history");
  expect(api.deleteTerminalHistory).not.toHaveBeenCalled();
  expect(terminals()).toEqual(["a"]);
  await click("Delete history");
  expect(confirm).toHaveBeenCalledTimes(2);
  expect(api.deleteTerminalHistory).toHaveBeenCalledWith("w", "a");
  expect(terminals()).toEqual([]);
  confirm.mockRestore();
});

it("F7 Start shell here restarts the shell in place", async () => {
  api.terminalWorkspace.mockResolvedValue({ terminals: [record("a", { status: "exited", title: "Shell" })], layout: layoutOf("a") });
  await mount();
  await click("Start shell here");
  expect(api.createTerminal).toHaveBeenCalledWith({ workspaceId: "w", terminalId: "a", restart: true });
});

it("F7 a Claude terminal offers to resume its conversation", async () => {
  api.terminalWorkspace.mockResolvedValue({ terminals: [record("a", { status: "exited", agentId: "claude", title: "claude" })], layout: layoutOf("a") });
  await mount();
  expect(button("Resume conversation")).toBeTruthy();
  expect(button("Start shell here")).toBeUndefined();
});

// ── testing/fix-fleet-typed-agents.md F3 ─────────────────────────────────

it("F3 a tab takes the agent typed into its shell and then its conversation's title, live", async () => {
  let changed: (() => void) | undefined;
  api.onTerminalChanged.mockImplementation(async handler => { changed = () => handler({ sessionId: "w", terminalId: "a" }); return () => undefined; });
  const shell = record("a", { title: "Shell" });
  api.terminalWorkspace.mockResolvedValue({ terminals: [shell], layout: addTab(emptyLayout(), "a", "Shell") });
  await mount(); await settle();
  expect(tabNames()).toEqual(["Shell"]);
  const typed = { ...shell, command: "claude", agentId: "claude", agentStartedAt: "2026-12-15T00:00:00Z" };
  api.listTerminalHistory.mockResolvedValue([typed]);
  await act(async () => { changed!(); }); await settle();
  expect(tabNames()).toEqual(["Claude Code"]);
  expect(tabShell("Claude Code").querySelector("[data-mark=claude]")).not.toBeNull();
  api.listTerminalHistory.mockResolvedValue([{ ...typed, agentTitle: "WAL file growth" }]);
  await act(async () => { changed!(); }); await settle();
  expect(tabNames()).toEqual(["WAL file growth"]);
});

it("F3 a title from before a restart does not outlive it", async () => {
  api.terminalWorkspace.mockResolvedValue({ terminals: [record("a", { generation: "new", agentId: "claude", title: "claude" })], layout: layoutOf("a") });
  api.listTerminalHistory.mockResolvedValue([record("a", { generation: "old", agentId: "claude", title: "claude", agentTitle: "Old topic" })]);
  await mount(); await settle();
  expect(tabNames()).toEqual(["Claude Code"]);
});

it("a shell an agent ran in offers both its conversation and a shell", async () => {
  api.terminalWorkspace.mockResolvedValue({ terminals: [record("a", { status: "exited", agentId: "claude", agentStartedAt: "2026-12-15T00:00:00Z", title: "Shell" })], layout: layoutOf("a") });
  await mount();
  await click("Resume conversation");
  expect(api.createTerminal).toHaveBeenLastCalledWith({ workspaceId: "w", terminalId: "a", agentId: "claude", restart: true });
  await act(async () => root.unmount());
  root = createRoot(host);
  await mount();
  await click("Start shell here");
  expect(api.createTerminal).toHaveBeenLastCalledWith({ workspaceId: "w", terminalId: "a", restart: true });
});

it("F5 a focus request selects a terminal's tab, or reopens it when it was closed", async () => {
  api.terminalWorkspace.mockResolvedValue({ terminals: [record("a"), record("b")], layout: layoutOf("a", "b") });
  api.reopenTerminal.mockImplementation(async (_workspace, id) => record(id, { status: "exited", title: "Shell", command: "npm test" }));
  const render = async (terminalId: string, nonce: number) => {
    await act(async () => { root.render(<TerminalWorkspace name="Bridge" workspaceId="w" branch="main" onError={onError} focusRequest={{ terminalId, nonce }} />); });
    await settle();
  };
  await render("a", 1);
  expect(selected() && name(selected()!)).toBe("a");
  await render("gone", 2);
  expect(api.reopenTerminal).toHaveBeenCalledWith("w", "gone");
  expect(selected() && name(selected()!)).toBe("npm test");
  await render("gone", 2);
  expect(api.reopenTerminal).toHaveBeenCalledTimes(1);
});

it("F5 the footer links a terminal back to the chat that opened it", async () => {
  api.terminalWorkspace.mockResolvedValue({ terminals: [record("a", { chatId: "chat-1" })], layout: layoutOf("a") });
  const onOpenChat = vi.fn();
  await act(async () => { root.render(<TerminalWorkspace name="Bridge" workspaceId="w" branch="main" onError={onError} chatTitle={id => id === "chat-1" ? "Fix plain browser" : undefined} onOpenChat={onOpenChat} />); });
  await click("from Fix plain browser");
  expect(onOpenChat).toHaveBeenCalledWith("chat-1");
});
