// Whether the composer still has to say in words that agents run with Full
// access. It says so until a message is sent under Full access, then the words
// fold into the shield; choosing Full access again brings them back once.

import { useSyncExternalStore } from "react";

export const ACCESS_NOTICE_KEY = "bridge.access.fullNoticed.v1";

const listeners = new Set<() => void>();
/** Holds the answer for this visit when storage is unavailable. */
let noticed: boolean | null = null;

function pending(): boolean {
  if (noticed === null) {
    try { noticed = localStorage.getItem(ACCESS_NOTICE_KEY) === "1"; } catch { noticed = false; }
  }
  return !noticed;
}

function write(next: boolean): void {
  if (pending() === !next) return;
  noticed = next;
  try {
    if (next) localStorage.setItem(ACCESS_NOTICE_KEY, "1");
    else localStorage.removeItem(ACCESS_NOTICE_KEY);
  } catch { /* storage unavailable: the answer lasts this visit */ }
  for (const listener of listeners) listener();
}

/** A message went out under Full access, with the words on screen. */
export function settleAccessNotice(): void {
  write(true);
}

/** The person chose Full access: say what it means once more. */
export function renewAccessNotice(): void {
  write(false);
}

/** Forgets the cached answer, so the next read comes from storage. */
export function resetAccessNoticeForTests(): void {
  noticed = null;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function useAccessNoticePending(): boolean {
  return useSyncExternalStore(subscribe, pending, () => false);
}
