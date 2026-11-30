import { describe, expect, it } from "vitest";
import type { AgentDefinition } from "./types";
import { agentMentionQuery, agentShortcutCandidates, composerWithAgentTag, configuredAgentMention, normalizeAgentToken, parseAgentMention, startWorkerCandidates } from "./agentMention";

const agent = (overrides: Partial<AgentDefinition>): AgentDefinition => ({
  id: "bridge-verification",
  name: "Verification agent",
  description: "Tests outcomes independently.",
  role: "verification",
  harness: "bridge",
  model: null,
  effort: "high",
  systemPrompt: "",
  enabled: true,
  isDefault: false,
  isBuiltIn: true,
  createdAt: "",
  updatedAt: "",
  ...overrides,
});

describe("parseAgentMention", () => {
  it("parses a leading directive and trims only its objective", () => {
    expect(parseAgentMention("#Verifier   verify the current implementation  ")).toEqual({
      token: "verifier",
      objective: "verify the current implementation",
    });
  });

  it("retains an empty objective for host-side rejection", () => {
    expect(parseAgentMention("#implementer")).toEqual({ token: "implementer", objective: "" });
    expect(parseAgentMention("#implementer   ")).toEqual({ token: "implementer", objective: "" });
  });

  it("does not reserve inline hashes, markdown headings, or unrelated shortcut syntaxes", () => {
    expect(parseAgentMention("please ask #verifier to check")).toBeNull();
    expect(parseAgentMention("# verifier heading")).toBeNull();
    expect(parseAgentMention("$codex hello")).toBeNull();
    expect(parseAgentMention("/clear")).toBeNull();
    expect(parseAgentMention("@src/App.tsx review this")).toBeNull();
  });
});

describe("agentMentionQuery", () => {
  it("recognizes only a leading token before objective whitespace", () => {
    expect(agentMentionQuery("#")).toBe("");
    expect(agentMentionQuery("#ver")).toBe("ver");
    expect(agentMentionQuery("#verifier verify")).toBeUndefined();
    expect(agentMentionQuery("ask #ver")).toBeUndefined();
    expect(agentMentionQuery("#389")).toBeUndefined();
  });
});

describe("configuredAgentMention", () => {
  const agents = [agent({ id: "worker-123", name: "Release QA" })];

  it.each(["#release-qa", "#WORKER-123", "#verification", "#reviewer", "#verifier"])(
    "recognizes an exact name, id, role or alias: %s", text => {
      expect(configuredAgentMention(`${text} check this`, agents)?.objective).toBe("check this");
    },
  );

  it.each(["issue #389", "#389", "#eng-alerts investigate", "#ver check this", "# verifier heading"])(
    "does not reserve unrelated references: %s", text => {
      expect(configuredAgentMention(text, agents)).toBeNull();
    },
  );

  it("leaves disabled, ambiguous and orchestrator targets for host validation", () => {
    expect(configuredAgentMention("#verifier check", [agent({ enabled: false })])?.token).toBe("verifier");
    expect(configuredAgentMention("#verifier check", [agent({}), agent({ id: "another" })])?.token).toBe("verifier");
    expect(configuredAgentMention("#orchestrator check", [agent({ role: "orchestrator" })])?.token).toBe("orchestrator");
    expect(configuredAgentMention("#verifier", agents)).toEqual({ token: "verifier", objective: "" });
  });
});

describe("agentShortcutCandidates", () => {
  it("matches names, ids, roles, and aliases and inserts the canonical role alias", () => {
    const candidates = agentShortcutCandidates([
      agent({}),
      agent({ id: "bridge-implementation", name: "Implementation agent", role: "implementation", effort: "medium" }),
    ], "ver");
    expect(candidates.map(candidate => [candidate.agent.id, candidate.token])).toEqual([
      ["bridge-verification", "verifier"],
    ]);
    expect(agentShortcutCandidates([agent({})], "bridge-verification")).toHaveLength(1);
    expect(agentShortcutCandidates([agent({})], "reviewer")).toHaveLength(1);
  });

  it("excludes disabled agents and orchestrators", () => {
    expect(agentShortcutCandidates([
      agent({ enabled: false }),
      agent({ id: "bridge-orchestrator", name: "Bridge orchestrator", role: "orchestrator" }),
    ], "")).toEqual([]);
  });

  it("uses configured names when a role alias would be ambiguous and sorts deterministically", () => {
    const candidates = agentShortcutCandidates([
      agent({ id: "z", name: "Security Reviewer" }),
      agent({ id: "a", name: "Accessibility Reviewer" }),
    ], "review");
    expect(candidates.map(candidate => candidate.token)).toEqual(["accessibility-reviewer", "security-reviewer"]);
  });

  it("normalizes custom labels case-insensitively", () => {
    expect(normalizeAgentToken("  #Release.QA Agent  ")).toBe("release-qa-agent");
    expect(agentShortcutCandidates([agent({ id: "custom-qa", name: "Release QA" })], "RELEASE.QA")).toHaveLength(1);
  });
});

describe("composerWithAgentTag", () => {
  const agents = [agent({ id: "bridge-research", name: "Research agent", role: "research" })];
  it("writes the tag with a trailing space into an empty composer", () => {
    expect(composerWithAgentTag("", "researcher", agents)).toBe("#researcher ");
  });
  it("keeps a draft as the objective and replaces an existing agent tag", () => {
    expect(composerWithAgentTag("look at the logs", "researcher", agents)).toBe("#researcher look at the logs");
    expect(composerWithAgentTag("#research old words", "researcher", agents)).toBe("#researcher old words");
    expect(composerWithAgentTag("#389 needs a look", "researcher", agents)).toBe("#researcher #389 needs a look");
  });
});

describe("startWorkerCandidates", () => {
  const agents = [agent({ role: "orchestrator", id: "o", name: "Orchestrator" }), agent({ id: "r", name: "Research agent", role: "research" })];
  it("offers non-orchestrator agents in a chat with a project", () => {
    expect(startWorkerCandidates({ workspaceId: "w", kind: "orchestrator" }, false, agents).map(item => item.agent.id)).toEqual(["r"]);
  });
  it("offers nothing in a worker chat, a subagent chat or a chat with no project", () => {
    expect(startWorkerCandidates({ workspaceId: "w", kind: "worker" }, true, agents)).toEqual([]);
    expect(startWorkerCandidates({ workspaceId: "w", kind: "harness_subagent" }, false, agents)).toEqual([]);
    expect(startWorkerCandidates({ workspaceId: null }, false, agents)).toEqual([]);
    expect(startWorkerCandidates(undefined, false, agents)).toEqual([]);
  });
});
