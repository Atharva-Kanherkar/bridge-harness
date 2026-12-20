import { useEffect, useRef, useState } from "react";

export const INITIAL_TRANSCRIPT_ROWS = 32;
export const TRANSCRIPT_HYDRATE_CHUNK = 48;

export function initialWindowStart(total: number, full = false): number {
  if (full) return 0;
  return Math.max(0, Math.max(0, total) - INITIAL_TRANSCRIPT_ROWS);
}

export function nextWindowStart(start: number): number {
  return Math.max(0, Math.max(0, start) - TRANSCRIPT_HYDRATE_CHUNK);
}

const ANCHOR_ROWS = 8;

export type RowKeyAt = (index: number) => string | undefined;

function leadingKeys(total: number, rowKeyAt?: RowKeyAt): string[] {
  if (!rowKeyAt) return [];
  const keys: string[] = [];
  for (let index = 0; index < Math.min(ANCHOR_ROWS, total); index += 1) {
    const key = rowKeyAt(index);
    if (key !== undefined) keys.push(key);
  }
  return keys;
}

export function leadingShift(anchor: readonly string[], total: number, rowKeyAt: RowKeyAt): number | undefined {
  for (let index = 0; index < anchor.length; index += 1) {
    for (let now = 0; now < total; now += 1) {
      if (rowKeyAt(now) === anchor[index]) return now - index;
    }
  }
  return undefined;
}

interface WindowState {
  key: string;
  seeded: boolean;
  start: number;
  instantBefore: number;
  anchor: readonly string[];
}

function windowState(key: string, total: number, full: boolean, rowKeyAt?: RowKeyAt): WindowState {
  return {
    key,
    seeded: total > 0,
    start: initialWindowStart(total, full),
    instantBefore: Math.max(0, total - INITIAL_TRANSCRIPT_ROWS),
    anchor: leadingKeys(total, rowKeyAt),
  };
}

export interface TranscriptWindow {
  start: number;
  instantBefore: number;
}

type IdleHandle = { kind: "idle" | "timeout"; id: number };

function scheduleIdle(callback: () => void): IdleHandle {
  if (typeof window === "undefined") return { kind: "timeout", id: -1 };
  if (typeof window.requestIdleCallback === "function") {
    return { kind: "idle", id: window.requestIdleCallback(callback, { timeout: 200 }) };
  }
  return { kind: "timeout", id: window.setTimeout(callback, 16) };
}

function cancelIdle(handle: IdleHandle): void {
  if (handle.id < 0 || typeof window === "undefined") return;
  if (handle.kind === "idle" && typeof window.cancelIdleCallback === "function") window.cancelIdleCallback(handle.id);
  else window.clearTimeout(handle.id);
}

export function useTranscriptWindow(total: number, key: string, full: boolean, ready = true, rowKeyAt?: RowKeyAt): TranscriptWindow {
  const [state, setState] = useState(() => windowState(key, total, full, rowKeyAt));
  let current = state;
  if (ready && (current.key !== key || (!current.seeded && total > 0) || (full && current.start !== 0))) {
    current = windowState(key, total, full, rowKeyAt);
    setState(current);
  }
  if (ready && rowKeyAt && current.key === key && rowKeyAt(0) !== current.anchor[0]) {
    const shift = leadingShift(current.anchor, total, rowKeyAt) ?? 0;
    current = {
      ...current,
      start: full ? 0 : Math.max(0, current.start + shift),
      instantBefore: Math.max(0, current.instantBefore + shift),
      anchor: leadingKeys(total, rowKeyAt),
    };
    setState(current);
  }
  const ceiling = !ready ? initialWindowStart(total) : full ? 0 : initialWindowStart(total);
  const start = Math.min(current.start, ceiling);
  if (ready && start !== current.start) {
    current = { ...current, start };
    setState(current);
  }
  const totalRef = useRef(total);
  useEffect(() => { totalRef.current = total; });

  useEffect(() => {
    if (!ready || start <= 0) return;
    let cancelled = false;
    const handle = scheduleIdle(() => {
      if (cancelled) return;
      setState(previous => {
        if (previous.key !== key || previous.start <= 0) return previous;
        const next = nextWindowStart(Math.min(previous.start, initialWindowStart(totalRef.current)));
        return next === previous.start ? previous : { ...previous, start: next };
      });
    });
    return () => { cancelled = true; cancelIdle(handle); };
  }, [start, key, ready]);

  return { start, instantBefore: current.instantBefore };
}
