import { useCallback, useState } from "react";

/**
 * How many images each composer is still reading, by the draft they belong to.
 * A composer shows a placeholder for each and holds Send until they settle, so
 * a message never goes out without an image that was pasted into it.
 */
export function usePendingImages(): {
  count: (owner: string | undefined) => number;
  track: (owner: string | undefined, count: number, work: Promise<unknown>) => void;
} {
  const [pending, setPending] = useState<ReadonlyMap<string, number>>(() => new Map());
  const track = useCallback((owner: string | undefined, count: number, work: Promise<unknown>) => {
    if (owner === undefined || count === 0) return;
    const add = (change: number) => setPending(current => {
      const next = new Map(current);
      const left = (current.get(owner) ?? 0) + change;
      if (left > 0) next.set(owner, left);
      else next.delete(owner);
      return next;
    });
    add(count);
    const settle = () => add(-count);
    void work.then(settle, settle);
  }, []);
  return { count: owner => (owner === undefined ? 0 : pending.get(owner) ?? 0), track };
}
