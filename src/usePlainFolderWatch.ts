import { useEffect } from "react";
import { startSerialPoll } from "./polling";
import type { Workspace } from "./types";

/** How often a plain folder on screen is asked whether it is a repository now. */
export const PLAIN_FOLDER_POLL_MS = 5000;

/** The folder to watch: one with a path and no Git project yet. */
export function plainFolderId(workspace: Pick<Workspace, "id" | "path" | "projectId"> | undefined): string | undefined {
  return workspace?.path && !workspace.projectId ? workspace.id : undefined;
}

/**
 * Re-read a plain folder while a screen that offers a branch or a worktree is
 * showing it. An open chat already polls its own folder; the new-chat screen
 * and the new-orchestrator dialog have no chat to do it, so a `git init` run
 * elsewhere would leave those choices off. The core links the folder while
 * answering, and a linked folder is no longer watched.
 */
export function usePlainFolderWatch(workspaceId: string | undefined, refresh: (workspaceId: string) => Promise<unknown>) {
  useEffect(() => {
    if (!workspaceId) return;
    return startSerialPoll(() => refresh(workspaceId), PLAIN_FOLDER_POLL_MS);
  }, [workspaceId, refresh]);
}
