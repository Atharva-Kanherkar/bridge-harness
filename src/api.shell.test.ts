import { afterEach, describe, expect, it, vi } from "vitest";
import { bridgeApi } from "./api";
import { readWireKind } from "./transcript/wire";
import type { AgentEvent } from "./types";

// Contract: testing/feat-composer-shell-mode.md.

const invoke = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({ invoke }));
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("shell commands", () => {
  it("call the Tauri commands with the wire parameters", async () => {
    vi.stubGlobal("window", { __TAURI_INTERNALS__: {} });
    invoke.mockReset().mockResolvedValueOnce({ itemId: "shell-1" }).mockResolvedValueOnce({ stopped: true });
    expect(await bridgeApi.runShellCommand("chat", "git status")).toEqual({ itemId: "shell-1" });
    expect(invoke).toHaveBeenCalledWith("run_shell_command", { sessionId: "chat", command: "git status" });
    expect(await bridgeApi.stopShellCommand("chat", "shell-1")).toEqual({ stopped: true });
    expect(invoke).toHaveBeenCalledWith("stop_shell_command", { sessionId: "chat", itemId: "shell-1" });
  });

  it("in mock mode record a person's run as command events, one run at a time", async () => {
    vi.useFakeTimers();
    const seen: AgentEvent[] = [];
    const unlisten = await bridgeApi.onAgentEvent(event => seen.push(event));
    try {
      const { itemId } = await bridgeApi.runShellCommand("session-1", "git status");
      await expect(bridgeApi.runShellCommand("session-1", "ls")).rejects.toThrow(/still running/);
      await vi.advanceTimersByTimeAsync(500);
      const mine = seen.filter(event => event.itemId === itemId);
      expect(mine.map(event => readWireKind(event.kind))).toEqual(["command.started", "command.completed"]);
      expect(mine.every(event => event.data.origin === "person")).toBe(true);
      expect(mine[1].data.exitCode).toBe(0);
      expect(await bridgeApi.stopShellCommand("session-1", itemId)).toEqual({ stopped: false });
    } finally {
      unlisten();
    }
  });
});
