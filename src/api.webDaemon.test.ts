import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { backendMode, bridgeApi } from "./api";
import { setActiveWebDaemon, type WebDaemonClient } from "./webDaemon";
import type { AgentEvent } from "./types";
import type { MenuBarSettings } from "./protocol/generated/protocol";

const invoke = vi.hoisted(() => vi.fn());
const listen = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({ invoke }));
vi.mock("@tauri-apps/api/event", () => ({ listen, emit: vi.fn() }));

/** A stand-in for the WebSocket pool: records calls, lets the test publish. */
function fakeDaemon(answer: (method: string, params: unknown) => unknown) {
  const listeners = new Map<string, Set<(payload: unknown) => void>>();
  const statusListeners = new Set<(status: { state: string }) => void>();
  let status = { state: "connecting" };
  const client = {
    onStatus: (handler: (next: { state: string }) => void) => { statusListeners.add(handler); handler(status); return () => statusListeners.delete(handler); },
    call: vi.fn(async (method: string, params?: unknown) => answer(method, params)),
    subscribe: vi.fn((name: string, handler: (payload: unknown) => void) => {
      if (!listeners.has(name)) listeners.set(name, new Set());
      listeners.get(name)!.add(handler);
      return () => listeners.get(name)!.delete(handler);
    }),
  };
  const publish = (name: string, payload: unknown) => { for (const handler of listeners.get(name) ?? []) handler(payload); };
  const setStatus = (next: string) => { status = { state: next }; for (const handler of statusListeners) handler(status); };
  return { client, publish, setStatus, pin: () => setActiveWebDaemon(client as unknown as WebDaemonClient) };
}

beforeEach(() => { invoke.mockReset(); listen.mockReset(); });
afterEach(() => setActiveWebDaemon(undefined));

describe("api.ts over a web daemon", () => {
  it("counts an Inbox read as viewing only when the pane says so", async () => {
    const daemon = fakeDaemon(() => ({ items: [], includeReadMentions: false, unreadCount: 0, poll: [] }));
    daemon.pin();
    await bridgeApi.connectorInbox();
    await bridgeApi.connectorInbox(undefined, true);
    expect(daemon.client.call.mock.calls).toEqual([
      ["connectors/connector_inbox", { limit: null, viewing: false }],
      ["connectors/connector_inbox", { limit: null, viewing: true }],
    ]);
  });

  it("routes calls to the daemon instead of mock data", async () => {
    const daemon = fakeDaemon(method => (method === "health/health" ? { ok: true, adapters: [], version: "daemon" } : null));
    daemon.pin();
    expect(backendMode()).toBe("web");
    const health = await bridgeApi.health();
    expect(health.version).toBe("daemon");
    expect(daemon.client.call).toHaveBeenCalledWith("health/health", undefined);
    expect(invoke).not.toHaveBeenCalled();
  });

  it("forwards params verbatim", async () => {
    const daemon = fakeDaemon(() => ({ workspaces: [], sessions: [] }));
    daemon.pin();
    await bridgeApi.workspaceChanges("w1");
    expect(daemon.client.call).toHaveBeenCalledWith("workspaces/workspace_changes", { workspaceId: "w1" });
  });

  it("subscribes protocol notifications on the daemon", async () => {
    const daemon = fakeDaemon(() => null);
    daemon.pin();
    const changed = vi.fn();
    const off = await bridgeApi.onStateChanged(changed);
    daemon.publish("state-changed", null);
    daemon.publish("state-changed", { scope: "sessions" });
    daemon.publish("state-changed", { scope: "config" });
    daemon.publish("state-changed", { scope: "future-scope" });
    expect(changed.mock.calls).toEqual([[undefined], ["sessions"], ["config"], [undefined]]);
    off();
    daemon.publish("state-changed", null);
    expect(changed).toHaveBeenCalledTimes(4);
    expect(listen).not.toHaveBeenCalled();
  });

  it("takes single agent-event frames, in order", async () => {
    const daemon = fakeDaemon(() => null);
    daemon.pin();
    const seen: number[] = [];
    await bridgeApi.onAgentEvent(event => seen.push(event.id));
    const frame = (id: number) => ({ id, sessionId: "s", kind: "assistant.delta", providerMeta: {} }) as unknown as AgentEvent;
    daemon.publish("agent-event", frame(1));
    daemon.publish("agent-event", frame(2));
    expect(seen).toEqual([1, 2]);
    expect(daemon.client.subscribe).toHaveBeenCalledWith("agent-event", expect.any(Function));
  });

  it("saves menu-bar settings and relays the hint locally, without Tauri", async () => {
    const settings = { enabled: true } as unknown as MenuBarSettings;
    const daemon = fakeDaemon((_method, params) => (params as { settings: MenuBarSettings }).settings);
    daemon.pin();
    const hinted = vi.fn();
    const off = await bridgeApi.onMenuBarSettingsChanged(hinted);
    await expect(bridgeApi.saveMenuBarSettings(settings)).resolves.toEqual(settings);
    expect(hinted).toHaveBeenCalledTimes(1);
    off();
    expect(listen).not.toHaveBeenCalled();
  });

  it("keeps shell-only channels silent in a browser", async () => {
    fakeDaemon(() => null).pin();
    const off = await bridgeApi.onMenuCommand(() => undefined);
    off();
    await bridgeApi.revealMainWindow();
    expect(listen).not.toHaveBeenCalled();
  });

  it("reports every attachment, but not to a subscriber that arrives attached", () => {
    const daemon = fakeDaemon(() => null);
    daemon.pin();
    const attached = vi.fn();
    const off = bridgeApi.onBackendAttached(attached);
    expect(attached).not.toHaveBeenCalled();
    daemon.setStatus("attached");
    daemon.setStatus("reconnecting");
    daemon.setStatus("attached");
    expect(attached).toHaveBeenCalledTimes(2);
    const late = vi.fn();
    bridgeApi.onBackendAttached(late);
    expect(late).not.toHaveBeenCalled();
    off();
    daemon.setStatus("attached");
    expect(attached).toHaveBeenCalledTimes(2);
  });

  it("never reports attachment without a web daemon", () => {
    setActiveWebDaemon(null);
    const attached = vi.fn();
    bridgeApi.onBackendAttached(attached)();
    expect(attached).not.toHaveBeenCalled();
  });

  it("is mock mode with no daemon configured", async () => {
    setActiveWebDaemon(null);
    expect(backendMode()).toBe("mock");
    const health = await bridgeApi.health();
    expect(health.adapters.length).toBeGreaterThan(0);
    expect(invoke).not.toHaveBeenCalled();
  });
});

describe("notes database methods over a web daemon", () => {
  it("call their wire methods with the params as given", async () => {
    const daemon = fakeDaemon(() => ({}));
    daemon.pin();
    await bridgeApi.createDatabase({ title: "Books" });
    await bridgeApi.updateDatabaseSchema({ id: "db", changes: [{ op: "delete", propertyId: "p" }] });
    await bridgeApi.saveDatabaseView({ databaseId: "db", view: { name: "Top", type: "list" } });
    await bridgeApi.deleteDatabaseView({ databaseId: "db", viewId: "v" });
    await bridgeApi.queryDatabase({ databaseId: "db", limit: 10 });
    expect(daemon.client.call.mock.calls.map(([method]) => method)).toEqual(["notes/create_database", "notes/update_schema", "notes/save_view", "notes/delete_view", "notes/query_database"]);
    expect(daemon.client.call).toHaveBeenCalledWith("notes/query_database", { databaseId: "db", limit: 10 });
  });
});

