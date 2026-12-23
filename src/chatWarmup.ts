import { bridgeApi } from "./api";

/** While the person types in one chat, the host is told at most this often. */
export const WARM_TOUCH_MS = 20_000;

/**
 * Keystrokes in an open chat, as calls that get its agent ready: one on the
 * first, then one per chat every `WARM_TOUCH_MS` while the typing goes on.
 * The host decides whether there is anything to start.
 */
export function createChatWarmup(now: () => number = Date.now) {
  let last: { sessionId: string; at: number } | undefined;
  let supported = true;
  return {
    typed(sessionId: string) {
      if (!supported) return;
      if (last?.sessionId === sessionId && now() - last.at < WARM_TOUCH_MS) return;
      last = { sessionId, at: now() };
      void bridgeApi.warmChat(sessionId).then(known => { supported = known; });
    },
  };
}
