// Launch requests from the command line: `bridge-deck --open <id>`,
// `--continue <agent> <id>`, `--new-chat`, `--approvals`, `--mission-control`, `--quick`. Launchers,
// notifications and the Omarchy bar use these, and so does a `bridge://theme/`
// link opened in a browser. The shell parses argv
// (src-tauri/src/launch.rs) and sends one of these as the `bridge-launch` event.

import { isThemeLink } from "./themes/link";

/** Agents whose chats `/bridge` hands over. */
export const CONTINUED_HARNESSES = ["claude", "codex", "opencode"] as const;
export type ContinuedHarness = (typeof CONTINUED_HARNESSES)[number];

export type LaunchRequest =
  | { kind: "open"; sessionId: string }
  | { kind: "new-chat"; project: string | null; prompt: string | null }
  | { kind: "continue"; harness: ContinuedHarness; nativeSessionId: string }
  | { kind: "quick" }
  | { kind: "approvals" }
  | { kind: "mission-control" }
  | { kind: "theme"; link: string };

export const LAUNCH_EVENT = "bridge-launch";
export const LAUNCH_REQUEST_EVENT = "bridge-launch-request";

/** The shell's payload is still input: accept only the shapes above. */
export function parseLaunch(raw: unknown): LaunchRequest | null {
  if (!raw || typeof raw !== "object") return null;
  const value = raw as Record<string, unknown>;
  switch (value.kind) {
    case "open":
      return typeof value.sessionId === "string" && value.sessionId ? { kind: "open", sessionId: value.sessionId } : null;
    case "new-chat":
      return {
        kind: "new-chat",
        project: typeof value.project === "string" && value.project ? value.project : null,
        prompt: typeof value.prompt === "string" && value.prompt.trim() ? value.prompt.trim() : null,
      };
    case "continue": {
      const harness = CONTINUED_HARNESSES.find(known => known === value.harness);
      return harness && typeof value.nativeSessionId === "string" && /^[A-Za-z0-9_][A-Za-z0-9_-]{0,127}$/.test(value.nativeSessionId)
        ? { kind: "continue", harness, nativeSessionId: value.nativeSessionId } : null;
    }
    case "theme":
      return typeof value.link === "string" && isThemeLink(value.link) ? { kind: "theme", link: value.link } : null;
    case "quick":
    case "approvals":
    case "mission-control":
      return { kind: value.kind };
    default:
      return null;
  }
}

/** Where `--approvals` lands: the first session waiting on you, if any. */
export function approvalTarget(sessions: readonly { id: string; status: string }[]): string | null {
  return sessions.find(session => session.status === "waiting")?.id ?? null;
}
