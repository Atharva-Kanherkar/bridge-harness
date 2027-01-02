import { useEffect, useLayoutEffect, useRef, useState } from "react";

/**
 * `value`, with each `id` kept on screen for at least `minMs`. A change that
 * comes sooner waits, and only the newest one is shown then, so a burst of
 * quick steps reads as a few steps instead of a strobe. While the id stands,
 * the value passes straight through.
 */
export function useSteady<T>(id: string, value: T, minMs: number): T {
  const [held, setHeld] = useState({ id, free: false });
  if (held.id !== id && held.free) setHeld({ id, free: false });
  const last = useRef(value);
  useLayoutEffect(() => {
    if (held.id === id) last.current = value;
  });
  useEffect(() => {
    const timer = window.setTimeout(() => setHeld(current => ({ ...current, free: true })), minMs);
    return () => window.clearTimeout(timer);
  }, [held.id, minMs]);
  // oxlint-disable-next-line react/refs -- what the held id said last, written once it was on screen
  return held.id === id ? value : last.current;
}

/** Whether `mark` is set and has changed within the last `windowMs`. */
export function useMoving(mark: string | undefined, windowMs: number): boolean {
  const [seen, setSeen] = useState({ mark, still: false });
  if (seen.mark !== mark) setSeen({ mark, still: false });
  useEffect(() => {
    if (mark === undefined) return;
    const timer = window.setTimeout(() => setSeen(current => ({ ...current, still: true })), windowMs);
    return () => window.clearTimeout(timer);
  }, [mark, windowMs]);
  return mark !== undefined && !(seen.mark === mark && seen.still);
}
