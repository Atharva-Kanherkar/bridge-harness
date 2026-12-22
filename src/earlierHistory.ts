import { useCallback, useMemo, useRef, useState } from "react";
import { bridgeApi } from "./api";
import { READING_FROM, chatViewState } from "./chatViewState";
import { OLDER_HISTORY_PAGE, RETAINED_HISTORY_ENTRIES, bounded, type HistoryCursors } from "./sessionHistory";
import type { SessionEntry } from "./types";
import { useLatest } from "./useLatest";

/**
 * Entries one earlier page asks for. A snapshot carries a chat's newest 1,500
 * entries; a reader scrolling past them pulls pages of this size. Small enough
 * to arrive in one short read, large enough to be several screens of rows.
 */
export const EARLIER_PAGE_ENTRIES = 400;

/** Entries by id, the incoming copy winning, ordered by sequence. */
export function mergeEntries(held: readonly SessionEntry[], incoming: readonly SessionEntry[]): SessionEntry[] {
  const byId = new Map<string, SessionEntry>();
  for (const entry of held) byId.set(entry.id, entry);
  for (const entry of incoming) byId.set(entry.id, entry);
  return [...byId.values()].sort((a, b) => a.sequence - b.sequence);
}

/**
 * Where the next earlier page starts: the oldest entry the active branch
 * reaches in `entries`, when it still names a parent the client does not hold.
 * `null` when the branch reaches its root, or there is no branch to walk.
 */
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

/** Entries kept above the row the reader is on, so a trim never lands just
 * over their screen. */
const READING_MARGIN = 200;

/**
 * The pages held, bounded like a chat's own reads as the live window slides:
 * at most RETAINED_HISTORY_ENTRIES while the reader follows the newest
 * message, and everything from a little above the row they are on while they
 * read further back. A chat cannot drop the rows on screen or leave a gap, so
 * only a reader parked far back holds more, and only until they come down.
 */
function retained(sessionId: string, entries: SessionEntry[], heldBefore: number): SessionEntry[] {
  const reading = chatViewState.get<string>(sessionId, READING_FROM);
  let limit = RETAINED_HISTORY_ENTRIES;
  if (reading) {
    const at = entries.findIndex(entry => entry.id === reading);
    // A row with no entry of its own (a live one): keep what was held.
    limit = Math.max(limit, at >= 0 ? entries.length - Math.max(0, at - READING_MARGIN) : heldBefore);
  }
  return bounded(entries, limit);
}

/** Does a window join the entries held? Its oldest entry is held, follows one
 * held, or is the root of the branch. */
function joinsHeldEntries(window: readonly SessionEntry[], held: readonly SessionEntry[]): boolean {
  const oldest = window[0];
  if (!oldest?.parentEntryId) return true;
  return held.some(entry => entry.id === oldest.id || entry.id === oldest.parentEntryId);
}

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
 * window is folded into it: as a live chat grows its window slides forward,
 * and an entry that leaves it stays held while the reader may still be on it,
 * then drops with the oldest turns (see `retained`).
 *
 * `ready` says the snapshot is the full window, not a chat's first page, which
 * is still on its way and covers the gap by itself.
 */
export function useEarlierHistory(sessionId: string | undefined, windowEntries: SessionEntry[] | undefined, activeLeafId: string | null | undefined, ready: boolean, cursors?: HistoryCursors): EarlierHistory {
  const [held, setHeld] = useState<Held | null>(null);
  const [rawStatus, setStatus] = useState<Status>(() => idle(sessionId));
  const status = rawStatus.sessionId === sessionId ? rawStatus : idle(sessionId);

  let current = sessionId && held?.sessionId === sessionId ? held : null;
  // Adjusted during render, so the projection never sees a window that slid
  // past the pages held above it.
  const own = sessionId ? ownEntries(windowEntries, sessionId) : [];
  if (current && own.length && current.window !== own) {
    // A window that does not join the pages held (the chat ran far ahead, or
    // a refresh replaced what it showed) starts the held history over: a gap
    // between the two would read as turns that never happened.
    current = joinsHeldEntries(own, current.entries)
      ? { ...current, entries: retained(current.sessionId, mergeEntries(current.entries, own), current.entries.length), window: own }
      : { sessionId: current.sessionId, entries: [...own], window: own };
    setHeld(current);
  }
  const entries = current && windowEntries ? current.entries : windowEntries;
  const anchor = useMemo(() => earlierAnchor(entries, activeLeafId), [entries, activeLeafId]);
  const available = ready && !!sessionId && anchor !== null && !status.exhausted.has(anchor);

  // Current before any passive effect runs: the transcript, a child, asks for
  // the page from its own effect on the very commit that makes one available,
  // and in a chat too short to scroll nothing asks a second time.
  const latest = useLatest({ sessionId, anchor, own, available, cursors });
  const inFlight = useRef<string | null>(null);

  const load = useCallback(() => {
    const { sessionId: target, anchor: before, own: window, available: open, cursors: known } = latest.current;
    if (!target || !before || !open || inFlight.current === target) return;
    inFlight.current = target;
    setStatus(previous => ({ ...(previous.sessionId === target ? previous : idle(target)), loading: true, failed: false }));
    // A history page brought a cursor for this entry: page back on whole
    // turns. Otherwise read the entries before it by id.
    const cursor = known?.get(target, before);
    const read: Promise<{ entries: SessionEntry[]; hasMore: boolean }> = cursor
      ? bridgeApi.sessionHistory(target, { cursor, ...OLDER_HISTORY_PAGE }).then(page => {
        known?.remember(target, page);
        return { entries: page.entries, hasMore: !!page.olderCursor };
      }, error => {
        // A refused cursor is not retried: the next try reads by entry id.
        known?.drop(target, before);
        throw error;
      })
      : bridgeApi.earlierEntries(target, before, EARLIER_PAGE_ENTRIES);
    void read.then(page => {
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
  }, [latest]);

  return useMemo(() => ({ entries, available, loading: status.loading, failed: status.failed, load }), [entries, available, status.loading, status.failed, load]);
}
