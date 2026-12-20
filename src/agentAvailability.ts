import type { AdapterDescriptor, UnavailableKind } from "./types";

const LEGACY_CANNOT_START_AGENTS = new Set(["codex", "claude", "opencode"]);

const LEGACY_OPENCODE_NOT_READY = new Set([
  "OpenCode has no connected provider models selected",
  "OpenCode has not finished starting",
]);

type KindFields = "id" | "available" | "unavailableKind" | "unavailableReason";

export function agentUnavailableKind(adapter: Pick<AdapterDescriptor, KindFields> | undefined): UnavailableKind | undefined {
  if (!adapter || adapter.available) return undefined;
  if (adapter.unavailableKind) return adapter.unavailableKind;
  if (adapter.id === "opencode" && LEGACY_OPENCODE_NOT_READY.has(adapter.unavailableReason ?? "")) return "not_ready";
  return LEGACY_CANNOT_START_AGENTS.has(adapter.id) ? "cannot_start" : "not_ready";
}

export function agentCannotStart(adapter: Pick<AdapterDescriptor, KindFields | "authState"> | undefined): boolean {
  const kind = agentUnavailableKind(adapter);
  return kind === "cannot_start" || (kind === "not_ready" && adapter?.authState === "signed_in");
}
