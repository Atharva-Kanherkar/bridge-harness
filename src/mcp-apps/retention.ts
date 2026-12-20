import { useCallback, useEffect, useState, useSyncExternalStore } from "react";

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

function enforce() {
  const resting = [...entries.values()]
    .filter(entry => !active(entry) && !entry.released)
    .sort((a, b) => b.seen - a.seen);
  for (const entry of resting.slice(RETAINED_VIEWS)) entry.released = true;
}

function update(entry: Entry, change: (entry: Entry) => void) {
  const was = active(entry);
  change(entry);
  if (active(entry)) entry.released = false;
  else if (was) entry.seen = ++clock;
  enforce();
  notify();
}

export function reportView(key: ViewKey, near: boolean) {
  const entry = entries.get(key);
  if (entry) {
    if (entry.near !== near) update(entry, item => { item.near = near; });
    return;
  }
  if (!near) return;
  entries.set(key, { near, holds: 0, seen: ++clock, released: false });
  notify();
}

export function holdView(key: ViewKey, change: 1 | -1) {
  const entry = entries.get(key);
  if (entry) {
    update(entry, item => { item.holds = Math.max(0, item.holds + change); });
    return;
  }
  if (change > 0) {
    entries.set(key, { near: false, holds: 1, seen: ++clock, released: false });
    notify();
  }
}

export function forgetView(key: ViewKey) {
  if (entries.delete(key)) notify();
}

export function isRetained(key: ViewKey): boolean {
  const entry = entries.get(key);
  return entry !== undefined && (entry.holds > 0 || !entry.released);
}

export function subscribeRetention(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function resetRetention() {
  entries.clear();
  clock = 0;
}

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
