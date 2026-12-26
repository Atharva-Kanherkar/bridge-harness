// The dock's Page pane (A15): the note this chat writes, beside the chat. It
// shows the page itself, to read, try and edit; what is about the page
// (properties, passes, tasks, backlinks) stays in Notes, one button away.

import { useCallback, useEffect, useRef, useState } from "react";
import { FileQuestion, Lock, PanelRightOpen, RotateCw } from "lucide-react";
import { bridgeApi } from "../../api";
import { APP_GLYPHS } from "../../apps/registry";
import type { NoteBlockFix } from "../../blockFix";
import { errorMessage, friendlyError } from "../../errors";
import { noteDisplayTitle } from "../../notesDraft";
import type { AdapterDescriptor, Note, NotePage, Session, Workspace } from "../../types";
import { useLatest } from "../../useLatest";
import { Button } from "@/components/ui/button";
import { PaneState } from "@/components/ui/pane";
import { NotePageView } from "./NotePageView";
import { NotePageSkeleton } from "./NotesSkeleton";
import { copyOutside, sharedCopyOf, useReaderOrgs } from "./SharedPages";
import { useCreatePage } from "./useCreatePage";

/** An agent writes in bursts; one read takes them all. */
export const FOLLOW_MS = 60;

const NO_NOTES: Note[] = [];

const isGone = (detail: string) => /\bnot found\b/i.test(detail);

export interface PagePaneProps {
  /** The page this chat shows; null until it has one. */
  pageId: string | null;
  /** The pane is on screen. Hidden, it keeps its place and reads nothing. */
  visible: boolean;
  adapters: AdapterDescriptor[];
  workspaces: Workspace[];
  sessions: Session[];
  chatTitle: (sessionId: string) => string | undefined;
  blockFix: NoteBlockFix;
  onShowPage: (id: string) => void;
  onOpenInNotes: (id: string) => void;
  onOpenChat: (sessionId: string) => void;
  onError: (message: string) => void;
}

export function PagePane({ pageId, ...props }: PagePaneProps) {
  if (!pageId) return <PaneState icon={APP_GLYPHS.notes} title="No page yet">When this chat writes a note, it opens here.</PaneState>;
  return <OpenPage key={pageId} pageId={pageId} {...props} />;
}

function OpenPage({ pageId, visible, adapters, workspaces, sessions, chatTitle, blockFix, onShowPage, onOpenInNotes, onOpenChat, onError }: PagePaneProps & { pageId: string }) {
  const [toolbar, setToolbar] = useState<HTMLElement | null>(null);
  const [page, setPage] = useState<NotePage | null>(null);
  const [notes, setNotes] = useState<Note[] | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  // How often access ended while the page was open. An editor from before the
  // last time can still finish a save, which must not bring its page back.
  const [endings, setEndings] = useState(0);
  const endingsNow = useRef(0);
  const reads = useRef(0);
  const stale = useRef(true);
  const opened = useRef(false);
  const latest = useLatest({ visible, onError });

  const load = useCallback(async () => {
    const ticket = ++reads.current;
    stale.current = false;
    try {
      const [next, list] = await Promise.all([bridgeApi.readNotePage(pageId), bridgeApi.listNotes({ query: null, includeArchived: true })]);
      if (ticket !== reads.current) return;
      opened.current = true;
      setPage(next);
      setNotes(list.notes);
      setFailure(null);
    } catch (error) {
      if (ticket !== reads.current) return;
      const detail = errorMessage(error);
      // A page on screen stays there through a failed refresh, unless it is gone.
      if (opened.current && !isGone(detail)) latest.current.onError(friendlyError(detail, "Couldn't refresh this note."));
      else setFailure(detail);
    }
  }, [pageId, latest]);

  useEffect(() => {
    // oxlint-disable-next-line react/set-state-in-effect -- load sets the page only from the core's answer
    if (visible && stale.current) void load();
  }, [visible, load]);

  useEffect(() => {
    let alive = true;
    let unlisten: (() => void) | undefined;
    let burst: ReturnType<typeof setTimeout> | undefined;
    void bridgeApi.onNotesPageChanged(() => {
      stale.current = true;
      clearTimeout(burst);
      burst = setTimeout(() => { if (latest.current.visible) void load(); }, FOLLOW_MS);
    }).then(stop => { if (alive) unlisten = stop; else stop(); });
    return () => {
      alive = false;
      reads.current += 1;
      clearTimeout(burst);
      unlisten?.();
    };
  }, [load, latest]);

  // Access to a shared page ended: off the screen at once, also while hidden.
  // The read then says whether its copy is gone or locked.
  useEffect(() => {
    let alive = true;
    let unlisten: (() => void) | undefined;
    void bridgeApi.onArtifactsChanged(payload => {
      if (payload.pageId !== pageId || payload.reason !== "access_revoked") return;
      reads.current += 1;
      stale.current = true;
      opened.current = false;
      setPage(null);
      endingsNow.current += 1;
      setEndings(endingsNow.current);
      if (latest.current.visible) void load();
    }).then(stop => { if (alive) unlisten = stop; else stop(); });
    return () => { alive = false; unlisten?.(); };
  }, [pageId, load, latest]);

  const readerOrgs = useReaderOrgs();
  const everyNote = notes ?? NO_NOTES;
  const { createPage, openByTitle } = useCreatePage({ notes: everyNote, refresh: load, onOpen: onShowPage, onError });

  const gone = failure !== null && isGone(failure);
  if (failure !== null) return <PaneState icon={FileQuestion} role="alert" title={gone ? "This page is gone" : "This page didn't open"} action={gone ? undefined : <Button onClick={() => void load()}><RotateCw aria-hidden="true" />Try again</Button>}>
    {gone ? endings > 0 ? "Your access to it ended, so its copy on this Mac was removed." : "It was deleted, in Bridge or by an agent." : friendlyError(failure, "Bridge couldn't read it.")}
  </PaneState>;

  const copy = page && sharedCopyOf(page);
  if (copy?.shared.state === "revoked") return <PaneState icon={Lock} role="alert" title="Your access to this page ended" action={<Button onClick={() => onOpenInNotes(pageId)}>Open in Notes</Button>}>
    Its copy on this Mac is read only. Save or remove it in Notes.
  </PaneState>;

  return <div data-page-pane="" className="@container/main flex h-full min-h-0 flex-col">
    <div className="flex shrink-0 items-center justify-end gap-1 border-b border-border px-2 py-1">
      <div ref={setToolbar} className="contents" />
      <Button variant="ghost" onClick={() => onOpenInNotes(pageId)}><PanelRightOpen aria-hidden="true" />Open in Notes</Button>
    </div>
    <div className="min-h-0 flex-1 overflow-y-auto">
      {page && notes ? <NotePageView
        beside
        visible={visible}
        toolbar={toolbar}
        page={page}
        jobs={[]}
        adapters={adapters}
        workspaces={workspaces}
        sessions={sessions}
        defaultHarness={null}
        chatTitle={chatTitle}
        childPages={page.database ? [] : everyNote.filter(note => note.parentId === pageId && note.kind !== "task" && !page.markdown.includes(`bridge://p/${note.id}"`))}
        startingId={null}
        pageTitle={id => { const child = everyNote.find(note => note.id === id); return child ? noteDisplayTitle(child) : undefined; }}
        notes={everyNote}
        onOpenByTitle={openByTitle}
        onCreatePage={createPage}
        onOpenPage={onShowPage}
        onChanged={() => void load()}
        onSaved={saved => { if (endingsNow.current === endings) setPage(current => current?.note.id === saved.note.id && current.seq > saved.seq ? current : saved); }}
        onStart={() => Promise.resolve(false)}
        onOpenChat={onOpenChat}
        onDeleted={() => void load()}
        onError={onError}
        sharedCopy={copy ? <p className="m-0 px-4 pt-3 text-meta text-muted-foreground">A shared page. What you change here reaches everyone who can open it.</p> : undefined}
        blocksOutside={copy ? copyOutside(copy, readerOrgs) : false}
        blockFix={blockFix}
      /> : <NotePageSkeleton />}
    </div>
  </div>;
}
