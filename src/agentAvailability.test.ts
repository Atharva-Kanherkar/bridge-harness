// Every sentence a Codex, Claude Code or OpenCode descriptor gives for why it
// cannot start comes from one shared fixture, the same one the Rust tests
// check the backend builds. Here each one goes through what the screens use
// to show it: it must come back whole, path and version included, because the
// path names the node to replace and the version names the Codex to upgrade.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { isCodexVersionError } from "./codexUpdate";
import { agentAvailabilitySentence, describeError, friendlyError, unavailableHarnessText } from "./errors";
import { agentCannotStart, agentUnavailableKind, withTurnedOffAgents } from "./agentAvailability";
import { applyMockAgents, MOCK_AGENT_STATES } from "./api";
import type { AdapterDescriptor, Health, UnavailableKind } from "./types";
import type { ManagedAgentList } from "./protocol/generated/protocol";

type Reason = { agent: string; label: string; kind: UnavailableKind; text: string; example: { path?: string; version?: string } };
const fixture = JSON.parse(readFileSync(new URL("../testing/fixtures/agent-availability/reasons.json", import.meta.url), "utf8")) as { reasons: Record<string, Reason> };

/** The fixture sentence with its example path and version filled in. */
function sentence(reason: Reason): string {
  return reason.text.replace("{path}", reason.example.path ?? "").replace("{version}", reason.example.version ?? "");
}

const reasons = Object.entries(fixture.reasons).map(([key, reason]) => ({ key, reason, text: sentence(reason) }));

describe("agent availability sentences", () => {
  it("covers every agent and fills every placeholder", () => {
    expect(new Set(reasons.map(({ reason }) => reason.agent))).toEqual(new Set(["codex", "claude", "opencode"]));
    for (const { key, text } of reasons) expect(text, key).not.toMatch(/[{}]/);
  });

  it.each(reasons)("friendlyError returns $key unchanged", ({ text }) => {
    expect(agentAvailabilitySentence(text)).toBe(text);
    expect(friendlyError(text, "fallback")).toBe(text);
    // Through the error alert, a start refusal reads the same.
    expect(describeError(text).message).toBe(text);
    // And through an RPC error envelope or a BridgeError prefix.
    expect(friendlyError(JSON.stringify({ code: 1001, kind: "invalid", message: text }))).toBe(text);
    expect(friendlyError(new Error(`Invalid: ${text}`))).toBe(text);
  });

  it.each(reasons)("the $key sentence keeps a long home path whole", ({ reason }) => {
    if (!reason.example.path) return;
    const deep = "/Users/someone/Library/Application Support/version-managers/installs/node/v16.20.2/bin/node";
    const text = reason.text.replace("{path}", deep).replace("{version}", reason.example.version ?? "v16.20.2");
    expect(friendlyError(text)).toBe(text);
  });

  it("offers Update Codex only for the Codex version sentence", () => {
    for (const { key, text } of reasons) expect(isCodexVersionError(text), key).toBe(key === "codex_version_incompatible");
  });

  it("never reads a Cursor or Grok reason as one of these", () => {
    for (const text of [
      "Cursor is not installed; Bridge looked for cursor-agent on PATH",
      "Cursor is not signed in; run cursor-agent login",
      "Grok is not installed; install the grok CLI or check that it is on PATH",
      "Grok is not signed in; run grok login",
    ]) {
      expect(agentAvailabilitySentence(text), text).toBeUndefined();
    }
  });

  it("names the agent and keeps its whole reason in the composer's refusal", () => {
    for (const { reason, text } of reasons) {
      const said = unavailableHarnessText({ label: reason.label, unavailableReason: text });
      expect(said).toBe(`${reason.label} isn't available: ${text}`);
      // The alert that shows it does not cut it back to the lead clause.
      expect(friendlyError(said)).toBe(said);
    }
    expect(isCodexVersionError(unavailableHarnessText({ label: "Codex", unavailableReason: sentence(fixture.reasons.codex_version_incompatible) }))).toBe(true);
    expect(unavailableHarnessText({ label: "Codex", unavailableReason: null })).toBe("Codex isn't available.");
  });

  it("leaves other errors to the usual rules", () => {
    expect(agentAvailabilitySentence("Codex binary is not installed\nstack")).toBeUndefined();
    expect(agentAvailabilitySentence("Codex is unavailable")).toBeUndefined();
    expect(friendlyError("failed to read /Users/someone/project/file.txt: permission denied")).not.toContain("/Users/");
  });
});

describe("agentUnavailableKind", () => {
  const adapter = (over: Partial<AdapterDescriptor>): AdapterDescriptor => ({
    id: "opencode", label: "OpenCode", available: false, authState: "signed_out", capabilities: [], models: [], unavailableReason: "x", ...over,
  });

  it("gives the kind each fixture sentence is sent with, and nothing for an available agent", () => {
    for (const { key, reason, text } of reasons) {
      const descriptor = adapter({ id: reason.agent, label: reason.label, unavailableReason: text, unavailableKind: reason.kind });
      expect(agentUnavailableKind(descriptor), key).toBe(reason.kind);
      // Sign-in can help only with a reason that is not a start blocker, and only while signed out.
      expect(agentCannotStart(descriptor), key).toBe(reason.kind === "cannot_start");
      expect(agentCannotStart({ ...descriptor, authState: "signed_in" }), key).toBe(true);
      expect(agentCannotStart({ ...descriptor, authState: "unknown" }), key).toBe(reason.kind === "cannot_start");
    }
    expect(agentUnavailableKind(adapter({ available: true, unavailableReason: null }))).toBeUndefined();
    expect(agentUnavailableKind(undefined)).toBeUndefined();
    expect(agentCannotStart(adapter({ available: true, authState: "signed_in" }))).toBe(false);
  });

  it("with no kind (a daemon older than the field), falls back to cannot start for Codex, Claude Code and OpenCode and to not ready for the rest", () => {
    for (const id of ["codex", "claude", "opencode"]) expect(agentUnavailableKind(adapter({ id })), id).toBe("cannot_start");
    for (const id of ["cursor", "grok", "pi"]) expect(agentUnavailableKind(adapter({ id })), id).toBe("not_ready");
  });

  it("with no kind, reads OpenCode's two readiness sentences as not ready, and only those", () => {
    for (const { key, reason, text } of reasons.filter(({ reason }) => reason.agent === "opencode")) {
      expect(agentUnavailableKind(adapter({ unavailableReason: text })), key).toBe(reason.kind);
    }
    // The fixed sentences only count for OpenCode.
    expect(agentUnavailableKind(adapter({ id: "codex", unavailableReason: "OpenCode has not finished starting" }))).toBe("cannot_start");
  });
});

describe("mockAgents", () => {
  const health = (): Health => ({
    ok: true, version: "test", harnesses: {}, database: "", snapshot_directory: "", snapshot_count: 0, snapshot_total_bytes: 0, telemetry_database: "", warnings: [],
    adapters: [
      { id: "codex", label: "Codex", available: true, authState: "signed_in", version: "mock", capabilities: [], unavailableReason: null, models: [], defaultModel: null },
      { id: "claude", label: "Claude Code", available: true, authState: "signed_in", version: "mock", capabilities: [], unavailableReason: null, models: [], defaultModel: null },
    ],
  }) as unknown as Health;

  it("blocks the named agent with a fixture sentence and empties projects for onboarding", () => {
    const known = new Set(reasons.map(({ reason }) => reason.text));
    for (const [state, blocked] of Object.entries(MOCK_AGENT_STATES)) {
      const value = health();
      const data = { projects: [1], workspaces: [1], sessions: [1] };
      applyMockAgents(`?mockAgents=${state},onboarding`, value, data);
      const adapter = value.adapters.find(item => item.id === blocked.id)!;
      expect(adapter.available, state).toBe(false);
      expect(adapter.unavailableReason, state).toBe(blocked.reason);
      expect(adapter.unavailableKind, state).toBe(blocked.kind);
      // Each mock sentence is a fixture sentence with its blanks filled.
      const match = reasons.find(({ reason }) => new RegExp(`^${reason.text.replace(/[.*+?^$()|[\]\\]/g, "\\$&").replace(/\\?\{(?:path|version)\\?\}/g, ".+")}$`).test(blocked.reason));
      expect(match?.reason.kind, state).toBe(blocked.kind);
      expect([...known].some(text => new RegExp(`^${text.replace(/[.*+?^$()|[\]\\]/g, "\\$&").replace(/\\?\{(?:path|version)\\?\}/g, ".+")}$`).test(blocked.reason)), state).toBe(true);
      expect(value.adapters.filter(item => item.id !== blocked.id).every(item => item.available)).toBe(true);
      expect(data).toEqual({ projects: [], workspaces: [], sessions: [] });
    }
    const untouched = health();
    const data = { projects: [1], workspaces: [], sessions: [] };
    applyMockAgents("?resetMock=none", untouched, data);
    expect(untouched).toEqual(health());
    expect(data.projects).toHaveLength(1);
  });

  it("drops the installed version wherever the mock says it could not be read", () => {
    const unread = Object.entries(MOCK_AGENT_STATES).filter(([, blocked]) => blocked.version === null);
    expect(unread.length).toBeGreaterThan(0);
    for (const [state, blocked] of unread) {
      const managed = { agents: [{ agentId: blocked.id, version: "0.147.0" }, { agentId: "cursor", version: "9.9.9" }] } as unknown as ManagedAgentList;
      applyMockAgents(`?mockAgents=${state}`, health(), { projects: [], workspaces: [], sessions: [] }, managed);
      expect(managed.agents[0].version, state).toBeUndefined();
      expect(managed.agents[1].version, state).toBe("9.9.9");
    }
    const kept = { agents: [{ agentId: "codex", version: "0.147.0" }] } as unknown as ManagedAgentList;
    applyMockAgents("?mockAgents=codex-old", health(), { projects: [], workspaces: [], sessions: [] }, kept);
    expect(kept.agents[0].version).toBe("0.147.0");
  });
});

describe("withTurnedOffAgents", () => {
  const adapter = (id: string, over: Partial<AdapterDescriptor> = {}) => ({ id, label: id === "codex" ? "Codex" : "Claude Code", available: true, models: [], capabilities: [], ...over }) as unknown as AdapterDescriptor;

  it("marks an installed agent that is turned off as unavailable, and says why", () => {
    const [codex, claude] = withTurnedOffAgents([adapter("codex"), adapter("claude")], [{ id: "codex", enabled: false }, { id: "claude", enabled: true }]);
    expect(codex).toMatchObject({ available: false, unavailableReason: "Codex is turned off in Settings." });
    expect(friendlyError(codex.unavailableReason!, "unavailable")).toBe("Codex is turned off in Settings.");
    expect(claude.available).toBe(true);
  });

  it("keeps the agent's own reason when it cannot start anyway", () => {
    const [codex] = withTurnedOffAgents([adapter("codex", { available: false, unavailableReason: "Codex is too old" })], [{ id: "codex", enabled: false }]);
    expect(codex.unavailableReason).toBe("Codex is too old");
  });
});
