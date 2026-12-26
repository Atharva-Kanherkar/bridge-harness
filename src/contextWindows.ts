import { useEffect, useRef, useState } from "react";
import { bridgeApi } from "./api";
import { errorMessage } from "./errors";
import { startSerialPoll } from "./polling";
import type { ContextWindowsResult } from "./protocol/generated/protocol";
import type { ContextTone } from "./contextReading";

export { compactTokens, contextTone, windowComposition } from "./contextReading";
export type { ContextTone, WindowComposition } from "./contextReading";

export const TONE_TEXT: Record<ContextTone, string> = {
  unknown: "text-muted-foreground",
  healthy: "text-foreground",
  elevated: "text-foreground",
  high: "text-warning",
  critical: "text-destructive",
};

const MISSING_METHOD = /not found|unknown command|no such command|unimplemented|method_not_found/i;
const MAX_FAILURES = 3;

type TimerHandle = ReturnType<typeof setTimeout>;

export interface ContextWindowsState {
  result: ContextWindowsResult | null;
  /** Polling gave up: the daemon lacks the method or kept failing. */
  unavailable: boolean;
}

/**
 * Serial polling for one chat's windows while the pane is visible, plus an
 * immediate refetch whenever `refreshKey` changes (the chat's context percent
 * moved). Switching chats discards the previous chat's result first.
 */
export function useContextWindows(
  sessionId: string | null | undefined,
  enabled: boolean,
  refreshKey: unknown,
  fetch: (sessionId: string) => Promise<ContextWindowsResult> = bridgeApi.contextWindows,
  intervalMs = 5_000,
  schedule: (callback: () => void, delay: number) => TimerHandle = setTimeout,
  cancel: (handle: TimerHandle) => void = clearTimeout,
): ContextWindowsState {
  const [state, setState] = useState<ContextWindowsState>({ result: null, unavailable: false });
  const failures = useRef(0);
  const shownFor = useRef<string | null>(null);

  useEffect(() => {
    if (shownFor.current !== sessionId) {
      shownFor.current = sessionId ?? null;
      failures.current = 0;
      setState({ result: null, unavailable: false });
    }
    if (!enabled || !sessionId) return;
    let dead = false;
    let stop: (() => void) | undefined;
    stop = startSerialPoll(async () => {
      try {
        const result = await fetch(sessionId);
        if (dead) return;
        failures.current = 0;
        setState({ result, unavailable: false });
      } catch (error) {
        if (dead) return;
        const message = errorMessage(error);
        if (MISSING_METHOD.test(message) || ++failures.current >= MAX_FAILURES) {
          dead = true;
          stop?.();
          setState(current => ({ ...current, unavailable: true }));
        }
      }
    }, intervalMs, schedule, cancel);
    return () => {
      dead = true;
      stop?.();
    };
  }, [sessionId, enabled, refreshKey, fetch, intervalMs, schedule, cancel]);

  return state;
}
