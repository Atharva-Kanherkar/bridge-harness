// Your words, as the editor holds them. The draft always knows the version it
// came from (`base`): a save sends the full text with that seq and the core
// merges it with anything that landed since, so an agent writing to the open
// page never loses the person's typing, and the person never overwrites the
// agent. One save is in flight at a time.

import { useCallback, useEffect, useRef, useState, useLayoutEffect } from "react";
import { bridgeApi } from "../../api";
import { friendlyError } from "../../errors";
import { rebaseDraft } from "../../notesDraft";
import type { NotePage } from "../../types";
import { useLatest } from "../../useLatest";

export const AUTOSAVE_MS = 800;
/** On a live page someone else is waiting for the words. */
export const AUTOSAVE_LIVE_MS = 150;

export type DraftStatus = "saved" | "unsaved" | "saving";

export interface NoteDraft {
  text: string;
  status: DraftStatus;
  /** The page changed under unsaved typing; the typing merges on save. */
  changedUnderneath: boolean;
  setText: (text: string) => void;
  /** Save now, and resolve once everything typed so far is stored: the save in
   *  flight, then whatever was typed during it. False when a save failed. */
  flush: () => Promise<boolean>;
  /** A fresh read of the page: adopted unless the person has unsaved typing. */
  load: (page: NotePage) => void;
}

export function useNoteDraft(initial: NotePage, onSaved: (page: NotePage) => void, onError: (message: string) => void, live = false): NoteDraft {
  const id = initial.note.id;
  const base = useRef({ text: initial.markdown, seq: initial.seq });
  const draft = useRef(initial.markdown);
  // The newest page read that the editor could not take yet.
  const newer = useRef<NotePage | null>(null);
  // Text the core has stored but this editor has not read back. Sending it
  // again from the old base would merge it in a second time.
  const unread = useRef<string | null>(null);
  const saving = useRef(false);
  const inflight = useRef<Promise<boolean> | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout>>();
  const [text, setTextState] = useState(initial.markdown);
  const [status, setStatus] = useState<DraftStatus>("saved");
  const [changedUnderneath, setChangedUnderneath] = useState(false);
  const callbacks = useLatest({ onSaved, onError });
  const delay = useLatest(live ? AUTOSAVE_LIVE_MS : AUTOSAVE_MS);
  // The autosave timer reschedules the newest `save`, which is built below
  // from `saveOnce`; it is synced after each commit, like `useLatest`.
  const saveRef = useRef<() => Promise<boolean>>(() => Promise.resolve(true));

  const show = useCallback((next: string) => { draft.current = next; setTextState(next); }, []);

  const isPending = useCallback(() => unread.current !== null || draft.current !== base.current.text, []);

  /** Show `newer` once nothing typed stands on the older text. */
  const adoptNewer = useCallback((): boolean => {
    const page = newer.current;
    if (!page || isPending()) return false;
    newer.current = null;
    base.current = { text: page.markdown, seq: page.seq };
    show(page.markdown);
    setChangedUnderneath(false);
    setStatus("saved");
    return true;
  }, [isPending, show]);

  const saveOnce = useCallback(async (): Promise<boolean> => {
    saving.current = true;
    setStatus("saving");
    try {
      if (unread.current === null) {
        const text = draft.current;
        await bridgeApi.editNotePage({ id, text, baseSeq: base.current.seq, allowDeletingChildren: true });
        unread.current = text;
      }
      const sent = unread.current;
      const read = await bridgeApi.readNotePage(id);
      const page = newer.current && newer.current.seq > read.seq ? newer.current : read;
      // Typing that happened during the round trip came from `sent`, which the
      // core never stored as a version; replay it onto the merged text.
      const next = draft.current === sent ? page.markdown : rebaseDraft(sent, draft.current, page.markdown).text;
      base.current = { text: page.markdown, seq: page.seq };
      unread.current = null;
      newer.current = null;
      show(next);
      setChangedUnderneath(false);
      callbacks.current.onSaved(page);
      return true;
    } catch (error) {
      callbacks.current.onError(friendlyError(error, "Couldn't save the note."));
      return false;
    } finally {
      saving.current = false;
      if (newer.current && !adoptNewer() && unread.current === null) setChangedUnderneath(true);
      const pending = isPending();
      setStatus(pending ? "unsaved" : "saved");
      if (pending) timer.current = setTimeout(() => void saveRef.current(), delay.current);
    }
  }, [id, show, isPending, adoptNewer, callbacks, delay]);

  const save = useCallback((): Promise<boolean> => {
    clearTimeout(timer.current);
    if (inflight.current) return inflight.current;
    if (!isPending()) return Promise.resolve(true);
    const run = saveOnce().finally(() => { inflight.current = null; });
    inflight.current = run;
    return run;
  }, [saveOnce, isPending]);
  useLayoutEffect(() => { saveRef.current = save; });

  const flush = useCallback(async (): Promise<boolean> => {
    // A save can end with newer typing still pending; keep going until the
    // stored text is the text on screen.
    while (inflight.current || isPending()) {
      if (!(await save())) return false;
    }
    return true;
  }, [save, isPending]);

  const setText = useCallback((next: string) => {
    draft.current = next;
    setTextState(next);
    if (saving.current) return;
    clearTimeout(timer.current);
    if (adoptNewer()) return;
    setStatus(isPending() ? "unsaved" : "saved");
    timer.current = setTimeout(() => void save(), delay.current);
  }, [save, adoptNewer, isPending, delay]);

  const load = useCallback((page: NotePage) => {
    // Only newer versions: a late read of an older one must not roll back.
    if (page.note.id !== id || page.seq <= Math.max(base.current.seq, newer.current?.seq ?? 0)) return;
    newer.current = page;
    // A save in flight, or one whose result is unread, takes it when it ends.
    if (saving.current || unread.current !== null || adoptNewer()) return;
    if (page.markdown !== base.current.text) setChangedUnderneath(true);
  }, [id, adoptNewer]);

  // Leaving the page (or the screen) saves what was typed.
  useEffect(() => () => {
    clearTimeout(timer.current);
    if (saving.current) return;
    if (unread.current !== null) void saveRef.current();
    else if (draft.current !== base.current.text) {
      void bridgeApi.editNotePage({ id, text: draft.current, baseSeq: base.current.seq, allowDeletingChildren: true }).catch(error => callbacks.current.onError(friendlyError(error, "Couldn't save the note.")));
    }
  }, [id, callbacks]);

  return { text, status, changedUnderneath, setText, flush, load };
}
