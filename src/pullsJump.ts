import type { AppView } from "./navigationHistory";

export type PullsJump = { workspaceId: string; path: string; line: number | undefined; headBranch: string };

export function pullsJumpStep(
  jump: PullsJump,
  now: { view: AppView; sessionWorkspaceId?: string | null; draftWorkspaceId?: string | null },
): "jump" | "wait" | "drop" {
  if (now.view !== "workspace") return "drop";
  if (now.sessionWorkspaceId) return now.sessionWorkspaceId === jump.workspaceId ? "jump" : "drop";
  return now.draftWorkspaceId === jump.workspaceId ? "wait" : "drop";
}
