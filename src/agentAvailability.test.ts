// Every sentence a Codex, Claude Code or OpenCode descriptor gives for why it
// cannot start comes from one shared fixture, the same one the Rust tests
// check the backend builds. Here each one goes through what the screens use
// to show it: it must come back whole, path and version included, because the
// path names the node to replace and the version names the Codex to upgrade.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { isCodexVersionError } from "./codexUpdate";
import { agentAvailabilitySentence, describeError, friendlyError, unavailableHarnessText } from "./errors";
import { applyMockAgents, MOCK_AGENT_STATES } from "./api";
import type { Health } from "./types";

type Reason = { agent: string; label: string; text: string; example: { path?: string; version?: string } };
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
      // Each mock sentence is a fixture sentence with its blanks filled.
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
});
