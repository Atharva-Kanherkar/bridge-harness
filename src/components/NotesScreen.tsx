import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Check, ChevronDown, ChevronRight, EyeOff, FileQuestion, FileText, PanelLeft, PencilLine, Plus, RotateCw, Search, SlidersHorizontal, Table2 } from "lucide-react";
import { APP_GLYPHS } from "../apps/registry";
import { bridgeApi } from "../api";
import { errorMessage, friendlyError } from "../errors";
import { useLatest } from "../useLatest";
import { taskBrief } from "../notesBrief";
import { noteDisplayTitle, pageTitled, plainPreview } from "../notesDraft";
import type { AdapterDescriptor, Note, NoteDatabase, NoteDatabaseView, NotePage, NotesList, NotesSettings, Session, Workspace } from "../types";
import { SEEDED_VIEWS, seededKind, type SeededKind } from "../notesSystemViews";
import { clsx } from "clsx";
import { chordLabel } from "../keymap";
import { AppScreen } from "./AppScreen";
import type { AppCrumb } from "./ui/app-toolbar";
import { Button } from "./ui/button";
import { Checkbox } from "./ui/checkbox";
import { Input } from "./ui/input";
import { Kbd } from "./ui/kbd";
import { MenuItem, MenuPanel, MenuSeparator, useMenuPanel } from "./ui/menu-panel";
import { PaneState } from "./ui/pane";
import { RowButton } from "./ui/row";
import { Tip } from "./ui/tooltip";
import { HarnessMark } from "./harnessMarks";
import { AskAi, Popover, StatusGlyph } from "./notes/NotesUi";
import { viewInputOf } from "./notes/database/formatValue";
import { useViewOverride } from "./notes/database/useViewOverride";
import { ViewToolbar } from "./notes/database/ViewToolbar";
import { chatName } from "./sidebarChats";
import { isAccessRemoved, isCopyWiped, SHARED_SYNC_MS, SharedBadge, SharedCopyBar, SharedCopyLocked, SharedPagesContext, SharedReader, SharedSection } from "./notes/SharedPages";
import { parseArtifactLink } from "../artifactLinks";
import type { Artifact, SharedPage } from "../types";
import { NotePageView } from "./notes/NotePageView";
import { NotesAgentPanel } from "./notes/NotesAgentPanel";
import { NoteListSkeleton, NotePageSkeleton, NoteTabsSkeleton, readListOpen, writeListOpen } from "./notes/NotesSkeleton";
import type { StartChoice } from "./notes/NotePickers";
import { Textarea } from "@/components/ui/textarea";
import { Skeleton, SkeletonRegion } from "@/components/ui/skeleton";

export const JOB_POLL_MS = 1500;

const wipedMessage = (title: string) => `Your access to ${title.trim() ? `"${title.trim()}"` : "a shared page"} ended, so its copy on this Mac was removed.`;

const EMPTY: Partial<Record<SeededKind, string>> = {
  tasks: "No tasks yet. Open a page and choose Turn into tasks.",
  inbox: "The Inbox is empty.",
  archived: "Nothing archived. Set a page's status to Archived to put it here.",
  all: "Nothing here yet. Type above and press Enter.",
};

export interface NoteChatRequest { message: string; workspaceId: string | null; harness: string }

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
  defaultHarness: string | null;
  captureRequest?: number;
  listToggleRequest?: number;
  openRequest?: { id: string; nonce: number };
  onOpenRequestHandled?: () => void;
  artifactOpenRequest?: { url: string; nonce: number };
  onArtifactOpenRequestHandled?: () => void;
  onStartChat: (request: NoteChatRequest) => Promise<string | undefined>;
  onOpenChat: (sessionId: string) => void;
  onAddToTrail?: (note: Note) => void;
  onError: (message: string) => void;
  copilot?: NotesCopilotHost;
  pollMs?: number;
}

const isGone = (detail: string) => /\bnot found\b/i.test(detail);
const allTab = (notes: Note[]) => notes.filter(note => note.state !== "archived" && !(note.kind === "task" && note.parentId));
const agentHarness = (note: Note) => /^agent:([^:]+):/.exec(note.lastActor)?.[1] ?? /^agent:([^:]+):/.exec(note.createdBy)?.[1];

export function NotesScreen({ adapters, workspaces, sessions, defaultHarness, captureRequest, listToggleRequest, openRequest, onOpenRequestHandled, artifactOpenRequest, onArtifactOpenRequestHandled, onStartChat, onOpenChat, onAddToTrail, onError, copilot, pollMs = JOB_POLL_MS }: NotesScreenProps) {
  const [list, setList] = useState<NotesList | null>(null);
  const [everyNote, setEveryNote] = useState<Note[] | null>(null);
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
  const [reading, setReading] = useState<{ artifactId: string; publicLink: boolean; webUrl?: string; nonce: number } | null>(null);
  const [sharedPageIds, setSharedPageIds] = useState<ReadonlySet<string>>(() => new Set());
  const [sharedRefreshTick, setSharedRefreshTick] = useState(0);
  const readingNonce = useRef(0);
  const navigation = useRef(0);
  const [copy, setCopyState] = useState<{ shared: SharedPage; ownerKind?: Artifact["ownerKind"]; title: string } | null>(null);
  const copyRef = useRef(copy);
  const setCopy = useCallback((next: typeof copy) => { copyRef.current = next; setCopyState(next); }, []);
  const [copyBusy, setCopyBusy] = useState<"copy" | "remove" | null>(null);
  const [pinning, setPinning] = useState(false);
  const [copyNotice, setCopyNotice] = useState<string | null>(null);
  const [page, setPage] = useState<NotePage | null>(null);
  const [openFailure, setOpenFailure] = useState<{ id: string; detail: string } | null>(null);
  const [listFailure, setListFailure] = useState<string | null>(null);
  const [pending, setPending] = useState<{ key: string; body: string; failed?: string }[]>([]);
  const [startingId, setStartingId] = useState<string | null>(null);
  const [chatOpen, setChatOpen] = useState(readChatOpen);
  const [focusCapture, setFocusCapture] = useState(0);
  const toggleChat = useCallback(() => setChatOpen(current => {
    try { localStorage.setItem(CHAT_OPEN_KEY, current ? "0" : "1"); } catch { }
    return !current;
  }), []);
  const [listOpen, setListOpen] = useState(readListOpen);
  const [expandedPages, setExpandedPages] = useState<Set<string>>(readExpanded);
  const changeExpanded = useCallback((change: (next: Set<string>) => void) => setExpandedPages(current => {
    const next = new Set(current);
    change(next);
    if (next.size === current.size && [...next].every(id => current.has(id))) return current;
    try { localStorage.setItem(EXPANDED_KEY, JSON.stringify([...next])); } catch { }
    return next;
  }), []);
  const toggleExpand = useCallback((id: string) => changeExpanded(next => { if (next.has(id)) next.delete(id); else next.add(id); }), [changeExpanded]);
  const toggleList = useCallback(() => setListOpen(current => {
    writeListOpen(!current);
    return !current;
  }), []);
  useEffect(() => { if (listToggleRequest) toggleList(); }, [listToggleRequest, toggleList]);
  const [toolbarSlot, setToolbarSlot] = useState<HTMLElement | null>(null);
  const selected = useRef<string | null>(null);
  const queryRef = useRef("");
  queryRef.current = query;
  const fail = useCallback((error: unknown, fallback: string) => onError(friendlyError(error, fallback)), [onError]);

  const select = useCallback((id: string | null) => {
    navigation.current += 1;
    selected.current = id;
    setSelectedId(id);
    setReading(null);
    setOpenFailure(null);
    if (!id) setPage(null);
    if (copyRef.current && copyRef.current.shared.pageId !== id) { copyRef.current = null; setCopyState(null); setCopyNotice(null); }
  }, []);
  const listRequest = useRef(0);
  const wholeStale = useRef(true);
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
      const query = queryRef.current.trim() || null;
      const [next, whole] = await Promise.all([
        bridgeApi.listNotes({ query, includeArchived: true }),
        query && wholeStale.current ? bridgeApi.listNotes({ query: null, includeArchived: true }) : null,
      ]);
      if (ticket !== listRequest.current) return;
      setList(next);
      if (!next.systemDatabaseId) setListFailure(null);
      if (whole || !query) {
        setEveryNote((whole ?? next).notes);
        wholeStale.current = false;
      }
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
  const pageRequest = useRef(0);
  const refreshErrorReportedFor = useRef<string | null>(null);
  const showPage = useCallback((next: NotePage, ticket: number) => {
    if (ticket !== pageRequest.current || selected.current !== next.note.id) return;
    if (refreshErrorReportedFor.current === next.note.id) refreshErrorReportedFor.current = null;
    setPage(current => current?.note.id === next.note.id && current.seq > next.seq ? current : next);
  }, []);
  const refreshPage = useCallback(async () => {
    const id = selected.current;
    if (!id) return;
    const ticket = ++pageRequest.current;
    try {
      showPage(await bridgeApi.readNotePage(id), ticket);
    } catch (error) {
      if (selected.current !== id || ticket !== pageRequest.current) return;
      if (isGone(errorMessage(error))) {
        refreshErrorReportedFor.current = null;
        selected.current = null;
        setSelectedId(null);
        setOpenFailure(null);
        setPage(null);
      } else if (refreshErrorReportedFor.current !== id) {
        refreshErrorReportedFor.current = id;
        fail(error, "Couldn't refresh this note.");
      }
    }
  }, [fail, showPage]);
  const refreshAll = useCallback(async () => { await Promise.all([refreshList(), refreshPage()]); }, [refreshList, refreshPage]);

  useEffect(() => {
    const timer = setTimeout(() => void refreshList(true), query ? 200 : 0);
    return () => clearTimeout(timer);
  }, [query, refreshList]);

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
      if (ticket === pageRequest.current && selected.current === id) setOpenFailure({ id, detail: errorMessage(error) });
    }
  }, [select, showPage]);
  const openLatest = useLatest(open);
  const onOpenRequestHandledLatest = useLatest(onOpenRequestHandled);
  useEffect(() => {
    if (!openRequest) return;
    void openLatest.current(openRequest.id);
    onOpenRequestHandledLatest.current?.();
  }, [openRequest, openLatest, onOpenRequestHandledLatest]);

  const openArtifactUrl = useCallback(async (url: string) => {
    const nav = ++navigation.current;
    const link = parseArtifactLink(url);
    const webUrl = /^https:/i.test(url) ? url : undefined;
    const read = (artifactId: string) => {
      select(null);
      setReading({ artifactId, publicLink: link?.kind === "public", webUrl, nonce: ++readingNonce.current });
    };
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
        read(opened.artifact.id);
      }
    } catch (error) {
      if (nav !== navigation.current) return;
      const detail = errorMessage(error);
      if (link?.kind === "artifact" && isAccessRemoved(detail)) {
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
  const openArtifactUrlLatest = useLatest(openArtifactUrl);
  const onArtifactOpenRequestHandledLatest = useLatest(onArtifactOpenRequestHandled);
  useEffect(() => {
    if (!artifactOpenRequest) return;
    void openArtifactUrlLatest.current(artifactOpenRequest.url);
    onArtifactOpenRequestHandledLatest.current?.();
  }, [artifactOpenRequest, openArtifactUrlLatest, onArtifactOpenRequestHandledLatest]);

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
  useEffect(() => {
    for (const [key, entry] of making.current) if (entry.id && byId.has(entry.id)) making.current.delete(key);
  }, [byId]);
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

  const untabbed = !!list && !list.systemDatabaseId;
  const rows = tabNotes ?? (untabbed ? allTab(list.notes) : null);
  const visible = rows ?? [];
  const listWaiting = rows === null && !listFailure;
  const opening = selectedId && openFailure?.id !== selectedId ? byId.get(selectedId) : undefined;
  const kind = effective ? seededKind({ filter: effective.filter }) : "all";
  const visibleIds = new Set(visible.map(note => note.id));
  const childrenOf = new Map<string, Note[]>();
  for (const note of visible) {
    if (note.kind === "task" || !note.parentId) continue;
    const under = childrenOf.get(note.parentId) ?? [];
    if (!childrenOf.has(note.parentId)) childrenOf.set(note.parentId, under);
    under.push(note);
  }
  const asTree = !query && (kind === "all" || kind === "pages");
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
  const ancestorIds = ancestors.map(ancestor => ancestor.id).join(" ");
  useEffect(() => {
    if (ancestorIds) changeExpanded(next => { for (const id of ancestorIds.split(" ")) next.add(id); });
  }, [ancestorIds, changeExpanded]);

  const tabKey = JSON.stringify([activeView?.id ?? null, viewDirty ? effective : null]);
  useEffect(() => { void refreshTab(); }, [tabKey, refreshTab]);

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
  const drawsPage = !!page && !reading && !(copy?.shared.pageId === page.note.id && copy.shared.state === "revoked");
  const back = () => select(null);
  const crumbs: AppCrumb[] = !showing ? [{ label: "Pages" }]
    : [{ label: "Pages", onClick: back },
      ...(drawsPage ? ancestors.map(ancestor => ({ label: noteDisplayTitle(ancestor), onClick: () => void open(ancestor.id) })) : []),
      ...(reading || (page && !drawsPage) ? [{ label: "Shared page" }] : page ? [{ label: noteDisplayTitle(page.note) }] : opening ? [{ label: noteDisplayTitle(opening) }] : [])];

  return <SharedPagesContext.Provider value={sharedPageIds}><AppScreen app="notes" fill crumbs={crumbs} actions={<>
    {!listOpen && <Button variant="ghost" size="icon" aria-label="Show the notes list" tooltip={`Show the notes list (${chordLabel("toggle-notes-list")})`} onClick={toggleList} className="hidden md:inline-flex"><PanelLeft aria-hidden="true" /></Button>}
    <div ref={setToolbarSlot} className="contents" />
    {!drawsPage && copilot && <AskAi open={chatOpen} onToggle={toggleChat} />}
  </>}>
    <aside aria-label="Notes list" className={clsx("min-h-0 w-full shrink-0 flex-col border-r border-foreground/8 pt-5 pb-3 md:w-54.5", showing ? "hidden" : "flex", listOpen ? "md:flex" : "md:hidden")}>
      <div className="shrink-0 px-3">
        <label className="flex h-9 items-center gap-2 rounded-app bg-foreground/5 px-3 text-ui text-foreground">
          <Search size={15} strokeWidth={1.6} className="shrink-0 text-foreground/65" aria-hidden="true" />
          <Input unstyled size="bare" look="app-field" aria-label="Search notes" value={query} onChange={event => setQuery(event.target.value)} placeholder="Search notes" className="min-w-0 flex-1" />
        </label>
        <div className="mt-4 flex min-h-control items-center gap-1">
          {activeView
            ? <ViewMenu views={tabViews} active={activeView} editable={!!system} onPick={id => { setActiveViewId(id); setEditingView(false); }} onEdit={() => setEditingView(current => !current)} onRename={name => void saveTab(activeView, { name })} onHide={() => void hideTab(activeView)} />
            : listWaiting ? <NoteTabsSkeleton className="px-2.5" /> : <span className="px-2.5 text-ui font-medium text-foreground">All notes</span>}
          <Button variant="ghost" size="icon" aria-label="Hide the notes list" tooltip={`Hide the notes list (${chordLabel("toggle-notes-list")})`} onClick={toggleList} className="ml-auto hidden md:inline-flex"><PanelLeft aria-hidden="true" /></Button>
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
      <ul aria-label="Notes" className="m-0 min-h-0 flex-1 list-none space-y-1 overflow-y-auto px-3 py-2">
        {(kind === "all" || kind === "inbox") && pending.map(item => <li key={item.key} aria-busy={!item.failed} data-capture={item.failed ? "failed" : "saving"} className="px-2.5 py-2">
          <p className="m-0 truncate text-ui font-medium text-foreground">{noteDisplayTitle({ title: null, preview: item.body })}</p>
          {item.failed
            ? <div className="mt-1 flex items-center gap-1 text-meta">
              <Tip label={item.failed}><span className="min-w-0 flex-1 truncate text-destructive">Couldn't save</span></Tip>
              <Button variant="ghost" size="compact" onClick={() => retry(item.key, item.body)}>Retry</Button>
              <Button variant="ghost" size="compact" onClick={() => setPending(current => current.filter(other => other.key !== item.key))}>Discard</Button>
            </div>
            : <SkeletonRegion label="Saving" className="mt-1.5"><Skeleton className="h-2.5 w-16" /></SkeletonRegion>}
        </li>)}
        {asTree ? <PageTree
          roots={visible.filter(note => !note.parentId || !visibleIds.has(note.parentId))}
          visibleIds={visibleIds}
          childrenOf={childrenOf}
          expanded={expandedPages}
          activeId={selectedId}
          onToggle={toggleExpand}
          onOpen={id => void open(id)}
        /> : visible.map(note => <li key={note.id}>
          <NoteRow note={note} active={note.id === selectedId} detail={rowDetail(note, note.parentId ? byId.get(note.parentId) : undefined, workspaces.find(workspace => workspace.id === note.workspaceId)?.title)} onOpen={() => void open(note.id)} />
        </li>)}
        {listWaiting && <li><NoteListSkeleton rows={pending.length ? 3 : 6} /></li>}
        {rows === null && listFailure && <li role="alert" className="px-2.5 py-6">
          <p className="m-0 text-ui font-medium text-foreground">Notes didn't load</p>
          <p className="m-0 mt-1 break-words text-meta leading-relaxed text-foreground/65">{listFailure}</p>
          <Button variant="outline" onClick={() => { setListFailure(null); void refreshList(); }} className="mt-3"><RotateCw aria-hidden="true" />Try again</Button>
        </li>}
        {rows && !visible.length && !pending.length && <li className="px-2.5 py-4 text-meta leading-relaxed text-foreground/65">
          {query ? "No notes match." : (kind && EMPTY[kind]) ?? "Nothing matches this view."}
        </li>}
      </ul>
      <SharedSection activeArtifactId={reading?.artifactId ?? copy?.shared.artifactId ?? null} onOpen={openArtifact} onMine={setSharedPageIds} onRefreshed={() => setSharedRefreshTick(value => value + 1)} />
      <NotesCapture focusRequest={(captureRequest ?? 0) + focusCapture} onCapture={capture} />
      <NotesFooter root={list?.root} onNewPage={() => void createPage()} onNewDatabase={() => void createDatabase()} onResetTabs={system ? () => void resetTabs() : undefined} onError={fail} />
    </aside>

    <main className={clsx("min-h-0 min-w-0 flex-1 overflow-y-auto", showing ? "block" : "hidden md:block")}>
      {reading ? <SharedReader
          key={`${reading.artifactId}:${reading.nonce}`}
          artifactId={reading.artifactId}
          publicLink={reading.publicLink}
          webUrl={reading.webUrl}
          revalidateToken={sharedRefreshTick}
          onOpenArtifact={url => void openArtifactUrl(url)}
          onDuplicated={pageId => { void open(pageId); void refreshList(); }}
          onBack={back}
          onError={onError}
        /> : page && copy?.shared.pageId === page.note.id && copy.shared.state === "revoked"
        ? <SharedCopyLocked page={page} ownerKind={copy.ownerKind} busy={copyBusy} onCopy={() => void keepCopy()} onRemove={() => void removeCopy()} onBack={back} />
        : page ? <NotePageView
        key={page.note.id}
        toolbar={toolbarSlot}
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
        childPages={page.database ? [] : allNotes.filter(note => note.parentId === page.note.id && note.kind !== "task" && !page.markdown.includes(`bridge://p/${note.id}"`))}
        ancestors={ancestors}
        startingId={startingId}
        chatOpen={chatOpen}
        onToggleChat={copilot ? toggleChat : undefined}
        pageTitle={id => { const child = byId.get(id); return child ? noteDisplayTitle(child) : undefined; }}
        notes={allNotes}
        onOpenByTitle={openByTitle}
        onCreatePage={createPageFor}
        onOpenPage={id => void open(id)}
        onChanged={() => void refreshAll()}
        onSaved={saved => { if (selected.current === saved.note.id) setPage(saved); void refreshList(); }}
        onStart={start}
        onOpenChat={onOpenChat}
        onAddToTrail={onAddToTrail}
        onDeleted={() => { select(null); void refreshList(); }}
        onError={onError}
      /> : !selectedId
          ? <PaneState icon={APP_GLYPHS.notes} title="Your words, kept as typed" action={<>
              <Button onClick={() => void createPage()}><Plus aria-hidden="true" />New page</Button>
              <Button variant="outline" onClick={() => setFocusCapture(value => value + 1)}>Capture<Kbd>{chordLabel("capture-note")}</Kbd></Button>
            </>}>Capture a thought, or open a page to write, plan or ask an agent about it.</PaneState>
          : openFailure?.id === selectedId
            ? <PageUnavailable detail={openFailure.detail} onRetry={() => void open(selectedId)} onBack={back} />
            : <NotePageSkeleton title={opening?.title?.trim() || null} />}
    </main>

    {copilot && chatOpen && <NotesAgentPanel listOpen={listOpen}>{copilot.render(page, toggleChat)}</NotesAgentPanel>}
  </AppScreen></SharedPagesContext.Provider>;
}

function NotesCapture({ focusRequest, onCapture }: { focusRequest?: number; onCapture: (body: string) => void }) {
  const [text, setText] = useState("");
  const box = useRef<HTMLTextAreaElement>(null);
  useEffect(() => { if (focusRequest) box.current?.focus(); }, [focusRequest]);
  const submit = () => {
    const body = text;
    if (!body.trim()) return;
    setText("");
    onCapture(body);
  };
  return <div className="shrink-0 px-3 pt-3">
    <div className="rounded-app bg-foreground/4 p-3 text-ui leading-relaxed">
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
      <div className="mt-2 flex items-center justify-end gap-2 text-meta text-foreground/65"><Kbd>↵</Kbd>Save</div>
    </div>
  </div>;
}

function rowDetail(note: Note, parent: Note | undefined, project: string | undefined): string {
  const title = noteDisplayTitle(note);
  const preview = plainPreview(note.preview);
  const firstLine = preview.startsWith(title) ? preview.slice(title.length).trim() : preview;
  return [firstLine, parent && `from ${noteDisplayTitle(parent)}`, project, ...note.tags.slice(0, 2).map(tag => `#${tag}`)].filter(Boolean).join(" · ");
}

function NoteRow({ note, active, detail, toggle, onOpen }: { note: Note; active: boolean; detail?: string; toggle?: ReactNode; onOpen: () => void }) {
  const harness = agentHarness(note);
  const done = note.state === "done";
  return <div data-slot="note-row" data-active={active || undefined} className={clsx("group/row relative flex min-h-9 items-center gap-2.5 rounded-app px-2.5 transition-colors", active ? "bg-foreground/7" : "hover:bg-foreground/4", detail && "py-1.5")}>
    <span className="grid size-4 shrink-0 place-items-center text-foreground/65">
      {toggle ?? (note.kind === "task" ? <StatusGlyph state={note.state} size={13} />
        : note.kind === "database" ? <Table2 size={15} strokeWidth={1.6} aria-label="Database" />
        : <FileText size={15} strokeWidth={1.6} aria-hidden="true" />)}
    </span>
    <span className="min-w-0 flex-1">
      <RowButton size="stretched" shape="app" tone="plain" aria-current={active ? "true" : undefined} onClick={onOpen}>
        <span className={clsx("block truncate", done ? "font-normal text-foreground/55 line-through" : active ? "font-medium text-foreground" : "font-normal text-foreground/75")}>{noteDisplayTitle(note)}</span>
      </RowButton>
      {detail && <span className="mt-0.5 block truncate text-meta text-foreground/60">{detail}</span>}
    </span>
    {harness && <Tip label={`Written by ${harness}`}><span className="relative shrink-0"><HarnessMark harness={harness} size={12} /></span></Tip>}
    <SharedBadge pageId={note.id} />
  </div>;
}

function PageTree({ roots, visibleIds, childrenOf, expanded, activeId, onToggle, onOpen, depth = 0 }: {
  roots: Note[];
  visibleIds: Set<string>;
  childrenOf: Map<string, Note[]>;
  expanded: Set<string>;
  activeId: string | null;
  onToggle: (id: string) => void;
  onOpen: (id: string) => void;
  depth?: number;
}) {
  return <>{roots.map(note => {
    const kids = [...(childrenOf.get(note.id) ?? [])].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    const openNow = expanded.has(note.id);
    return <li key={note.id}>
      <div style={depth ? { paddingLeft: depth * 14 } : undefined}>
        <NoteRow note={note} active={note.id === activeId} onOpen={() => onOpen(note.id)} toggle={kids.length > 0 ? <Button
          variant="ghost"
          size="icon-compact"
          aria-label={`Expand the pages under ${noteDisplayTitle(note)}`}
          aria-expanded={openNow}
          tooltip={openNow ? "Hide the pages under it" : "Show the pages under it"}
          onClick={() => onToggle(note.id)}
          className="relative z-10"
        ><ChevronRight aria-hidden="true" className={clsx("transition-transform", openNow && "rotate-90")} /></Button> : undefined} />
      </div>
      {openNow && <ul className="m-0 mt-1 list-none space-y-1 p-0"><PageTree
        roots={kids.filter(child => visibleIds.has(child.id))}
        visibleIds={visibleIds}
        childrenOf={childrenOf}
        expanded={expanded}
        activeId={activeId}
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
  return <div className="flex shrink-0 items-center gap-0.5 px-3 pt-3">
    <Button variant="ghost" onClick={onNewPage} className="-ml-0.5 mr-auto"><Plus aria-hidden="true" />New page</Button>
    <Button variant="ghost" size="icon" aria-label="New database" tooltip="New database" onClick={onNewDatabase}><Table2 aria-hidden="true" /></Button>
    <div className="relative">
      <Button variant="ghost" size="icon" aria-label="Notes settings" aria-expanded={open} onClick={() => setOpen(current => !current)}><SlidersHorizontal aria-hidden="true" /></Button>
      <Popover open={open} onClose={() => setOpen(false)} label="Notes settings" side="top" align="end" width="w-72">
        <label className="flex items-start gap-2.5 rounded-app p-2.5 text-ui text-foreground hover:bg-accent">
          <Checkbox checked={settings?.autoStructure ?? false} disabled={!settings} onCheckedChange={() => void toggle()} className="mt-0.5" />
          <span>Auto-structure new captures<span className="mt-0.5 block text-meta leading-snug text-muted-foreground">Runs Structure on the default harness after each capture. Off unless you turn it on.</span></span>
        </label>
        {onResetTabs && <RowButton shape="app" onClick={() => { setOpen(false); onResetTabs(); }}>Reset views to defaults</RowButton>}
        <div className="px-2.5 pb-2 pt-1">
          <p className="m-0 text-meta text-muted-foreground">Markdown files</p>
          <p className="m-0 mt-0.5 break-all font-mono text-caption text-foreground">{settings?.root ?? root ?? "…"}</p>
        </div>
      </Popover>
    </div>
  </div>;
}

function PageUnavailable({ detail, onRetry, onBack }: { detail: string; onRetry: () => void; onBack: () => void }) {
  const gone = isGone(detail);
  return <PaneState icon={FileQuestion} role="alert" title={gone ? "This page is gone" : "This page didn't open"} action={gone
    ? <Button variant="outline" onClick={onBack}>Back to Notes</Button>
    : <><Button onClick={onRetry}><RotateCw aria-hidden="true" />Try again</Button><Button variant="outline" onClick={onBack}>Back to Notes</Button></>}>
    {gone ? "It was deleted, in Bridge or by an agent." : friendlyError(detail, "Bridge couldn't read it.")}
  </PaneState>;
}

const viewName = (view: NoteDatabaseView) => view.name === "All" ? "All notes" : view.name;

function ViewMenu({ views, active, editable, onPick, onEdit, onRename, onHide }: {
  views: NoteDatabaseView[];
  active: NoteDatabaseView;
  editable: boolean;
  onPick: (id: string) => void;
  onEdit: () => void;
  onRename: (name: string) => void;
  onHide: () => void;
}) {
  const [renaming, setRenaming] = useState<string | null>(null);
  const last = views.length <= 1;
  const menu = useMenuPanel<HTMLButtonElement>({ width: 200, height: 12 + (views.length + (editable ? 3 : 0)) * 36 });
  const act = (action: () => void) => { menu.close(); action(); };
  if (renaming !== null) return <form className="min-w-0 flex-1" onSubmit={event => { event.preventDefault(); const name = renaming.trim(); if (name && name !== active.name) onRename(name); setRenaming(null); }}>
    <Input size="sm" aria-label="View name" autoFocus value={renaming} onChange={event => setRenaming(event.target.value)} onBlur={() => setRenaming(null)} onKeyDown={event => { if (event.key === "Escape") { event.stopPropagation(); setRenaming(null); } }} />
  </form>;
  return <>
    <Button ref={menu.triggerRef} variant="ghost" aria-label={`Filter notes: ${viewName(active)}`} aria-haspopup="menu" aria-expanded={menu.open} onClick={menu.toggle} className="min-w-0"><span className="truncate text-foreground">{viewName(active)}</span><ChevronDown aria-hidden="true" /></Button>
    <MenuPanel controller={menu} label="Filter notes">
      {views.map(view => <MenuItem key={view.id} role="menuitemradio" checked={view.id === active.id} label={viewName(view)} trailing={view.id === active.id ? <Check aria-hidden="true" /> : undefined} onClick={() => act(() => onPick(view.id))} />)}
      {editable && <>
        <MenuSeparator />
        <MenuItem label="Edit view" leading={<SlidersHorizontal aria-hidden="true" />} onClick={() => act(onEdit)} />
        <MenuItem label="Rename view" leading={<PencilLine aria-hidden="true" />} onClick={() => act(() => setRenaming(active.name))} />
        <MenuItem label={last ? "Hide view (the last one stays)" : "Hide view"} leading={<EyeOff aria-hidden="true" />} disabled={last} onClick={() => act(onHide)} />
      </>}
    </MenuPanel>
  </>;
}
