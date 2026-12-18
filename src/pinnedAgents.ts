import { useCallback, useState } from "react";

export const PINNED_AGENTS_KEY = "bridge.agents.pinned";

export function readPinnedAgents(storage: Pick<Storage, "getItem"> = localStorage): Set<string> {
  try {
    const parsed: unknown = JSON.parse(storage.getItem(PINNED_AGENTS_KEY) ?? "[]");
    return new Set(Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === "string" && id !== "") : []);
  } catch {
    return new Set();
  }
}

export function writePinnedAgents(ids: ReadonlySet<string>, storage: Pick<Storage, "setItem"> = localStorage): void {
  try {
    storage.setItem(PINNED_AGENTS_KEY, JSON.stringify([...ids]));
  } catch {
  }
}

export function usePinnedAgents(): [ReadonlySet<string>, (sessionId: string) => void] {
  const [pinned, setPinned] = useState<ReadonlySet<string>>(() => readPinnedAgents());
  const toggle = useCallback((sessionId: string) => {
    setPinned(current => {
      const next = new Set(current);
      if (next.has(sessionId)) next.delete(sessionId); else next.add(sessionId);
      writePinnedAgents(next);
      return next;
    });
  }, []);
  return [pinned, toggle];
}
