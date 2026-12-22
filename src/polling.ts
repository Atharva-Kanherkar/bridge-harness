type TimerHandle = ReturnType<typeof setTimeout>;

/** Merge refresh notifications while a read is pending, then fetch once more
 * for changes that arrived during that read. No overlapping snapshots or lost
 * final update, even when a worker emits a burst of state changes.
 *
 * `maxPauseMs` rests between reads: after a read, the next one waits as long
 * as that read took, up to `maxPauseMs`, so reading never fills more than
 * half the time. With many chats running, a notification lands while every
 * read is in flight, and without a rest slow reads ran end to end for as long
 * as the chats did. A quick read is followed almost at once. */
export function createCoalescedRefresh(
  task: () => Promise<void>,
  options?: { maxPauseMs?: number },
): () => Promise<void>;
export function createCoalescedRefresh<T>(
  task: (merged: T) => Promise<void>,
  options: { maxPauseMs?: number; merge: (pending: T | undefined, incoming: T) => T },
): (arg: T) => Promise<void>;
export function createCoalescedRefresh<T = void>(
  task: (merged: T) => Promise<void>,
  { maxPauseMs = 0, merge }: { maxPauseMs?: number; merge?: (pending: T | undefined, incoming: T) => T } = {},
): (arg?: T) => Promise<void> {
  let running: Promise<void> | undefined;
  let requested = false;
  let pendingArg: T | undefined;
  let rest: { until: number } | undefined;
  return (arg?: T) => {
    requested = true;
    if (merge) pendingArg = merge(pendingArg, arg as T);
    if (!running) {
      running = Promise.resolve().then(async () => {
        try {
          while (requested) {
            // The rest comes before `requested` is cleared, so everything asked
            // for meanwhile is answered by the one read that follows it.
            const wait = rest ? rest.until - Date.now() : 0;
            if (wait > 0) await new Promise(resolve => setTimeout(resolve, wait));
            requested = false;
            const current = pendingArg as T;
            pendingArg = undefined;
            const started = Date.now();
            try {
              await task(current);
            } catch (error) {
              // A newer notification still needs its read, even if this one
              // failed. Without one, report the failure instead of retrying.
              // Carry the failed request's merged flags into the follow-up so
              // e.g. a config read is not dropped when a sessions-only hint
              // triggers the retry.
              if (!requested) throw error;
              if (merge) pendingArg = merge(pendingArg, current);
            } finally {
              const ended = Date.now();
              rest = { until: ended + Math.min(maxPauseMs, ended - started) };
            }
          }
        } finally {
          running = undefined;
        }
      });
    }
    return running;
  };
}

export interface VisibilitySource {
  readonly visibilityState: DocumentVisibilityState;
  addEventListener(type: "visibilitychange", listener: () => void): void;
  removeEventListener(type: "visibilitychange", listener: () => void): void;
}

export interface FocusSource {
  addEventListener(type: "focus", listener: () => void): void;
  removeEventListener(type: "focus", listener: () => void): void;
}

export interface WindowWakeOptions {
  doc?: VisibilitySource | null;
  win?: FocusSource | null;
  /** Suppress duplicate visibilitychange + focus fires from one window switch. */
  dedupeMs?: number;
}

/** Run `onWake` once whenever the document becomes visible or the window
 *  regains focus, deduplicating back-to-back events from a single switch. */
export function subscribeWindowWake(
  onWake: () => void,
  {
    doc = typeof document === "undefined" ? null : document,
    win = typeof window === "undefined" ? null : window,
    dedupeMs = 250,
  }: WindowWakeOptions = {},
): () => void {
  let lastWake = -Infinity;
  const trigger = () => {
    if (doc && doc.visibilityState === "hidden") return;
    const now = Date.now();
    if (now - lastWake < dedupeMs) return;
    lastWake = now;
    onWake();
  };
  const onVisibility = () => {
    if (doc && doc.visibilityState !== "hidden") trigger();
  };
  const onFocus = () => trigger();
  doc?.addEventListener("visibilitychange", onVisibility);
  win?.addEventListener("focus", onFocus);
  return () => {
    doc?.removeEventListener("visibilitychange", onVisibility);
    win?.removeEventListener("focus", onFocus);
  };
}

export interface SerialPollOptions {
  /** Slower cadence while `document.visibilityState === "hidden"`. */
  hiddenIntervalMs?: number;
  /** Run one immediate catch-up poll when the window becomes visible or gains focus. */
  wakeOnFocus?: boolean;
  /** Subscribe to an extra wake trigger (e.g. backend reattach); returns unsubscribe. */
  onWake?: (wake: () => void) => () => void;
  doc?: VisibilitySource | null;
  win?: FocusSource | null;
  schedule?: (callback: () => void, delay: number) => TimerHandle;
  cancel?: (handle: TimerHandle) => void;
}

/**
 * Runs a poll immediately, then schedules the next run only after the current
 * one settles. Slow native work can therefore never build an invoke backlog.
 */
export function startSerialPoll(
  task: () => Promise<unknown>,
  intervalMs: number,
  options?: SerialPollOptions,
): () => void;
export function startSerialPoll(
  task: () => Promise<unknown>,
  intervalMs: number,
  schedule: (callback: () => void, delay: number) => TimerHandle,
  cancel?: (handle: TimerHandle) => void,
): () => void;
export function startSerialPoll(
  task: () => Promise<unknown>,
  intervalMs: number,
  optionsOrSchedule?: SerialPollOptions | ((callback: () => void, delay: number) => TimerHandle),
  cancelArg?: (handle: TimerHandle) => void,
): () => void {
  const options: SerialPollOptions = typeof optionsOrSchedule === "function"
    ? { schedule: optionsOrSchedule, cancel: cancelArg }
    : (optionsOrSchedule ?? {});
  const schedule = options.schedule ?? ((callback: () => void, delay: number): TimerHandle => setTimeout(callback, delay));
  const cancel = options.cancel ?? ((handle: TimerHandle) => { clearTimeout(handle); });
  const doc = options.doc === undefined ? (typeof document === "undefined" ? null : document) : options.doc;
  const win = options.win === undefined ? (typeof window === "undefined" ? null : window) : options.win;
  const hiddenIntervalMs = options.hiddenIntervalMs;

  let stopped = false;
  let inFlight = false;
  let pendingWake = false;
  let timer: TimerHandle | undefined;

  const currentDelay = () => (
    hiddenIntervalMs !== undefined && doc?.visibilityState === "hidden"
      ? hiddenIntervalMs
      : intervalMs
  );

  const scheduleNext = () => {
    if (stopped || inFlight) return;
    if (timer !== undefined) cancel(timer);
    timer = schedule(() => {
      timer = undefined;
      void run();
    }, currentDelay());
  };

  const run = async () => {
    if (stopped || inFlight) return;
    inFlight = true;
    try {
      await task();
    } catch {
      // Polls are best-effort snapshots. A transient native/provider failure
      // must not stop future refreshes or surface as an unhandled rejection.
    } finally {
      inFlight = false;
      if (!stopped) {
        if (pendingWake) {
          pendingWake = false;
          void run();
        } else {
          scheduleNext();
        }
      }
    }
  };

  const wake = () => {
    if (stopped) return;
    if (inFlight) {
      pendingWake = true;
      return;
    }
    if (timer !== undefined) {
      cancel(timer);
      timer = undefined;
    }
    void run();
  };

  let offHide: (() => void) | undefined;
  if (hiddenIntervalMs !== undefined && doc) {
    const onVisibilityHide = () => {
      if (doc.visibilityState === "hidden" && !inFlight && timer !== undefined) {
        scheduleNext();
      }
    };
    doc.addEventListener("visibilitychange", onVisibilityHide);
    offHide = () => doc.removeEventListener("visibilitychange", onVisibilityHide);
  }
  const offFocus = options.wakeOnFocus ? subscribeWindowWake(wake, { doc, win }) : undefined;
  const offExternal = options.onWake ? options.onWake(wake) : undefined;

  void run();
  return () => {
    stopped = true;
    pendingWake = false;
    if (timer !== undefined) {
      cancel(timer);
      timer = undefined;
    }
    offHide?.();
    offFocus?.();
    offExternal?.();
  };
}
