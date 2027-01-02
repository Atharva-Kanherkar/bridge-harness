import type { AdapterDescriptor, HarnessConfig, UnavailableKind } from "./types";

/** Agents whose own sign-in Bridge can run in a terminal. */
export const SIGN_IN_AGENTS: ReadonlySet<string> = new Set(["claude", "codex", "opencode", "cursor", "grok"]);

/**
 * Every adapter sends `unavailableKind` with its reason, so a reason without
 * one comes from a daemon older than the field. For that daemon these agents
 * read as "cannot start" (the safer answer for their version, Node.js and
 * executable reasons); every other agent keeps the reading it had before the
 * field, "not ready", where its sign-in state decides.
 */
const LEGACY_CANNOT_START_AGENTS = new Set(["codex", "claude", "opencode"]);

/**
 * Legacy fallback for a daemon older than `unavailableKind`; it can go at the
 * next protocol bump. OpenCode's two fixed readiness sentences are the only
 * reasons from Codex, Claude Code or OpenCode that signing in may repair, so
 * a signed-out OpenCode keeps its Sign in button there.
 */
const LEGACY_OPENCODE_NOT_READY = new Set([
  "OpenCode has no connected provider models selected",
  "OpenCode has not finished starting",
]);

type KindFields = "id" | "available" | "unavailableKind" | "unavailableReason";

/**
 * Which kind of problem an unavailable agent has, or undefined when it is
 * available. The descriptor says so itself; without the field, the legacy
 * fallback above decides.
 */
export function agentUnavailableKind(adapter: Pick<AdapterDescriptor, KindFields> | undefined): UnavailableKind | undefined {
  if (!adapter || adapter.available) return undefined;
  if (adapter.unavailableKind) return adapter.unavailableKind;
  if (adapter.id === "opencode" && LEGACY_OPENCODE_NOT_READY.has(adapter.unavailableReason ?? "")) return "not_ready";
  return LEGACY_CANNOT_START_AGENTS.has(adapter.id) ? "cannot_start" : "not_ready";
}

/**
 * Installed but signing in would not help: it cannot start, or it is not
 * ready while already signed in. The screen says why and offers the repair
 * instead of Sign in.
 */
export function agentCannotStart(adapter: Pick<AdapterDescriptor, KindFields | "authState"> | undefined): boolean {
  const kind = agentUnavailableKind(adapter);
  return kind === "cannot_start" || (kind === "not_ready" && adapter?.authState === "signed_in");
}

/**
 * The agents as a model picker offers them. Health reports an installed agent
 * as available even when it is turned off in Settings, but the host refuses
 * every chat on it.
 */
export function withTurnedOffAgents(adapters: AdapterDescriptor[], configs: readonly Pick<HarnessConfig, "id" | "enabled">[]): AdapterDescriptor[] {
  const off = new Set<string>(configs.filter(config => !config.enabled).map(config => config.id));
  return adapters.map(adapter => adapter.available && off.has(adapter.id)
    ? { ...adapter, available: false, unavailableReason: `${adapter.label} is turned off in Settings.` }
    : adapter);
}
