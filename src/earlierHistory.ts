import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { bridgeApi } from "./api";
import type { SessionEntry } from "./types";

export const EARLIER_PAGE_ENTRIES = 400;

export function mergeEntries(held: readonly SessionEntry[], incoming: readonly SessionEntry[]): SessionEntry[] {
  const byId = new Map<string, SessionEntry>();
  for (const entry of held) byId.set(entry.id, entry);
  for (const entry of incoming) byId.set(entry.id, entry);
  return [...byId.values()].sort((a, b) => a.sequence - b.sequence);
}

export function earlierAnchor(entries: readonly SessionEntry[] | undefined, activeLeafId: string | null | undefined): string | null {
  if (!entries?.length || !activeLeafId) return null;
  const byId = new Map(entries.map(entry => [entry.id, entry] as const));
  let current = byId.get(activeLeafId);
  const seen = new Set<string>();
  while (current?.parentEntryId && !seen.has(current.id)) {
    seen.add(current.id);
    const parent = byId.get(current.parentEntryId);
    if (!parent) return current.id;
    current = parent;
  }
  return null;
}

export interface EarlierHistory {
  entries: SessionEntry[] | undefined;
  available: boolean;
  loading: boolean;
  failed: boolean;
  load: () => void;
}

interface Held {
  sessionId: string;
  entries: SessionEntry[];
  window: readonly SessionEntry[];
}

interface Status {
  sessionId: string | undefined;
  loading: boolean;
  failed: boolean;
  exhausted: ReadonlySet<string>;
}

const idle = (sessionId: string | undefined): Status => ({ sessionId, loading: false, failed: false, exhausted: new Set() });

function ownEntries(entries: readonly SessionEntry[] | undefined, sessionId: string): readonly SessionEntry[] {
  return entries?.length && entries[0]?.sessionId === sessionId ? entries : [];
}

export function useEarlierHistory(sessionId: string | undefined, windowEntries: SessionEntry[] | undefined, activeLeafId: string | null | undefined, ready: boolean): EarlierHistory {
  const [held, setHeld] = useState<Held | null>(null);
  const [rawStatus, setStatus] = useState<Status>(() => idle(sessionId));
  const status = rawStatus.sessionId === sessionId ? rawStatus : idle(sessionId);

  let current = sessionId && held?.sessionId === sessionId ? held : null;
  const own = sessionId ? ownEntries(windowEntries, sessionId) : [];
  if (current && own.length && current.window !== own) {
    current = { ...current, entries: mergeEntries(current.entries, own), window: own };
    setHeld(current);
  }
  const entries = current && windowEntries ? current.entries : windowEntries;
  const anchor = useMemo(() => earlierAnchor(entries, activeLeafId), [entries, activeLeafId]);
  const available = ready && !!sessionId && anchor !== null && !status.exhausted.has(anchor);

  const latest = useRef({ sessionId, anchor, own, available });
  useEffect(() => { latest.current = { sessionId, anchor, own, available }; });
  const inFlight = useRef<string | null>(null);

  const load = useCallback(() => {
    const { sessionId: target, anchor: before, own: window, available: open } = latest.current;
    if (!target || !before || !open || inFlight.current === target) return;
    inFlight.current = target;
    setStatus(previous => ({ ...(previous.sessionId === target ? previous : idle(target)), loading: true, failed: false }));
    void bridgeApi.earlierEntries(target, before, EARLIER_PAGE_ENTRIES).then(page => {
      if (inFlight.current === target) inFlight.current = null;
      if (latest.current.sessionId !== target) return;
      const own = page.entries.filter(entry => entry.sessionId === target);
      setHeld(previous => {
        const base = previous?.sessionId === target ? previous : { sessionId: target, entries: [...window], window };
        return { ...base, entries: mergeEntries(own, base.entries) };
      });
      setStatus(previous => {
        const next = previous.sessionId === target ? previous : idle(target);
        const ended = !own.length ? before : !page.hasMore ? own[0]!.id : null;
        return { ...next, loading: false, exhausted: ended ? new Set([...next.exhausted, ended]) : next.exhausted };
      });
    }, () => {
      if (inFlight.current === target) inFlight.current = null;
      if (latest.current.sessionId !== target) return;
      setStatus(previous => ({ ...(previous.sessionId === target ? previous : idle(target)), loading: false, failed: true }));
    });
  }, []);

  return useMemo(() => ({ entries, available, loading: status.loading, failed: status.failed, load }), [entries, available, status.loading, status.failed, load]);
}
