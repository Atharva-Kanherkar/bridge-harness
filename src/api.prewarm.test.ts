// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { bridgeApi } from "./api";
import { setActiveWebDaemon, type WebDaemonClient } from "./webDaemon";

const invoke = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({ invoke }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(), emit: vi.fn() }));

/** A web daemon that answers every call with `answer`. */
function pinDaemon(answer: (method: string, params: unknown) => Promise<unknown>) {
  const client = {
    onStatus: (handler: (status: { state: string }) => void) => { handler({ state: "connected" }); return () => {}; },
    call: vi.fn(answer),
    subscribe: vi.fn(() => () => {}),
  };
  setActiveWebDaemon(client as unknown as WebDaemonClient);
  return client;
}

const draft = { workspaceId: null, overrides: {}, expectedRevision: { application: 1, project: 0 } };

afterEach(() => setActiveWebDaemon(undefined));

describe("chat prewarm bindings", () => {
  it("forwards the prewarm and cancel calls to the daemon", async () => {
    const daemon = pinDaemon(async method => method === "sessions/prewarm_chat"
      ? { reservedId: "r-1", outcome: "warming" }
      : { cancelled: true });
    await expect(bridgeApi.prewarmChat({ ...draft, speed: "fast" })).resolves.toEqual({ reservedId: "r-1", outcome: "warming" });
    await expect(bridgeApi.cancelChatPrewarm("r-1")).resolves.toEqual({ cancelled: true });
    expect(daemon.call.mock.calls).toEqual([
      ["sessions/prewarm_chat", { ...draft, speed: "fast" }],
      ["sessions/cancel_chat_prewarm", { reservedId: "r-1" }],
    ]);
  });

  // PR5: a 1.94 daemon has neither method.
  it("resolves skipped, marked unsupported, when the daemon has no such method", async () => {
    const missing = JSON.stringify({ code: -32601, kind: "method_not_found", message: "unknown method sessions/prewarm_chat" });
    pinDaemon(async () => { throw missing; });
    await expect(bridgeApi.prewarmChat(draft)).resolves.toEqual({ outcome: "skipped", reason: "unavailable", unsupported: true });
    await expect(bridgeApi.cancelChatPrewarm("r-1")).resolves.toEqual({ cancelled: false });
  });

  it("tells the host about typing, and reports a host without the method", async () => {
    const daemon = pinDaemon(async () => null);
    await expect(bridgeApi.warmChat("s-1")).resolves.toBe(true);
    expect(daemon.call.mock.calls).toEqual([["sessions/warm_chat", { sessionId: "s-1" }]]);
    pinDaemon(async () => { throw JSON.stringify({ code: -32000, kind: "internal", message: "boom" }); });
    await expect(bridgeApi.warmChat("s-1")).resolves.toBe(true);
    pinDaemon(async () => { throw JSON.stringify({ code: -32601, kind: "method_not_found", message: "unknown method sessions/warm_chat" }); });
    await expect(bridgeApi.warmChat("s-1")).resolves.toBe(false);
  });

  it("resolves skipped on any other failure, without the unsupported mark", async () => {
    pinDaemon(async () => { throw JSON.stringify({ code: -32000, kind: "internal", message: "boom" }); });
    await expect(bridgeApi.prewarmChat(draft)).resolves.toEqual({ outcome: "skipped", reason: "unavailable" });
  });

  it("answers skipped in mock mode, and the mock create never sees a reserved id", async () => {
    await expect(bridgeApi.prewarmChat(draft)).resolves.toEqual({ outcome: "skipped", reason: "unavailable" });
    await expect(bridgeApi.cancelChatPrewarm("r-1")).resolves.toEqual({ cancelled: false });
    const created = await bridgeApi.createConfiguredChatSession({ ...draft, title: null, expectedRevision: (await bridgeApi.resolveChatSettings({ workspaceId: null, overrides: {}, expectedRevision: null })).revision, reservedId: "r-1" });
    expect(created.session.id).not.toBe("r-1");
    expect(invoke).not.toHaveBeenCalled();
  });
});
