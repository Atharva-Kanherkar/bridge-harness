// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const listen = vi.hoisted(() => vi.fn(async () => () => undefined));
vi.mock("@tauri-apps/api/event", () => ({ listen }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: async () => ({}) }));

import { bridgeApi } from "./api";

beforeEach(() => {
  (window as typeof window & { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ = {};
});
afterEach(() => {
  window.history.replaceState(null, "", "/");
  vi.clearAllMocks();
});

// The shell sends a machine's events to the windows about that machine. A
// listener that does not name its window would hear every machine's.
it.each([["/", "main"], ["/?window=meter", "meter"]])("listens to daemon events as its own window: %s", async (url, target) => {
  window.history.replaceState(null, "", url);
  await bridgeApi.onAccountUsage(() => undefined);
  await bridgeApi.onAgentEvent(() => undefined);
  expect(listen).toHaveBeenCalledWith("account-usage", expect.any(Function), { target });
  expect(listen).toHaveBeenCalledWith("agent-event-batch", expect.any(Function), { target });
});
