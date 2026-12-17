// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Workspace } from "../types";
import { bridgeApi } from "../api";
import { AgentFleet } from "./AgentFleet";
import { chooseMenuItem, menuItems, openMenuItem } from "../testing/controls";
import { mockResetTerminals, mockSeedTerminal } from "../terminal/mock";
import { resetTerminalHistoryForTests } from "../terminal/history";
import type { TerminalRecord } from "../terminal/types";

vi.mock("./TerminalWorkspace", () => ({ TerminalWorkspace: ({ workspaceId, branch, focusRequest }: { workspaceId: string; branch: string; focusRequest?: { terminalId: string; nonce: number } | null }) => <div data-workspace={workspaceId} data-focus={focusRequest ? `${focusRequest.terminalId}:${focusRequest.nonce}` : ""} data-branch={branch} /> }));
const workspaces = [{ id: "one", title: "Bridge", branch: "main" }, { id: "two", title: "Bridge worktree", branch: "feature" }] as Workspace[];
let host: HTMLDivElement;
let root: Root;
beforeEach(() => { const store = new Map<string, string>(); vi.stubGlobal("localStorage", { getItem: (key: string) => store.get(key) ?? null, setItem: (key: string, value: string) => store.set(key, value) }); (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true; host = document.createElement("div"); document.body.append(host); root = createRoot(host); });
afterEach(() => { act(() => root.unmount()); host.remove(); mockResetTerminals(); resetTerminalHistoryForTests(); });
it("opens the selected checkout and restores workspace selection", async () => {
  act(() => root.render(<AgentFleet workspaces={workspaces} initialWorkspaceId="two" onOpenProjects={vi.fn()} onError={vi.fn()} />));
  expect(host.querySelector("[data-workspace]")?.getAttribute("data-workspace")).toBe("two");
  await chooseMenuItem(host, "Project", "Bridge");
  expect(host.querySelector("[data-workspace]")?.getAttribute("data-workspace")).toBe("one");
  expect(localStorage.getItem("bridge.agent-fleet.workspace")).toBe("one");
});
it("repairs a selection whose workspace was removed", () => {
  localStorage.setItem("bridge.agent-fleet.workspace", "deleted");
  act(() => root.render(<AgentFleet workspaces={workspaces} onOpenProjects={vi.fn()} onError={vi.fn()} />));
  expect(host.querySelector("[data-workspace]")?.getAttribute("data-workspace")).toBe("one");
});
it("opens Projects when no checkout is connected", () => {
  const open = vi.fn();
  act(() => root.render(<AgentFleet workspaces={[]} onOpenProjects={open} onError={vi.fn()} />));
  act(() => [...host.querySelectorAll("button")].find(button => button.textContent?.includes("Projects"))!.click());
  expect(open).toHaveBeenCalledOnce();
  expect(host.querySelector("[data-workspace]")).toBeNull();
});
it("lists checkouts by title and leaves the branch to the terminal toolbar", async () => {
  act(() => root.render(<AgentFleet workspaces={workspaces} initialWorkspaceId="two" onOpenProjects={vi.fn()} onError={vi.fn()} />));
  await openMenuItem(host, "Project", "Bridge");
  expect(menuItems().map(item => item.textContent)).toEqual(["Bridge", "Bridge worktree"]);
  expect(host.querySelector("[data-workspace]")?.getAttribute("data-branch")).toBe("feature");
});
it("F5 switches to the workspace of a terminal another surface asked to show", () => {
  act(() => root.render(<AgentFleet workspaces={workspaces} initialWorkspaceId="one" onOpenProjects={vi.fn()} onError={vi.fn()} />));
  expect(host.querySelector("[data-workspace]")?.getAttribute("data-focus")).toBe("");
  act(() => root.render(<AgentFleet workspaces={workspaces} initialWorkspaceId="one" focus={{ workspaceId: "two", terminalId: "t3", nonce: 1 }} onOpenProjects={vi.fn()} onError={vi.fn()} />));
  const shown = host.querySelector("[data-workspace]")!;
  expect(shown.getAttribute("data-workspace")).toBe("two");
  expect(shown.getAttribute("data-focus")).toBe("t3:1");
});

// feat/terminal-history: the agent history rail in Agent Fleet (F2, F3, F4, F11).
const terminal = (terminalId: string, overrides: Partial<TerminalRecord> = {}): TerminalRecord => ({
  workspaceId: "one", terminalId, generation: terminalId, title: "Shell", cwd: "/repo", agentId: null, status: "running",
  rows: 24, cols: 80, createdAt: new Date(Date.now() - 60_000).toISOString(), exitCode: null, historyTruncated: false, ...overrides,
});
const seedHistory = () => {
  mockSeedTerminal(terminal("shell", { command: "bun run dev", lastActiveAt: new Date().toISOString() }));
  mockSeedTerminal(terminal("closed-shell", { command: "cargo test", status: "closed", closedAt: new Date().toISOString() }));
  mockSeedTerminal(terminal("claude", { agentId: "claude", title: "claude", chatId: "chat-a", lastActiveAt: new Date(Date.now() - 5_000).toISOString() }));
  mockSeedTerminal(terminal("codex", { agentId: "codex", title: "codex", status: "closed", closedAt: new Date().toISOString(), lastActiveAt: new Date().toISOString() }));
  mockSeedTerminal(terminal("w2", { workspaceId: "two", agentId: "codex", title: "codex", status: "closed", closedAt: new Date().toISOString() }));
};
const historyToggle = () => [...host.querySelectorAll<HTMLButtonElement>('[role="toolbar"] button,header button')].find(button => button.textContent === "History")!;
const historyRows = () => [...host.querySelectorAll<HTMLElement>("[data-history-row]")].map(row => row.dataset.historyRow);
async function mountFleet(props: Partial<Parameters<typeof AgentFleet>[0]> = {}) {
  await act(async () => { root.render(<AgentFleet workspaces={workspaces} initialWorkspaceId="one" onOpenProjects={vi.fn()} onError={vi.fn()} {...props} />); });
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
}
it("F2 lists coding-agent sessions by project, never shells, the shown project first and open, closed ones dimmed", async () => {
  seedHistory();
  await mountFleet();
  const rail = host.querySelector('aside[aria-label="Agent history"]')!;
  expect([...rail.querySelectorAll("section")].map(section => section.getAttribute("aria-label"))).toEqual(["Bridge", "Bridge worktree"]);
  // Open sessions first, then closed; shells never; the other project stays folded.
  expect(historyRows()).toEqual(["claude", "codex"]);
  expect(rail.textContent).not.toContain("bun run dev");
  expect(rail.textContent).not.toContain("cargo test");
  const row = (id: string) => host.querySelector<HTMLElement>(`[data-history-row="${id}"]`)!;
  expect(row("claude").textContent).toContain("Claude Code");
  expect(row("claude").querySelector('[aria-label="Running"]')).not.toBeNull();
  expect(row("codex").dataset.terminalState).toBe("closed");
  const dimmed = (element: HTMLElement) => element.querySelector(".truncate")!.classList.contains("text-muted-foreground/60");
  expect(dimmed(row("codex"))).toBe(true);
  expect(dimmed(row("claude"))).toBe(false);
  const other = [...rail.querySelectorAll<HTMLButtonElement>("button[aria-expanded]")].find(button => button.textContent?.includes("Bridge worktree"))!;
  expect(other.getAttribute("aria-expanded")).toBe("false");
  act(() => other.click());
  expect(historyRows()).toContain("w2");
});
it("lists a shell once an agent was typed into it, under its conversation's title", async () => {
  let changed: (() => void) | undefined;
  const watch = vi.spyOn(bridgeApi, "onTerminalChanged").mockImplementation(async handler => { changed = () => handler({ sessionId: "one", terminalId: "shell" }); return () => undefined; });
  const shell = terminal("shell", { command: "claude" });
  mockSeedTerminal(shell);
  await mountFleet();
  expect(historyRows()).toEqual([]);
  mockSeedTerminal({ ...shell, agentId: "claude", agentStartedAt: new Date().toISOString(), agentTitle: "WAL file growth" });
  await act(async () => { changed!(); await new Promise(resolve => setTimeout(resolve, 0)); });
  expect(historyRows()).toEqual(["shell"]);
  expect(host.querySelector('[data-history-row="shell"]')!.textContent).toContain("WAL file growth");
  watch.mockRestore();
});
it("F5 opening a history row shows that session, switching project when needed", async () => {
  seedHistory();
  await mountFleet();
  act(() => host.querySelector<HTMLElement>('[data-history-row="codex"]')!.click());
  expect(host.querySelector("[data-workspace]")!.getAttribute("data-focus")).toBe("codex:1");
  const other = [...host.querySelectorAll<HTMLButtonElement>("button[aria-expanded]")].find(button => button.textContent?.includes("Bridge worktree"))!;
  act(() => other.click());
  act(() => host.querySelector<HTMLElement>('[data-history-row="w2"]')!.click());
  const shown = host.querySelector("[data-workspace]")!;
  expect(shown.getAttribute("data-workspace")).toBe("two");
  expect(shown.getAttribute("data-focus")).toBe("w2:2");
  expect(localStorage.getItem("bridge.agent-fleet.workspace")).toBe("two");
});
it("F4 hides the history rail and remembers it", async () => {
  seedHistory();
  await mountFleet();
  const toggle = historyToggle();
  expect(toggle.getAttribute("aria-pressed")).toBe("true");
  act(() => toggle.click());
  expect(host.querySelector('aside[aria-label="Agent history"]')).toBeNull();
  expect(localStorage.getItem("bridge.agent-fleet.history")).toBe("hidden");
  act(() => root.unmount());
  root = createRoot(host);
  await mountFleet();
  expect(host.querySelector('aside[aria-label="Agent history"]')).toBeNull();
});
it("F11 searches agent sessions from the rail, skips shells, and opens a hit", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  try {
    mockSeedTerminal(terminal("review", { agentId: "claude", title: "auth review", status: "closed", closedAt: new Date().toISOString() }));
    mockSeedTerminal(terminal("make", { command: "make auth" }));
    await mountFleet();
    const input = host.querySelector<HTMLInputElement>('input[aria-label="Search agent history"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "auth");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(400); });
    const results = host.querySelector('[aria-label="Matching agent sessions"]')!;
    expect(results).not.toBeNull();
    expect(results.querySelector('[data-history-row="make"]')).toBeNull();
    const hit = results.querySelector<HTMLElement>('[data-history-row="review"]')!;
    expect(hit.textContent).toContain("auth review · Bridge");
    act(() => hit.click());
    expect(host.querySelector("[data-workspace]")!.getAttribute("data-focus")).toBe("review:1");
  } finally { vi.useRealTimers(); }
});
it("F3 shows an empty history with a hint when there are only shells", async () => {
  mockSeedTerminal(terminal("shell", { command: "bun run dev" }));
  await mountFleet();
  expect(host.querySelector('aside[aria-label="Agent history"]')!.textContent).toContain("No coding agent sessions yet");
});
it("App keeps terminals out of the main sidebar and routes Archived chats to Agent Fleet", async () => {
  const { readFileSync } = await import("node:fs");
  const { resolve } = await import("node:path");
  const app = readFileSync(resolve(__dirname, "../App.tsx"), "utf8");
  expect(app).not.toMatch(/terminals=\{/);
  expect(app).toMatch(/focus=\{fleetFocus\}/);
  expect(app).toMatch(/onOpenTerminal=\{openTerminal\}/);
});

// feat-immersive-apps: the history rail resizes and folds like the main sidebar.
const rail = () => host.querySelector<HTMLElement>('aside[aria-label="Agent history"]');
const handle = () => host.querySelector<HTMLElement>('[role="separator"][aria-label="Resize agent history"]')!;
const pointer = (target: HTMLElement, type: string, clientX: number) => {
  const event = new MouseEvent(type, { bubbles: true, cancelable: true, clientX, button: 0 });
  Object.defineProperty(event, "pointerId", { value: 1 });
  act(() => { target.dispatchEvent(event); });
};
it("resizes the history rail by keyboard within bounds and remembers the width", async () => {
  await mountFleet();
  expect(handle().getAttribute("aria-valuenow")).toBe("256");
  expect(rail()!.style.getPropertyValue("--rail-w")).toBe("256px");
  act(() => { handle().dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true })); });
  expect(handle().getAttribute("aria-valuenow")).toBe("272");
  act(() => { handle().dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true })); });
  expect(handle().getAttribute("aria-valuenow")).toBe("480");
  act(() => { handle().dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true })); });
  expect(handle().getAttribute("aria-valuenow")).toBe("480");
  act(() => { handle().dispatchEvent(new KeyboardEvent("keydown", { key: "Home", bubbles: true })); });
  expect(handle().getAttribute("aria-valuenow")).toBe("200");
  expect(localStorage.getItem("bridge.agent-fleet.history.width")).toBe("200");
  act(() => root.unmount());
  root = createRoot(host);
  await mountFleet();
  expect(handle().getAttribute("aria-valuenow")).toBe("200");
});
it("drags the rail edge, resets on double click, and folds when dragged past its narrowest", async () => {
  await mountFleet();
  pointer(handle(), "pointerdown", 256);
  pointer(handle(), "pointermove", 356);
  expect(handle().getAttribute("aria-valuenow")).toBe("356");
  pointer(handle(), "pointerup", 356);
  expect(document.body.style.cursor).toBe("");
  act(() => { handle().dispatchEvent(new MouseEvent("dblclick", { bubbles: true })); });
  expect(handle().getAttribute("aria-valuenow")).toBe("256");
  pointer(handle(), "pointerdown", 256);
  pointer(handle(), "pointermove", 100);
  expect(rail()).toBeNull();
  expect(localStorage.getItem("bridge.agent-fleet.history")).toBe("hidden");
  // Reopening lands at the width the fold started from.
  act(() => historyToggle().click());
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
  expect(handle().getAttribute("aria-valuenow")).toBe("256");
});
it("folds and unfolds the history rail on each toggle request (⌘B)", async () => {
  await mountFleet({ historyToggleRequest: 0 });
  expect(rail()).not.toBeNull();
  await mountFleet({ historyToggleRequest: 1 });
  expect(rail()).toBeNull();
  await mountFleet({ historyToggleRequest: 2 });
  expect(rail()).not.toBeNull();
});
