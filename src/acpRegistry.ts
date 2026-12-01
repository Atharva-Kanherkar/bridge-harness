// Agents from the ACP Registry, on the client side: what a row says about an
// entry, and the logos and names the rest of the app borrows for harness ids it
// has no built-in mark or label for.
//
// The daemon fetches every logo from the registry's CDN, checks it is a bounded
// SVG, and sends it as a `data:` URL. The client never fetches a logo itself
// and only ever puts one in an image source, so an icon cannot run script or
// reach the network from the page.

import { useSyncExternalStore } from "react";
import type { AcpRegistryEntry, AcpRegistrySnapshot, AcpSignInMethod } from "./protocol/generated/protocol";

const ICON_PREFIX = "data:image/svg+xml;base64,";

/** Only daemon-provided SVG data URLs are ever rendered. */
export function registryIconAllowed(icon: string | null | undefined): icon is string {
  return typeof icon === "string" && icon.startsWith(ICON_PREFIX) && icon.length <= 256 * 1024;
}

type Known = { icon?: string; name: string };
let known = new Map<string, Known>();
const listeners = new Set<() => void>();

/**
 * Remember the logo and name of every installed registry agent, so a chat, a
 * sidebar row or the model picker can draw a harness Bridge did not ship with.
 */
export function rememberRegistryAgents(snapshot: Pick<AcpRegistrySnapshot, "agents">): void {
  const next = new Map(known);
  for (const entry of snapshot.agents) {
    if (entry.builtIn) continue;
    next.set(entry.id, { name: entry.name, icon: registryIconAllowed(entry.icon) ? entry.icon : undefined });
  }
  known = next;
  for (const listener of listeners) listener();
}

export function registryAgentName(id: string): string | undefined {
  return known.get(id)?.name;
}

export function registryAgentIcon(id: string): string | undefined {
  return known.get(id)?.icon;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** The registry logo for a harness id, re-rendering when one arrives. */
export function useRegistryIcon(id: string | null | undefined): string | undefined {
  const read = () => (id ? known.get(id)?.icon : undefined);
  return useSyncExternalStore(subscribe, read, read);
}

/** Forget everything; for tests. */
export function resetRegistryAgents(): void {
  known = new Map();
  for (const listener of listeners) listener();
}

/** Harness ids Bridge ships an adapter for; every other id is a registry agent. */
export const BUILT_IN_HARNESSES: ReadonlySet<string> = new Set(["bridge", "claude", "codex", "cursor", "grok", "opencode", "pi", "shell"]);

export type RegistryRowState =
  | "built_in"
  | "working"
  | "update"
  | "broken"
  | "installed"
  | "available"
  | "unsupported";

/** What one row should offer, decided in one place. */
export function registryRowState(entry: AcpRegistryEntry): RegistryRowState {
  if (entry.builtIn) return "built_in";
  if (entry.operation?.running) return "working";
  if (entry.installed?.updateAvailable && entry.installMethod) return "update";
  if (entry.installed?.problem) return "broken";
  if (entry.installed) return "installed";
  return entry.installMethod ? "available" : "unsupported";
}

/** Announced to assistive technology while an operation runs. */
export function operationLabel(kind: string): string {
  if (kind === "update") return "Updating";
  if (kind === "sign_in") return "Waiting for sign-in to";
  if (kind === "remove") return "Removing";
  return "Installing";
}

/** The idle label of the control that started an operation, shown busy. */
export function busyLabel(entry: AcpRegistryEntry, kind: string): string {
  if (kind === "update") return entry.installed?.version === entry.version ? "Reinstall" : `Update to ${entry.version}`;
  if (kind === "sign_in") return "Sign in";
  if (kind === "remove") return "Remove";
  return "Add";
}

/** A registry link is shown only when it is plain HTTP(S). */
export function safeSourceUrl(url: string | null | undefined): string | null {
  const trimmed = url?.trim();
  return trimmed && /^https?:\/\/[^\s]+$/i.test(trimmed) ? trimmed : null;
}

/**
 * The one sentence a Sign in row says, built from what the agent offers: its
 * own flow, a terminal, a key in the environment, or any mix of them. `null`
 * when it offers nothing to sign in with.
 */
export function signInSummary(name: string, methods: AcpSignInMethod[]): string | null {
  const interactive = methods.some(method => method.kind === "agent" || method.terminal);
  const variables = [...new Set(methods.flatMap(method => method.kind === "env_var" ? (method.variables ?? []).filter(Boolean) : []))];
  const keyNamed = variables.length > 0 ? variables.join(" or ") : methods.filter(method => method.kind === "env_var").map(method => method.name).join(" or ");
  const envOnly = !interactive && keyNamed;
  if (envOnly) return `${name} reads its key from ${keyNamed}. Set it in your environment and restart Bridge.`;
  if (!interactive) return null;
  const own = `Signs in with ${name}'s own flow. Bridge never sees the credential.`;
  return keyNamed ? `${own} It can also read ${keyNamed} from your environment.` : own;
}

const DISTRIBUTION_LABELS: Record<string, string> = {
  binary: "Download",
  npx: "npm package",
  uvx: "Python package",
};

export function distributionLabel(distribution: string): string {
  return DISTRIBUTION_LABELS[distribution] ?? distribution;
}

/**
 * Search over the fields a person would type: name, id, description and
 * authors. Installed agents sort first, then the rest by name.
 */
export function filterRegistryEntries(entries: AcpRegistryEntry[], query: string): AcpRegistryEntry[] {
  const needle = query.trim().toLowerCase();
  const matched = needle
    ? entries.filter(entry => [entry.name, entry.id, entry.description, ...entry.authors]
      .some(field => field.toLowerCase().includes(needle)))
    : entries;
  const rank = (entry: AcpRegistryEntry) => entry.installed ? 0 : entry.builtIn ? 2 : 1;
  return [...matched].sort((left, right) => rank(left) - rank(right) || left.name.localeCompare(right.name));
}

/** How long a cached catalog is trusted before the screen refreshes it. */
export const REGISTRY_REFRESH_AFTER_MS = 6 * 60 * 60 * 1000;

export function registryNeedsRefresh(snapshot: AcpRegistrySnapshot, now = Date.now()): boolean {
  if (!snapshot.fetchedAt) return true;
  const fetched = Date.parse(snapshot.fetchedAt);
  return Number.isNaN(fetched) || now - fetched > REGISTRY_REFRESH_AFTER_MS;
}

// ── mock data for `bun run dev` and component tests ─────────────────────────

const svg = (body: string) => `${ICON_PREFIX}${btoa(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16">${body}</svg>`)}`;

export const mockAcpRegistry: AcpRegistrySnapshot = {
  fetchedAt: "2026-12-01T08:00:00Z",
  stale: false,
  platform: "darwin-aarch64",
  agents: [
    {
      id: "amp-acp", name: "Amp", version: "0.13.0", description: "ACP wrapper for Amp - the frontier coding agent",
      authors: ["Amp Code"], license: "Apache-2.0", repository: "https://github.com/tao12345666333/amp-acp",
      icon: svg("<path d=\"M2 13 8 2l6 11H2Z\"/>"), distributions: ["binary"], installMethod: "binary", delisted: false,
    },
    {
      id: "antigravity-acp", name: "Google Antigravity", version: "1.5.2", description: "Google's agentic coding harness over the Agent Client Protocol",
      authors: ["Google"], license: "proprietary", website: "https://antigravity.google",
      icon: svg("<circle cx=\"8\" cy=\"8\" r=\"6\"/>"), distributions: ["binary"], installMethod: "binary", delisted: false,
    },
    {
      id: "claude-acp", name: "Claude Agent", version: "0.113.0", description: "ACP wrapper for Anthropic's Claude",
      authors: ["Anthropic"], license: "proprietary", icon: svg("<path d=\"M8 1 15 15H1Z\"/>"),
      distributions: ["binary", "npx"], installMethod: "binary", builtIn: "claude", delisted: false,
    },
    {
      id: "gemini", name: "Gemini CLI", version: "0.71.1", description: "Google's official CLI for Gemini",
      authors: ["Google"], license: "Apache-2.0", repository: "https://github.com/google-gemini/gemini-cli",
      icon: svg("<path d=\"M8 0c1 4 4 7 8 8-4 1-7 4-8 8-1-4-4-7-8-8 4-1 7-4 8-8Z\"/>"), distributions: ["npx"], installMethod: "npx",
      installed: {
        version: "0.70.0", distribution: "npx", installedAt: "2026-11-30T10:00:00Z", updateAvailable: true,
        signInMethods: [{ id: "oauth-personal", name: "Log in with Google", kind: "agent", terminal: false }],
        signedIn: false,
      },
      delisted: false,
    },
    {
      id: "goose", name: "goose", version: "1.61.1", description: "A local, extensible, open source AI agent that automates engineering tasks",
      authors: ["Block"], license: "Apache-2.0", repository: "https://github.com/block/goose",
      icon: svg("<rect x=\"3\" y=\"3\" width=\"10\" height=\"10\" rx=\"3\"/>"), distributions: ["binary"], installMethod: "binary", delisted: false,
    },
    {
      id: "minion-code", name: "Minion Code", version: "0.1.44", description: "An enhanced AI code assistant built on the Minion framework",
      authors: ["femto"], license: "AGPL-3.0", distributions: ["uvx"], installMethod: "uvx", delisted: false,
    },
  ],
};
