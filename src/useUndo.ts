import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { UndoNotice } from "@/components/ui/undo-bar";
import { friendlyError } from "./errors";
import { useLatest } from "./useLatest";

/** How long something can be taken back. */
export const UNDO_SECONDS = 5;

/** How long a row takes to fold away. 0 where there are no styles. */
function foldTime(): number {
  const slow = getComputedStyle(document.documentElement).getPropertyValue("--duration-slow").trim();
  return (Number.parseFloat(slow) || 0) * (slow.endsWith("ms") ? 1 : 1000);
}

type Job = {
  ids: readonly string[];
  message: string;
  failure: string;
  run: () => Promise<unknown>;
  /** The same row can come back later, so it is not kept hidden: `run` must
   *  end with it gone from its list. */
  returns?: boolean;
};

/**
 * Changes a person can take back. `later` hides the rows at once and sends the
 * change when the time is up, when another one starts, or when the screen
 * goes; `undo` sends nothing. `now` hides them and sends at once. Rows come
 * back when a change is refused. A list that reloads waits for `folded`, so it
 * does not drop a row that is still folding away.
 */
export function useUndo(onError: (message: string) => void) {
  const [hidden, setHidden] = useState<ReadonlySet<string>>(new Set());
  const [notice, setNotice] = useState<UndoNotice>();
  const waiting = useRef<Job>();
  const timer = useRef<number>();
  const serial = useRef(0);
  const still = useRef(0);
  const report = useLatest(onError);

  const mark = useCallback((ids: readonly string[], gone: boolean) => {
    if (gone) still.current = performance.now() + foldTime();
    setHidden(before => {
      const next = new Set(before);
      for (const id of ids) if (gone) next.add(id); else next.delete(id);
      return next;
    });
  }, []);
  const folded = useCallback(async () => {
    const wait = still.current - performance.now();
    if (wait > 0) await new Promise(resolve => window.setTimeout(resolve, wait));
  }, []);
  const send = useCallback((job: Job) => job.run().then(() => { if (job.returns) mark(job.ids, false); }, error => {
    mark(job.ids, false);
    report.current(friendlyError(error, job.failure));
  }), [mark, report]);
  const take = useCallback(() => {
    window.clearTimeout(timer.current);
    const job = waiting.current;
    waiting.current = undefined;
    setNotice(undefined);
    return job;
  }, []);
  const settle = useCallback(() => {
    const job = take();
    if (job) void send(job);
  }, [take, send]);

  useEffect(() => {
    window.addEventListener("pagehide", settle);
    return () => { window.removeEventListener("pagehide", settle); settle(); };
  }, [settle]);

  const later = useCallback((job: Job) => {
    settle();
    waiting.current = job;
    mark(job.ids, true);
    setNotice({ key: ++serial.current, message: job.message, seconds: UNDO_SECONDS });
    timer.current = window.setTimeout(settle, UNDO_SECONDS * 1000);
  }, [settle, mark]);
  const now = useCallback((job: Omit<Job, "message">) => {
    mark(job.ids, true);
    return send({ ...job, message: "" });
  }, [mark, send]);
  const undo = useCallback(() => {
    const job = take();
    if (job) mark(job.ids, false);
  }, [take, mark]);

  return useMemo(() => ({ hidden, notice, later, now, undo, folded }), [hidden, notice, later, now, undo, folded]);
}
export type Undo = ReturnType<typeof useUndo>;
