import { useCallback, useEffect, useRef, useState, useLayoutEffect } from "react";
import { bridgeApi } from "../../api";
import { friendlyError } from "../../errors";
import { rebaseDraft } from "../../notesDraft";
import type { NotePage } from "../../types";
import { useLatest } from "../../useLatest";

export const AUTOSAVE_MS = 800;
export const AUTOSAVE_LIVE_MS = 150;

export type DraftStatus = "saved" | "unsaved" | "saving";

export interface NoteDraft {
  text: string;
  status: DraftStatus;
  changedUnderneath: boolean;
  setText: (text: string) => void;
  flush: () => Promise<boolean>;
  load: (page: NotePage) => void;
}

export function useNoteDraft(initial: NotePage, onSaved: (page: NotePage) => void, onError: (message: string) => void, live = false): NoteDraft {
  const id = initial.note.id;
  const base = useRef({ text: initial.markdown, seq: initial.seq });
  const draft = useRef(initial.markdown);
  const saving = useRef(false);
  const inflight = useRef<Promise<boolean> | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout>>();
  const [text, setTextState] = useState(initial.markdown);
  const [status, setStatus] = useState<DraftStatus>("saved");
  const [changedUnderneath, setChangedUnderneath] = useState(false);
  const callbacks = useLatest({ onSaved, onError });
  const delay = useLatest(live ? AUTOSAVE_LIVE_MS : AUTOSAVE_MS);
  const saveRef = useRef<() => Promise<boolean>>(() => Promise.resolve(true));

  const show = useCallback((next: string) => { draft.current = next; setTextState(next); }, []);

  const saveOnce = useCallback(async (): Promise<boolean> => {
    saving.current = true;
    setStatus("saving");
    const sent = draft.current;
    try {
      await bridgeApi.editNotePage({ id, text: sent, baseSeq: base.current.seq, allowDeletingChildren: true });
      const page = await bridgeApi.readNotePage(id);
      const next = draft.current === sent ? page.markdown : rebaseDraft(sent, draft.current, page.markdown).text;
      base.current = { text: page.markdown, seq: page.seq };
      show(next);
      setChangedUnderneath(false);
      callbacks.current.onSaved(page);
      return true;
    } catch (error) {
      callbacks.current.onError(friendlyError(error, "Couldn't save the note."));
      return false;
    } finally {
      saving.current = false;
      const pending = draft.current !== base.current.text;
      setStatus(pending ? "unsaved" : "saved");
      if (pending) timer.current = setTimeout(() => void saveRef.current(), delay.current);
    }
  }, [id, show, callbacks, delay]);

  const save = useCallback((): Promise<boolean> => {
    clearTimeout(timer.current);
    if (inflight.current) return inflight.current;
    if (draft.current === base.current.text) return Promise.resolve(true);
    const run = saveOnce().finally(() => { inflight.current = null; });
    inflight.current = run;
    return run;
  }, [saveOnce]);
  useLayoutEffect(() => { saveRef.current = save; });

  const flush = useCallback(async (): Promise<boolean> => {
    while (inflight.current || draft.current !== base.current.text) {
      if (!(await save())) return false;
    }
    return true;
  }, [save]);

  const setText = useCallback((next: string) => {
    draft.current = next;
    setTextState(next);
    if (saving.current) return;
    setStatus(next === base.current.text ? "saved" : "unsaved");
    clearTimeout(timer.current);
    timer.current = setTimeout(() => void save(), delay.current);
  }, [save, delay]);

  const load = useCallback((page: NotePage) => {
    if (page.note.id !== id || saving.current || page.seq <= base.current.seq) return;
    if (draft.current === base.current.text) {
      base.current = { text: page.markdown, seq: page.seq };
      show(page.markdown);
      setStatus("saved");
      return;
    }
    if (page.markdown !== base.current.text) setChangedUnderneath(true);
  }, [id, show]);

  useEffect(() => () => {
    clearTimeout(timer.current);
    if (!saving.current && draft.current !== base.current.text) {
      void bridgeApi.editNotePage({ id, text: draft.current, baseSeq: base.current.seq, allowDeletingChildren: true }).catch(error => callbacks.current.onError(friendlyError(error, "Couldn't save the note.")));
    }
  }, [id, callbacks]);

  return { text, status, changedUnderneath, setText, flush, load };
}
