import { afterEach, describe, expect, it } from "vitest";
import type { AcpRegistryEntry } from "./protocol/generated/protocol";
import {
  filterRegistryEntries, mockAcpRegistry, registryAgentIcon, registryAgentName, registryIconAllowed,
  registryNeedsRefresh, registryRowState, rememberRegistryAgents, resetRegistryAgents,
} from "./acpRegistry";
import { harnessLabel } from "./utils";

const entry = (overrides: Partial<AcpRegistryEntry>): AcpRegistryEntry => ({
  id: "agent", name: "Agent", version: "1.0.0", description: "", authors: [], license: "MIT",
  distributions: ["binary"], installMethod: "binary", delisted: false, ...overrides,
});

afterEach(resetRegistryAgents);

describe("registry agents", () => {
  it("remembers installed agents' names and logos, never a built-in's", () => {
    rememberRegistryAgents(mockAcpRegistry);
    expect(registryAgentName("gemini")).toBe("Gemini CLI");
    expect(registryAgentIcon("gemini")).toMatch(/^data:image\/svg\+xml;base64,/);
    // Claude keeps its own drawn mark and label.
    expect(registryAgentName("claude-acp")).toBeUndefined();
    expect(harnessLabel("gemini")).toBe("Gemini CLI");
    expect(harnessLabel("amp-acp")).toBe("Amp");
    expect(harnessLabel("claude")).toBe("Claude");
  });

  it("only accepts daemon-provided SVG data URLs as logos", () => {
    expect(registryIconAllowed("data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=")).toBe(true);
    expect(registryIconAllowed("https://cdn.agentclientprotocol.com/registry/v1/latest/gemini.svg")).toBe(false);
    expect(registryIconAllowed("data:text/html;base64,PHNjcmlwdD4=")).toBe(false);
    rememberRegistryAgents({ agents: [entry({ id: "evil", name: "Evil", icon: "javascript:alert(1)" })] });
    expect(registryAgentIcon("evil")).toBeUndefined();
    expect(registryAgentName("evil")).toBe("Evil");
  });

  it("decides each row's action in one place", () => {
    expect(registryRowState(entry({ builtIn: "claude" }))).toBe("built_in");
    expect(registryRowState(entry({}))).toBe("available");
    expect(registryRowState(entry({ installMethod: null }))).toBe("unsupported");
    const installed = { version: "1.0.0", distribution: "binary", installedAt: "", updateAvailable: false, signInMethods: [] };
    expect(registryRowState(entry({ installed }))).toBe("installed");
    expect(registryRowState(entry({ installed: { ...installed, updateAvailable: true } }))).toBe("update");
    expect(registryRowState(entry({ installed, operation: { kind: "sign_in", running: true } }))).toBe("working");
  });

  it("searches name, id, description and authors, installed first", () => {
    const all = mockAcpRegistry.agents;
    expect(filterRegistryEntries(all, "google").map(item => item.id)).toEqual(["gemini", "antigravity-acp"]);
    expect(filterRegistryEntries(all, "BLOCK").map(item => item.id)).toEqual(["goose"]);
    const ordered = filterRegistryEntries(all, "").map(item => item.id);
    expect(ordered[0]).toBe("gemini");
    expect(ordered.at(-1)).toBe("claude-acp");
  });

  it("refreshes a catalog that is missing or older than six hours", () => {
    const now = Date.parse("2026-12-01T12:00:00Z");
    expect(registryNeedsRefresh({ agents: [], stale: false }, now)).toBe(true);
    expect(registryNeedsRefresh({ agents: [], stale: false, fetchedAt: "2026-12-01T10:00:00Z" }, now)).toBe(false);
    expect(registryNeedsRefresh({ agents: [], stale: false, fetchedAt: "2026-12-01T05:00:00Z" }, now)).toBe(true);
  });
});
