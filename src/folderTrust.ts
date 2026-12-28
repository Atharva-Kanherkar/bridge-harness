// Whether Claude may load a project's own CLAUDE.md, settings and hooks. A
// folder nobody trusted keeps them out, so the first new Claude chat there
// asks. Closing the question saves nothing: it comes back after a restart.

import { useCallback, useEffect, useState } from "react";
import { bridgeApi } from "./api";

export type FolderQuestion = { folder: string; files: string[] };

export type FolderTrustPrompt = {
  question: FolderQuestion | undefined;
  answer: (trusted: boolean) => Promise<void>;
  dismiss: () => void;
};

/** The question for a new Claude chat in `workspaceId`; null when none is open. */
export function useFolderTrust(workspaceId: string | null, account: string | null | undefined): FolderTrustPrompt {
  const [found, setFound] = useState<FolderQuestion & { workspaceId: string }>();
  const [dismissed, setDismissed] = useState<ReadonlySet<string>>(() => new Set());
  useEffect(() => {
    if (!workspaceId) return;
    let live = true;
    bridgeApi.getFolderTrust(workspaceId, account).then(({ folder, files }) => {
      if (live) setFound(folder ? { workspaceId, folder, files } : undefined);
    }, error => {
      // The chat still works without the project's files, as it did before.
      console.debug("[folder-trust] could not check the folder", error);
      if (live) setFound(undefined);
    });
    return () => { live = false; };
  }, [workspaceId, account]);
  const question = found && found.workspaceId === workspaceId && !dismissed.has(found.folder) ? found : undefined;
  const folder = question?.folder;
  const dismiss = useCallback(() => {
    if (folder) setDismissed(current => new Set(current).add(folder));
  }, [folder]);
  const answer = useCallback(async (trusted: boolean) => {
    if (!folder) return;
    await bridgeApi.saveAppPreferences({ folderTrust: { [folder]: trusted } });
    setFound(undefined);
  }, [folder]);
  return { question, answer, dismiss };
}
