// The Notes page's standing chat, remembered by id so every visit reopens the
// same conversation. A stale id (the chat was archived or deleted) just means
// the next question starts a new one.

import { isHiddenSession } from "./components/sidebarChats";
import type { Session } from "./types";

export const NOTES_CHAT_KEY = "bridge.notes.chatId.v1";
export const NOTES_CHAT_TITLE = "Notes";
/** Selects the notes agent's system prompt on the backend. */
export const NOTES_CHAT_PURPOSE = "notes";

export function readNotesChatId(): string | null {
  if (typeof localStorage === "undefined") return null;
  return localStorage.getItem(NOTES_CHAT_KEY);
}

export function writeNotesChatId(id: string): void {
  if (typeof localStorage === "undefined") return;
  localStorage.setItem(NOTES_CHAT_KEY, id);
}

/** The chat an agent wrote a page from: who created it, else who wrote it
 *  last, when that was an agent (`agent:<harness>:<sessionId>`). */
export function originChat(note: { createdBy: string; lastActor: string }): { harness: string; sessionId: string } | null {
  for (const actor of [note.createdBy, note.lastActor]) {
    const match = /^agent:([^:]+):(.+)$/.exec(actor);
    if (match) return { harness: match[1], sessionId: match[2] };
  }
  return null;
}

/** Whether "Ask AI" talks to the chat that wrote the open page (the default)
 *  rather than the standing Notes chat. */
export const NOTES_ASK_ORIGIN_KEY = "bridge.notes.askOriginChat.v1";

export function readAskOriginChat(): boolean {
  try { return localStorage.getItem(NOTES_ASK_ORIGIN_KEY) !== "0"; } catch { return true; }
}

export function writeAskOriginChat(on: boolean): void {
  try { localStorage.setItem(NOTES_ASK_ORIGIN_KEY, on ? "1" : "0"); } catch { /* private mode: the choice lasts this visit */ }
}

/** Which chat the Notes panel offers for a page, and which it asks: the chat
 *  that wrote the page while it is still listed (not the Notes chat itself,
 *  not a hidden one), and that chat only when the person keeps the default. */
export function notesPanelChats<S extends Pick<Session, "id" | "kind">>(
  note: { createdBy: string; lastActor: string } | null | undefined,
  sessions: readonly S[],
  notesChatId: string | null | undefined,
  preferOrigin: boolean,
): { origin?: S; target?: S } {
  const written = note ? originChat(note) : null;
  const origin = written && written.sessionId !== notesChatId
    ? sessions.find(candidate => candidate.id === written.sessionId && !isHiddenSession(candidate))
    : undefined;
  return { origin, target: origin && preferOrigin ? origin : undefined };
}
