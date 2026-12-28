// Which chats Bridge may read for memory and taste. Pure, so the phone shares it.

import type { Session } from "./types";

/** Bridge learns from the person's own chats: never a private one, never an agent's. */
export function canLearnFrom(chat: Pick<Session, "kind" | "incognito" | "parentSessionId">): boolean {
  return !chat.incognito && !chat.parentSessionId && (!chat.kind || chat.kind === "direct" || chat.kind === "orchestrator");
}
