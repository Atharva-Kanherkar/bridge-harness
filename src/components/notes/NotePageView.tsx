// One open page, drawn the way a page reads: where it is and when it changed,
// its title, its properties one press away, and Your words (the only text a
// person types and the only text background AI never edits) in a block
// editor. The opt-in Structured view sits beside it, and the page's tasks below; both fill in live while
// their pass streams. Keyed by page id, so the draft starts fresh per page.

import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import { sharedConsent } from "../interactive/stores";
import { useIsolatedPreviews } from "../interactive/useIsolation";
import { createPortal } from "react-dom";
import { ChevronDown, FileCode, FileDown, FileUp, FolderInput, FolderOpen, History, Link2, MessageSquare, Printer, SlidersHorizontal, Spline, Trash2 } from "lucide-react";
import { exportPage, type ExportFormat } from "../../pageExport";
import { questionForPage } from "../../themes/shareQuestion";
import { bridgeApi } from "../../api";
import { friendlyError } from "../../errors";
import { relativeTime } from "../../connectorSurface";
import { linkChoices, noteDisplayTitle, quoteText } from "../../notesDraft";
import { noteTaskStatus } from "../../notesTask";
import { streamingStructure, streamingTasks, type StreamingStructure } from "../../notesPass";
import type { NoteBlockFix } from "../../blockFix";
import type { AdapterDescriptor, Note, NoteJob, NotePage, NotePassProgressPayload, Session, StructuredView, Workspace } from "../../types";
import { harnessLabel } from "../../utils";
import { HarnessMark } from "../harnessMarks";
import { MetaLine } from "@/components/ui/app-page";
import { ToolbarSeparator } from "@/components/ui/app-toolbar";
import { Button } from "@/components/ui/button";
import { Dialog, DialogDescription, DialogFooter, DialogHeader, DialogPanel, DialogPopup, DialogTitle } from "@/components/ui/dialog";
import { FilterMenu } from "@/components/ui/filter-menu";
import { MoreMenu } from "@/components/ui/more-menu";
import { RowButton } from "@/components/ui/row";
import { PassPicker, PopoverAction, StartPicker, type StartChoice } from "./NotePickers";
import { NoteHistoryDialog } from "./NoteHistoryDialog";
import { PublishPanel } from "./PublishPanel";
import { NoteTasks } from "./NoteTasks";
import { AskAi, Option, OptionList, Pill, Popover, StatusGlyph, useAutoGrow } from "./NotesUi";
import { NoteEditor, type NoteEditorHandle } from "./editor/NoteEditor";
import { NoteOutline } from "./NoteOutline";
import { useNoteDraft, type DraftStatus } from "./useNoteDraft";
import { useLivePage } from "./useLivePage";
import { usePageComments } from "./usePageComments";
import { CommentRail } from "./CommentRail";
import { Tip } from "@/components/ui/tooltip";
import type { CommentAnchor, NotePeer } from "../../protocol/generated/protocol";
import { DatabaseView } from "./database/DatabaseView";
import { RowProperties } from "./database/RowProperties";
import { Skeleton, SkeletonRegion, SkeletonText } from "@/components/ui/skeleton";
import { useResetOnChange } from "../../useResetOnChange";

export const NOTE_KINDS = ["note", "idea", "task", "question"];
export const NOTE_STATES = ["inbox", "open", "doing", "done", "archived"];

const capital = (word: string) => word.charAt(0).toUpperCase() + word.slice(1);
const STATUS_COPY: Record<DraftStatus, string> = { saved: "Saved", unsaved: "Unsaved", saving: "Saving" };
/** "Edited just now", "Edited 5m ago", "Edited Oct 3". */
function editedLabel(iso: string): string {
  const age = relativeTime(iso);
  if (!age || age === "now") return "Edited just now";
  return /^\d+[mhd]$/.test(age) ? `Edited ${age} ago` : `Edited ${age}`;
}
const PROPERTIES_KEY = "bridge.notes.propertiesOpen";
/** Closed until opened once, except where the properties are the page: a task, or a row of a database. */
const readPropertiesOpen = (fallback: boolean) => { try { const kept = localStorage.getItem(PROPERTIES_KEY); return kept === null ? fallback : kept === "1"; } catch { return fallback; } };
const writePropertiesOpen = (open: boolean) => { try { localStorage.setItem(PROPERTIES_KEY, open ? "1" : "0"); } catch { /* storage off */ } };
const PASS_COPY = {
  structure: { failed: "Structure couldn't run" },
  tasks: { failed: "Turn into tasks couldn't run" },
} as const;

function latest(jobs: NoteJob[], kind: string): NoteJob | undefined {
  return jobs.filter(job => job.kind === kind).sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
}

export interface NotePageViewProps {
  /** Where the screen's toolbar takes this page's actions. */
  toolbar: HTMLElement | null;
  page: NotePage;
  jobs: NoteJob[];
  adapters: AdapterDescriptor[];
  workspaces: Workspace[];
  sessions: Session[];
  defaultHarness: string | null;
  chatTitle: (sessionId: string) => string | undefined;
  /** Pages (not tasks) that sit under this one. */
  childPages?: Note[];
  /** The ancestor chain above this page, outermost first. */
  ancestors?: Note[];
  startingId: string | null;
  /** The Notes chat panel, when the host offers one. */
  chatOpen?: boolean;
  onToggleChat?: () => void;
  /** A page's current title, for child page blocks. */
  pageTitle?: (id: string) => string | undefined;
  /** Every page in the space, for the [[ suggestions. */
  notes?: Note[];
  /** Open the page titled so, making it when none exists. */
  onOpenByTitle?: (title: string) => void;
  /** Make a page: the `/` menu makes one under this one (null title), a
   *  [[ menu makes one named so at the top level. */
  onCreatePage?: (parentId: string | null, title: string | null) => Promise<{ id: string; title: string } | null>;
  onOpenPage: (id: string) => void;
  /** Something changed that the list and page should re-read. */
  onChanged: () => void;
  onSaved: (page: NotePage) => void;
  onStart: (target: Note, choice: StartChoice) => Promise<boolean>;
  onOpenChat: (sessionId: string) => void;
  /** "Add to trail…" in the page's menu. */
  onAddToTrail?: (note: Note) => void;
  onDeleted: () => void;
  onError: (message: string) => void;
  /** Set on a shared page's copy (A5b): drawn under the header. A copy is
   *  shared, moved and deleted by its owner, so those actions hide. */
  sharedCopy?: ReactNode;
  /** A shared page's editable copy from outside the reader's organization:
   *  its blocks open paused (A15). Null while that is being worked out. */
  blocksOutside?: boolean | null;
  /** Drawn in the dock beside a chat (A15): the page and its comments, without
   *  properties, passes, tasks and backlinks, which stay in Notes. */
  beside?: boolean;
  /** False while the page is mounted out of sight (a closed dock). */
  visible?: boolean;
  /** Sends a broken block's error to the chat that wrote the page. */
  blockFix?: NoteBlockFix;
}

/** Where a page can be moved: every page besides tasks, itself and its
 *  descendants (a cycle stops the walk). */
function moveTargetsOf(notes: Note[] | undefined, self: string): Note[] {
  const list = notes ?? [];
  const parentOf = new Map(list.map(item => [item.id, item.parentId ?? null]));
  return list.filter(candidate => {
    if (candidate.kind === "task" || candidate.id === self) return false;
    let id: string | null = candidate.parentId ?? null;
    for (let guard = 0; id && guard < 64; guard += 1) {
      if (id === self || id === candidate.id) return false;
      id = parentOf.get(id) ?? null;
    }
    return true;
  });
}

export function NotePageView(props: NotePageViewProps) {
  const { toolbar, page, jobs, adapters, workspaces, sessions, defaultHarness, chatTitle, childPages = [], ancestors = [], startingId, chatOpen, onToggleChat, pageTitle, notes, onOpenByTitle, onCreatePage, onOpenPage, onChanged, onSaved, onStart, onOpenChat, onAddToTrail, onDeleted, onError, sharedCopy, blocksOutside = false, visible = true, beside = false, blockFix } = props;
  const { note } = page;
  const propertiesId = useId();
  const presence = useLivePage(note.id, visible);
  const draft = useNoteDraft(page, onSaved, onError, presence.live === "live");
  const editor = useRef<NoteEditorHandle>(null);
  const comments = usePageComments(note.id);
  const isolated = useIsolatedPreviews();
  const [commentsOpen, setCommentsOpen] = useState(false);
  const [draftAnchor, setDraftAnchor] = useState<CommentAnchor | null>(null);
  const [activeThread, setActiveThread] = useState<string | null>(null);
  const openThreads = comments.comments?.threads.filter(thread => !thread.resolved).length ?? 0;
  const highlights = useMemo(() => (comments.comments?.threads ?? []).flatMap(thread =>
    !thread.resolved && thread.placement === "anchored" && thread.startUtf16 != null && thread.endUtf16 != null
      ? [{ threadId: thread.threadId, startUtf16: thread.startUtf16, endUtf16: thread.endUtf16 }]
      : []), [comments.comments]);
  const sheet = useRef<HTMLDivElement>(null);
  const [view, setView] = useState<"words" | "structured">("words");
  const [notice, setNotice] = useState<string | null>(null);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [describing, setDescribing] = useState(false);
  useEffect(() => { if (describing) editor.current?.focus("start"); }, [describing]);
  const [progress, setProgress] = useState<Partial<Record<string, NotePassProgressPayload>>>({});

  // Typing the editor has not handed over yet goes to the draft first, so a
  // fresh read never mistakes it for a page with nothing unsaved.
  useEffect(() => { editor.current?.commit(); draft.load(page); }, [page]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    let alive = true;
    let unlisten: (() => void) | undefined;
    void bridgeApi.onNotesPassProgress(payload => {
      if (payload.pageId === note.id) setProgress(current => ({ ...current, [payload.kind]: payload }));
    }).then(stop => { if (alive) unlisten = stop; else stop(); });
    return () => { alive = false; unlisten?.(); };
  }, [note.id]);
  /** Everything typed, stored. Passes, chats and restores read the stored page. */
  const flush = () => { editor.current?.commit(); return draft.flush(); };

  // The chat reads the stored page, so what was typed goes first.
  const fixBlock = async (block: number, problem: string) => {
    if (!blockFix || !(await flush())) throw new Error("The page could not be saved.");
    return blockFix.send(note, block, problem);
  };

  const startersParent = ancestors[ancestors.length - 1];
  const fail = (error: unknown, fallback: string) => onError(friendlyError(error, fallback));
  const update = async (patch: Parameters<typeof bridgeApi.updateNote>[0]) => {
    try { await bridgeApi.updateNote(patch); onChanged(); } catch (error) { fail(error, "Couldn't save the note."); }
  };
  // Export reads the stored page too. Cancelling the save panel is not an error.
  const runExport = async (format: ExportFormat) => {
    try {
      if (!(await flush())) return;
      const { renderExportHtml } = await import("./pageExportRender");
      await exportPage(note.id, format, renderExportHtml);
    } catch (error) {
      fail(error, "Couldn't export the page.");
    }
  };
  // Passes and chats read the stored page, so everything typed goes first.
  const run = async (kind: "structure" | "tasks", harness: string) => {
    if (!(await flush())) return;
    try {
      if (kind === "structure") { await bridgeApi.structureNote(note.id, harness); setView("structured"); }
      else await bridgeApi.extractNoteTasks(note.id, harness);
      onChanged();
    } catch (error) { fail(error, kind === "structure" ? "Couldn't structure the note." : "Couldn't turn the note into tasks."); }
  };
  const split = async (index: number) => {
    try {
      const created = await bridgeApi.splitNoteItem(note.id, index);
      setNotice(`Saved "${noteDisplayTitle(created)}" as its own note.`);
      onChanged();
    } catch (error) { fail(error, "Couldn't save that as its own note."); }
  };
  // A restore writes over the words, so anything typed is stored first and
  // the restore merges on top of it like any other change.
  const restore = async (seq: number) => {
    if (!(await flush())) return false;
    try { await bridgeApi.restoreNoteVersion(note.id, seq); onChanged(); return true; } catch (error) { fail(error, "Couldn't restore that version."); return false; }
  };
  // The `/` menu's Database: made under this page once what was typed is
  // stored, and shown inline rather than opened.
  const createDatabase = async () => {
    if (!(await flush())) return null;
    try {
      const made = await bridgeApi.createDatabase({ title: "Untitled database", parentId: note.id });
      onChanged();
      return { id: made.note.id, title: made.note.title ?? "" };
    } catch (error) { fail(error, "Couldn't make the database."); return null; }
  };
  const startSaved = async (target: Note, choice: StartChoice) => (await flush()) && onStart(target, choice);
  const remove = async () => {
    try { await bridgeApi.deleteNote(note.id); onDeleted(); } catch (error) { fail(error, "Couldn't delete the note."); }
  };

  const structureJob = latest(jobs, "structure");
  const tasksJob = latest(jobs, "tasks");
  const busy = (job?: NoteJob) => job?.status === "pending" || job?.status === "running";
  /** The reply a running pass has streamed so far; none once its job settles. */
  const streamed = (kind: "structure" | "tasks", job?: NoteJob) => {
    const live = progress[kind];
    if (!live) return null;
    const settled = jobs.some(candidate => candidate.id === live.jobId && !busy(candidate));
    const superseded = job && job.id !== live.jobId && busy(job);
    return settled || superseded ? null : live.text;
  };
  const structureText = streamed("structure", structureJob);
  const tasksText = streamed("tasks", tasksJob);
  const moveTargets = useMemo(() => moveTargetsOf(notes, note.id), [notes, note.id]);
  const linkTargets = useMemo(() => linkChoices(notes ?? []), [notes]);

  const project = workspaces.find(workspace => workspace.id === note.workspaceId);
  const [propertiesOpen, setPropertiesOpen] = useState(() => readPropertiesOpen(note.kind === "task" || !!page.databaseId));
  const toggleProperties = () => setPropertiesOpen(current => { writePropertiesOpen(!current); return !current; });

  return <div ref={sheet} className="relative flex min-h-full flex-col">
    {/* The open comment rail pushes the page into the margin the outline uses. */}
    {!commentsOpen && !beside && <NoteOutline area={sheet} />}
    {/* The screen's toolbar holds the page's actions; the page keeps them,
        because publishing and moving store what was typed first. */}
    {toolbar && createPortal(<>
      {!page.database && !sharedCopy && <PublishPanel pageId={note.id} flush={flush} onChanged={onChanged} publicQuestion={questionForPage(page.markdown)} />}
      {comments.comments && <Button variant="ghost" aria-pressed={commentsOpen} onClick={() => setCommentsOpen(open => !open)}>
        <MessageSquare aria-hidden="true" />Comments{openThreads > 0 && <span className="text-muted-foreground">{openThreads}</span>}
      </Button>}
      {onToggleChat && <AskAi open={!!chatOpen} onToggle={onToggleChat} />}
      {!sharedCopy && <PageMenu
        note={note}
        taskCount={page.tasks.length}
        moveTargets={moveTargets}
        onPromote={note.state === "inbox" ? () => void update({ id: note.id, state: "open" }) : undefined}
        onMove={parentId => void update({ id: note.id, ...(parentId ? { parentId } : { clearParent: true }) })}
        onHistory={() => setHistoryOpen(true)}
        onAddToTrail={onAddToTrail ? () => onAddToTrail(note) : undefined}
        onExport={page.database ? undefined : format => void runExport(format)}
        onDelete={() => void remove()}
      />}
    </>, toolbar)}
    {sharedCopy}

    <NoteHistoryDialog page={page} open={historyOpen} chatTitle={chatTitle} onClose={() => setHistoryOpen(false)} onRestore={restore} />

    <div className="flex flex-1 flex-col @min-[1100px]/main:flex-row @min-[1100px]/main:items-start">
    <article aria-label={noteDisplayTitle(note)} className="mx-auto w-full max-w-note flex-1 px-4 pb-24 pt-7 @min-[540px]/main:px-6 @min-[760px]/main:px-12 @min-[760px]/main:pt-12">
      <MetaLine className="mb-3">
        {project && <><FolderOpen aria-hidden="true" /><span>{project.title}</span><span aria-hidden="true">·</span></>}
        <span role="status" aria-label="Save status">{draft.status === "saved" ? editedLabel(note.updatedAt) : STATUS_COPY[draft.status]}</span>
        <Author note={note} chatTitle={chatTitle} onOpenChat={onOpenChat} />
        {presence.peers.length > 0 && <PeersEditing peers={presence.peers} />}
      </MetaLine>
      <TitleField note={note} onCommit={title => void update({ id: note.id, title })} onEnter={() => editor.current?.focus("start")} />

      {!beside && <div className="mt-3 flex flex-wrap items-center gap-y-1">
        <Button variant="ghost" aria-expanded={propertiesOpen} aria-controls={propertiesId} onClick={toggleProperties} className="-ml-2.5"><SlidersHorizontal aria-hidden="true" />Properties<ChevronDown aria-hidden="true" className={propertiesOpen ? "rotate-180 transition-transform" : "transition-transform"} /></Button>
        <ToolbarSeparator />
        <FilterMenu<"words" | "structured"> label="View" tone="ghost" value={view} onChange={setView}
          options={[{ value: "words", label: "Your words" }, { value: "structured", label: page.structured?.stale ? "Structured, out of date" : "Structured" }]} />
        <div className="ml-auto flex flex-wrap items-center justify-end gap-y-1">
          <PopoverAction label={page.structured ? "Re-structure" : "Structure"} triggerLabel="Structure" busy={busy(structureJob)} panelLabel="Structure options" align="end">
            {close => <PassPicker label="Structure" what="A second view beside your words: a title, kind, tags, a summary and the separate ideas, each quoting you. Your words stay exactly as they are." adapters={adapters} defaultHarness={defaultHarness} onRun={harness => { close(); void run("structure", harness); }} />}
          </PopoverAction>
          <PopoverAction label="Turn into tasks" busy={busy(tasksJob)} panelLabel="Turn into tasks options" align="end">
            {close => <PassPicker label="Turn into tasks" what="Finds the work this page asks for and adds each piece as a task below, quoting the words it came from. Existing tasks are kept." adapters={adapters} defaultHarness={defaultHarness} onRun={harness => { close(); void run("tasks", harness); }} />}
          </PopoverAction>
          {note.kind === "task" && <span role="status" className="px-2 text-meta text-muted-foreground">{noteTaskStatus(note, sessions.find(session => session.id === note.sessionIds.at(-1)))}</span>}
          {(note.kind !== "task" || (note.state !== "done" && note.state !== "archived")) && <PopoverAction label={note.sessionIds.length ? "New chat" : "Start a chat"} panelLabel="Start a chat" align="end" busy={startingId === note.id}>
            {close => <StartPicker subject="note" adapters={adapters} workspaces={workspaces} defaultHarness={defaultHarness} suggestedWorkspaceId={note.workspaceId ?? startersParent?.workspaceId ?? null} busy={startingId === note.id} onStart={choice => void startSaved(note, choice).then(started => { if (started) close(); })} />}
          </PopoverAction>}
          {note.sessionIds.length > 0 && <Pill onClick={() => onOpenChat(note.sessionIds[note.sessionIds.length - 1])}>Open chat</Pill>}
        </div>
      </div>}

      {propertiesOpen && !beside && <dl id={propertiesId} aria-label="Properties" className="m-0 mt-2 border-y border-foreground/8 py-2">
        <Property label="Status">
          <PropertyMenu label="Status" value={<span className="inline-flex items-center gap-1.5"><StatusGlyph state={note.state} />{capital(note.state)}</span>}>
            {close => <OptionList label="Status">{NOTE_STATES.map(state => <Option key={state} selected={note.state === state} leading={<StatusGlyph state={state} />} onSelect={() => { close(); void update({ id: note.id, state }); }}>{capital(state)}</Option>)}</OptionList>}
          </PropertyMenu>
        </Property>
        {!page.database && <Property label="Type">
          <PropertyMenu label="Type" value={capital(note.kind)}>
            {close => <OptionList label="Type">{NOTE_KINDS.map(kind => <Option key={kind} selected={note.kind === kind} onSelect={() => { close(); void update({ id: note.id, kind }); }}>{capital(kind)}</Option>)}</OptionList>}
          </PropertyMenu>
        </Property>}
        <Property label="Project">
          <PropertyMenu label="Project" value={note.workspaceId ? project?.title ?? "Unknown project" : null}>
            {close => <OptionList label="Project" className="max-h-56 overflow-y-auto">
              <Option selected={!note.workspaceId} onSelect={() => { close(); void update({ id: note.id, clearWorkspace: true }); }}>No project</Option>
              {workspaces.map(workspace => <Option key={workspace.id} selected={note.workspaceId === workspace.id} onSelect={() => { close(); void update({ id: note.id, workspaceId: workspace.id }); }}>{workspace.title}</Option>)}
            </OptionList>}
          </PropertyMenu>
        </Property>
        {note.tags.length > 0 && <Property label="Tags">
          <span className="flex flex-wrap gap-1 py-1">{note.tags.map(tag => <span key={tag} className="rounded-app bg-foreground/6 px-1.5 py-0.5 text-meta text-foreground">{tag}</span>)}</span>
        </Property>}
        {page.databaseId && <RowProperties page={page} workspaces={workspaces} notes={notes} chatTitle={chatTitle} onOpenChat={onOpenChat} onChanged={onChanged} onError={onError} />}
      </dl>}

      {page.database && <div className="mt-6">
        <DatabaseView databaseId={note.id} database={page.database} workspaces={workspaces} chatTitle={chatTitle} onOpenChat={onOpenChat} onOpenPage={onOpenPage} onError={onError} />
      </div>}

      {(["structure", "tasks"] as const).map(kind => {
        const job = kind === "structure" ? structureJob : tasksJob;
        return job?.status === "failed" && <p key={kind} role="alert" className="m-0 mt-3 text-ui text-destructive">{PASS_COPY[kind].failed}. {friendlyError(job.detail, "Try again.")}</p>;
      })}
      {notice && <p role="status" className="m-0 mt-3 text-ui text-muted-foreground">{notice}</p>}

      {/* A database's words are its description: one line until there are some. */}
      {page.database && !describing && !draft.text.trim() && view === "words" && <Button variant="ghost" onClick={() => setDescribing(true)} className="-ml-2.5 mt-4">Add a description</Button>}
      {/* Hidden rather than unmounted, so the editor keeps its place and undo. */}
      <div hidden={view !== "words" || (!!page.database && !describing && !draft.text.trim())} className="mt-8">
        {draft.changedUnderneath && <p role="status" className="m-0 mb-4 rounded-app bg-foreground/6 px-3 py-2 text-ui text-foreground">This page changed while you were typing. Your typing is kept and merges when it saves.</p>}
        <NoteEditor
          ref={editor}
          live={presence.live === "live"}
          peers={presence.peers}
          onCursor={presence.cursor}
          highlights={highlights}
          activeThread={commentsOpen ? activeThread : null}
          onOpenThread={threadId => { setActiveThread(threadId); setCommentsOpen(true); }}
          onComment={comments.comments?.canComment ? anchor => { setDraftAnchor(anchor); setActiveThread(null); setCommentsOpen(true); } : undefined}
          text={draft.text}
          title={note.title ?? null}
          onChange={draft.setText}
          onLeave={() => void draft.flush()}
          pages={{
            title: id => pageTitle?.(id),
            open: onOpenPage,
            openByTitle: onOpenByTitle,
            pages: () => linkTargets,
            renderDatabase: (id, viewId) => <DatabaseView databaseId={id} viewId={viewId} bounded hostPageId={note.id} workspaces={workspaces} chatTitle={chatTitle} onOpenChat={onOpenChat} onOpenPage={onOpenPage} onError={onError} />,
            // The owner is never asked before a shared write; an editor of a
            // shared page's copy is, once per block.
            interactiveBlocks: isolated ? { pageId: note.id, consent: sharedCopy ? blockId => sharedConsent(`bridge:${note.id}`, blockId) : () => null, outside: blocksOutside, fix: blockFix?.available(note) ? { send: fixBlock } : null } : undefined,
          }}
          // A child page waits for this one's save; a [[ page stands alone and
          // is made at once, so a click on its new link finds it in flight.
          onCreatePage={async title => !onCreatePage ? null : title !== null ? onCreatePage(null, title) : (await flush()) ? onCreatePage(note.id, null) : null}
          onCreateDatabase={createDatabase}
          onError={onError}
        />
      </div>
      {view === "structured" && <StructuredPanel view={page.structured ?? null} busy={busy(structureJob)} streaming={structureText === null ? null : streamingStructure(structureText)} onSplit={index => void split(index)} />}

      {childPages.length > 0 && <section aria-label="Pages" className="mt-12">
        <div className="flex items-baseline gap-2 border-b border-foreground/8 pb-2">
          <h3 className="m-0 text-body font-semibold text-foreground">Pages</h3>
          <span className="text-meta text-muted-foreground">{childPages.length}</span>
        </div>
        <ul className="m-0 list-none divide-y divide-foreground/8 p-0">
          {childPages.map(child => <li key={child.id}>
            <RowButton size="bare" tone="plain" shape="flush" onClick={() => onOpenPage(child.id)}>
              <span className="flex min-w-0 flex-1 items-baseline gap-3 py-2.5">
                <span className="min-w-0 flex-1 truncate text-body text-foreground hover:underline hover:decoration-border hover:underline-offset-4">{noteDisplayTitle(child)}</span>
                <span className="shrink-0 text-meta text-faint">{relativeTime(child.updatedAt)}</span>
              </span>
            </RowButton>
          </li>)}
        </ul>
      </section>}

      {!beside && <NoteTasks
        tasks={page.tasks}
        drafts={tasksText === null ? [] : streamingTasks(tasksText)}
        adapters={adapters}
        workspaces={workspaces}
        sessions={sessions}
        defaultHarness={defaultHarness}
        pageWorkspaceId={note.workspaceId ?? null}
        startingId={startingId}
        onStart={startSaved}
        onOpenChat={onOpenChat}
        onOpen={task => onOpenPage(task.id)}
        onSetState={(task, state) => void update({ id: task.id, state })}
      />}

      {!beside && page.backlinks.length > 0 && <section aria-label="Backlinks" className="my-12">
        <div className="flex items-baseline gap-2 border-b border-foreground/8 pb-2">
          <h3 className="m-0 text-body font-semibold text-foreground">Backlinks</h3>
          <span className="text-meta text-muted-foreground">{page.backlinks.length}</span>
        </div>
        <ul className="m-0 list-none divide-y divide-foreground/8 p-0">
          {page.backlinks.map((backlink, index) => <li key={`${backlink.pageId}-${index}`}>
            <RowButton size="bare" tone="plain" shape="flush" onClick={() => onOpenPage(backlink.pageId)}>
              <span className="flex min-w-0 flex-1 items-baseline gap-3 py-2.5">
                <span className="min-w-0 flex-1">
                  <span className="flex items-baseline gap-2">
                    <span className="min-w-0 truncate text-body text-foreground">{backlink.title || "Untitled"}</span>
                    <span className="shrink-0 rounded-app bg-foreground/6 px-1.5 py-0.5 text-meta text-muted-foreground">{capital(backlink.kind)}</span>
                  </span>
                  <blockquote className="m-0 mt-0.5 truncate text-meta text-muted-foreground before:content-['“'] after:content-['”']">{quoteText(backlink.excerpt)}</blockquote>
                </span>
                <span className="shrink-0 text-meta text-faint">{relativeTime(backlink.updatedAt)}</span>
              </span>
            </RowButton>
          </li>)}
        </ul>
      </section>}
    </article>
    {commentsOpen && comments.comments && <div className="w-full px-4 pb-12 @min-[540px]/main:px-6 @min-[1100px]/main:w-auto @min-[1100px]/main:pb-0 @min-[1100px]/main:pl-0 @min-[1100px]/main:pt-12">
      <CommentRail
        pageId={note.id}
        comments={comments.comments}
        draftAnchor={draftAnchor}
        activeThread={activeThread}
        flush={flush}
        onChanged={comments.take}
        onActivate={setActiveThread}
        onCancelDraft={() => setDraftAnchor(null)}
        onClose={() => { setCommentsOpen(false); setDraftAnchor(null); setActiveThread(null); }}
        onError={onError}
      />
    </div>}
    </div>
  </div>;
}

function TitleField({ note, onCommit, onEnter }: { note: Note; onCommit: (title: string) => void; onEnter: () => void }) {
  const [title, setTitle] = useState(note.title ?? "");
  const [editing, setEditing] = useState(false);
  const box = useRef<HTMLTextAreaElement>(null);
  useResetOnChange([note.title, editing], () => { if (!editing) setTitle(note.title ?? ""); });
  useAutoGrow(box, title);
  // oxlint-disable-next-line bridge/no-raw-controls -- the page title is a heading typed in place; Textarea's field padding and minimum height would break its line
  return <textarea
    ref={box}
    aria-label="Title"
    rows={1}
    value={title}
    placeholder="Untitled"
    onFocus={() => setEditing(true)}
    onChange={event => setTitle(event.target.value.replace(/\n/g, " "))}
    onBlur={() => { setEditing(false); if (title.trim() !== (note.title ?? "")) onCommit(title); }}
    onKeyDown={event => { if (event.key === "Enter" && !event.nativeEvent.isComposing) { event.preventDefault(); event.currentTarget.blur(); onEnter(); } }}
    className="block w-full resize-none overflow-hidden bg-transparent font-reading text-note-title font-semibold text-foreground outline-none placeholder:text-foreground/25"
  />;
}

function Property({ label, children }: { label: string; children: ReactNode }) {
  return <div className="flex min-h-8 items-start gap-2">
    <dt className="flex h-control w-28 shrink-0 items-center text-ui text-foreground/65">{label}</dt>
    <dd className="m-0 min-w-0 flex-1">{children}</dd>
  </div>;
}

/** A property value that opens a menu of choices: plain text until hovered. */
function PropertyMenu({ label, value, children }: { label: string; value: ReactNode | null; children: (close: () => void) => ReactNode }) {
  const [open, setOpen] = useState(false);
  return <div className="relative -ml-2.5 inline-block max-w-full align-top">
    <Button
      variant="ghost"
      aria-label={label}
      aria-haspopup="listbox"
      aria-expanded={open}
      data-pressed={open ? "" : undefined}
      onClick={() => setOpen(current => !current)}
      className="max-w-full justify-start"
    ><span className={value === null ? "truncate font-normal text-faint" : "truncate font-normal"}>{value ?? "Empty"}</span></Button>
    <Popover open={open} onClose={() => setOpen(false)} label={`${label} choices`} width="w-60">{children(() => setOpen(false))}</Popover>
  </div>;
}

/** Who wrote the page last, when it was not the person: an agent and its chat, or a file edit. */
const initials = (name: string) => name.split(/\s+/).filter(Boolean).slice(0, 2).map(part => part[0]?.toUpperCase() ?? "").join("") || "?";
const peerColor = (color: string) => (/^#[0-9a-f]{3,8}$/i.test(color) ? color : "var(--color-ring)");

/** Who else is editing the page now, each in their caret's color. */
function PeersEditing({ peers }: { peers: NotePeer[] }) {
  const people = [...new Map(peers.map(peer => [peer.personId, peer])).values()];
  const names = people.map(peer => peer.displayName).join(", ");
  return <>
    <span aria-hidden="true">·</span>
    <Tip label={`Also editing: ${names}`}>
      <span role="group" aria-label={`Also editing: ${names}`} className="inline-flex items-center -space-x-1">
        {people.slice(0, 4).map(peer => <span key={peer.personId} aria-hidden="true" className="grid size-5 place-items-center rounded-full text-micro font-medium text-white ring-2 ring-background" style={{ background: peerColor(peer.color) }}>{initials(peer.displayName)}</span>)}
        {people.length > 4 && <span aria-hidden="true" className="pl-2 text-meta text-muted-foreground">+{people.length - 4}</span>}
      </span>
    </Tip>
  </>;
}

function Author({ note, chatTitle, onOpenChat }: { note: Note; chatTitle: (id: string) => string | undefined; onOpenChat: (id: string) => void }) {
  if (note.lastActor === "file-import") return <><span aria-hidden="true">·</span><span>Edited outside Bridge</span></>;
  const actor = /^agent:([^:]+):(.+)$/.exec(note.lastActor) ?? (note.lastActor === "person" ? null : /^agent:([^:]+):(.+)$/.exec(note.createdBy));
  if (!actor) return null;
  const [, harness, sessionId] = actor;
  const title = chatTitle(sessionId);
  return <><span aria-hidden="true">·</span><span className="inline-flex min-w-0 max-w-full items-center gap-1.5">
    Written by <HarnessMark harness={harness} size={13} /><span>{harnessLabel(harness)} in</span>{" "}
    {title
      ? <Button variant="link" size="inline" onClick={() => onOpenChat(sessionId)} className="min-w-0 shrink"><span className="truncate">{title}</span></Button>
      : <span>a chat</span>}
  </span></>;
}

/** The page's actions: History first, what moves it next, deleting last. Moving and deleting ask in a dialog. */
function PageMenu({ note, taskCount, moveTargets, onPromote, onMove, onHistory, onAddToTrail, onExport, onDelete }: {
  note: Note;
  taskCount: number;
  moveTargets: Note[];
  onPromote?: () => void;
  onMove: (parentId: string | null) => void;
  onHistory: () => void;
  onAddToTrail?: () => void;
  onExport?: (format: ExportFormat) => void;
  onDelete: () => void;
}) {
  const [asking, setAsking] = useState<"delete" | "move" | null>(null);
  const close = () => setAsking(null);
  return <>
    <MoreMenu label="More" actions={[
      { label: "History", icon: History, onSelect: onHistory },
      !!note.path && { label: "Copy file path", icon: Link2, onSelect: () => void navigator.clipboard?.writeText(note.path!) },
      onPromote && { label: "Promote to page", icon: FileUp, onSelect: onPromote },
      { label: "Move to…", icon: FolderInput, onSelect: () => setAsking("move") },
      onAddToTrail && { label: "Add to trail…", icon: Spline, onSelect: onAddToTrail },
      onExport && { label: "Export as Markdown", icon: FileDown, onSelect: () => onExport("markdown") },
      onExport && { label: "Export as HTML", icon: FileCode, onSelect: () => onExport("html") },
      onExport && { label: "Print or save as PDF", icon: Printer, onSelect: () => onExport("pdf") },
      { label: "Delete page", icon: Trash2, destructive: true, onSelect: () => setAsking("delete") },
    ]} />
    <Dialog open={asking === "delete"} onOpenChange={next => { if (!next) close(); }}>
      <DialogPopup role="alertdialog" className="max-w-sm">
        <DialogHeader>
          <DialogTitle>{taskCount ? `Delete this note and its ${taskCount} task${taskCount === 1 ? "" : "s"}?` : "Delete this note?"}</DialogTitle>
          <DialogDescription>Its Markdown file moves to the notes trash folder.</DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button variant="outline" onClick={close}>Cancel</Button>
          <Button variant="destructive" onClick={() => { close(); onDelete(); }}>Delete</Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
    <Dialog open={asking === "move"} onOpenChange={next => { if (!next) close(); }}>
      <DialogPopup aria-label="Move this page" className="max-w-sm">
        <DialogHeader><DialogTitle>Move {noteDisplayTitle(note)}</DialogTitle></DialogHeader>
        <DialogPanel>
          <ul aria-label="Pages to move under" className="m-0 max-h-80 list-none space-y-px overflow-y-auto p-0">
            {note.parentId != null && <li><RowButton shape="app" onClick={() => { close(); onMove(null); }}>Page top level</RowButton></li>}
            {moveTargets.map(target => <li key={target.id}><RowButton shape="app" onClick={() => { close(); onMove(target.id); }}><span className="truncate">{noteDisplayTitle(target)}</span></RowButton></li>)}
            {!moveTargets.length && note.parentId == null && <li className="py-2 text-ui text-muted-foreground">No other page to move under.</li>}
          </ul>
        </DialogPanel>
      </DialogPopup>
    </Dialog>
  </>;
}

function StructuredPanel({ view, busy, streaming, onSplit }: { view: StructuredView | null; busy: boolean; streaming: StreamingStructure | null; onSplit: (index: number) => void }) {
  if (streaming?.title || streaming?.summary) return <StreamingPanel view={streaming} />;
  if (busy) {
    return <SkeletonRegion label="Structuring your words" className="mt-10 flex flex-col gap-5">
      <Skeleton className="h-5 w-2/5" />
      <SkeletonText lines={3} />
      <SkeletonText lines={2} index={1} />
    </SkeletonRegion>;
  }
  if (!view) {
    return <div className="mt-10 text-center">
      <p className="m-0 text-message font-medium text-foreground">No structured view yet</p>
    </div>;
  }
  return <section aria-label="Structured view" className="mt-6">
    {view.stale && <p role="status" className="m-0 mb-5 flex items-center gap-2 rounded-app bg-foreground/6 px-3 py-2 text-ui text-foreground">
      <span className="size-1.5 shrink-0 rounded-full bg-warning" aria-hidden="true" />
      Your words changed since this was built. Re-structure to refresh it.
    </p>}
    <h2 className="m-0 text-heading font-semibold tracking-tight text-foreground">{view.title}</h2>
    <p className="m-0 mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-meta text-muted-foreground">
      <span className="text-foreground">{capital(view.kind)}</span>
      {view.tags.map(tag => <span key={tag}>#{tag}</span>)}
      {view.harness && <span className="text-faint">· {view.model ?? view.harness}</span>}
    </p>
    {view.summary && <p className="m-0 mt-4 text-message text-foreground">{view.summary}</p>}
    {view.items.length > 0 && <ol className="m-0 mt-6 list-none divide-y divide-foreground/8 border-t border-foreground/8 p-0">
      {view.items.map((item, index) => <li key={`${index}-${item.excerpt}`} className="group flex items-start gap-3 py-3">
        <span className="w-14 shrink-0 pt-0.5 text-meta text-muted-foreground">{capital(item.kind)}</span>
        <div className="min-w-0 flex-1">
          <p className="m-0 text-body font-medium leading-6 text-foreground">{item.title}</p>
          <blockquote className="m-0 mt-0.5 whitespace-pre-wrap text-ui leading-relaxed text-muted-foreground before:content-['“'] after:content-['”']">{quoteText(item.excerpt)}</blockquote>
        </div>
        <Button variant="ghost" aria-label={`Split "${item.title}" into a note`} onClick={() => onSplit(index)}>Split into note</Button>
      </li>)}
    </ol>}
  </section>;
}

/** A Structure reply as it is written: each field once it can be read. */
function StreamingPanel({ view }: { view: StreamingStructure }) {
  const caret = <span aria-hidden="true" className="ml-0.5 inline-block h-[1em] w-[2px] translate-y-[2px] animate-pulse bg-foreground" />;
  const writing = !view.items.length;
  return <section aria-label="Structured view" aria-busy="true" className="mt-6">
    <span role="status" className="sr-only">Structuring</span>
    {view.title && <h2 className="m-0 text-heading font-semibold tracking-tight text-foreground">{view.title}{!view.summary && caret}</h2>}
    {(view.kind || view.tags.length > 0) && <p className="m-0 mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-meta text-muted-foreground">
      {view.kind && <span className="text-foreground">{capital(view.kind)}</span>}
      {view.tags.map(tag => <span key={tag}>#{tag}</span>)}
    </p>}
    {view.summary && <p className="m-0 mt-4 text-message text-foreground">{view.summary}{writing && caret}</p>}
    {view.items.length > 0 && <ol className="m-0 mt-6 list-none divide-y divide-foreground/8 border-t border-foreground/8 p-0">
      {view.items.map((item, index) => <li key={index} className="flex items-start gap-3 py-3">
        <span className="w-14 shrink-0 pt-0.5 text-meta text-muted-foreground">{capital(item.kind)}</span>
        <div className="min-w-0 flex-1">
          <p className="m-0 text-body font-medium leading-6 text-foreground">{item.title}{index === view.items.length - 1 && caret}</p>
          {item.excerpt && <blockquote className="m-0 mt-0.5 whitespace-pre-wrap text-ui leading-relaxed text-muted-foreground before:content-['“'] after:content-['”']">{quoteText(item.excerpt)}</blockquote>}
        </div>
      </li>)}
    </ol>}
  </section>;
}
