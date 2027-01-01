import { useEffect, useState } from "react";
import { bridgeApi } from "../../api";
import { friendlyError } from "../../errors";
import type { ArchivedChat } from "../../protocol/generated/protocol";
import { useResetOnChange } from "../../useResetOnChange";
import { REVEAL_STEP } from "./ArchiveList";

interface Loaded {
  query: string;
  revision: number;
  chats: ArchivedChat[];
  /** Where the next page starts on the host. It counts rows the host sent, not
   *  rows kept: a chat archived meanwhile pushes one already shown onto the
   *  next page. */
  next: number;
  hasMore: boolean;
}

/**
 * The archive, read a page at a time as the list asks for more rows. Nothing is
 * read while `enabled` is false, and the rows already read are kept.
 */
export function useArchivedChats(query: string, enabled: boolean) {
  const [loaded, setLoaded] = useState<Loaded>();
  const [revision, setRevision] = useState(0);
  const [wanted, setWanted] = useState(REVEAL_STEP);
  const [attempt, setAttempt] = useState(0);
  const [error, setError] = useState<string>();
  useResetOnChange([query], () => { setWanted(REVEAL_STEP); setError(undefined); });

  const current = loaded?.query === query && loaded.revision === revision ? loaded : undefined;
  const needed = enabled && (!current || (current.hasMore && wanted > current.chats.length));

  useEffect(() => {
    if (!needed) return;
    let active = true;
    // Every row wanted arrives in one update, so reading the archive again
    // never shortens the list under a reader who has scrolled down it.
    const read = async () => {
      const chats = [...current?.chats ?? []];
      const seen = new Set(chats.map(chat => chat.id));
      let next = current?.next ?? 0;
      let hasMore = true;
      while (hasMore && chats.length < wanted) {
        const page = await bridgeApi.listArchivedChats(query, next);
        if (!active) return;
        for (const chat of page.chats) if (!seen.has(chat.id)) { seen.add(chat.id); chats.push(chat); }
        next += page.chats.length;
        hasMore = page.hasMore && page.chats.length > 0;
      }
      setError(undefined);
      setLoaded({ query, revision, chats, next, hasMore });
    };
    read().catch(cause => { if (active) setError(friendlyError(cause, "Couldn't load your archived chats.")); });
    return () => { active = false; };
  }, [needed, current, query, revision, wanted, attempt]);

  const chats = loaded?.chats.slice(0, wanted) ?? [];
  return {
    /** The rows to draw. The last search's rows stay until the next one answers. */
    chats,
    /** The search those rows answer. */
    answered: loaded?.query,
    total: loaded && (loaded.hasMore ? `${loaded.chats.length}+` : loaded.chats.length),
    more: Boolean(current && (current.hasMore || current.chats.length > chats.length)),
    error,
    reveal: () => setWanted(chats.length + REVEAL_STEP),
    retry: () => { setError(undefined); setAttempt(value => value + 1); },
    /** Read the archive again, as far down as it was read before. */
    refresh: () => setRevision(value => value + 1),
  };
}
