// Paging a chat's history: pure, so the desktop and the phone page alike.

import type { SessionEntry } from "./types";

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
