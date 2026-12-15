// Cross-chat search from the sidebar: "find that chat" from a vague memory.
//
// The index answers as you type. Arrows choose a card and Enter opens it.
// When the index is unsure, a separate Search deeper action asks for the deep
// stage, which may run a small model turn. The deep result replaces the typed one; a response that
// arrives after the query moved on is dropped, so a slow deep search can
// never overwrite the cards for a newer query. A changed query clears the old
// cards at once, so nothing on screen belongs to words no longer typed.

import { useCallback, useEffect, useRef, useState, useLayoutEffect } from "react";
import { bridgeApi } from "./api";
import { friendlyError } from "./errors";
import type { ChatSearchHit, SearchChatsResult } from "./protocol/generated/protocol";
import { useResetOnChange } from "./useResetOnChange";

export const CHAT_SEARCH_MIN_CHARS = 2;
export const CHAT_SEARCH_DEBOUNCE_MS = 180;

const FIND_COMMAND = /^\/find\b\s*([\s\S]*)$/i;

/** The query of a `/find <query>` composer turn, or null when the text is not
 *  one. An empty query is still a find request: it opens an empty search. */
export function parseFindCommand(text: string): string | null {
  const match = FIND_COMMAND.exec(text.trim());
  return match ? match[1].trim() : null;
}

/** Whether the explicit Search deeper action applies to this answer: the
 *  index answered, was unsure, and the deep stage may run. Enter never asks
 *  for it; Enter opens the selected card. */
export function canSearchDeeper(result: SearchChatsResult | undefined): boolean {
  return !!result && result.stage === "index" && result.deepAvailable && !result.confident;
}

/** Everything Back needs to put the sidebar search where it was: the same
 *  words, the same answer (no new request), the same row and scroll. Held in
 *  memory only, never written anywhere. */
export interface ChatSearchSnapshot {
  query: string;
  result: SearchChatsResult;
  selectedId: string;
  scrollTop: number;
}

/** A request for the sidebar search field. `/find` asks for the deep stage;
 *  the launcher's Search all chats starts with the index like typing does; a
 *  restore puts an earlier answer back without asking again. A new `nonce`
 *  repeats a request for the same words. */
export interface ChatSearchRequest {
  query: string;
  nonce: number;
  /** Run the deep stage once the field holds the query (`/find`). */
  deep?: boolean;
  restore?: ChatSearchSnapshot;
}

/** Opens a chosen hit. Returns false when the chat cannot be opened any more,
 *  so the search stays on screen and says so. */
export type OpenSearchHit = (hit: ChatSearchHit, back: ChatSearchSnapshot) => boolean;

export interface ChatSearchState {
  result?: SearchChatsResult;
  /** The index request for the current query is in flight. */
  loading: boolean;
  /** The deep request for the current query is in flight. */
  deepRunning: boolean;
  error?: string;
}

/** Index results for `query` as it is typed, plus an explicit deep run.
 *  `seed` is an answer already in hand for exactly this query (Back from a
 *  result): it is shown as it is and nothing is requested. */
export function useChatSearch(query: string, seed?: SearchChatsResult): ChatSearchState & { runDeep: () => void; retry: () => void } {
  const trimmed = query.trim();
  const seeded = seed && seed.query === trimmed ? seed : undefined;
  const [state, setState] = useState<ChatSearchState>(() => seeded
    ? { result: seeded, loading: false, deepRunning: false }
    : { loading: trimmed.length >= CHAT_SEARCH_MIN_CHARS, deepRunning: false });
  // Every request carries the generation it was made in; only the latest
  // generation may write state.
  const generation = useRef(0);
  // Retry asks the index again for the same words.
  const [attempt, setAttempt] = useState(0);

  // A new query retires the old answer before it paints: its rows, its error
  // and anything that could act on them. The generation moves in that commit,
  // so an answer for the old query never lands either.
  useResetOnChange([trimmed, seeded], () => {
    if (seeded) setState({ result: seeded, loading: false, deepRunning: false });
    else setState({ loading: trimmed.length >= CHAT_SEARCH_MIN_CHARS, deepRunning: false });
  });
  useLayoutEffect(() => { generation.current += 1; }, [trimmed, seeded, attempt]);
  useEffect(() => {
    if (seeded || trimmed.length < CHAT_SEARCH_MIN_CHARS) return;
    const current = generation.current;
    const timer = window.setTimeout(() => {
      bridgeApi.searchChats(trimmed)
        .then(result => { if (generation.current === current) setState({ result, loading: false, deepRunning: false }); })
        .catch(error => {
          if (generation.current === current) setState({ loading: false, deepRunning: false, error: friendlyError(error, "Couldn't search your chats.") });
        });
    }, CHAT_SEARCH_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [trimmed, seeded, attempt]);

  const retry = useCallback(() => {
    if (trimmed.length < CHAT_SEARCH_MIN_CHARS) return;
    setState({ loading: true, deepRunning: false });
    setAttempt(value => value + 1);
  }, [trimmed]);

  const runDeep = useCallback(() => {
    if (trimmed.length < CHAT_SEARCH_MIN_CHARS) return;
    const current = ++generation.current;
    setState(previous => ({ ...previous, loading: false, deepRunning: true, error: undefined }));
    bridgeApi.searchChats(trimmed, { deep: true })
      .then(result => { if (generation.current === current) setState({ result, loading: false, deepRunning: false }); })
      .catch(error => {
        if (generation.current === current) {
          setState(previous => ({ ...previous, deepRunning: false, error: friendlyError(error, "Couldn't search inside your chats.") }));
        }
      });
  }, [trimmed]);

  return { ...state, runDeep, retry };
}
