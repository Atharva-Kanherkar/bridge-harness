// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { bridgeApi, watchDaemonConnection } from "./api";
import { getDaemonConnection, reportWebDaemonStatus, resetDaemonConnection } from "./daemonConnection";
import { setActiveWebDaemon, type WebDaemonClient, type WebDaemonStatus } from "./webDaemon";

const invoke = vi.hoisted(() => vi.fn());
const listen = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({ invoke }));
vi.mock("@tauri-apps/api/event", () => ({ listen, emit: vi.fn() }));

// The exact string src-tauri/src/daemon_host.rs returns from DaemonProxy::call_within.
const NOT_REACHABLE = "The Bridge daemon is not reachable; still reconnecting";
const health = { ok: true, adapters: [], version: "daemon" };

type TauriHandler = (event: { payload: unknown }) => void;
const events = new Map<string, TauriHandler>();
const asTauri = () => { (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {}; };

beforeEach(() => {
  resetDaemonConnection();
  events.clear();
  invoke.mockReset();
  listen.mockReset();
  listen.mockImplementation(async (name: string, handler: TauriHandler) => { events.set(name, handler); return () => events.delete(name); });
});
afterEach(() => {
  vi.useRealTimers();
  delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
  setActiveWebDaemon(undefined);
});

describe("daemon connection on the desktop", () => {
  it("an unreachable failure sets reconnecting and the next success clears it", async () => {
    asTauri();
    invoke.mockRejectedValueOnce(NOT_REACHABLE).mockResolvedValueOnce(health);
    await expect(bridgeApi.health()).rejects.toBe(NOT_REACHABLE);
    expect(getDaemonConnection()).toBe("reconnecting");
    await bridgeApi.health();
    expect(getDaemonConnection()).toBe("connected");
  });

  it("a failure that is not an unreachable one leaves the state alone", async () => {
    asTauri();
    invoke.mockRejectedValueOnce("No session sess-1");
    await expect(bridgeApi.health()).rejects.toBeTruthy();
    expect(getDaemonConnection()).toBe("connected");
  });

  it("a post-re-attach event sets connected", async () => {
    asTauri();
    const stop = watchDaemonConnection();
    await vi.waitFor(() => expect(events.size).toBe(3));
    invoke.mockRejectedValueOnce(NOT_REACHABLE);
    await bridgeApi.health().catch(() => undefined);
    expect(getDaemonConnection()).toBe("reconnecting");
    events.get("stream-lagged")!({ payload: null });
    expect(getDaemonConnection()).toBe("connected");
    stop();
  });

  it("clears by itself: a health read every few seconds while reconnecting", async () => {
    asTauri();
    vi.useFakeTimers();
    const stop = watchDaemonConnection();
    invoke.mockRejectedValueOnce(NOT_REACHABLE);
    await bridgeApi.health().catch(() => undefined);
    expect(getDaemonConnection()).toBe("reconnecting");
    invoke.mockRejectedValueOnce(NOT_REACHABLE).mockResolvedValue(health);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(getDaemonConnection()).toBe("reconnecting");
    await vi.advanceTimersByTimeAsync(5_000);
    expect(getDaemonConnection()).toBe("connected");
    stop();
  });
});

describe("daemon connection in a browser tab", () => {
  it("maps the client's statuses", () => {
    reportWebDaemonStatus({ state: "reconnecting", reason: "closed" });
    expect(getDaemonConnection()).toBe("reconnecting");
    reportWebDaemonStatus({ state: "connecting" });
    expect(getDaemonConnection()).toBe("reconnecting");
    reportWebDaemonStatus({ state: "refused", message: "unauthorized" });
    expect(getDaemonConnection()).toBe("refused");
    reportWebDaemonStatus({ state: "attached" });
    expect(getDaemonConnection()).toBe("connected");
  });

  it("forwards WebDaemonClient.onStatus", () => {
    const handlers = new Set<(status: WebDaemonStatus) => void>();
    const client = { onStatus: (handler: (status: WebDaemonStatus) => void) => { handlers.add(handler); handler({ state: "connecting" }); return () => handlers.delete(handler); } };
    setActiveWebDaemon(client as unknown as WebDaemonClient);
    const stop = watchDaemonConnection();
    expect(getDaemonConnection()).toBe("connected");
    for (const handler of handlers) handler({ state: "reconnecting", reason: "closed" });
    expect(getDaemonConnection()).toBe("reconnecting");
    stop();
    expect(handlers.size).toBe(0);
  });
});

describe("daemon connection in mock mode", () => {
  it("stays connected", async () => {
    const stop = watchDaemonConnection();
    await bridgeApi.health();
    expect(getDaemonConnection()).toBe("connected");
    expect(invoke).not.toHaveBeenCalled();
    stop();
  });
});
