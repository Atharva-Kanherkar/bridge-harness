export type LaunchRequest =
  | { kind: "open"; sessionId: string }
  | { kind: "new-chat"; project: string | null; prompt: string | null }
  | { kind: "quick" }
  | { kind: "approvals" }
  | { kind: "mission-control" };

export const LAUNCH_EVENT = "bridge-launch";
export const LAUNCH_REQUEST_EVENT = "bridge-launch-request";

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
    case "quick":
    case "approvals":
    case "mission-control":
      return { kind: value.kind };
    default:
      return null;
  }
}

export function approvalTarget(sessions: readonly { id: string; status: string }[]): string | null {
  return sessions.find(session => session.status === "waiting")?.id ?? null;
}
