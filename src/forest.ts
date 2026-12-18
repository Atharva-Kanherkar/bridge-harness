import { useEffect, useRef, useState, useLayoutEffect } from "react";
import { bridgeApi } from "./api";
import { startSerialPoll } from "./polling";
import type { SessionForestSnapshot } from "./types";
import { useResetOnChange } from "./useResetOnChange";

export function mergeForestSnapshot(
  current: SessionForestSnapshot | undefined,
  next: SessionForestSnapshot,
): SessionForestSnapshot {
  if (!current) return next;
  const last = current.entries[current.entries.length - 1];
  const nextLast = next.entries[next.entries.length - 1];
  const entriesUnchanged =
    current.entries.length === next.entries.length &&
    last?.id === nextLast?.id &&
    last?.sequence === nextLast?.sequence;
  return entriesUnchanged ? { ...next, entries: current.entries } : next;
}

export function usePolledSessionForest(sessionId: string, intervalMs = 3000): SessionForestSnapshot | undefined {
  const [forest, setForest] = useState<SessionForestSnapshot>();
  const digestRef = useRef("");
  useResetOnChange([sessionId, intervalMs], () => setForest(undefined));
  useLayoutEffect(() => { digestRef.current = ""; }, [sessionId, intervalMs]);
  useEffect(() => {
    let active = true;
    let pollsSinceFullFetch = 0;
    const refresh = async () => {
      const digest = await bridgeApi.sessionForestDigest(sessionId).catch(() => undefined);
      const force = pollsSinceFullFetch >= 9 || digest === undefined;
      if (!active) return;
      if (!force && digest === digestRef.current) {
        pollsSinceFullFetch += 1;
        return;
      }
      const value = await bridgeApi.sessionForest(sessionId).catch(() => undefined);
      if (!active) return;
      pollsSinceFullFetch = 0;
      if (!value) return;
      digestRef.current = digest ?? "";
      setForest(current => mergeForestSnapshot(current, value));
    };
    const stop = startSerialPoll(refresh, intervalMs);
    return () => { active = false; stop(); };
  }, [sessionId, intervalMs]);
  return forest;
}
