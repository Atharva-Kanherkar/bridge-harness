import { startTransition, useEffect, useState } from "react";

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
