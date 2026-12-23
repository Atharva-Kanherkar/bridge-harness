// The note each chat shows in its Page pane (A15): the one it last wrote, or
// the one the person opened from a link in it. Kept across restarts, so a chat
// comes back with its page.

import { useCallback, useSyncExternalStore } from "react";
import { originChat } from "./notesChat";

export const CHAT_PAGES_KEY = "bridge.dock.page.v1";
/** Chats whose page is remembered. The ones touched longest ago go first. */
export const MAX_CHAT_PAGES = 200;

type Stored = Record<string, { page: string; at: number }>;

const listeners = new Set<() => void>();
let cache: Stored | null = null;

export function parseChatPages(raw: string | null): Stored {
  let stored: unknown;
  try {
    stored = JSON.parse(raw ?? "{}");
  } catch {
    return {};
  }
  if (!stored || typeof stored !== "object" || Array.isArray(stored)) return {};
  const clean: Stored = {};
  for (const [chat, entry] of Object.entries(stored as Record<string, unknown>)) {
    const { page, at } = (entry ?? {}) as { page?: unknown; at?: unknown };
    if (typeof page === "string" && page && typeof at === "number") clean[chat] = { page, at };
  }
  return clean;
}

function read(): Stored {
  if (cache === null) {
    let raw: string | null = null;
    try {
      raw = localStorage.getItem(CHAT_PAGES_KEY);
    } catch {
      raw = null;
    }
    cache = parseChatPages(raw);
  }
  return cache;
}

export function readChatPage(chat: string | null | undefined): string | null {
  return chat ? read()[chat]?.page ?? null : null;
}

export function rememberChatPage(chat: string, page: string, now = Date.now()): void {
  const entries = Object.entries({ ...read(), [chat]: { page, at: now } });
  cache = Object.fromEntries(entries.sort(([, a], [, b]) => b.at - a.at).slice(0, MAX_CHAT_PAGES));
  try {
    localStorage.setItem(CHAT_PAGES_KEY, JSON.stringify(cache));
  } catch {
    // Storage full or blocked: the page stays for this session.
  }
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** The page this chat shows, and a way to show another. */
export function useChatPage(chat: string | null | undefined): [string | null, (page: string) => void] {
  const page = useSyncExternalStore(subscribe, () => readChatPage(chat));
  const show = useCallback((next: string) => { if (chat) rememberChatPage(chat, next); }, [chat]);
  return [page, show];
}

/** The chat behind a change's actor, or null for the person or a file. */
export function chatOfActor(actor: string): string | null {
  return originChat({ createdBy: actor, lastActor: actor })?.sessionId ?? null;
}

/** Whether a page may open by itself: once per page in each of a chat's
 *  turns, so a pane the person closed stays closed until they ask again. */
export function pageOpenings(): (chat: string, turn: string | null, page: string) => boolean {
  const opened = new Map<string, { turn: string | null; pages: Set<string> }>();
  return (chat, turn, page) => {
    let now = opened.get(chat);
    if (!now || now.turn !== turn) {
      now = { turn, pages: new Set() };
      opened.set(chat, now);
    }
    if (now.pages.has(page)) return false;
    now.pages.add(page);
    return true;
  };
}

/** Orders what sets a chat's page, an agent's write or the person's click:
 *  each answers whether it is still the newest for that chat. */
export function pageRequests(): (chat: string) => () => boolean {
  const newest = new Map<string, number>();
  return chat => {
    const request = (newest.get(chat) ?? 0) + 1;
    newest.set(chat, request);
    return () => newest.get(chat) === request;
  };
}

/** Tests only: forget the cached read. */
export function resetChatPagesCache() {
  cache = null;
}
