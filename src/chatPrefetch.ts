import type { ForestDigestPair } from "./forestPoll";
import type { SessionHistoryPage } from "./types";

export type HistoryRead = Promise<{ page?: SessionHistoryPage; error?: unknown }>;

/** A read that was out when its chat was opened, with the digest read before it. */
export interface WarmingRead {
  read: HistoryRead;
  digest: ForestDigestPair | undefined;
}

export interface ChatPrefetchDeps {
  /** Nothing to warm: the chat is open, cached, being opened, or there is no room. */
  skip(sessionId: string): boolean;
  digests(sessionId: string): Promise<ForestDigestPair>;
  history(sessionId: string): Promise<SessionHistoryPage>;
  /** Keep a warmed page. `digest` was read before it, so it is never newer. */
  store(sessionId: string, page: SessionHistoryPage, digest: ForestDigestPair | undefined): void;
}

export interface ChatPrefetch {
  /** The reader is pointing at a chat. */
  want(sessionId: string): void;
  /** The reader moved off it: a read not started is dropped, and one that is out is not kept. */
  cancel(sessionId: string): void;
  /** The reader opened a chat. Returns its history read when one is out, for `adoptWarming`. */
  take(sessionId: string): WarmingRead | undefined;
}

/**
 * Reads the newest page of the chat a reader is pointing at, before the click.
 * One read at a time, with only the newest target waiting behind it, so a
 * pointer crossing the sidebar never queues work ahead of a real open.
 */
export function createChatPrefetch({ skip, digests, history, store }: ChatPrefetchDeps): ChatPrefetch {
  let running: { sessionId: string; keep: boolean; warming?: WarmingRead } | undefined;
  let waiting: string | undefined;

  const run = async (sessionId: string) => {
    const current: NonNullable<typeof running> = { sessionId, keep: true };
    running = current;
    const digest = await digests(sessionId).catch(() => undefined);
    if (current.keep) {
      const read: HistoryRead = history(sessionId).then(page => ({ page }), error => ({ error }));
      current.warming = { read, digest };
      const { page } = await read;
      if (page && current.keep && !skip(sessionId)) store(sessionId, page, digest);
    }
    running = undefined;
    const next = waiting;
    waiting = undefined;
    if (next !== undefined && !skip(next)) void run(next);
  };

  return {
    want(sessionId) {
      if (skip(sessionId)) return;
      if (!running) { void run(sessionId); return; }
      if (running.sessionId === sessionId && (running.keep || running.warming)) {
        running.keep = true;
        waiting = undefined;
        return;
      }
      running.keep = false;
      waiting = sessionId;
    },
    cancel(sessionId) {
      if (waiting === sessionId) waiting = undefined;
      if (running?.sessionId === sessionId) running.keep = false;
    },
    take(sessionId) {
      waiting = undefined;
      if (!running) return undefined;
      running.keep = false;
      return running.sessionId === sessionId ? running.warming : undefined;
    },
  };
}

/**
 * The page an open draws when a warm read was out at the click. The read began
 * before the click, so it stands only while the chat's history has not moved
 * since; otherwise `readNow` reads the current page. A failed warm read is read
 * again too, because the open's own fallback waits on Git, unless the daemon
 * has no such method.
 */
export function adoptWarming(warming: WarmingRead, digest: ForestDigestPair | undefined, readNow: () => HistoryRead, missingMethod: (error: unknown) => boolean): HistoryRead {
  const current = digest?.historyDigest !== undefined && digest.historyDigest === warming.digest?.historyDigest;
  if (!current) return readNow();
  return warming.read.then(result => result.error === undefined || missingMethod(result.error) ? result : readNow());
}
