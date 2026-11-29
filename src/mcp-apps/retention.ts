/**
 * Which personal app views stay mounted after they scroll away.
 *
 * A personal view is a live document. What the person typed, the result it
 * shows and a call it is waiting on exist only inside it, so unmounting it on
 * scroll threw them away. The views seen most recently stay mounted off
 * screen and older ones are released, so a long chat never runs every view it
 * ever showed. A held view, one with a call or an approval waiting, is never
 * released.
 *
 * A view is tracked from the first time it comes near the viewport. A
 * released view mounts again, fresh, only when it comes near again.
 */

import { useCallback, useEffect, useState, useSyncExternalStore } from "react";

/** How many personal views stay mounted while they are off screen. */
export const RETAINED_VIEWS = 4;

export type ViewKey = symbol | string;

type Entry = { near: boolean; holds: number; seen: number; released: boolean };

const entries = new Map<ViewKey, Entry>();
const listeners = new Set<() => void>();
let clock = 0;

function notify() {
  for (const listener of [...listeners]) listener();
}

const active = (entry: Entry) => entry.near || entry.holds > 0;

/** Release every resting view past the most recently seen few. */
function enforce() {
  const resting = [...entries.values()]
    .filter(entry => !active(entry) && !entry.released)
    .sort((a, b) => b.seen - a.seen);
  for (const entry of resting.slice(RETAINED_VIEWS)) entry.released = true;
}

/** Apply a change to a tracked view; one that just went to rest was seen now. */
function update(entry: Entry, change: (entry: Entry) => void) {
  const was = active(entry);
  change(entry);
  if (active(entry)) entry.released = false;
  else if (was) entry.seen = ++clock;
  enforce();
  notify();
}

/** Say whether a view is near the viewport now. */
export function reportView(key: ViewKey, near: boolean) {
  const entry = entries.get(key);
  if (entry) {
    if (entry.near !== near) update(entry, item => { item.near = near; });
    return;
  }
  // Never near: there is nothing to keep.
  if (!near) return;
  entries.set(key, { near, holds: 0, seen: ++clock, released: false });
  notify();
}

/** A call the view waits on began (+1) or settled (-1). */
export function holdView(key: ViewKey, change: 1 | -1) {
  const entry = entries.get(key);
  if (entry) {
    update(entry, item => { item.holds = Math.max(0, item.holds + change); });
    return;
  }
  // A call from a view that has not reported yet still holds it.
  if (change > 0) {
    entries.set(key, { near: false, holds: 1, seen: ++clock, released: false });
    notify();
  }
}

/** The view unmounted for good: it no longer takes a place. */
export function forgetView(key: ViewKey) {
  if (entries.delete(key)) notify();
}

/** Whether a tracked view may stay mounted off screen. */
export function isRetained(key: ViewKey): boolean {
  const entry = entries.get(key);
  return entry !== undefined && (entry.holds > 0 || !entry.released);
}

export function subscribeRetention(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** Tests only. */
export function resetRetention() {
  entries.clear();
  clock = 0;
}

/**
 * Whether this view should be mounted (near the viewport, held, or one of
 * the few most recently seen), and `hold`, which keeps it mounted until a
 * call settles. The render that scrolls a view away still reads it as
 * retained, so a view never blinks out and back.
 */
export function useRetainedView(near: boolean): [boolean, <T>(call: Promise<T>) => Promise<T>] {
  const [key] = useState<ViewKey>(() => Symbol("personal view"));
  useEffect(() => { reportView(key, near); }, [key, near]);
  useEffect(() => () => forgetView(key), [key]);
  const retained = useSyncExternalStore(subscribeRetention, () => isRetained(key), () => false);
  const hold = useCallback(<T,>(call: Promise<T>): Promise<T> => {
    holdView(key, 1);
    return call.finally(() => holdView(key, -1));
  }, [key]);
  return [near || retained, hold];
}
