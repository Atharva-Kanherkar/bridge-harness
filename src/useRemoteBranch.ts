import { useCallback, useEffect, useRef, useState } from "react";
import { bridgeApi } from "./api";
import type { BaseBranchDivergence } from "./types";

/** A local tracking ref is evidence, not a live remote check. */
export function remoteBranchReady(value: BaseBranchDivergence, branch: string | null | undefined): boolean | undefined {
  if (!branch || value.branch !== branch || value.unavailableReason || !value.head || !value.baseCommit || !value.baseRef) return undefined;
  if (value.baseRef.startsWith("refs/") && !value.baseRef.startsWith("refs/remotes/")) return undefined;
  const ref = value.baseRef.startsWith("refs/remotes/") ? value.baseRef.slice("refs/remotes/".length) : value.baseRef;
  // A different default ref is not evidence, even at the same commit.
  const separator = ref.indexOf("/");
  if (separator <= 0 || ref.slice(separator + 1) !== branch) return undefined;
  return value.head === value.baseCommit;
}

export function useRemoteBranch(sessionId?: string, workspaceId?: string, branch?: string | null, enabled = true) {
  const [evidence, setEvidence] = useState<{ key: string; ready: boolean | undefined; checkout?: BaseBranchDivergence }>();
  const [revision, setRevision] = useState(0);
  const generation = useRef(0);
  const key = JSON.stringify([sessionId, workspaceId, branch]);
  const refresh = useCallback(() => { generation.current += 1; setRevision(value => value + 1); }, []);
  const record = useCallback((ready: boolean) => {
    generation.current += 1;
    setEvidence(previous => ({ key, ready, checkout: previous?.key === key ? previous.checkout : undefined }));
  }, [key]);
  useEffect(() => {
    if (!enabled || !sessionId || !workspaceId) return;
    const request = ++generation.current;
    let cancelled = false;
    bridgeApi.sessionCheckoutDivergence(sessionId).then(value => {
      if (!cancelled && request === generation.current) setEvidence({ key, ready: remoteBranchReady(value, value.branch), checkout: value });
    }).catch(() => {
      if (!cancelled && request === generation.current) setEvidence({ key, ready: undefined });
    });
    return () => { cancelled = true; };
  }, [sessionId, workspaceId, branch, enabled, key, revision]);
  // Each read runs several git processes. A hidden window skips the ticks and
  // rereads once when it is shown again.
  useEffect(() => {
    if (!enabled || !sessionId) return;
    const timer = window.setInterval(() => { if (document.visibilityState !== "hidden") refresh(); }, 10000);
    const onVisible = () => { if (document.visibilityState === "visible") refresh(); };
    document.addEventListener("visibilitychange", onVisible);
    return () => { window.clearInterval(timer); document.removeEventListener("visibilitychange", onVisible); };
  }, [enabled, sessionId, refresh]);
  return { ready: enabled && evidence?.key === key ? evidence.ready : undefined, checkout: enabled && evidence?.key === key ? evidence.checkout : undefined, refresh, record };
}
