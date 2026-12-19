import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { bridgeApi } from "./api";
import { earlierAnchor, mergeEntries } from "./earlierEntries";
import type { SessionEntry } from "./types";

export { earlierAnchor, mergeEntries };

/**
 * Entries one earlier page asks for. A snapshot carries a chat's newest 1,500
 * entries; a reader scrolling past them pulls pages of this size. Small enough
 * to arrive in one short read, large enough to be several screens of rows.
 */
export const EARLIER_PAGE_ENTRIES = 400;

export interface EarlierHistory {
  /** What the transcript projects: the snapshot's window and every earlier page held. */
  entries: SessionEntry[] | undefined;
  /** More of the active branch exists before the oldest entry held. */
  available: boolean;
  loading: boolean;
  /** The last page failed; `load` tries again. */
  failed: boolean;
  load: () => void;
}

interface Held {
  sessionId: string;
  entries: SessionEntry[];
  /** The snapshot window last folded in. */
  window: readonly SessionEntry[];
}

interface Status {
  sessionId: string | undefined;
  loading: boolean;
  failed: boolean;
  /** Entries known to have nothing before them, whatever their parent says. */
  exhausted: ReadonlySet<string>;
}

const idle = (sessionId: string | undefined): Status => ({ sessionId, loading: false, failed: false, exhausted: new Set() });

function ownEntries(entries: readonly SessionEntry[] | undefined, sessionId: string): readonly SessionEntry[] {
  return entries?.length && entries[0]?.sessionId === sessionId ? entries : [];
}

/**
 * One chat's history past its snapshot window, fetched a page at a time.
 *
 * Nothing is fetched until `load` runs, which the transcript calls as the
 * reader nears the top of what it holds. Once a page is held, every later
 * snapshot is folded into it: the snapshot is always the newest 1,500 entries,
 * so as a live chat grows its window slides forward, and an entry that leaves
 * it must stay held or the branch would break above the window.
 *
 * `ready` says the snapshot is the full window, not a chat's first page, which
 * is still on its way and covers the gap by itself.
 */
export function useEarlierHistory(sessionId: string | undefined, windowEntries: SessionEntry[] | undefined, activeLeafId: string | null | undefined, ready: boolean): EarlierHistory {
  const [held, setHeld] = useState<Held | null>(null);
  const [rawStatus, setStatus] = useState<Status>(() => idle(sessionId));
  const status = rawStatus.sessionId === sessionId ? rawStatus : idle(sessionId);

  let current = sessionId && held?.sessionId === sessionId ? held : null;
  // Adjusted during render, so the projection never sees a window that slid
  // past the pages held above it.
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
        // An empty page, or one that reached the root, settles where the
        // branch ends even if a parent id points outside this chat.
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
