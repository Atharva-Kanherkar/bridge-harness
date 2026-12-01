import type { AgentDefinition } from "./types";

const AGENT_DIRECTIVE = /^#([A-Za-z0-9._-]+)(?:\s+([\s\S]*))?$/;

const ROLE_ALIASES: Record<string, readonly string[]> = {
  research: ["researcher", "research"],
  implementation: ["implementer", "implementation"],
  verification: ["verifier", "reviewer", "verification"],
  planning: ["planner", "planning"],
  documentation: ["documenter", "documentation", "docs"],
  orchestrator: ["orchestrator"],
};

export type AgentMention = { token: string; objective: string };

export type AgentShortcutCandidate = {
  agent: AgentDefinition;
  token: string;
  searchTokens: string[];
};

/** Normalize configured labels and ids into the token vocabulary accepted after `#`. */
export function normalizeAgentToken(value: string): string {
  return value
    .trim()
    .replace(/^#/, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

/** A completed or empty leading `#agent` directive. Text containing `#` elsewhere is ordinary prose. */
export function parseAgentMention(text: string): AgentMention | null {
  const match = AGENT_DIRECTIVE.exec(text);
  if (!match) return null;
  return { token: normalizeAgentToken(match[1]), objective: (match[2] ?? "").trim() };
}

/** Only configured targets reserve a leading hash; the host still validates dispatch. */
export function configuredAgentMention(text: string, agents: AgentDefinition[]): AgentMention | null {
  const mention = parseAgentMention(text);
  if (!mention?.token) return null;
  return agents.some(agent => [agent.id ?? "", agent.name, agent.role, ...aliasesFor(agent)]
    .some(value => normalizeAgentToken(value) === mention.token)) ? mention : null;
}

/** The leading `#token` currently being typed, before the objective begins. */
export function agentMentionQuery(text: string): string | undefined {
  const query = /^#([^\s]*)$/.exec(text)?.[1];
  return query && /^\d+$/.test(query) ? undefined : query;
}

function aliasesFor(agent: AgentDefinition): string[] {
  return [...(ROLE_ALIASES[agent.role] ?? [])];
}

/**
 * Build one deterministic autocomplete row per enabled worker agent.
 * Role aliases are offered only when exactly one enabled agent owns that role;
 * otherwise selecting the row inserts its normalized configured name.
 */
export function agentShortcutCandidates(
  agents: AgentDefinition[],
  queryValue: string,
): AgentShortcutCandidate[] {
  const enabled = agents.filter(agent => agent.enabled && agent.role !== "orchestrator");
  const roleCounts = new Map<string, number>();
  for (const agent of enabled) roleCounts.set(agent.role, (roleCounts.get(agent.role) ?? 0) + 1);
  const query = normalizeAgentToken(queryValue);

  return enabled
    .map(agent => {
      const name = normalizeAgentToken(agent.name);
      const id = normalizeAgentToken(agent.id ?? "");
      const role = normalizeAgentToken(agent.role);
      const aliases = aliasesFor(agent);
      const token = roleCounts.get(agent.role) === 1 ? (aliases[0] ?? name ?? id) : (name || id);
      const searchTokens = [...new Set([token, name, id, role, ...aliases].filter(Boolean))];
      return { agent, token, searchTokens };
    })
    .filter(candidate => !query || candidate.searchTokens.some(token => token.includes(query)))
    .sort((left, right) => {
      const leftPrefix = Number(left.searchTokens.some(token => token.startsWith(query)));
      const rightPrefix = Number(right.searchTokens.some(token => token.startsWith(query)));
      if (leftPrefix !== rightPrefix) return rightPrefix - leftPrefix;
      const tokenOrder = left.token.localeCompare(right.token);
      return tokenOrder || (left.agent.id ?? "").localeCompare(right.agent.id ?? "");
    });
}

/** How the host will pick this agent's model, in the words the `#` popover uses. */
export function agentModelLabel(agent: AgentDefinition): string {
  return agent.model ?? (agent.harness === "bridge" ? "automatic model" : "default model");
}

/**
 * Put an agent's tag at the front of the composer text without sending anything.
 * `agents` is the list sending resolves tags against. A leading tag it knows is
 * replaced; a draft that is only a half-typed `#word` it does not know is dropped,
 * since the pick finishes it; a leading `#` and digits is an issue reference and
 * stays. The rest of the draft stays as the objective.
 */
export function composerWithAgentTag(text: string, token: string, agents: AgentDefinition[]): string {
  const draft = text.trimStart();
  const existing = configuredAgentMention(draft, agents);
  if (existing) return `#${token} ${existing.objective}`;
  if (agentMentionQuery(draft.trimEnd()) !== undefined) return `#${token} `;
  return `#${token} ${draft.trim()}`;
}

/**
 * The agents "Start a worker" offers. It follows where the host accepts a direct
 * dispatch: a top-level chat (depth 0) with a project that is not itself a worker or
 * a harness subagent. Otherwise nothing.
 */
export function startWorkerCandidates(
  chat: { workspaceId?: string | null; kind?: string | null; depth?: number | null } | undefined,
  isWorker: boolean,
  agents: AgentDefinition[],
): AgentShortcutCandidate[] {
  if (!chat?.workspaceId || isWorker || chat.kind === "harness_subagent" || (chat.depth ?? 0) !== 0) return [];
  return agentShortcutCandidates(agents, "");
}
