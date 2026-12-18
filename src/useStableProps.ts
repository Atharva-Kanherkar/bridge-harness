import { useCallback, useRef } from "react";
import { useLatest } from "./useLatest";

export function useStableCallback<Args extends unknown[], Result>(fn: (...args: Args) => Result): (...args: Args) => Result {
  const latest = useLatest(fn);
  return useCallback((...args: Args) => latest.current(...args), [latest]);
}

export function useShallowStableArray<T>(next: T[]): T[];
export function useShallowStableArray<T>(next: T[] | undefined): T[] | undefined;
export function useShallowStableArray<T>(next: T[] | undefined): T[] | undefined {
  /* oxlint-disable react/refs -- an identity cache read and written in render on purpose */
  const previous = useRef(next);
  const current = previous.current;
  if (current !== next && !(current && next && sameItems(current, next))) previous.current = next;
  return previous.current;
  /* oxlint-enable react/refs */
}

export function sameItems<T>(left: readonly T[], right: readonly T[]): boolean {
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) return false;
  }
  return true;
}
