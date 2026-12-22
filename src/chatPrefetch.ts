import type { ForestDigestPair } from "./forestPoll";
import type { SessionHistoryPage } from "./types";

export type HistoryRead = Promise<{ page?: SessionHistoryPage; error?: unknown }>;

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
  /** The reader opened a chat. Returns its history read when one is out, for the open to adopt. */
  take(sessionId: string): HistoryRead | undefined;
}

/**
 * Reads the newest page of the chat a reader is pointing at, before the click.
 * One read at a time, with only the newest target waiting behind it, so a
 * pointer crossing the sidebar never queues work ahead of a real open.
 */
export function createChatPrefetch({ skip, digests, history, store }: ChatPrefetchDeps): ChatPrefetch {
  let running: { sessionId: string; keep: boolean; read?: HistoryRead } | undefined;
  let waiting: string | undefined;

  const run = async (sessionId: string) => {
    const current: NonNullable<typeof running> = { sessionId, keep: true };
    running = current;
    const digest = await digests(sessionId).catch(() => undefined);
    if (current.keep) {
      current.read = history(sessionId).then(page => ({ page }), error => ({ error }));
      const { page } = await current.read;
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
      if (running.sessionId === sessionId && (running.keep || running.read)) {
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
      return running.sessionId === sessionId ? running.read : undefined;
    },
  };
}
