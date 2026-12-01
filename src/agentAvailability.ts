import type { AdapterDescriptor, UnavailableKind } from "./types";

/**
 * The agents whose adapters send `unavailableKind` with every reason. Others
 * (Cursor, Grok, Pi) report sign-in and availability together and send no
 * kind.
 */
const KIND_REPORTING_AGENTS = new Set(["codex", "claude", "opencode"]);

/**
 * Which kind of problem an unavailable agent has, or undefined when it is
 * available. The descriptor says so itself. Without the field, an agent that
 * normally sends one is talking through an older daemon, and "cannot start"
 * is the safer reading; any other agent keeps its old reading, "not ready",
 * where its sign-in state decides.
 */
export function agentUnavailableKind(adapter: Pick<AdapterDescriptor, "id" | "available" | "unavailableKind"> | undefined): UnavailableKind | undefined {
  if (!adapter || adapter.available) return undefined;
  return adapter.unavailableKind ?? (KIND_REPORTING_AGENTS.has(adapter.id) ? "cannot_start" : "not_ready");
}

/**
 * Installed but signing in would not help: it cannot start, or it is not
 * ready while already signed in. The screen says why and offers the repair
 * instead of Sign in.
 */
export function agentCannotStart(adapter: Pick<AdapterDescriptor, "id" | "available" | "unavailableKind" | "authState"> | undefined): boolean {
  const kind = agentUnavailableKind(adapter);
  return kind === "cannot_start" || (kind === "not_ready" && adapter?.authState === "signed_in");
}
