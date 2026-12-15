// @vitest-environment jsdom
// Contract: testing/feat-terminal-history.md F1, F12 and the mock runtime the
// preview and component tests run on.
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { bridgeApi } from "../api";
import { terminalsByWorkspace, nextShellOrdinal, ranInShell, recentlyClosed, resetTerminalHistoryForTests, resumesConversation, terminalHistoryChanged, terminalTitle, useTerminalHistory } from "./history";
import { mockResetTerminals, mockSeedTerminal } from "./mock";
import type { TerminalRecord } from "./types";

const record = (terminalId: string, overrides: Partial<TerminalRecord> = {}): TerminalRecord => ({
  workspaceId: "w", terminalId, generation: terminalId, title: "Shell", cwd: "/repo", agentId: null, status: "running",
  rows: 24, cols: 80, createdAt: "2026-12-01T00:00:00Z", exitCode: null, historyTruncated: false, ...overrides,
});

beforeEach(() => { mockResetTerminals(); resetTerminalHistoryForTests(); });
afterEach(() => { mockResetTerminals(); resetTerminalHistoryForTests(); });

describe("F1 terminalTitle", () => {
  it("keeps a name the person gave", () => {
    expect(terminalTitle(record("a", { title: "dev server", command: "bun run dev" }), "main")).toBe("dev server");
    expect(terminalTitle(record("a", { agentId: "claude", title: "review bot" }))).toBe("review bot");
  });
  it("names a shell after its first command and the branch", () => {
    expect(terminalTitle(record("a", { command: "cargo test" }), "fix-plain-browser")).toBe("cargo test · fix-plain-browser");
    expect(terminalTitle(record("a", { command: "cargo test" }))).toBe("cargo test");
  });
  it("names an agent terminal after its agent", () => {
    expect(terminalTitle(record("a", { agentId: "claude", title: "claude" }), "main")).toBe("Claude Code");
    expect(terminalTitle(record("a", { agentId: "codex", title: "codex" }))).toBe("Codex");
  });
  // testing/fix-fleet-typed-agents.md F1.
  it("names an agent session after its conversation, typed or launched, unless the person named it", () => {
    const typed = { agentId: "claude", agentStartedAt: "2026-12-15T00:00:00Z", command: "claude --model haiku" };
    expect(terminalTitle(record("a", typed))).toBe("Claude Code");
    expect(terminalTitle(record("a", { ...typed, agentTitle: "WAL file growth" }), "main")).toBe("WAL file growth");
    expect(terminalTitle(record("a", { agentId: "codex", title: "codex", agentTitle: "Retry budgets" }))).toBe("Retry budgets");
    expect(terminalTitle(record("a", { ...typed, title: "my review", agentTitle: "WAL file growth" }))).toBe("my review");
  });
  it("falls back to Shell", () => {
    expect(terminalTitle(record("a"), "main")).toBe("Shell");
  });
  it("offers Resume only for agents that resume", () => {
    expect(resumesConversation(record("a", { agentId: "claude" }))).toBe(true);
    expect(resumesConversation(record("a", { agentId: "codex" }))).toBe(true);
    expect(resumesConversation(record("a", { agentId: "opencode" }))).toBe(false);
    expect(resumesConversation(record("a"))).toBe(false);
  });
  it("knows a shell an agent was typed into from a terminal that is the agent", () => {
    expect(ranInShell(record("a"))).toBe(true);
    expect(ranInShell(record("a", { agentId: "claude", agentStartedAt: "2026-12-15T00:00:00Z" }))).toBe(true);
    expect(ranInShell(record("a", { agentId: "claude", title: "claude" }))).toBe(false);
  });
});

describe("grouping and ids", () => {
  it("groups every terminal by workspace, open before closed, newest first", () => {
    const groups = terminalsByWorkspace([
      record("shell", { command: "bun run dev", lastActiveAt: "2026-12-08T00:00:00Z" }),
      record("closed-shell", { status: "closed", closedAt: "2026-12-09T00:00:00Z", lastActiveAt: "2026-12-09T00:00:00Z" }),
      record("old-agent", { agentId: "claude", status: "exited", lastActiveAt: "2026-12-02T00:00:00Z" }),
      record("closed-agent", { agentId: "codex", status: "closed", lastActiveAt: "2026-12-07T00:00:00Z" }),
      record("other", { workspaceId: "x" }),
    ]);
    expect(groups.get("w")!.map(r => r.terminalId)).toEqual(["shell", "old-agent", "closed-shell", "closed-agent"]);
    expect(groups.get("x")!.map(r => r.terminalId)).toEqual(["other"]);
  });
  it("lists a workspace's closed terminals by close time", () => {
    const closed = recentlyClosed([
      record("a", { status: "closed", closedAt: "2026-12-02T00:00:00Z" }),
      record("b", { status: "closed", closedAt: "2026-12-08T00:00:00Z" }),
      record("c", { status: "running" }),
      record("d", { status: "closed", workspaceId: "x" }),
    ], "w");
    expect(closed.map(r => r.terminalId)).toEqual(["b", "a"]);
  });
  it("allocates past every stored shell id", () => {
    expect(nextShellOrdinal(["t1", "t7", "uuid-like", "t3"])).toBe(8);
    expect(nextShellOrdinal([], 4)).toBe(5);
    expect(nextShellOrdinal(["t2"], 9)).toBe(10);
  });
});

describe("mock runtime", () => {
  it("keeps closed terminals, reopens and deletes them", async () => {
    await bridgeApi.createTerminal({ workspaceId: "w", terminalId: "t1", chatId: "chat-1" });
    await bridgeApi.closeTerminal("w", "t1");
    expect((await bridgeApi.terminalWorkspace("w")).terminals).toEqual([]);
    const [closed] = await bridgeApi.listTerminalHistory();
    expect(closed).toMatchObject({ terminalId: "t1", status: "closed", chatId: "chat-1" });
    expect((await bridgeApi.reopenTerminal("w", "t1")).status).toBe("exited");
    expect((await bridgeApi.terminalWorkspace("w")).terminals).toHaveLength(1);
    await bridgeApi.deleteTerminalHistory("w", "t1");
    expect(await bridgeApi.listTerminalHistory()).toEqual([]);
  });
});

describe("F12 one shared list", () => {
  it("reads again when anything announces a change", async () => {
    const seen: TerminalRecord[][] = [];
    function Probe() { seen.push(useTerminalHistory()); return null; }
    const host = document.createElement("div");
    const root = createRoot(host);
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    await act(async () => { root.render(createElement(Probe)); });
    await act(async () => { await Promise.resolve(); });
    expect(seen.at(-1)).toEqual([]);
    mockSeedTerminal(record("t1", { command: "ls" }));
    await act(async () => { terminalHistoryChanged(); await new Promise(resolve => setTimeout(resolve, 0)); });
    expect(seen.at(-1)!.map(r => r.terminalId)).toEqual(["t1"]);
    act(() => root.unmount());
  });
});
