import { useEffect, useState } from "react";
import { bridgeApi } from "../../api";
import { friendlyError } from "../../errors";
import { useLatest } from "../../useLatest";

/** A run reports several phases in a row; one read covers a burst. */
const COALESCE_MS = 250;
/** Reads while a run is live, so a notification that never came cannot leave
 *  the screen behind. */
const POLL_MS = 5_000;

export type BenchRead<T> = { value?: T; error?: string; reload: () => void };

/**
 * Reads now, again when a benchmark reports progress, and every few seconds
 * while `isLive` says the answer can still change. An answer older than one
 * already shown is dropped, and a failed reread keeps what is on screen.
 * `key` names what is read: a new key never shows the old answer.
 */
export function useBenchRead<T>(key: string, read: () => Promise<T>, isLive: (value: T) => boolean): BenchRead<T> {
  const [answer, setAnswer] = useState<{ key: string; value?: T; error?: string }>();
  const [attempt, setAttempt] = useState(0);
  const latest = useLatest({ read, isLive });
  useEffect(() => {
    let active = true, live = false, sent = 0, settled = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let unlisten: (() => void) | undefined;
    const load = () => {
      const at = ++sent;
      const current = () => active && at > settled;
      latest.current.read().then(value => {
        if (!current()) return;
        settled = at;
        live = latest.current.isLive(value);
        setAnswer({ key, value });
      }, cause => {
        if (!current()) return;
        settled = at;
        const error = friendlyError(cause, "Couldn't read the benchmark.");
        setAnswer(shown => ({ key, value: shown?.key === key ? shown.value : undefined, error }));
      });
    };
    load();
    void bridgeApi.onBenchProgress(() => {
      timer ??= setTimeout(() => { timer = undefined; if (active) load(); }, COALESCE_MS);
    }).then(stop => { if (active) unlisten = stop; else stop(); }, () => undefined);
    const poll = setInterval(() => { if (live) load(); }, POLL_MS);
    return () => { active = false; clearTimeout(timer); clearInterval(poll); unlisten?.(); };
  }, [key, attempt, latest]);
  const shown = answer?.key === key ? answer : undefined;
  return { value: shown?.value, error: shown?.error, reload: () => setAttempt(count => count + 1) };
}
