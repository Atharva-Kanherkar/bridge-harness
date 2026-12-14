// Bridge Notes: capture in your own words, open any page (yours or one an
// agent wrote), structure it or turn it into tasks when you ask, and start a
// Bridge chat from any task with or without a project.
//
// The list and the open page re-read on every `notes/page_changed`, so a page
// an agent writes appears live; the editor keeps unsaved typing and lets the
// core merge it. The list collapses (`toggle-notes-list`) so the page can take the width.

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ChevronRight, FileQuestion, MoreHorizontal, PanelLeft, Plus, RotateCw, Search, Settings2, Table2 } from "lucide-react";
import { bridgeApi } from "../api";
import { errorMessage, friendlyError } from "../errors";
import { taskBrief } from "../notesBrief";
import { noteDisplayTitle, pageTitled, plainPreview } from "../notesDraft";
import type { AdapterDescriptor, Note, NoteDatabase, NoteDatabaseView, NotePage, NotesList, NotesSettings, Session, Workspace } from "../types";
import { SEEDED_VIEWS, seededKind, type SeededKind } from "../notesSystemViews";
// clsx rather than cn: tailwind-merge does not know the text-ui and
// text-caption sizes, and drops them beside a text color.
import { clsx } from "clsx";
import { chordLabel } from "../keymap";
import { relativeTime } from "../connectorSurface";
import { Button } from "./ui/button";
import { Checkbox } from "./ui/checkbox";
import { Input } from "./ui/input";
import { Kbd } from "./ui/kbd";
import { RowButton } from "./ui/row";
import { Tip } from "./ui/tooltip";
import { HarnessMark } from "./harnessMarks";
import { MenuDivider, Pill, Popover, PrimaryButton, StatusGlyph } from "./notes/NotesUi";
import { viewInputOf } from "./notes/database/formatValue";
import { useViewOverride } from "./notes/database/useViewOverride";
import { ViewToolbar } from "./notes/database/ViewToolbar";
import { chatName } from "./sidebarChats";
import { isAccessRemoved, isCopyWiped, SHARED_SYNC_MS, SharedBadge, SharedCopyBar, SharedCopyLocked, SharedPagesContext, SharedReader, SharedSection } from "./notes/SharedPages";
import { parseArtifactLink } from "../artifactLinks";
import type { Artifact, SharedPage } from "../types";
import { NotePageView } from "./notes/NotePageView";
import { NoteListSkeleton, NotePageSkeleton, NoteTabsSkeleton, readListOpen, writeListOpen } from "./notes/NotesSkeleton";
import type { StartChoice } from "./notes/NotePickers";
import { Textarea } from "@/components/ui/textarea";
import { Skeleton, SkeletonRegion } from "@/components/ui/skeleton";

export const JOB_POLL_MS = 1500;

const wipedMessage = (title: string) => `Your access to ${title.trim() ? `"${title.trim()}"` : "a shared page"} ended, so its copy on this Mac was removed.`;

/** The empty-state sentence for a seeded tab. */
const EMPTY: Partial<Record<SeededKind, string>> = {
  tasks: "No tasks yet. Open a page and choose Turn into tasks.",
  inbox: "The Inbox is empty.",
  archived: "Nothing archived. Set a page's status to Archived to put it here.",
  all: "Nothing here yet. Type above and press Enter.",
};

export interface NoteChatRequest { message: string; workspaceId: string | null; harness: string }

/** What the host lends the Notes chat panel: the open page, as it stands,
 *  and a way to close the panel. */
export interface NotesCopilotHost {
  render: (page: NotePage | null, onClose: () => void) => ReactNode;
}

const CHAT_OPEN_KEY = "bridge.notes.chatOpen";
const readChatOpen = () => { try { return localStorage.getItem(CHAT_OPEN_KEY) === "1"; } catch { return false; } };
const EXPANDED_KEY = "bridge.notes.expandedPages";
const readExpanded = (): Set<string> => { try { return new Set<string>(JSON.parse(localStorage.getItem(EXPANDED_KEY) ?? "[]") as string[]); } catch { return new Set(); } };

export interface NotesScreenProps {
  adapters: AdapterDescriptor[];
  workspaces: Workspace[];
  sessions: Session[];
  /** The chat default harness, preselected in every picker. */
  defaultHarness: string | null;
  /** A new value focuses the capture box (`capture-note`). */
  captureRequest?: number;
  /** A new value collapses or expands the notes list (`toggle-notes-list`). */
  listToggleRequest?: number;
  /** A new nonce opens that page (a `bridge://p/<id>` link clicked elsewhere). */
  openRequest?: { id: string; nonce: number };
  /** The open request was acted on: drop it, so a later visit does not replay it. */
  onOpenRequestHandled?: () => void;
  /** A new nonce opens that shared page link (`bridge://a/` or the pages host). */
  artifactOpenRequest?: { url: string; nonce: number };
  onArtifactOpenRequestHandled?: () => void;
  /** Start a Bridge chat with `message` as its first turn; resolves to its id. */
  onStartChat: (request: NoteChatRequest) => Promise<string | undefined>;
  onOpenChat: (sessionId: string) => void;
  /** "Add to trail…" on a page's menu, when the host has trails. */
  onAddToTrail?: (note: Note) => void;
  onError: (message: string) => void;
  copilot?: NotesCopilotHost;
  /** How often to re-read while a Structure or Tasks pass is queued. */
  pollMs?: number;
}

/** The core's answer for a page that is deleted or was never there. */
const isGone = (detail: string) => /\bnot found\b/i.test(detail);
/** The "All" tab's rows, for a list read that came without the tabs' database. */
const allTab = (notes: Note[]) => notes.filter(note => note.state !== "archived" && !(note.kind === "task" && note.parentId));
/** The harness that wrote a page, when an agent did. */
const agentHarness = (note: Note) => /^agent:([^:]+):/.exec(note.lastActor)?.[1] ?? /^agent:([^:]+):/.exec(note.createdBy)?.[1];

export function NotesScreen({ adapters, workspaces, sessions, defaultHarness, captureRequest, listToggleRequest, openRequest, onOpenRequestHandled, artifactOpenRequest, onArtifactOpenRequestHandled, onStartChat, onOpenChat, onAddToTrail, onError, copilot, pollMs = JOB_POLL_MS }: NotesScreenProps) {
  const [list, setList] = useState<NotesList | null>(null);
  // Every note, search or not: links, moves and breadcrumbs resolve against
  // all pages, never just the ones a search shows.
  const [everyNote, setEveryNote] = useState<Note[] | null>(null);
  // The tabs are the system database's saved views; each tab's rows come
  // from notes/query_database. An edited tab shows an unsaved override until
  // it is saved for everyone or reset.
  const [system, setSystem] = useState<{ id: string; database: NoteDatabase } | null>(null);
  const [activeViewId, setActiveViewId] = useState<string | null>(null);
  const [tabNotes, setTabNotes] = useState<Note[] | null>(null);
  const [editingView, setEditingView] = useState(false);
  const override = useViewOverride();
  const tabViews = useMemo(() => [...(system?.database.views ?? [])].sort((a, b) => a.order - b.order), [system]);
  const activeView: NoteDatabaseView | undefined = tabViews.find(view => view.id === activeViewId) ?? tabViews[0];
  const effective = activeView ? override.effective(activeView) : null;
  const viewDirty = activeView ? override.dirty(activeView) : false;
  const [query, setQuery] = useState("");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  // A shared page this Mac does not have, open in the reader instead of a page.
  const [reading, setReading] = useState<{ artifactId: string; publicLink: boolean; webUrl?: string; nonce: number } | null>(null);
  const [sharedPageIds, setSharedPageIds] = useState<ReadonlySet<string>>(() => new Set());
  const [sharedRefreshTick, setSharedRefreshTick] = useState(0);
  const readingNonce = useRef(0);
  const navigation = useRef(0);
  // The open page when it is a copy of a page shared with me (A5b). The ref
  // moves with the click, like `selected`.
  const [copy, setCopyState] = useState<{ shared: SharedPage; ownerKind?: Artifact["ownerKind"]; title: string } | null>(null);
  const copyRef = useRef(copy);
  const setCopy = useCallback((next: typeof copy) => { copyRef.current = next; setCopyState(next); }, []);
  const [copyBusy, setCopyBusy] = useState<"copy" | "remove" | null>(null);
  const [pinning, setPinning] = useState(false);
  const [copyNotice, setCopyNotice] = useState<string | null>(null);
  const [page, setPage] = useState<NotePage | null>(null);
  // Why the selected page did not open. Shown in its place, so a failed read
  // never leaves the pane waiting on nothing.
  const [openFailure, setOpenFailure] = useState<{ id: string; detail: string } | null>(null);
  // Why the first list read failed, while there are no rows to keep showing.
  const [listFailure, setListFailure] = useState<string | null>(null);
  // Captures on their way to the core. A failed one stays here, with its
  // words, until it is retried or discarded: nothing typed is ever dropped.
  const [pending, setPending] = useState<{ key: string; body: string; failed?: string }[]>([]);
  const [startingId, setStartingId] = useState<string | null>(null);
  const [chatOpen, setChatOpen] = useState(readChatOpen);
  const [focusCapture, setFocusCapture] = useState(0);
  const toggleChat = useCallback(() => setChatOpen(current => {
    try { localStorage.setItem(CHAT_OPEN_KEY, current ? "0" : "1"); } catch { /* storage off */ }
    return !current;
  }), []);
  const [listOpen, setListOpen] = useState(readListOpen);
  const [expandedPages, setExpandedPages] = useState<Set<string>>(readExpanded);
  const changeExpanded = useCallback((change: (next: Set<string>) => void) => setExpandedPages(current => {
    const next = new Set(current);
    change(next);
    if (next.size === current.size && [...next].every(id => current.has(id))) return current;
    try { localStorage.setItem(EXPANDED_KEY, JSON.stringify([...next])); } catch { /* storage off */ }
    return next;
  }), []);
  const toggleExpand = useCallback((id: string) => changeExpanded(next => { if (next.has(id)) next.delete(id); else next.add(id); }), [changeExpanded]);
  const toggleList = useCallback(() => setListOpen(current => {
    writeListOpen(!current);
    return !current;
  }), []);
  useEffect(() => { if (listToggleRequest) toggleList(); }, [listToggleRequest, toggleList]);
  const selected = useRef<string | null>(null);
  selected.current = selectedId;
  const queryRef = useRef("");
  queryRef.current = query;
  const fail = useCallback((error: unknown, fallback: string) => onError(friendlyError(error, fallback)), [onError]);

  // The ref moves with the click, not the next render: a read that resolves
  // first must still know which page it is for.
  const select = useCallback((id: string | null) => {
    navigation.current += 1;
    selected.current = id;
    setSelectedId(id);
    setReading(null);
    setOpenFailure(null);
    if (!id) setPage(null);
    if (copyRef.current && copyRef.current.shared.pageId !== id) { copyRef.current = null; setCopyState(null); setCopyNotice(null); }
  }, []);
  // List reads overlap too (a search typed while a refresh is out); only the
  // newest one may replace what is shown.
  const listRequest = useRef(0);
  // Set by any change, cleared once a whole list lands: a search keystroke
  // that cuts in on a change's read still reads the whole list again.
  const wholeStale = useRef(true);
  // `searchOnly`: only the query changed, so the whole list still holds.
  // The open tab's rows. Reads overlap; only the newest lands.
  const systemRef = useRef<{ id: string; database: NoteDatabase } | null>(null);
  const tabRef = useRef<{ view: NoteDatabaseView | undefined; spelled: unknown }>({ view: undefined, spelled: null });
  tabRef.current = { view: activeView, spelled: viewDirty && effective ? effective : null };
  const tabRequest = useRef(0);
  const rereadSystem = useCallback(async () => {
    const sys = systemRef.current;
    if (!sys) return;
    try {
      const read = await bridgeApi.readNotePage(sys.id);
      if (read.database) { systemRef.current = { id: sys.id, database: read.database }; setSystem(systemRef.current); }
    } catch (error) { fail(error, "Couldn't load the Notes tabs."); }
  }, [fail]);
  const refreshTab = useCallback(async () => {
    const sys = systemRef.current;
    const views = [...(sys?.database.views ?? [])].sort((a, b) => a.order - b.order);
    const view = tabRef.current.view && views.some(candidate => candidate.id === tabRef.current.view!.id) ? tabRef.current.view : views[0];
    if (!sys || !view) return;
    const ticket = ++tabRequest.current;
    const spelled = tabRef.current.view?.id === view.id ? tabRef.current.spelled as { filter: unknown; sorts: NoteDatabaseView["sorts"]; groupBy: NoteDatabaseView["groupBy"] } | null : null;
    const base = spelled ? { filter: spelled.filter, sorts: spelled.sorts, groupBy: spelled.groupBy } : { viewId: view.id };
    try {
      const notes: Note[] = [];
      let cursor: string | null = null;
      do {
        // The tab shows rows as pages, so the core opens no document for
        // their cells: asking for them was every millisecond of this read.
        const result = await bridgeApi.queryDatabase({ databaseId: sys.id, ...base, query: queryRef.current.trim() || null, limit: 500, cursor, notesOnly: true });
        if (ticket !== tabRequest.current) return;
        notes.push(...result.rows.map(row => row.note));
        cursor = result.nextCursor ?? null;
      } while (cursor);
      setTabNotes(notes);
      setListFailure(null);
    } catch (error) {
      if (ticket !== tabRequest.current) return;
      fail(error, "Couldn't load this tab.");
      setListFailure(friendlyError(error, "Couldn't load this tab."));
    }
  }, [fail]);
  const refreshList = useCallback(async (searchOnly = false) => {
    const ticket = ++listRequest.current;
    if (!searchOnly) wholeStale.current = true;
    try {
      // Archived pages come too, for the Archived tab; the others leave them out.
      const query = queryRef.current.trim() || null;
      const [next, whole] = await Promise.all([
        bridgeApi.listNotes({ query, includeArchived: true }),
        query && wholeStale.current ? bridgeApi.listNotes({ query: null, includeArchived: true }) : null,
      ]);
      if (ticket !== listRequest.current) return;
      setList(next);
      if (!next.systemDatabaseId) setListFailure(null);
      // The page list commits while this read is still the newest, before
      // any later await lets a newer read land first.
      if (whole || !query) {
        setEveryNote((whole ?? next).notes);
        wholeStale.current = false;
      }
      // The system database (the tabs) is read once here; after that only when
      // a change names it or a tab is edited from here.
      if (next.systemDatabaseId && systemRef.current?.id !== next.systemDatabaseId) {
        const read = await bridgeApi.readNotePage(next.systemDatabaseId);
        if (ticket !== listRequest.current) return;
        if (read.database) {
          systemRef.current = { id: next.systemDatabaseId, database: read.database };
          setSystem(systemRef.current);
        }
      }
      await refreshTab();
    } catch (error) {
      if (ticket !== listRequest.current) return;
      fail(error, "Couldn't load your notes.");
      setListFailure(friendlyError(error, "Couldn't load your notes."));
    }
  }, [fail, refreshTab]);
  // Reads of the same page can overlap (several live updates in a row). Only
  // the newest request applies, and never a version older than the one shown.
  const pageRequest = useRef(0);
  const showPage = useCallback((next: NotePage, ticket: number) => {
    if (ticket !== pageRequest.current || selected.current !== next.note.id) return;
    setPage(current => current?.note.id === next.note.id && current.seq > next.seq ? current : next);
  }, []);
  const refreshPage = useCallback(async () => {
    const id = selected.current;
    if (!id) return;
    const ticket = ++pageRequest.current;
    try {
      showPage(await bridgeApi.readNotePage(id), ticket);
    } catch {
      // Deleted elsewhere: close it without superseding an in-flight navigation.
      if (selected.current === id && ticket === pageRequest.current) {
        selected.current = null;
        setSelectedId(null);
        setOpenFailure(null);
        setPage(null);
      }
    }
  }, [showPage]);
  const refreshAll = useCallback(async () => { await Promise.all([refreshList(), refreshPage()]); }, [refreshList, refreshPage]);

  useEffect(() => {
    const timer = setTimeout(() => void refreshList(true), query ? 200 : 0);
    return () => clearTimeout(timer);
  }, [query, refreshList]);

  // Live: every committed change, from anyone, re-reads. Bursts (a pass adding
  // several tasks) coalesce into one read.
  useEffect(() => {
    let alive = true;
    let unlisten: (() => void) | undefined;
    let burst: ReturnType<typeof setTimeout> | undefined;
    let tabsChanged = false;
    void bridgeApi.onNotesPageChanged(payload => {
      if (payload.pageId === systemRef.current?.id) tabsChanged = true;
      clearTimeout(burst);
      burst = setTimeout(() => {
        if (tabsChanged) void rereadSystem();
        tabsChanged = false;
        void refreshAll();
      }, 30);
    }).then(stop => { if (alive) unlisten = stop; else stop(); });
    return () => { alive = false; clearTimeout(burst); unlisten?.(); };
  }, [refreshAll, rereadSystem]);

  // A failed pass announces nothing, so a queued one is watched until it settles.
  const waiting = list?.jobs.some(job => job.status === "pending" || job.status === "running") ?? false;
  useEffect(() => {
    if (!waiting) return;
    const timer = setTimeout(() => void refreshAll(), pollMs);
    return () => clearTimeout(timer);
  }, [waiting, list, pollMs, refreshAll]);

  const open = useCallback(async (id: string) => {
    select(id);
    setPage(current => current?.note.id === id ? current : null);
    const ticket = ++pageRequest.current;
    try {
      showPage(await bridgeApi.readNotePage(id), ticket);
    } catch (error) {
      // The pane says why, with a way on; a newer read or another page wins.
      if (ticket === pageRequest.current && selected.current === id) setOpenFailure({ id, detail: errorMessage(error) });
    }
  }, [select, showPage]);
  useEffect(() => {
    if (!openRequest) return;
    void open(openRequest.id);
    onOpenRequestHandled?.();
  }, [openRequest]); // eslint-disable-line react-hooks/exhaustive-deps

  // A shared page opens as the page itself when this Mac has it, and in the
  // reader otherwise. One the owner stopped sharing opens the reader too,
  // which says so.
  const openArtifactUrl = useCallback(async (url: string) => {
    const nav = ++navigation.current;
    const link = parseArtifactLink(url);
    const webUrl = /^https:/i.test(url) ? url : undefined;
    const read = (artifactId: string) => {
      select(null);
      setReading({ artifactId, publicLink: link?.kind === "public", webUrl, nonce: ++readingNonce.current });
    };
    // An editor's copy on this Mac: synced now, then opened as a page.
    const edit = async (artifactId: string, ownerKind: Artifact["ownerKind"] | undefined, title: string) => {
      const shared = await bridgeApi.syncSharedPage(artifactId);
      if (nav !== navigation.current) return true;
      if (!shared.mirrored) { void open(shared.pageId); return true; }
      setCopyNotice(null);
      setCopy({ shared, ownerKind, title });
      void open(shared.pageId);
      return true;
    };
    try {
      const opened = await bridgeApi.openArtifactLink(url);
      if (nav !== navigation.current) return;
      if (opened.localPageId) { void open(opened.localPageId); return; }
      const role = opened.artifact.viewerRole;
      if (link?.kind === "public" || (role !== "editor" && role !== "owner")) { read(opened.artifact.id); return; }
      try {
        await edit(opened.artifact.id, opened.artifact.ownerKind, opened.artifact.title);
      } catch (error) {
        if (nav !== navigation.current) return;
        const detail = errorMessage(error);
        if (isCopyWiped(detail)) onError(wipedMessage(opened.artifact.title));
        // Signed out, or the role changed under me: the reader still shows it.
        read(opened.artifact.id);
      }
    } catch (error) {
      if (nav !== navigation.current) return;
      const detail = errorMessage(error);
      if (link?.kind === "artifact" && isAccessRemoved(detail)) {
        // A copy kept on this Mac opens locked; any other page, the reader.
        const shared = await bridgeApi.syncSharedPage(link.id).catch((reason: unknown) => {
          if (isCopyWiped(errorMessage(reason))) onError(wipedMessage(""));
          return null;
        });
        if (nav !== navigation.current) return;
        if (shared?.mirrored && shared.state === "revoked") { setCopy({ shared, title: "" }); void open(shared.pageId); }
        else read(link.id);
      } else onError(friendlyError(detail, "Bridge couldn't open this shared page."));
    }
  }, [open, select, setCopy, onError]);

  // The open copy keeps in step every 15 s while Bridge has focus. A copy
  // whose access ended locks; an org's copy is gone, so the page closes.
  const copyOpen = copy && page?.note.id === copy.shared.pageId && copy.shared.state !== "revoked" ? copy.shared.artifactId : null;
  const syncCopy = useCallback(async () => {
    const current = copyRef.current;
    if (!current) return;
    try {
      const shared = await bridgeApi.syncSharedPage(current.shared.artifactId);
      if (copyRef.current?.shared.artifactId !== current.shared.artifactId) return;
      setCopy({ ...current, shared });
    } catch (error) {
      if (copyRef.current?.shared.artifactId !== current.shared.artifactId) return;
      // A background pass may have removed the copy first; then it is gone.
      const detail = errorMessage(error);
      if (isCopyWiped(detail) || isAccessRemoved(detail)) {
        select(null);
        void refreshList();
        onError(wipedMessage(current.title));
      }
    }
  }, [select, setCopy, refreshList, onError]);
  useEffect(() => {
    if (!copyOpen) return;
    const timer = setInterval(() => {
      if (document.visibilityState === "visible" && document.hasFocus()) void syncCopy();
    }, SHARED_SYNC_MS);
    return () => clearInterval(timer);
  }, [copyOpen, syncCopy]);
  // The owner ending my access reaches here as an event: act on it now.
  useEffect(() => {
    if (!copyOpen) return;
    let alive = true;
    let unlisten: (() => void) | undefined;
    void bridgeApi.onArtifactsChanged(payload => {
      if (payload.artifactId === copyOpen && payload.reason === "access_revoked") void syncCopy();
    }).then(stop => { if (alive) unlisten = stop; else stop(); });
    return () => { alive = false; unlisten?.(); };
  }, [copyOpen, syncCopy]);
  const pinCopy = async (pinned: boolean) => {
    const current = copyRef.current;
    if (!current) return;
    setPinning(true);
    setCopyNotice(null);
    try {
      const shared = await bridgeApi.pinSharedPage(current.shared.pageId, pinned);
      if (copyRef.current?.shared.pageId === current.shared.pageId) setCopy({ ...current, shared });
    } catch (error) {
      setCopyNotice(friendlyError(error, "Couldn't change Pin offline."));
    } finally {
      setPinning(false);
    }
  };
  const keepCopy = async () => {
    const current = copyRef.current;
    if (!current) return;
    setCopyBusy("copy");
    try {
      const made = await bridgeApi.copySharedPage(current.shared.pageId);
      void refreshList();
      void open(made.pageId);
    } catch (error) {
      fail(error, "Couldn't save a personal copy.");
    } finally {
      setCopyBusy(null);
    }
  };
  const removeCopy = async () => {
    const current = copyRef.current;
    if (!current) return;
    setCopyBusy("remove");
    try {
      await bridgeApi.removeSharedPage(current.shared.pageId);
      select(null);
      void refreshList();
    } catch (error) {
      fail(error, "Couldn't remove the shared page.");
    } finally {
      setCopyBusy(null);
    }
  };
  const openArtifact = useCallback((artifact: Artifact) => void openArtifactUrl(artifact.links.appUrl), [openArtifactUrl]);
  useEffect(() => {
    if (!artifactOpenRequest) return;
    void openArtifactUrl(artifactOpenRequest.url);
    onArtifactOpenRequestHandled?.();
  }, [artifactOpenRequest]); // eslint-disable-line react-hooks/exhaustive-deps

  const send = async (key: string, body: string) => {
    try {
      await bridgeApi.captureNote(body);
      setPending(current => current.filter(item => item.key !== key));
      await refreshList();
    } catch (error) {
      setPending(current => current.map(item => item.key === key ? { ...item, failed: friendlyError(error, "Couldn't save the note.") } : item));
      fail(error, "Couldn't save the note.");
    }
  };
  const capture = (body: string) => {
    const key = crypto.randomUUID();
    setPending(current => [{ key, body }, ...current]);
    void send(key, body);
  };
  const retry = (key: string, body: string) => {
    setPending(current => current.map(item => item.key === key ? { key, body } : item));
    void send(key, body);
  };

  const createDatabase = async () => {
    try {
      const made = await bridgeApi.createDatabase({ title: "Untitled database" });
      await refreshList();
      await open(made.note.id);
    } catch (error) { fail(error, "Couldn't make the database."); }
  };
  const createPage = async () => {
    try {
      const note = await bridgeApi.createNotePage({ title: null, content: "" });
      await refreshList();
      await open(note.id);
    } catch (error) { fail(error, "Couldn't make the page."); }
  };
  // The `/` menu's Page: made under its parent, left closed. A [[ menu makes
  // a page named so at the top level instead.
  // A titled page being made is shared until the list shows it, so a second
  // click on the same link cannot make it twice.
  const making = useRef(new Map<string, { made: Promise<{ id: string; title: string } | null>; id?: string }>());
  const createPageFor = useCallback((parentId: string | null, title: string | null) => {
    const key = title === null ? null : `${parentId ?? ""}\n${title.trim().toLowerCase()}`;
    const pending = key === null ? undefined : making.current.get(key);
    if (pending) return pending.made;
    const entry: { made: Promise<{ id: string; title: string } | null>; id?: string } = { made: null! };
    entry.made = (async () => {
      try {
        const note = await bridgeApi.createNotePage({ title, content: "", ...(parentId ? { parentId } : {}) });
        entry.id = note.id;
        await refreshList();
        return { id: note.id, title: noteDisplayTitle(note) };
      } catch (error) {
        if (key !== null) making.current.delete(key);
        fail(error, "Couldn't make the page.");
        return null;
      }
    })();
    if (key !== null) making.current.set(key, entry);
    return entry.made;
  }, [fail, refreshList]);

  const notes = list?.notes ?? [];
  const allNotes = everyNote ?? notes;
  const byId = useMemo(() => new Map(allNotes.map(note => [note.id, note])), [allNotes]);
  // A made page leaves the in-flight set once the list holds it.
  useEffect(() => {
    for (const [key, entry] of making.current) if (entry.id && byId.has(entry.id)) making.current.delete(key);
  }, [byId]);
  // A [[ link opens the page titled so, making it first when none is there.
  // Like the core: by the title a list shows, case and spacing aside, oldest
  // first.
  const openByTitle = useCallback((title: string) => {
    const found = pageTitled(allNotes, title);
    if (found) { void open(found.id); return; }
    void createPageFor(null, title).then(page => { if (page) void open(page.id); });
  }, [allNotes, open, createPageFor]);
  const chatTitle = useCallback((sessionId: string) => {
    const session = sessions.find(candidate => candidate.id === sessionId);
    return session ? chatName(session) : undefined;
  }, [sessions]);

  const starts = useRef(new Set<string>());
  const start = async (target: Note, choice: StartChoice): Promise<boolean> => {
    if (starts.current.has(target.id)) return false;
    starts.current.add(target.id);
    setStartingId(target.id);
    try {
      const full = await bridgeApi.readNotePage(target.id);
      const parent = target.parentId ? (page?.note.id === target.parentId ? page.note : byId.get(target.parentId)) : null;
      const brief = taskBrief({ kind: target.kind === "task" ? "task" : "note", title: noteDisplayTitle({ title: target.title, preview: full.markdown }), body: full.markdown, excerpt: target.sourceExcerpt, parentTitle: parent ? noteDisplayTitle(parent) : null });
      const sessionId = await onStartChat({ message: brief, workspaceId: choice.workspaceId, harness: choice.harness });
      if (!sessionId) return false;
      await bridgeApi.updateNote({ id: target.id, addSessionId: sessionId });
      await refreshAll();
      return true;
    } catch (error) {
      fail(error, "Couldn't start a chat from this note.");
      return false;
    } finally {
      starts.current.delete(target.id);
      setStartingId(current => current === target.id ? null : current);
    }
  };

  // A task lives under its page; any other page under a page (one an agent
  // wrote from the open page, say) is nested under it in the list, one an
  // expand/collapse chevron away.
  // Without the tabs' database (the core could not read it) the list still
  // shows what the "All" tab would, rather than waiting on tabs that never come.
  const untabbed = !!list && !list.systemDatabaseId;
  const rows = tabNotes ?? (untabbed ? allTab(list.notes) : null);
  const visible = rows ?? [];
  const listWaiting = rows === null && !listFailure;
  // The page being opened, as the list knows it: its title shows before its read lands.
  const opening = selectedId && openFailure?.id !== selectedId ? byId.get(selectedId) : undefined;
  // A seeded tab keeps the list's old behaviors (the tree, pending captures,
  // its empty sentence); an edited or new one is a plain flat list.
  const kind = effective ? seededKind({ filter: effective.filter }) : "all";
  const visibleIds = new Set(visible.map(note => note.id));
  const childrenOf = new Map<string, Note[]>();
  for (const note of visible) {
    if (note.kind === "task" || !note.parentId) continue;
    const under = childrenOf.get(note.parentId) ?? [];
    if (!childrenOf.has(note.parentId)) childrenOf.set(note.parentId, under);
    under.push(note);
  }
  // Searched and single-kind views stay flat; a page keeps its rows someplace
  // findable even when its parent is not listed.
  const asTree = !query && (kind === "all" || kind === "pages");
  // The whole chain above the open page, for its breadcrumb: Root > Parent > Here.
  const ancestors = useMemo(() => {
    const chain: Note[] = [];
    let id: string | null = page?.note.parentId ?? null;
    for (let guard = 0; id && byId.has(id) && guard < 64; guard += 1) {
      const holder = byId.get(id)!;
      chain.unshift(holder);
      id = holder.parentId ?? null;
      if (chain.some(item => item.id === id)) break;
    }
    return chain;
  }, [page, byId]);
  // Opening a nested page opens the tree down to its row.
  const ancestorIds = ancestors.map(ancestor => ancestor.id).join(" ");
  useEffect(() => {
    if (ancestorIds) changeExpanded(next => { for (const id of ancestorIds.split(" ")) next.add(id); });
  }, [ancestorIds, changeExpanded]);

  // A tab re-reads when it, or its override, changes.
  const tabKey = JSON.stringify([activeView?.id ?? null, viewDirty ? effective : null]);
  useEffect(() => { void refreshTab(); }, [tabKey, refreshTab]);

  /** Save a tab; resolves to whether it was stored. */
  const saveTab = async (view: NoteDatabaseView, patch: Partial<ReturnType<typeof viewInputOf>>): Promise<boolean> => {
    if (!system) return false;
    try {
      await bridgeApi.saveDatabaseView({ databaseId: system.id, view: { ...viewInputOf(view), ...patch } });
    } catch (error) { fail(error, "Couldn't save the tab."); return false; }
    await rereadSystem();
    await refreshTab();
    return true;
  };
  const hideTab = async (view: NoteDatabaseView) => {
    if (!system || tabViews.length <= 1) return;
    try {
      await bridgeApi.deleteDatabaseView({ databaseId: system.id, viewId: view.id });
      setActiveViewId(null);
      setEditingView(false);
      await rereadSystem();
      await refreshTab();
    } catch (error) { fail(error, "Couldn't hide the tab."); }
  };
  // The seven seeded tabs come back exactly: saved anew, then every other
  // view deleted (the database always keeps at least one).
  const resetTabs = async () => {
    if (!system) return;
    try {
      const old = tabViews;
      for (const [order, seed] of SEEDED_VIEWS.entries()) await bridgeApi.saveDatabaseView({ databaseId: system.id, view: { name: seed.name, type: "list", order, filter: seed.filter } });
      for (const view of old) await bridgeApi.deleteDatabaseView({ databaseId: system.id, viewId: view.id });
      for (const view of old) override.reset(view);
      setActiveViewId(null);
      setEditingView(false);
      await rereadSystem();
      await refreshTab();
    } catch (error) { fail(error, "Couldn't reset the tabs."); }
  };

  const showing = selectedId ?? reading?.artifactId ?? null;
  return <SharedPagesContext.Provider value={sharedPageIds}><div className="flex h-full min-h-0 bg-background">
    <aside aria-label="Notes list" className={clsx("min-h-0 w-full shrink-0 flex-col border-r border-border md:w-[18.5rem]", showing ? "hidden" : "flex", listOpen ? "md:flex" : "md:hidden")}>
      <div className="flex h-12 shrink-0 items-center gap-1 pl-4 pr-2">
        <h2 className="m-0 flex-1 text-ui font-semibold text-foreground">Notes</h2>
        <Button variant="quiet" size="icon-xs" aria-label="Hide the notes list" tooltip={`Hide the notes list (${chordLabel("toggle-notes-list")})`} onClick={toggleList} className="hidden md:inline-flex"><PanelLeft size={15} aria-hidden="true" /></Button>
      </div>
      <NotesCapture focusRequest={(captureRequest ?? 0) + focusCapture} onCapture={capture} />
      <div className="shrink-0 px-3 pt-3">
        <label className="flex h-8 items-center gap-2 rounded-lg bg-muted pl-2.5 text-ui text-foreground focus-within:ring-2 focus-within:ring-ring">
          <Search size={13} className="shrink-0 text-faint" aria-hidden="true" />
          <Input unstyled size="sm" aria-label="Search notes" value={query} onChange={event => setQuery(event.target.value)} placeholder="Search notes" className="min-w-0 flex-1" />
        </label>
        {!system && listWaiting && <NoteTabsSkeleton className="mt-2" />}
        <div role="tablist" aria-label="Filter notes" className={clsx("flex flex-wrap gap-0.5", tabViews.length > 0 && "mt-2")}>
          {tabViews.map(view => {
            const active = view.id === activeView?.id;
            return <span key={view.id} className={clsx("inline-flex items-center rounded-md", active && "bg-accent")}>
              <Button variant={active ? "ghost" : "text"} size="xs" role="tab" aria-selected={active} onClick={() => { setActiveViewId(view.id); setEditingView(false); }}>{view.name}</Button>
              {active && system && <TabMenu view={view} last={tabViews.length <= 1} onEdit={() => setEditingView(current => !current)} onRename={name => void saveTab(view, { name })} onHide={() => void hideTab(view)} />}
            </span>;
          })}
        </div>
        {editingView && system && activeView && effective && <div className="mt-2">
          <ViewToolbar
            database={system.database}
            view={activeView}
            query={effective}
            dirty={viewDirty}
            workspaces={workspaces}
            onChange={patch => override.change(activeView, patch)}
            onReset={() => override.reset(activeView)}
            onSave={() => void override.save(activeView, query => saveTab(activeView, { filter: query.filter, sorts: query.sorts, groupBy: query.groupBy }))}
          />
        </div>}
      </div>
      <ul aria-label="Notes" className="m-0 min-h-0 flex-1 list-none space-y-px overflow-y-auto px-2 py-2">
        {(kind === "all" || kind === "inbox") && pending.map(item => <li key={item.key} aria-busy={!item.failed} data-capture={item.failed ? "failed" : "saving"} className="rounded-lg px-2.5 py-2">
          <p className="m-0 truncate text-ui font-medium text-foreground">{noteDisplayTitle({ title: null, preview: item.body })}</p>
          {item.failed
            ? <div className="mt-1 flex items-center gap-1 text-meta">
              <Tip label={item.failed}><span className="min-w-0 flex-1 truncate text-destructive">Couldn't save</span></Tip>
              <Button variant="ghost" size="2xs" onClick={() => retry(item.key, item.body)}>Retry</Button>
              <Button variant="quiet" size="2xs" onClick={() => setPending(current => current.filter(other => other.key !== item.key))}>Discard</Button>
            </div>
            : <SkeletonRegion label="Saving" className="mt-1.5"><Skeleton className="h-2.5 w-16" /></SkeletonRegion>}
        </li>)}
        {asTree ? <PageTree
          roots={visible.filter(note => !note.parentId || !visibleIds.has(note.parentId))}
          visibleIds={visibleIds}
          childrenOf={childrenOf}
          expanded={expandedPages}
          activeId={selectedId}
          workspaces={workspaces}
          onToggle={toggleExpand}
          onOpen={id => void open(id)}
        /> : visible.map(note => <li key={note.id}>
          <NoteRow note={note} active={note.id === selectedId} parent={note.parentId ? byId.get(note.parentId) : undefined} project={workspaces.find(workspace => workspace.id === note.workspaceId)?.title} onOpen={() => void open(note.id)} />
        </li>)}
        {listWaiting && <li><NoteListSkeleton rows={pending.length ? 3 : 6} /></li>}
        {rows === null && listFailure && <li role="alert" className="px-3 py-8 text-center">
          <p className="m-0 text-ui font-medium text-foreground">Notes didn't load</p>
          <p className="m-0 mx-auto mt-1 max-w-56 break-words text-meta leading-relaxed text-muted-foreground">{listFailure}</p>
          <Button variant="outline" size="xs" onClick={() => { setListFailure(null); void refreshList(); }} className="mt-3"><RotateCw aria-hidden="true" />Try again</Button>
        </li>}
        {rows && !visible.length && !pending.length && <li className="px-3 py-8 text-center text-meta leading-relaxed text-muted-foreground">
          {query ? "No notes match." : (kind && EMPTY[kind]) ?? "Nothing matches this view."}
        </li>}
      </ul>
      <SharedSection activeArtifactId={reading?.artifactId ?? copy?.shared.artifactId ?? null} onOpen={openArtifact} onMine={setSharedPageIds} onRefreshed={() => setSharedRefreshTick(value => value + 1)} />
      <NotesFooter root={list?.root} onNewPage={() => void createPage()} onNewDatabase={() => void createDatabase()} onResetTabs={system ? () => void resetTabs() : undefined} onError={fail} />
    </aside>

    <main className={clsx("min-h-0 min-w-0 flex-1 overflow-y-auto", showing ? "block" : "hidden md:block")}>
      {reading ? <div className="flex h-full flex-col">
        <PaneHeader crumb="Shared page" chatOpen={chatOpen} onShowList={listOpen ? undefined : toggleList} onBack={() => select(null)} />
        <SharedReader
          key={`${reading.artifactId}:${reading.nonce}`}
          artifactId={reading.artifactId}
          publicLink={reading.publicLink}
          webUrl={reading.webUrl}
          revalidateToken={sharedRefreshTick}
          onOpenArtifact={url => void openArtifactUrl(url)}
          onDuplicated={pageId => { void open(pageId); void refreshList(); }}
          onBack={() => select(null)}
          onError={onError}
        />
      </div> : page && copy?.shared.pageId === page.note.id && copy.shared.state === "revoked" ? <div className="flex h-full flex-col">
        <PaneHeader crumb="Shared page" chatOpen={chatOpen} onShowList={listOpen ? undefined : toggleList} onBack={() => select(null)} />
        <SharedCopyLocked page={page} ownerKind={copy.ownerKind} busy={copyBusy} onCopy={() => void keepCopy()} onRemove={() => void removeCopy()} onBack={() => select(null)} />
      </div> : page ? <NotePageView
        key={page.note.id}
        sharedCopy={copy?.shared.pageId === page.note.id
          ? <SharedCopyBar shared={copy.shared} ownerKind={copy.ownerKind} pinning={pinning} notice={copyNotice} onPin={pinned => void pinCopy(pinned)} />
          : undefined}
        page={page}
        jobs={list?.jobs.filter(job => job.pageId === page.note.id) ?? []}
        adapters={adapters}
        workspaces={workspaces}
        sessions={sessions}
        defaultHarness={defaultHarness}
        chatTitle={chatTitle}
        // A database's rows are its table, not a list of pages.
        childPages={page.database ? [] : allNotes.filter(note => note.parentId === page.note.id && note.kind !== "task" && !page.markdown.includes(`bridge://p/${note.id}"`))}
        ancestors={ancestors}
        startingId={startingId}
        chatOpen={chatOpen}
        onToggleChat={copilot ? toggleChat : undefined}
        listOpen={listOpen}
        onToggleList={toggleList}
        pageTitle={id => { const child = byId.get(id); return child ? noteDisplayTitle(child) : undefined; }}
        notes={allNotes}
        onOpenByTitle={openByTitle}
        onCreatePage={createPageFor}
        onBack={() => select(null)}
        onOpenPage={id => void open(id)}
        onChanged={() => void refreshAll()}
        onSaved={saved => { if (selected.current === saved.note.id) setPage(saved); void refreshList(); }}
        onStart={start}
        onOpenChat={onOpenChat}
        onAddToTrail={onAddToTrail}
        onDeleted={() => { select(null); void refreshList(); }}
        onError={onError}
      /> : <div className="flex h-full flex-col">
        <PaneHeader
          crumb={selectedId ? (opening ? noteDisplayTitle(opening) : "") : undefined}
          chatOpen={chatOpen}
          onToggleChat={copilot ? toggleChat : undefined}
          onShowList={listOpen ? undefined : toggleList}
          onBack={() => select(null)}
        />
        {!selectedId
          ? <EmptyPage onNewPage={() => void createPage()} onCapture={() => setFocusCapture(value => value + 1)} />
          : openFailure?.id === selectedId
            ? <PageUnavailable detail={openFailure.detail} onRetry={() => void open(selectedId)} onBack={() => select(null)} />
            : <NotePageSkeleton title={opening?.title?.trim() || null} />}
      </div>}
    </main>

    {copilot && chatOpen && <aside aria-label="Notes agent panel" className="hidden min-h-0 w-[24rem] shrink-0 flex-col border-l border-border lg:flex">{copilot.render(page, toggleChat)}</aside>}
  </div></SharedPagesContext.Provider>;
}

function NotesCapture({ focusRequest, onCapture }: { focusRequest?: number; onCapture: (body: string) => void }) {
  const [text, setText] = useState("");
  const box = useRef<HTMLTextAreaElement>(null);
  useEffect(() => { if (focusRequest) box.current?.focus(); }, [focusRequest]);
  const submit = () => {
    const body = text;
    if (!body.trim()) return;
    setText("");
    // Exactly what was typed, cleared at once. A failure stays in the list
    // with Retry, so the box is free for the next thought.
    onCapture(body);
  };
  return <div className="shrink-0 px-3 pt-3">
    <div className="rounded-card bg-card px-3 pb-2 pt-2.5 text-body leading-relaxed shadow-sm ring-1 ring-border transition-shadow focus-within:ring-2 focus-within:ring-ring">
      <Tip label={`Capture from anywhere with ${chordLabel("capture-note")}`}><Textarea
        unstyled
        size="bare"
        ref={box}
        aria-label="Capture a note"
        value={text}
        rows={2}
        placeholder="Capture a thought…"
        onChange={event => setText(event.target.value)}
        onKeyDown={event => {
          if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing) return;
          event.preventDefault();
          submit();
        }}
        className="block w-full"
      /></Tip>
      <div className="mt-1 flex items-center justify-between gap-2 text-caption text-faint">
        <span>Kept exactly as typed</span>
        <span className="flex items-center gap-1"><Kbd className="h-4 min-w-4">↵</Kbd>save</span>
      </div>
    </div>
  </div>;
}

function NoteRow({ note, active, parent, project, onOpen }: { note: Note; active: boolean; parent?: Note; project?: string; onOpen: () => void }) {
  const title = noteDisplayTitle(note);
  const preview = plainPreview(note.preview);
  const firstLine = preview.startsWith(title) ? preview.slice(title.length).trim() : preview;
  const harness = agentHarness(note);
  const meta = [parent && `from ${noteDisplayTitle(parent)}`, project, ...note.tags.slice(0, 2).map(tag => `#${tag}`)].filter(Boolean);
  return <RowButton size="bare" tone="selection" shape="card" active={active} aria-current={active ? "true" : undefined} onClick={onOpen}>
    <span className="block min-w-0 flex-1 px-2.5 py-2">
    <span className="flex min-w-0 items-center gap-1.5">
      {note.kind === "task" && <StatusGlyph state={note.state} size={12} />}
      {note.kind === "database" && <Table2 size={13} aria-label="Database" className="shrink-0 text-muted-foreground" />}
      <span className={clsx("min-w-0 flex-1 truncate text-ui font-medium", note.state === "done" ? "text-muted-foreground line-through" : "text-foreground")}>{title}</span>
      {harness && <Tip label={`Written by ${harness}`}><span className="shrink-0"><HarnessMark harness={harness} size={12} /></span></Tip>}
      <SharedBadge pageId={note.id} />
      <span className="shrink-0 text-caption tabular-nums text-faint">{relativeTime(note.updatedAt)}</span>
    </span>
    {firstLine && <span className="mt-0.5 block truncate text-meta text-muted-foreground">{firstLine}</span>}
    {meta.length > 0 && <span className="mt-1 block truncate text-caption text-faint">{meta.join(" · ")}</span>}
    </span>
  </RowButton>;
}

/** The list's nested pages: one row per page, its children indented beneath
 *  it, shown only while the parent is expanded. */
function PageTree({ roots, visibleIds, childrenOf, expanded, activeId, workspaces, onToggle, onOpen, depth = 0 }: {
  roots: Note[];
  visibleIds: Set<string>;
  childrenOf: Map<string, Note[]>;
  expanded: Set<string>;
  activeId: string | null;
  workspaces: Workspace[];
  onToggle: (id: string) => void;
  onOpen: (id: string) => void;
  depth?: number;
}) {
  return <>{roots.map(note => {
    const kids = [...(childrenOf.get(note.id) ?? [])].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    const openNow = expanded.has(note.id);
    return <li key={note.id}>
      <div className="flex items-stretch" style={depth ? { paddingLeft: depth * 14 } : undefined}>
        {kids.length
          ? <Button
            variant="quiet"
            size="icon-2xs"
            aria-label={`Expand the pages under ${noteDisplayTitle(note)}`}
            aria-expanded={openNow}
            tooltip={openNow ? "Hide the pages under it" : "Show the pages under it"}
            onClick={() => onToggle(note.id)}
            className="self-center"
          >
            <ChevronRight aria-hidden="true" className={clsx("transition-transform", openNow && "rotate-90")} />
          </Button>
          : <span aria-hidden="true" className="w-6 shrink-0" />}
        <div className="min-w-0 flex-1">
          <NoteRow note={note} active={note.id === activeId} project={workspaces.find(workspace => workspace.id === note.workspaceId)?.title} onOpen={() => onOpen(note.id)} />
        </div>
      </div>
      {openNow && <ul className="m-0 list-none space-y-px p-0"><PageTree
        roots={kids.filter(child => visibleIds.has(child.id))}
        visibleIds={visibleIds}
        childrenOf={childrenOf}
        expanded={expanded}
        activeId={activeId}
        workspaces={workspaces}
        onToggle={onToggle}
        onOpen={onOpen}
        depth={depth + 1}
      /></ul>}
    </li>;
  })}</>;
}

function NotesFooter({ root, onNewPage, onNewDatabase, onResetTabs, onError }: { root?: string; onNewPage: () => void; onNewDatabase: () => void; onResetTabs?: () => void; onError: (error: unknown, fallback: string) => void }) {
  const [open, setOpen] = useState(false);
  const [settings, setSettings] = useState<NotesSettings | null>(null);
  useEffect(() => {
    if (!open || settings) return;
    void bridgeApi.notesSettings().then(setSettings, error => onError(error, "Couldn't load the Notes settings."));
  }, [open, settings, onError]);
  const toggle = async () => {
    if (!settings) return;
    try { setSettings(await bridgeApi.saveNotesSettings({ autoStructure: !settings.autoStructure })); } catch (error) { onError(error, "Couldn't save the Notes settings."); }
  };
  return <div className="flex shrink-0 items-center gap-1 px-2 py-2">
    <Button variant="quiet" size="sm" onClick={onNewPage} className="flex-1 justify-start"><Plus aria-hidden="true" />New page</Button>
    <Button variant="quiet" size="icon-sm" aria-label="New database" tooltip="New database" onClick={onNewDatabase}><Table2 aria-hidden="true" /></Button>
    <div className="relative">
      <Button variant="quiet" size="icon-sm" aria-label="Notes settings" aria-expanded={open} onClick={() => setOpen(current => !current)}><Settings2 aria-hidden="true" /></Button>
      <Popover open={open} onClose={() => setOpen(false)} label="Notes settings" side="top" align="end" width="w-72">
        <label className="flex cursor-pointer items-start gap-2.5 rounded-lg p-2.5 text-ui text-foreground hover:bg-accent">
          <Checkbox checked={settings?.autoStructure ?? false} disabled={!settings} onCheckedChange={() => void toggle()} className="mt-0.5" />
          <span>Auto-structure new captures<span className="mt-0.5 block text-meta leading-snug text-muted-foreground">Runs Structure on the default harness after each capture. Off unless you turn it on.</span></span>
        </label>
        {onResetTabs && <RowButton shape="card" onClick={() => { setOpen(false); onResetTabs(); }}>Reset tabs to defaults</RowButton>}
        <div className="px-2.5 pb-2 pt-1">
          <p className="m-0 text-caption text-muted-foreground">Markdown files</p>
          <p className="m-0 mt-0.5 break-all font-mono text-caption text-foreground">{settings?.root ?? root ?? "…"}</p>
        </div>
      </Popover>
    </div>
  </div>;
}

/**
 * The pane's header while no page is drawn, laid out like a page's own: the
 * list toggle and breadcrumb on the left, Ask AI on the right, so nothing
 * moves when the page arrives. `crumb` is the opening page's title ("" while
 * unknown); without it there is no breadcrumb.
 */
function PaneHeader({ crumb, chatOpen, onToggleChat, onShowList, onBack }: { crumb?: string; chatOpen: boolean; onToggleChat?: () => void; onShowList?: () => void; onBack: () => void }) {
  return <header className="flex h-12 shrink-0 items-center gap-1 px-3">
    <nav aria-label="Breadcrumb" className="flex min-w-0 flex-1 items-center gap-0.5 text-ui">
      {onShowList && <Button variant="quiet" size="icon-xs" aria-label="Show the notes list" tooltip={`Show the notes list (${chordLabel("toggle-notes-list")})`} onClick={onShowList} className="mr-1 hidden md:inline-flex"><PanelLeft size={15} aria-hidden="true" /></Button>}
      {crumb !== undefined && <>
        <Button variant="quiet" size="xs" onClick={onBack}>Notes</Button>
        {crumb && <>
          <ChevronRight size={13} className="shrink-0 text-faint" aria-hidden="true" />
          <span aria-current="page" className="min-w-0 truncate px-1.5 text-foreground">{crumb}</span>
        </>}
      </>}
    </nav>
    {onToggleChat && <Pill aria-pressed={chatOpen} active={chatOpen} onClick={onToggleChat}>Ask AI</Pill>}
  </header>;
}

function EmptyPage({ onNewPage, onCapture }: { onNewPage: () => void; onCapture: () => void }) {
  return <div className="grid flex-1 place-items-center px-4 pb-24 @min-[540px]/main:px-6 @min-[760px]/main:px-8">
    <div className="max-w-sm text-center">
      <h2 className="m-0 text-xl font-semibold tracking-tight text-foreground">Your words, kept as typed</h2>
      <div className="mt-6 flex flex-wrap items-center justify-center gap-1">
        <PrimaryButton onClick={onNewPage}>New page</PrimaryButton>
        <Pill onClick={onCapture}>Capture <span className="text-faint">{chordLabel("capture-note")}</span></Pill>
      </div>
    </div>
  </div>;
}

/** A page that did not open: gone for good, or a read that failed and can be tried again. */
function PageUnavailable({ detail, onRetry, onBack }: { detail: string; onRetry: () => void; onBack: () => void }) {
  const gone = isGone(detail);
  return <div role="alert" className="grid flex-1 place-items-center px-4 pb-24 @min-[540px]/main:px-6 @min-[760px]/main:px-8">
    <div className="max-w-sm text-center">
      <span aria-hidden="true" className="mx-auto grid size-10 place-items-center rounded-tile bg-muted text-muted-foreground"><FileQuestion size={18} strokeWidth={1.75} /></span>
      <h2 className="m-0 mt-4 text-heading font-semibold text-foreground">{gone ? "This page is gone" : "This page didn't open"}</h2>
      <p className="m-0 mt-1.5 break-words text-ui leading-relaxed text-muted-foreground">{gone ? "It was deleted, in Bridge or by an agent." : friendlyError(detail, "Bridge couldn't read it.")}</p>
      <div className="mt-5 flex flex-wrap items-center justify-center gap-1">
        {gone
          ? <PrimaryButton onClick={onBack}>Back to Notes</PrimaryButton>
          : <><PrimaryButton onClick={onRetry}>Try again</PrimaryButton><Pill onClick={onBack}>Back to Notes</Pill></>}
      </div>
    </div>
  </div>;
}

/** The open tab's menu: edit its filter, sort and grouping, rename it, or hide it. */
function TabMenu({ view, last, onEdit, onRename, onHide }: { view: NoteDatabaseView; last: boolean; onEdit: () => void; onRename: (name: string) => void; onHide: () => void }) {
  const [open, setOpen] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const [name, setName] = useState(view.name);
  const close = () => { setOpen(false); setRenaming(false); };
  return <span className="relative">
    <Button variant="text" size="icon-2xs" aria-label={`${view.name} tab menu`} aria-expanded={open} onClick={() => { setName(view.name); setOpen(current => !current); }}><MoreHorizontal aria-hidden="true" /></Button>
    <Popover open={open} onClose={close} label={`${view.name} tab`} width="w-56">
      {renaming
        ? <form onSubmit={event => { event.preventDefault(); if (name.trim() && name.trim() !== view.name) onRename(name.trim()); close(); }} className="p-1">
          <Input size="sm" aria-label="Tab name" autoFocus value={name} onChange={event => setName(event.target.value)} />
        </form>
        : <div role="menu" aria-label={`${view.name} tab actions`}>
          <RowButton shape="card" role="menuitem" onClick={() => { close(); onEdit(); }}>Edit view</RowButton>
          <RowButton shape="card" role="menuitem" onClick={() => setRenaming(true)}>Rename</RowButton>
          <MenuDivider />
          <RowButton shape="card" role="menuitem" disabled={last} onClick={() => { close(); onHide(); }}>{last ? "Hide (the last tab stays)" : "Hide"}</RowButton>
        </div>}
    </Popover>
  </span>;
}
