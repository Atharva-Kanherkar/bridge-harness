import { READING_BACK, chatViewState } from "./chatViewState";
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
/** The most entries a chat keeps from its own reads while it grows: the
 * window the full snapshot used to carry. Past it the oldest whole turns drop
 * off the top as new ones arrive, so a live chat left open does not grow
 * without end. Nothing drops while the reader is scrolled up. */
export const RETAINED_HISTORY_ENTRIES = 1500;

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

/** Where `sequence` sits in entries ordered by sequence: its index, or the
 * index it would take. */
function sequenceIndex(entries: readonly SessionEntry[], sequence: number): number {
  let low = 0;
  let high = entries.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (entries[middle]!.sequence < sequence) low = middle + 1;
    else high = middle;
  }
  return low;
}

/** Where newer history starts over the entries held (ordered by sequence),
 * or -1 when it does not join them. It joins at the root, at an entry held,
 * or just after the entry held before it: an entry whose parent is held
 * further back belongs to another branch. */
function joinIndex(held: readonly SessionEntry[], entries: readonly SessionEntry[]): number {
  const oldest = entries[0];
  if (!oldest) return held.length;
  const at = sequenceIndex(held, oldest.sequence);
  if (held[at]?.id === oldest.id || !oldest.parentEntryId) return at;
  return at > 0 && held[at - 1]!.id === oldest.parentEntryId ? at : -1;
}

/** The same rule the daemon pages by: a turn opens at `turn.started`, or at
 * a user message that no `turn.started` opened. */
function opensTurn(entries: readonly SessionEntry[], index: number): boolean {
  const kind = entries[index]?.kind;
  if (kind === "turn.started") return true;
  return kind === "user.message" && (index === 0 || entries[index - 1]?.kind !== "turn.started");
}

/** At most `limit` entries, the newest, starting at a turn when one opens in
 * the part kept. */
export function bounded(entries: SessionEntry[], limit: number): SessionEntry[] {
  const excess = entries.length - limit;
  if (excess <= 0) return entries;
  let start = excess;
  while (start < entries.length && !opensTurn(entries, start)) start += 1;
  return entries.slice(start < entries.length ? start : excess);
}

/** What a growing chat keeps of `entries`: all of it while its reader is
 * scrolled up, the newest RETAINED_HISTORY_ENTRIES once they follow again. */
export function retained(sessionId: string, entries: SessionEntry[]): SessionEntry[] {
  return chatViewState.get<boolean>(sessionId, READING_BACK) ? entries : bounded(entries, RETAINED_HISTORY_ENTRIES);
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

/** Does a page of history join entries already held, ordered by sequence? */
export function joinsHeld(entries: readonly SessionEntry[], held: readonly SessionEntry[]): boolean {
  return joinIndex(held, entries) >= 0;
}

/**
 * Fold a newly read stretch of history into what a chat already shows. When it
 * joins, it replaces what it overlaps and extends what was held, so nothing the
 * reader is looking at drops out as the chat grows. When it does not (the chat
 * ran far ahead while away, or its branch moved), the newest stretch replaces
 * what was held: a gap in the middle would read as a conversation that never
 * happened. Either way the result is bounded by `retained`.
 *
 * A poll that brings nothing new costs a binary search: the held array is kept
 * as it was, so the transcript is not projected again.
 */
export function foldHistory(current: SessionForestSnapshot | undefined, sessionId: string, entries: SessionEntry[], head: SessionForestSnapshot["head"], details?: SessionForestSnapshot, trimmedPayloads = 0): SessionForestSnapshot {
  const own = current?.sessionId === sessionId ? current : undefined;
  const base = details ?? own;
  const held = own?.entries ?? [];
  if (!held.length) return forestFromHistory(sessionId, bounded(entries, RETAINED_HISTORY_ENTRIES), head, base, trimmedPayloads);
  const at = joinIndex(held, entries);
  const last = held[held.length - 1];
  const nextLast = entries[entries.length - 1];
  const unchanged = at >= 0 && held.length - at === entries.length && last?.id === nextLast?.id && last?.sequence === nextLast?.sequence;
  const next = unchanged ? held
    : retained(sessionId, at >= 0 ? held.slice(0, at).concat(entries) : entries);
  const kept = own?.head;
  const sameHead = kept?.activeEntryId === head?.activeEntryId && kept?.updatedAt === head?.updatedAt;
  return forestFromHistory(sessionId, next, sameHead ? kept ?? null : head, base, trimmedPayloads);
}

/** A full snapshot as a history page: what a daemon from before history pages
 * answers with, its details riding along. */
export function historyFromSnapshot(snapshot: SessionForestSnapshot): SessionHistoryPage {
  return {
    sessionId: snapshot.sessionId,
    head: snapshot.head,
    revision: "",
    entries: snapshot.entries,
    olderCursor: null,
    trimmedPayloads: snapshot.entryWindow?.trimmedPayloads ?? 0,
  };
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
