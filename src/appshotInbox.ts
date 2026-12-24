// Appshots for composers that keep their own attachments: the new-chat and
// side-chat composers. One can arrive before its composer has mounted, as when
// Bridge opens a new chat for it, so each waits here until that composer takes it.

import { useEffect } from "react";
import { useLatest } from "./useLatest";
import type { ComposerAttachment } from "./pasteAttachments";

const waiting = new Map<string, ComposerAttachment[]>();
const listeners = new Map<string, Set<(attachment: ComposerAttachment) => void>>();

/** Hand an appshot to the composer `key`, now or when it mounts. */
export function deliverAppshot(key: string, attachment: ComposerAttachment): void {
  const live = listeners.get(key);
  if (live?.size) {
    for (const listener of live) listener(attachment);
    return;
  }
  waiting.set(key, [...(waiting.get(key) ?? []), attachment]);
}

/** Take every appshot waiting for `key`, oldest first. */
export function takeAppshots(key: string): ComposerAttachment[] {
  const taken = waiting.get(key) ?? [];
  waiting.delete(key);
  return taken;
}

/** Add each appshot meant for `key` to this composer, in order. */
export function useAppshotInbox(key: string | undefined, onAttach: (attachments: ComposerAttachment[]) => void): void {
  const attach = useLatest(onAttach);
  useEffect(() => {
    if (!key) return;
    const pending = takeAppshots(key);
    if (pending.length) attach.current(pending);
    const listener = (attachment: ComposerAttachment) => attach.current([attachment]);
    const set = listeners.get(key) ?? new Set();
    set.add(listener);
    listeners.set(key, set);
    return () => {
      set.delete(listener);
      if (!set.size) listeners.delete(key);
    };
  }, [key, attach]);
}
