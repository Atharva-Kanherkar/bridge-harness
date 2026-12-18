import { useEffect } from "react";
import { bridgeApi } from "./api";
import type { AttentionItem } from "./types";
import { useLatest } from "./useLatest";

export const NEEDS_YOU_HOLD_MS = 1_000;
const PAGE_SIZE = 100;
const RETRY_FIRST_MS = 1_000;
const RETRY_MAX_MS = 30_000;
const SHOWN_KINDS: ReadonlySet<string> = new Set<AttentionItem["kind"]>(["finished", "failed", "needsYou", "escalation", "posted"]);

export function useAttentionFeed(onArrive: (item: AttentionItem) => void, holdMs = NEEDS_YOU_HOLD_MS): void {
  const onArriveRef = useLatest(onArrive);

  useEffect(() => {
    let active = true;
    const mountedAt = Date.now();
    let cursor: number | null = null;
    let reading = false;
    let readAgain = false;
    let initializing = false;
    let retryDelay = RETRY_FIRST_MS;
    let retryTimer: number | undefined;
    const holds = new Set<number>();
    let unlisten: (() => void) | undefined;

    const deliver = (item: AttentionItem) => {
      if (active) onArriveRef.current(item);
    };

    const recheck = async (item: AttentionItem) => {
      try {
        const page = await bridgeApi.listAttention({ afterSequence: item.sequence - 1, limit: 1 });
        const current = page.items[0];
        if (current?.sequence === item.sequence && !current.resolvedAt && !current.seenAt) deliver(current);
      } catch {
      }
    };

    const consider = (item: AttentionItem) => {
      if (item.seenAt || item.resolvedAt || !item.sessionId || !SHOWN_KINDS.has(item.kind)) return;
      if (item.kind !== "needsYou") {
        deliver(item);
        return;
      }
      const timer = window.setTimeout(() => {
        holds.delete(timer);
        if (active) void recheck(item);
      }, holdMs);
      holds.add(timer);
    };

    const read = async () => {
      if (cursor === null) {
        readAgain = true;
        void initialize();
        return;
      }
      if (reading) {
        readAgain = true;
        return;
      }
      reading = true;
      try {
        do {
          readAgain = false;
          for (;;) {
            const page = await bridgeApi.listAttention({ afterSequence: cursor, limit: PAGE_SIZE });
            if (!active) return;
            page.items.forEach(consider);
            if (page.items.length < PAGE_SIZE) {
              cursor = Math.max(cursor, page.latestSequence);
              break;
            }
            cursor = page.items[page.items.length - 1].sequence;
          }
        } while (readAgain && active);
      } catch {
      } finally {
        reading = false;
      }
    };

    const initialize = async () => {
      if (cursor !== null || initializing || !active) return;
      initializing = true;
      window.clearTimeout(retryTimer);
      retryTimer = undefined;
      try {
        const head = await bridgeApi.listAttention({ limit: 1 });
        if (!active) return;
        const latest = head.latestSequence;
        const recent = await bridgeApi.listAttention({ afterSequence: Math.max(0, latest - PAGE_SIZE), limit: PAGE_SIZE });
        if (!active) return;
        cursor = latest;
        recent.items
          .filter(item => item.sequence <= latest && Date.parse(item.createdAt) > mountedAt)
          .forEach(consider);
      } catch {
        if (active) {
          retryTimer = window.setTimeout(() => { void initialize(); }, retryDelay);
          retryDelay = Math.min(retryDelay * 2, RETRY_MAX_MS);
        }
        return;
      } finally {
        initializing = false;
      }
      if (readAgain) void read();
    };

    void (async () => {
      try {
        const off = await bridgeApi.onAttentionChanged(() => { void read(); });
        if (!active) { off(); return; }
        unlisten = off;
      } catch {
        return;
      }
      void initialize();
    })();

    return () => {
      active = false;
      window.clearTimeout(retryTimer);
      holds.forEach(timer => window.clearTimeout(timer));
      holds.clear();
      unlisten?.();
    };
  }, [holdMs, onArriveRef]);
}
