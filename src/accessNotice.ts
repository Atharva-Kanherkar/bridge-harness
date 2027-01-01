// Whether the composer still has to say in words that agents run with Full
// access. It says so until a message is sent under Full access, then the words
// fold into the shield; choosing Full access again brings them back once.

import { useEffect, useSyncExternalStore, type RefObject } from "react";

export const ACCESS_NOTICE_KEY = "bridge.access.fullNoticed.v1";

const listeners = new Set<() => void>();
/** The words of every composer that is spelling Full access out. */
const spelledOut = new Set<HTMLElement>();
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

/** Whether a composer shows the words now. A narrow one has them in the document but hides them. */
export function accessWordsOnScreen(): boolean {
  return [...spelledOut].some(element => element.isConnected && getComputedStyle(element).display !== "none");
}

/** Counts `ref` as showing the words while `shown` is true. */
export function useAccessWords(ref: RefObject<HTMLElement>, shown: boolean): void {
  useEffect(() => {
    const element = ref.current;
    if (!shown || !element) return;
    spelledOut.add(element);
    return () => { spelledOut.delete(element); };
  }, [ref, shown]);
}

/** A message went out, and the words were on screen when it was sent. */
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

// Another window settled or renewed the notice: read storage again.
if (typeof window !== "undefined") {
  window.addEventListener("storage", event => {
    if (event.key !== null && event.key !== ACCESS_NOTICE_KEY) return;
    noticed = null;
    for (const listener of listeners) listener();
  });
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function useAccessNoticePending(): boolean {
  return useSyncExternalStore(subscribe, pending, () => false);
}
