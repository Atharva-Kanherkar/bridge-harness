import { useEffect, useState } from "react";
import { bridgeApi } from "./api";
import { startSerialPoll } from "./polling";
import type { SessionChangesResult, Workspace } from "./types";

export interface ReviewBadge {
  scope: "chat" | "folder";
  files: number;
  additions: number;
  deletions: number;
}

export function reviewBadge(
  chat: SessionChangesResult | undefined,
  chatLoaded: boolean,
  workspace: Pick<Workspace, "dirtyFiles" | "additions" | "deletions">,
): ReviewBadge | null {
  if (chat?.available && chat.changes) {
    const files = chat.changes.totalFiles ?? chat.changes.files.length;
    return files > 0 ? { scope: "chat", files, additions: chat.additions, deletions: chat.deletions } : null;
  }
  if (!chatLoaded) return null;
  return workspace.dirtyFiles > 0
    ? { scope: "folder", files: workspace.dirtyFiles, additions: workspace.additions, deletions: workspace.deletions }
    : null;
}

const sameStats = (a: SessionChangesResult, b: SessionChangesResult) =>
  a.available === b.available && a.unavailableReason === b.unavailableReason && a.turns === b.turns
  && a.additions === b.additions && a.deletions === b.deletions
  && (a.changes?.totalFiles ?? a.changes?.files.length) === (b.changes?.totalFiles ?? b.changes?.files.length)
  && (a.changes?.files ?? []).every((file, index) => {
    const other = b.changes?.files[index];
    return !!other && other.path === file.path && other.additions === file.additions && other.deletions === file.deletions;
  });

export function useChatChanges(sessionId: string | undefined, enabled: boolean, intervalMs = 5000, settled?: (result: SessionChangesResult) => boolean) {
  const [state, setState] = useState<{ sessionId: string; result?: SessionChangesResult; failed?: boolean }>();
  const kept = state?.sessionId === sessionId ? state?.result : undefined;
  const done = !!kept && !!settled?.(kept);
  useEffect(() => {
    if (!sessionId || !enabled || done) return;
    let active = true;
    const stop = startSerialPoll(async () => {
      try {
        const result = await bridgeApi.sessionChanges(sessionId);
        if (active) setState(current => current?.sessionId === sessionId && current.result && sameStats(current.result, result) ? current : { sessionId, result });
      } catch {
        if (active) setState(current => current?.sessionId === sessionId && current.failed ? current : { sessionId, failed: true });
      }
    }, intervalMs);
    return () => { active = false; stop(); };
  }, [sessionId, enabled, intervalMs, done]);
  const current = state?.sessionId === sessionId ? state : undefined;
  const result = current?.result;
  const files = result?.changes?.totalFiles ?? result?.changes?.files.length ?? 0;
  return {
    result,
    loaded: !sessionId || !enabled || !!current,
    signal: result ? `${result.turns}:${files}:${result.additions}:${result.deletions}` : "",
  };
}
