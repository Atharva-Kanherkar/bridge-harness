import { afterEach, describe, expect, it } from "vitest";
import type { AcpRegistryEntry } from "./protocol/generated/protocol";
import {
  BUILT_IN_HARNESSES, busyLabel, filterRegistryEntries, mockAcpRegistry, registryAgentIcon, registryAgentName,
  registryIconAllowed, registryNeedsRefresh, registryRowState, rememberRegistryAgents, resetRegistryAgents,
  safeSourceUrl, signInSummary,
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
    // Bridge updates an added agent itself, so a listed newer version adds no row state.
    expect(registryRowState(entry({ installed: { ...installed, updateAvailable: true } }))).toBe("installed");
    expect(registryRowState(entry({ installed, operation: { kind: "sign_in", running: true } }))).toBe("working");
    expect(registryRowState(entry({ installed: { ...installed, problem: "Agent did not answer" } }))).toBe("broken");
    // An available update fixes a broken install too, so it is what is offered.
    expect(registryRowState(entry({ installed: { ...installed, problem: "x", updateAvailable: true } }))).toBe("broken");
  });

  it("names the control a running operation started, never narrates it", () => {
    const installed = { version: "1.0.0", distribution: "binary", installedAt: "", updateAvailable: false, signInMethods: [] };
    expect(busyLabel(entry({}), "install")).toBe("Add");
    expect(busyLabel(entry({ version: "2.0.0", installed }), "update")).toBe("Updating to 2.0.0");
    expect(busyLabel(entry({ installed }), "update")).toBe("Reinstalling");
    expect(busyLabel(entry({ installed }), "sign_in")).toBe("Sign in");
    expect(busyLabel(entry({ installed }), "remove")).toBe("Remove");
  });

  it("links a source only over plain HTTP(S)", () => {
    expect(safeSourceUrl("https://github.com/block/goose")).toBe("https://github.com/block/goose");
    for (const hostile of ["javascript:alert(1)", "file:///etc/passwd", "data:text/html,x", "mailto:a@b.c", "https://x.y/ javascript:1", "", null, undefined]) {
      expect(safeSourceUrl(hostile)).toBeNull();
    }
  });

  it("says what signing in takes, from what the agent offers", () => {
    const agent = { id: "oauth", name: "Log in", kind: "agent" as const, terminal: false };
    const key = { id: "key", name: "API key", kind: "env_var" as const, terminal: false, variables: ["AGENT_API_KEY"] };
    const unnamed = { id: "key", name: "API key", kind: "env_var" as const, terminal: false, variables: [] };
    expect(signInSummary("Gemini CLI", [])).toBeNull();
    expect(signInSummary("Gemini CLI", [agent])).toBe("Signs in with Gemini CLI's own flow. Bridge never sees the credential.");
    expect(signInSummary("Qwen", [key])).toBe("Qwen reads its key from AGENT_API_KEY. Set it in your environment and restart Bridge.");
    expect(signInSummary("Qwen", [unnamed])).toBe("Qwen reads its key from API key. Set it in your environment and restart Bridge.");
    expect(signInSummary("Qwen", [agent, key])).toContain("It can also read AGENT_API_KEY from your environment.");
    expect(signInSummary("Qwen", [agent, key])).not.toMatch(/^Or /);
  });

  it("knows which harness ids Bridge ships", () => {
    for (const id of ["claude", "codex", "cursor", "grok", "opencode", "pi", "bridge"]) expect(BUILT_IN_HARNESSES.has(id)).toBe(true);
    expect(BUILT_IN_HARNESSES.has("gemini")).toBe(false);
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
