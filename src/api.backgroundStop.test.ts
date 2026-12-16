import { afterEach, describe, expect, it, vi } from "vitest";
import { bridgeApi } from "./api";

// Contract: testing/feat-stop-background-tasks.md.

const invoke = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({ invoke }));
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("stopping a background task", () => {
  it("calls the Tauri command with the wire parameters", async () => {
    vi.stubGlobal("window", { __TAURI_INTERNALS__: {} });
    invoke.mockReset().mockResolvedValueOnce({ stopped: true });
    expect(await bridgeApi.stopBackgroundTask("chat", "background-task:b1")).toEqual({ stopped: true });
    expect(invoke).toHaveBeenCalledWith("stop_background_task", { sessionId: "chat", itemId: "background-task:b1" });
  });

  it("in mock mode has nothing to stop for a task it never ran", async () => {
    expect(await bridgeApi.stopBackgroundTask("session-1", "nope")).toEqual({ stopped: false });
  });
});
