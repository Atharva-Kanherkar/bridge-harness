// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { mockResolveSettings, mockSaveDefaults } from "./chatDefaultsMock";
import type { AdapterDescriptor, BridgeState } from "./types";

const state = { projects: [{ id: "p", name: "P" }], workspaces: [{ id: "w", projectId: "p" }], sessions: [], events: [] } as unknown as BridgeState;
const codex = (sandboxModes?: AdapterDescriptor["sandboxModes"]) => ({ id: "codex", label: "Codex", available: true, defaultModel: null, models: [], ...(sandboxModes ? { sandboxModes } : {}) }) as unknown as AdapterDescriptor;
const resolve = (adapter: AdapterDescriptor, overrides = {}) => mockResolveSettings(state, [adapter], [], { workspaceId: "w", overrides, expectedRevision: null });

afterEach(() => localStorage.clear());

describe("mock chat access default", () => {
  it("starts a chat nobody chose access for with Full access", () => {
    const settings = resolve(codex(["read_only", "workspace_write", "danger_full_access"]));
    expect(settings.access).toBe("full");
    expect(settings.sources.access).toBe("default");
    expect(resolve(codex()).access).toBe("full");
  });
  it("falls back to Ask on a harness that cannot enforce Full access", () => {
    expect(resolve(codex(["workspace_write"])).access).toBe("ask");
  });
  it("keeps an explicit Ask from the chat or a saved default", () => {
    expect(resolve(codex(), { access: "ask" }).access).toBe("ask");
    mockSaveDefaults(state, { projectId: null, expectedRevision: 0, defaults: { access: "ask" } });
    const settings = resolve(codex());
    expect(settings.access).toBe("ask");
    expect(settings.sources.access).toBe("application");
  });
});
