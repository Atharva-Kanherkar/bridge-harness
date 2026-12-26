import { useEffect } from "react";
import { bridgeApi } from "./api";
import type { SessionEntry } from "./types";
import { useLatest } from "./useLatest";

/** While the person is in one chat, the host is told at most this often. */
export const WARM_TOUCH_MS = 20_000;
/** How long a chat stays on screen before its agent is started, so clicking through chats starts none. */
export const WARM_OPEN_MS = 1_000;
/** A chat quiet for longer is usually opened to read: 99% of follow-ups that restart an agent come within a day. */
const RECENT_MS = 24 * 60 * 60_000;
/** What an agent writes as it starts. */
const START_KINDS = new Set([
  "session.started", "session.status", "session.context", "capability.discovery",
  "commands.updated", "mode.updated", "config.updated", "usage.updated", "provider.unknown",
]);

/** When a chat was last used. A start is not use, or a chat opened every day to read would stay recent. */
export function lastUsedAt(entries: readonly Pick<SessionEntry, "kind" | "createdAt">[] = []): string | undefined {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    if (!START_KINDS.has(entries[index].kind)) return entries[index].createdAt;
  }
  return undefined;
}

/**
 * Signs that a message is coming in an open chat, as calls that get its agent
 * ready: one on the first, then one per chat every `WARM_TOUCH_MS` while they
 * go on. The host decides whether there is anything to start.
 */
export function createChatWarmup(now: () => number = Date.now) {
  let last: { sessionId: string; at: number } | undefined;
  let supported = true;
  const touch = (sessionId: string) => {
    if (!supported) return;
    if (last?.sessionId === sessionId && now() - last.at < WARM_TOUCH_MS) return;
    last = { sessionId, at: now() };
    void bridgeApi.warmChat(sessionId).then(known => { supported = known; });
  };
  return {
    typed: touch,
    /** A chat came on screen, last active at `activeAt`. Returns the cleanup for when it leaves. */
    opened(sessionId: string, activeAt: string) {
      if (!(now() - Date.parse(activeAt) < RECENT_MS)) return undefined;
      const timer = setTimeout(() => touch(sessionId), WARM_OPEN_MS);
      return () => clearTimeout(timer);
    },
  };
}

/** Start the agent of the chat on screen, before a paste or a quick send needs it. */
export function useWarmOpenChat(warmup: ReturnType<typeof createChatWarmup>, sessionId: string | undefined, activeAt: string | undefined) {
  // Read through a ref: a new message in the chat on screen is not another open.
  const latestActiveAt = useLatest(activeAt);
  const loaded = activeAt !== undefined;
  useEffect(() => {
    const at = latestActiveAt.current;
    return sessionId !== undefined && loaded && at !== undefined ? warmup.opened(sessionId, at) : undefined;
  }, [warmup, sessionId, loaded, latestActiveAt]);
}
