// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { bridgeApi, watchDaemonConnection } from "./api";
import {
  getDaemonConnection, getDaemonRefusal, reportDaemonCallFailure, reportWebDaemonStatus, resetDaemonConnection,
  subscribeDaemonConnection,
} from "./daemonConnection";
import { setActiveWebDaemon, type WebDaemonClient, type WebDaemonStatus } from "./webDaemon";

const invoke = vi.hoisted(() => vi.fn());
const listen = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({ invoke }));
vi.mock("@tauri-apps/api/event", () => ({ listen, emit: vi.fn() }));

// The exact strings src-tauri/src/daemon_host.rs returns from DaemonProxy::call_within.
const NOT_REACHABLE = "The Bridge daemon is not reachable; still reconnecting";
const CONNECTION_LOST = "The Bridge daemon connection was lost; reconnecting";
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
  it("a link-down failure sets reconnecting and the next success clears it", async () => {
    asTauri();
    invoke.mockRejectedValueOnce(NOT_REACHABLE).mockResolvedValueOnce(health);
    await expect(bridgeApi.health()).rejects.toBe(NOT_REACHABLE);
    expect(getDaemonConnection()).toBe("reconnecting");
    await bridgeApi.health();
    expect(getDaemonConnection()).toBe("connected");
  });

  it("the connection-lost reply raises it too, even inside an envelope", async () => {
    asTauri();
    invoke.mockRejectedValueOnce(JSON.stringify({ code: 1, kind: null, message: CONNECTION_LOST }));
    await bridgeApi.health().catch(() => undefined);
    expect(getDaemonConnection()).toBe("reconnecting");
  });

  it.each([
    "Broken pipe (os error 32)",
    "Structured adapter session is not running",
    "docker daemon is not running",
    "No session sess-1",
  ])("%s leaves the state alone", async message => {
    asTauri();
    invoke.mockRejectedValueOnce(message);
    await bridgeApi.health().catch(() => undefined);
    expect(getDaemonConnection()).toBe("connected");
  });

  it("a late failure cannot undo a newer success", async () => {
    asTauri();
    let failSlow!: (reason: string) => void;
    invoke.mockImplementationOnce(() => new Promise((_resolve, reject) => { failSlow = reject; }));
    const slow = bridgeApi.health().catch(() => undefined);
    await vi.waitFor(() => expect(invoke).toHaveBeenCalledTimes(1));
    invoke.mockResolvedValueOnce(health);
    await bridgeApi.health();
    failSlow(NOT_REACHABLE);
    await slow;
    expect(getDaemonConnection()).toBe("connected");
  });

  it("a throwing listener never turns an answered call into a rejection", async () => {
    asTauri();
    invoke.mockRejectedValueOnce(NOT_REACHABLE).mockResolvedValueOnce(health);
    await bridgeApi.health().catch(() => undefined);
    subscribeDaemonConnection(() => { throw new Error("broken subscriber"); });
    await expect(bridgeApi.health()).resolves.toMatchObject({ version: "daemon" });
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

  it("never starts a probe while one is still waiting", async () => {
    asTauri();
    vi.useFakeTimers();
    const stop = watchDaemonConnection();
    invoke.mockRejectedValueOnce(NOT_REACHABLE);
    await bridgeApi.health().catch(() => undefined);
    invoke.mockClear();
    invoke.mockImplementation(() => new Promise(() => undefined));
    await vi.advanceTimersByTimeAsync(15_000);
    expect(invoke).toHaveBeenCalledTimes(1);
    stop();
  });

  it("stop() ends the interval and removes the listeners", async () => {
    asTauri();
    vi.useFakeTimers();
    const stop = watchDaemonConnection();
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(1);
    expect(events.size).toBe(3);
    stop();
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(0);
    expect(events.size).toBe(0);
  });
});

describe("daemon connection in a browser tab", () => {
  it("maps the client's statuses", () => {
    reportWebDaemonStatus({ state: "reconnecting", reason: "closed" });
    expect(getDaemonConnection()).toBe("reconnecting");
    reportWebDaemonStatus({ state: "connecting" });
    expect(getDaemonConnection()).toBe("reconnecting");
    reportWebDaemonStatus({ state: "attached" });
    expect(getDaemonConnection()).toBe("connected");
  });

  it("carries the refusal cause, and only an attached connection clears a refusal", () => {
    reportWebDaemonStatus({ state: "refused", message: "no", cause: "incompatible_protocol" });
    expect(getDaemonConnection()).toBe("refused");
    expect(getDaemonRefusal()).toBe("incompatible_protocol");
    reportWebDaemonStatus({ state: "reconnecting", reason: "closed" });
    reportDaemonCallFailure(NOT_REACHABLE);
    expect(getDaemonConnection()).toBe("refused");
    reportWebDaemonStatus({ state: "attached" });
    expect(getDaemonConnection()).toBe("connected");
    expect(getDaemonRefusal()).toBeNull();
  });

  it("forwards WebDaemonClient.onStatus and makes no timer", () => {
    vi.useFakeTimers();
    const handlers = new Set<(status: WebDaemonStatus) => void>();
    const client = { onStatus: (handler: (status: WebDaemonStatus) => void) => { handlers.add(handler); handler({ state: "connecting" }); return () => handlers.delete(handler); } };
    setActiveWebDaemon(client as unknown as WebDaemonClient);
    const stop = watchDaemonConnection();
    expect(vi.getTimerCount()).toBe(0);
    expect(getDaemonConnection()).toBe("connected");
    for (const handler of handlers) handler({ state: "reconnecting", reason: "closed" });
    expect(getDaemonConnection()).toBe("reconnecting");
    stop();
    expect(handlers.size).toBe(0);
  });
});

describe("daemon connection in mock mode", () => {
  it("stays connected and makes no timer or listener", async () => {
    vi.useFakeTimers();
    const stop = watchDaemonConnection();
    await bridgeApi.health();
    expect(getDaemonConnection()).toBe("connected");
    expect(invoke).not.toHaveBeenCalled();
    expect(listen).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    stop();
  });
});
