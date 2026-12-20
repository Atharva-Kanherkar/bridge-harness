import { useEffect } from "react";
import { startSerialPoll } from "./polling";
import type { Workspace } from "./types";

export const PLAIN_FOLDER_POLL_MS = 5000;

export function plainFolderId(workspace: Pick<Workspace, "id" | "path" | "projectId"> | undefined): string | undefined {
  return workspace?.path && !workspace.projectId ? workspace.id : undefined;
}

export function usePlainFolderWatch(workspaceId: string | undefined, refresh: (workspaceId: string) => Promise<unknown>) {
  useEffect(() => {
    if (!workspaceId) return;
    return startSerialPoll(() => refresh(workspaceId), PLAIN_FOLDER_POLL_MS);
  }, [workspaceId, refresh]);
}
