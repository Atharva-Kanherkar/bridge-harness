// @vitest-environment jsdom
//
// Terminals beside each project's chats. Contract:
// testing/feat-terminal-history.md F2-F5, F11.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Session, Workspace } from "../types";
import type { TerminalRecord } from "../terminal/types";
import { mockResetTerminals, mockSeedTerminal } from "../terminal/mock";
import { BridgeSidebar, type BridgeSidebarProps } from "./BridgeSidebar";
import { CHAT_VIEW_KEY } from "./sidebarChats";

const session = (id: string, overrides: Partial<Session> = {}): Session => ({
  id, workspaceId: "ws-1", harness: "codex", label: id, title: id, model: null, status: "idle",
  startedAt: new Date().toISOString(), endedAt: null, contextPercent: null, usagePercent: null,
  metricSource: "reported", restorationMode: "fresh", continuationFidelity: "native", ...overrides,
} as Session);
const workspace = (id: string, title: string, branch = "main") => ({ id, title, branch, status: "ready", dirtyFiles: 0 }) as Workspace;
const terminal = (terminalId: string, overrides: Partial<TerminalRecord> = {}): TerminalRecord => ({
  workspaceId: "ws-1", terminalId, generation: terminalId, title: "Shell", cwd: "/repo", agentId: null, status: "running",
  rows: 24, cols: 80, createdAt: new Date(Date.now() - 60_000).toISOString(), exitCode: null, historyTruncated: false, ...overrides,
});
const noop = () => {};

const records: TerminalRecord[] = [
  terminal("t1", { command: "bun run dev", lastActiveAt: new Date(Date.now() - 1_000).toISOString() }),
  terminal("t2", { command: "npm test", status: "closed", closedAt: new Date().toISOString(), lastActiveAt: new Date().toISOString(), chatId: "chat-a" }),
  terminal("agent", { agentId: "claude", title: "claude", chatId: "chat-a" }),
  terminal("agent-old", { agentId: "codex", title: "codex", status: "closed", closedAt: new Date().toISOString(), lastActiveAt: new Date().toISOString() }),
  terminal("lonely", { workspaceId: "ws-2", agentId: "claude", title: "claude" }),
  terminal("shell-only", { workspaceId: "ws-3", command: "make" }),
];

const props = (overrides: Partial<BridgeSidebarProps> = {}): BridgeSidebarProps => ({
  chats: [session("chat-a", { title: "Fix plain browser" })],
  workspaces: [workspace("ws-1", "harness", "fix-plain-browser"), workspace("ws-2", "leadbridge"), workspace("ws-3", "scratchpad")],
  activeSessionId: undefined,
  settingsActive: false,
  accountName: "me",
  onOpenNewChat: noop,
  onOpenProjects: noop,
  onOpenApps: noop,
  onOpenApp: noop,
  onOpenSettings: noop,
  onOpenSession: noop,
  terminals: records,
  onOpenTerminal: noop,
  ...overrides,
});

let container: HTMLDivElement;
let root: Root;
let store: Map<string, string>;

beforeEach(() => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  store = new Map<string, string>();
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => { store.set(key, value); },
      removeItem: (key: string) => { store.delete(key); },
      clear: () => store.clear(),
    },
  });
  mockResetTerminals();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  mockResetTerminals();
  vi.restoreAllMocks();
});

function mount(overrides: Partial<BridgeSidebarProps> = {}) {
  act(() => { root.render(<BridgeSidebar {...props(overrides)} />); });
}
const rows = () => [...container.querySelectorAll<HTMLElement>("[data-terminal-row]")];
const rowIds = () => rows().map(row => row.dataset.terminalRow);
const click = (element: Element) => act(() => { element.dispatchEvent(new MouseEvent("click", { bubbles: true })); });

it("F2 lists only coding-agent terminals, open before closed, and never plain shells", () => {
  mount();
  expect(rowIds()).toEqual(["agent", "agent-old", "lonely"]);
  const [open, closed] = rows();
  expect(open.textContent).toContain("Claude Code");
  expect(open.querySelector('[aria-label="Running"]')).not.toBeNull();
  expect(closed.dataset.terminalState).toBe("closed");
  const dimmed = (row: HTMLElement) => row.querySelector(".truncate")!.classList.contains("text-muted-foreground/60");
  expect(dimmed(closed)).toBe(true);
  expect(dimmed(open)).toBe(false);
  expect(container.textContent).not.toContain("bun run dev");
  expect(container.textContent).not.toContain("npm test");
  expect(container.querySelector('[aria-label^="Show terminals of"]')).toBeNull();
});

it("F3 gives a project with agent terminals and no chats its own group, but not one with only shells", () => {
  mount();
  expect(container.textContent).toContain("leadbridge");
  expect(container.textContent).not.toContain("scratchpad");
});

it("F4 hides every terminal when Show agent terminals is off, and remembers it", () => {
  mount();
  click(container.querySelector('button[aria-label="Filter and group chats"]')!);
  const toggle = [...document.body.querySelectorAll<HTMLButtonElement>('[role="menuitemcheckbox"]')].find(b => b.textContent?.includes("Show agent terminals"))!;
  expect(toggle.getAttribute("aria-checked")).toBe("true");
  click(toggle);
  expect(rows()).toHaveLength(0);
  expect(container.textContent).not.toContain("leadbridge");
  expect(JSON.parse(store.get(CHAT_VIEW_KEY)!).terminals).toBe(false);
});

it("F4 reads an old stored view without the field as on", () => {
  store.set(CHAT_VIEW_KEY, JSON.stringify({ status: "all", agent: "all", groupBy: "project", sortBy: "recency" }));
  mount();
  expect(rowIds()).toEqual(["agent", "agent-old", "lonely"]);
});

it("F4 shows no terminals unless the rail is grouped by project", () => {
  store.set(CHAT_VIEW_KEY, JSON.stringify({ status: "all", agent: "all", groupBy: "date", sortBy: "recency", terminals: true }));
  mount();
  expect(rows()).toHaveLength(0);
});

it("F5 opens a terminal row through the host, closed ones included", () => {
  const onOpenTerminal = vi.fn();
  mount({ onOpenTerminal });
  click(rows()[0]);
  expect(onOpenTerminal).toHaveBeenLastCalledWith("ws-1", "agent");
  click(rows().find(row => row.dataset.terminalRow === "agent-old")!);
  expect(onOpenTerminal).toHaveBeenLastCalledWith("ws-1", "agent-old");
});

it("F5 lists no terminals when the host cannot open them", () => {
  mount({ onOpenTerminal: undefined });
  expect(rows()).toHaveLength(0);
});

it("F11 search shows matching agent terminals, not shells, and opens one", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  try {
    mockSeedTerminal(terminal("t9", { agentId: "claude", title: "bridge_history review" }));
    mockSeedTerminal(terminal("s9", { command: "cargo test bridge_history" }));
    const onOpenTerminal = vi.fn();
    mount({ onOpenTerminal, searchRequest: { query: "bridge_history", nonce: 1 } });
    await act(async () => { await vi.advanceTimersByTimeAsync(400); });
    const results = container.querySelector('[aria-label="Matching terminals"]')!;
    expect(results).not.toBeNull();
    expect(results.querySelector('[data-terminal-row="s9"]')).toBeNull();
    const hit = results.querySelector<HTMLElement>('[data-terminal-row="t9"]')!;
    expect(hit.textContent).toContain("bridge_history review · harness");
    click(hit);
    expect(onOpenTerminal).toHaveBeenCalledWith("ws-1", "t9");
  } finally { vi.useRealTimers(); }
});

it("App wires terminals into the rail, Agent Fleet and Archived chats", () => {
  const app = readFileSync(resolve(__dirname, "../App.tsx"), "utf8");
  expect(app).toMatch(/terminals=\{terminalHistory\}/);
  expect(app).toMatch(/onOpenTerminal=\{openTerminal\}/);
  expect(app).toMatch(/focus=\{fleetFocus\}/);
  expect(app).toMatch(/<SettingsScreen[^>]*onOpenTerminal=\{openTerminal\}/);
  expect(app).toMatch(/<TerminalPane[^>]*chatId=\{session\?\.id\}/);
});
