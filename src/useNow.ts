import { startTransition, useEffect, useState } from "react";

/**
 * The wall clock in milliseconds, read outside render so rendering stays pure.
 * It re-reads the clock whenever `intervalMs` changes and then every
 * `intervalMs` while it is a number. `null` holds the last reading, so a view
 * with nothing live costs no timer.
 *
 * A tick is never urgent, so it renders as a transition: a keystroke that
 * arrives meanwhile goes first. The transcript reads this clock four times a
 * second while a turn runs, and a long chat's transcript is a long render;
 * drawn at once, every tick made the composer wait.
 */
export function useNow(intervalMs: number | null = 1000): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const tick = () => startTransition(() => setNow(Date.now()));
    tick();
    if (intervalMs === null) return;
    const id = setInterval(tick, intervalMs);
    return () => clearInterval(id);
  }, [intervalMs]);
  return now;
}
