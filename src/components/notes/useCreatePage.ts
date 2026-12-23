// Pages made from the editor, by the `/` menu and by `[[` links, in Notes and
// in the dock's Page pane.

import { useCallback, useEffect, useRef } from "react";
import { bridgeApi } from "../../api";
import { friendlyError } from "../../errors";
import { noteDisplayTitle, pageTitled } from "../../notesDraft";
import type { Note } from "../../types";
import { useLatest } from "../../useLatest";

type Made = { id: string; title: string } | null;

export interface CreatePage {
  /** Make a page, left closed: under `parentId`, or named `title` at the top level. */
  createPage: (parentId: string | null, title: string | null) => Promise<Made>;
  /** Open the page titled so, making it first when none is there. */
  openByTitle: (title: string) => void;
}

export function useCreatePage({ notes, refresh, onOpen, onError }: {
  notes: Note[];
  /** Read the list again, so a made page is in it. */
  refresh: () => Promise<void>;
  onOpen: (id: string) => void;
  onError: (message: string) => void;
}): CreatePage {
  const latest = useLatest({ notes, refresh, onOpen, onError });
  // A titled page being made is shared until the list shows it, so a second
  // click on the same link cannot make it twice.
  const making = useRef(new Map<string, { made: Promise<Made>; id?: string }>());
  useEffect(() => {
    if (!making.current.size) return;
    const listed = new Set(notes.map(note => note.id));
    for (const [key, entry] of making.current) if (entry.id && listed.has(entry.id)) making.current.delete(key);
  }, [notes]);

  const createPage = useCallback((parentId: string | null, title: string | null) => {
    const key = title === null ? null : `${parentId ?? ""}\n${title.trim().toLowerCase()}`;
    const pending = key === null ? undefined : making.current.get(key);
    if (pending) return pending.made;
    const entry: { made: Promise<Made>; id?: string } = { made: null! };
    entry.made = (async () => {
      try {
        const note = await bridgeApi.createNotePage({ title, content: "", ...(parentId ? { parentId } : {}) });
        entry.id = note.id;
        await latest.current.refresh();
        return { id: note.id, title: noteDisplayTitle(note) };
      } catch (error) {
        if (key !== null) making.current.delete(key);
        latest.current.onError(friendlyError(error, "Couldn't make the page."));
        return null;
      }
    })();
    if (key !== null) making.current.set(key, entry);
    return entry.made;
  }, [latest]);

  // Like the core: by the title a list shows, case and spacing aside, oldest
  // first.
  const openByTitle = useCallback((title: string) => {
    const found = pageTitled(latest.current.notes, title);
    if (found) { latest.current.onOpen(found.id); return; }
    void createPage(null, title).then(page => { if (page) latest.current.onOpen(page.id); });
  }, [createPage, latest]);

  return { createPage, openByTitle };
}
