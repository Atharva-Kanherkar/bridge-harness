import { useCallback, useEffect, useRef, useState, useLayoutEffect } from "react";
import { bridgeApi } from "./api";
import { friendlyError } from "./errors";
import type { ChatSearchHit, SearchChatsResult } from "./protocol/generated/protocol";
import { useResetOnChange } from "./useResetOnChange";

export const CHAT_SEARCH_MIN_CHARS = 2;
export const CHAT_SEARCH_DEBOUNCE_MS = 180;

const FIND_COMMAND = /^\/find\b\s*([\s\S]*)$/i;

export function parseFindCommand(text: string): string | null {
  const match = FIND_COMMAND.exec(text.trim());
  return match ? match[1].trim() : null;
}

export function canSearchDeeper(result: SearchChatsResult | undefined): boolean {
  return !!result && result.stage === "index" && result.deepAvailable && !result.confident;
}

export interface ChatSearchSnapshot {
  query: string;
  result: SearchChatsResult;
  selectedId: string;
  scrollTop: number;
}

export interface ChatSearchRequest {
  query: string;
  nonce: number;
  deep?: boolean;
  restore?: ChatSearchSnapshot;
}

export type OpenSearchHit = (hit: ChatSearchHit, back: ChatSearchSnapshot) => boolean;

export interface ChatSearchState {
  result?: SearchChatsResult;
  loading: boolean;
  deepRunning: boolean;
  error?: string;
}

export function useChatSearch(query: string, seed?: SearchChatsResult): ChatSearchState & { runDeep: () => void; retry: () => void } {
  const trimmed = query.trim();
  const seeded = seed && seed.query === trimmed ? seed : undefined;
  const [state, setState] = useState<ChatSearchState>(() => seeded
    ? { result: seeded, loading: false, deepRunning: false }
    : { loading: trimmed.length >= CHAT_SEARCH_MIN_CHARS, deepRunning: false });
  const generation = useRef(0);
  const [attempt, setAttempt] = useState(0);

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
