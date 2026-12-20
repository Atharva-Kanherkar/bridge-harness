import type { Workspace } from "./types";

export const LAST_WORKSPACE_KEY = "bridge.chat.lastWorkspaceId";

export function writeLastWorkspaceId(id: string): void {
  if (typeof localStorage === "undefined") return;
  localStorage.setItem(LAST_WORKSPACE_KEY, id);
}

export function readLastWorkspaceId(): string | null {
  if (typeof localStorage === "undefined") return null;
  return localStorage.getItem(LAST_WORKSPACE_KEY);
}

export function resolveNewChatWorkspaceId(args: {
  activeWorkspaceId?: string | null;
  lastWorkspaceId?: string | null;
  workspaces: Pick<Workspace, "id">[];
}): string | null {
  const ids = new Set(args.workspaces.map(workspace => workspace.id));
  if (args.activeWorkspaceId && ids.has(args.activeWorkspaceId)) return args.activeWorkspaceId;
  if (args.lastWorkspaceId && ids.has(args.lastWorkspaceId)) return args.lastWorkspaceId;
  if (args.workspaces.length === 1) return args.workspaces[0].id;
  return null;
}
