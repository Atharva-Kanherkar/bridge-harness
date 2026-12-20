type TimerHandle = ReturnType<typeof setTimeout>;

export function createCoalescedRefresh(
  task: () => Promise<void>,
  { maxPauseMs = 0 }: { maxPauseMs?: number } = {},
): () => Promise<void> {
  let running: Promise<void> | undefined;
  let requested = false;
  let rest: { until: number } | undefined;
  return () => {
    requested = true;
    if (!running) {
      running = Promise.resolve().then(async () => {
        try {
          while (requested) {
            const wait = rest ? rest.until - Date.now() : 0;
            if (wait > 0) await new Promise(resolve => setTimeout(resolve, wait));
            requested = false;
            const started = Date.now();
            try {
              await task();
            } catch (error) {
              if (!requested) throw error;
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

export function startSerialPoll(
  task: () => Promise<unknown>,
  intervalMs: number,
  schedule: (callback: () => void, delay: number) => TimerHandle = setTimeout,
  cancel: (handle: TimerHandle) => void = clearTimeout,
): () => void {
  let stopped = false;
  let timer: TimerHandle | undefined;

  const run = async () => {
    try {
      await task();
    } catch {
    } finally {
      if (!stopped) timer = schedule(() => void run(), intervalMs);
    }
  };

  void run();
  return () => {
    stopped = true;
    if (timer !== undefined) cancel(timer);
  };
}
