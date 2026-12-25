import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { UndoNotice } from "@/components/ui/undo-bar";
import { friendlyError } from "./errors";
import { useLatest } from "./useLatest";

/** How long something can be taken back. */
export const UNDO_SECONDS = 5;

type Job = { ids: readonly string[]; message: string; failure: string; run: () => Promise<unknown> };

/**
 * Changes a person can take back. `later` hides the rows at once and sends the
 * change when the time is up, when another one starts, or when the screen
 * goes; `undo` sends nothing. `now` hides them and sends at once. Rows come
 * back when a change is refused.
 */
export function useUndo(onError: (message: string) => void) {
  const [hidden, setHidden] = useState<ReadonlySet<string>>(new Set());
  const [notice, setNotice] = useState<UndoNotice>();
  const waiting = useRef<Job>();
  const timer = useRef<number>();
  const serial = useRef(0);
  const report = useLatest(onError);

  const mark = useCallback((ids: readonly string[], gone: boolean) => setHidden(before => {
    const next = new Set(before);
    for (const id of ids) if (gone) next.add(id); else next.delete(id);
    return next;
  }), []);
  const send = useCallback((job: Job) => job.run().catch(error => {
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

  return useMemo(() => ({ hidden, notice, later, now, undo }), [hidden, notice, later, now, undo]);
}
export type Undo = ReturnType<typeof useUndo>;
