import type { SessionEntry, SessionForestSnapshot, SessionHistoryPage } from "./types";

/** The page a chat paints first: a few screens of whole turns, small enough
 * to arrive, parse and project in one short step even when tool output is
 * heavy. The rest pages in as the reader scrolls up. */
export const FIRST_HISTORY_PAGE = { maxEntries: 160, maxBytes: 1024 * 1024 } as const;
/** A page the reader pulls by scrolling up, or a refresh walks back through. */
export const OLDER_HISTORY_PAGE = { maxEntries: 400, maxBytes: 4 * 1024 * 1024 } as const;
/** How many older pages a refresh reads to reach what it already holds before
 * it gives up and shows the newest page on its own. */
export const RECONNECT_PAGES = 4;

/** What a chat's surroundings say before they have been read: nothing yet.
 * Divergence stays unknown until the details read has checked it, so a fast
 * open never claims the workspace is aligned. */
function noDetails(sessionId: string): SessionForestSnapshot {
  return {
    sessionId,
    entries: [],
    activeProcessEntries: [],
    head: null,
    leaves: [],
    workerLeases: [],
    workerRuntimes: [],
    workerQueue: [],
    usage: [],
    reasons: [],
    policyLimits: { maxWorkersPerTurn: 0, maxStrongWorkersPerTurn: 0, maxCapabilityUnitsPerTurn: 0 },
    repositoryDivergence: { status: "unknown", selectedState: null, currentState: { status: "unavailable" } },
    completion: null,
    entryWindow: { returned: 0, total: 0, trimmedPayloads: 0 },
  };
}

/** Entries by id, the incoming copy winning, ordered by sequence. */
function mergeEntries(held: readonly SessionEntry[], incoming: readonly SessionEntry[]): SessionEntry[] {
  const byId = new Map<string, SessionEntry>();
  for (const entry of held) byId.set(entry.id, entry);
  for (const entry of incoming) byId.set(entry.id, entry);
  return [...byId.values()].sort((a, b) => a.sequence - b.sequence);
}

function newestSequence(entries: readonly SessionEntry[]): number {
  return entries.reduce((newest, entry) => Math.max(newest, entry.sequence), 0);
}

/** A forest the transcript can draw from history entries and, when they have
 * arrived, the chat's details (workers, usage, divergence, completion). */
export function forestFromHistory(sessionId: string, entries: SessionEntry[], head: SessionForestSnapshot["head"], details?: SessionForestSnapshot, trimmedPayloads = 0): SessionForestSnapshot {
  const base = details?.sessionId === sessionId ? details : noDetails(sessionId);
  return {
    ...base,
    sessionId,
    entries,
    head: head ?? null,
    entryWindow: { returned: entries.length, total: entries.length, trimmedPayloads },
  };
}

/** The details read on top of the entries already shown. The entries and the
 * head stay the history's: they were read together, and the details read
 * carries only its newest entry. */
export function withDetails(current: SessionForestSnapshot, details: SessionForestSnapshot): SessionForestSnapshot {
  if (details.sessionId !== current.sessionId) return current;
  return { ...details, sessionId: current.sessionId, entries: current.entries, head: current.head, entryWindow: current.entryWindow };
}

/** Does a page of history join entries already held? It does when it starts
 * at the root, starts at an entry held, or starts just after one. */
export function joinsHeld(entries: readonly SessionEntry[], held: ReadonlySet<string>): boolean {
  const oldest = entries[0];
  if (!oldest) return true;
  return !oldest.parentEntryId || held.has(oldest.id) || held.has(oldest.parentEntryId);
}

/**
 * Fold a newly read stretch of history into what a chat already shows. When it
 * joins, the two are merged, so nothing the reader is looking at drops out as
 * the chat grows. When it does not (the chat ran far ahead while away, or
 * its branch moved), the newest stretch replaces what was held: a gap in the
 * middle would read as a conversation that never happened.
 */
export function foldHistory(current: SessionForestSnapshot | undefined, sessionId: string, entries: SessionEntry[], head: SessionForestSnapshot["head"], details?: SessionForestSnapshot, trimmedPayloads = 0): SessionForestSnapshot {
  const own = current?.sessionId === sessionId ? current : undefined;
  const base = details ?? own;
  if (!own?.entries.length) return forestFromHistory(sessionId, entries, head, base, trimmedPayloads);
  const held = new Set(own.entries.map(entry => entry.id));
  let next = joinsHeld(entries, held) ? mergeEntries(own.entries, entries) : entries;
  const last = own.entries[own.entries.length - 1];
  const nextLast = next[next.length - 1];
  // Unchanged history keeps its array, so a details-only change does not
  // re-project the whole conversation.
  if (next.length === own.entries.length && last?.id === nextLast?.id && last?.sequence === nextLast?.sequence) next = own.entries;
  const sameHead = own.head?.activeEntryId === head?.activeEntryId && own.head?.updatedAt === head?.updatedAt;
  return forestFromHistory(sessionId, next, sameHead ? own.head : head, base, trimmedPayloads);
}

/** The history and the details describe the same moment: the details read
 * (made after the digest) saw the head and newest entry the history holds.
 * Only then may the pair be trusted under that digest. */
export function detailsMatchHistory(details: SessionForestSnapshot, page: Pick<SessionHistoryPage, "head" | "entries">): boolean {
  const head = page.head ?? null;
  const detailsHead = details.head ?? null;
  if (!head || !detailsHead) return !head && !detailsHead && !details.entries.length && !page.entries.length;
  return head.activeEntryId === detailsHead.activeEntryId
    && head.updatedAt === detailsHead.updatedAt
    && newestSequence(page.entries) === newestSequence(details.entries);
}

export { newestSequence as newestHistorySequence };

/**
 * The opaque cursors history pages hand back, by the entry they page back
 * from. A reader scrolling up asks for the page before the oldest entry it
 * holds; the cursor for that entry is here when a history page brought it.
 * Bounded: a forgotten cursor only means the next page is read by entry id.
 */
export class HistoryCursors {
  private sessions = new Map<string, Map<string, string>>();
  constructor(private maxSessions = 64, private maxPerSession = 64) {}
  remember(sessionId: string, page: Pick<SessionHistoryPage, "entries" | "olderCursor">) {
    const oldest = page.entries[0];
    if (!oldest || !page.olderCursor) return;
    let own = this.sessions.get(sessionId);
    if (own) this.sessions.delete(sessionId);
    else own = new Map();
    this.sessions.set(sessionId, own);
    own.delete(oldest.id);
    own.set(oldest.id, page.olderCursor);
    while (own.size > this.maxPerSession) own.delete(own.keys().next().value!);
    while (this.sessions.size > this.maxSessions) this.sessions.delete(this.sessions.keys().next().value!);
  }
  get(sessionId: string, entryId: string): string | undefined {
    return this.sessions.get(sessionId)?.get(entryId);
  }
  /** One cursor turned out stale (the daemon refused it). */
  drop(sessionId: string, entryId: string) {
    this.sessions.get(sessionId)?.delete(entryId);
  }
  /** The chat was rewound or forked: every cursor it held pages a branch it left. */
  forget(sessionId: string) {
    this.sessions.delete(sessionId);
  }
}
