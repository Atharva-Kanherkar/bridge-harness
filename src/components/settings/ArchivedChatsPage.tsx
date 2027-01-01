import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Skeleton, SkeletonRegion, SkeletonRows, SkeletonText } from "@/components/ui/skeleton";
import { Archive, ArrowLeft, ArchiveRestore } from "lucide-react";
import { bridgeApi } from "../../api";
import { friendlyError } from "../../errors";
import type { ArchivedChat, ArchivedProject } from "../../protocol/generated/protocol";
import { unarchiveProjectNote } from "../../projectArchive";
import { shortPath } from "../ProjectsScreen";
import type { AgentEvent } from "../../types";
import { harnessLabel } from "../../utils";
import { Field, GhostButton, SettingsGroup, SettingsPage, TextButton } from "./kit";
import { PAGES } from "./sections";
import { AgentConversation } from "../AgentConversation";
import { HarnessMark } from "../harnessMarks";
import { scrollParent } from "../useInViewport";
import { AppTabs } from "@/components/ui/app-tabs";
import { ListRow } from "@/components/ui/list-row";
import { PaneState } from "@/components/ui/pane";
import { ResultBar } from "@/components/ui/undo-bar";
import { useResetOnChange } from "../../useResetOnChange";
import { APP_GLYPHS } from "../../apps/registry";
import { DayGroups, RevealMore } from "./ArchiveList";
import { ClosedTerminals, useClosedTerminals } from "./ClosedTerminals";
import { useArchivedChats } from "./useArchivedChats";

type ArchiveTab = "chats" | "terminals" | "projects";

/** What the last action did. A success leaves by itself. */
type Outcome = { failed: boolean; message: string };
const OUTCOME_MS = 6_000;

/** The reader answers nothing. One function for good: the transcript redraws
 *  every row when this changes. */
const RESOLVE_NOTHING = () => undefined;

/** A chat the reader can open by ID alone. A search hit carries no archive
 *  date, so the reader never needs one and never invents one. */
export type ArchivedReadTarget = Pick<ArchivedChat, "id" | "title">;

export function ArchivedChatsPage({ onOpenTerminal, initialRead, backLabel, onBack }: {
  onOpenTerminal?: (workspaceId: string, terminalId: string) => void;
  /** Open straight on this chat's transcript, read by ID: it may sit past the
   *  first page of the list, so the list is never searched for it. */
  initialRead?: ArchivedReadTarget;
  /** Where the reader's back action goes while it shows `initialRead`, in
   *  place of the archive list: the search the chat was chosen from. */
  backLabel?: string;
  onBack?: () => void;
} = {}) {
  const [query, setQuery] = useState("");
  const [tab, setTab] = useState<ArchiveTab>("chats");
  const [selected, setSelected] = useState<ArchivedReadTarget | undefined>(initialRead);
  const [conversation, setConversation] = useState<ArchivedReadTarget>();
  const [children, setChildren] = useState<ArchivedChat[]>([]);
  const [childrenOffset, setChildrenOffset] = useState(0);
  const [moreChildren, setMoreChildren] = useState(false);
  const [childrenLoading, setChildrenLoading] = useState(false);
  const [events, setEvents] = useState<AgentEvent[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [outcome, setOutcome] = useState<Outcome>();
  const [revision, setRevision] = useState(0);
  const [sequence, setSequence] = useState(0);
  const [moreContent, setMoreContent] = useState(false);
  const viewing = conversation ?? selected;
  const [projects, setProjects] = useState<ArchivedProject[]>([]);

  useEffect(() => {
    let active = true;
    void bridgeApi.listArchivedProjects().then(result => { if (active) setProjects(result.projects); })
      .catch(cause => { if (active) setError(friendlyError(cause, "Couldn't load your archived projects.")); });
    return () => { active = false; };
  }, [revision]);
  const needle = query.trim().toLowerCase();
  const shownProjects = needle ? projects.filter(project => project.title.toLowerCase().includes(needle)) : projects;
  const archive = useArchivedChats(query, !selected);

  useEffect(() => {
    if (!outcome || outcome.failed) return;
    const timer = window.setTimeout(() => setOutcome(undefined), OUTCOME_MS);
    return () => window.clearTimeout(timer);
  }, [outcome]);

  // The list and the reader share one scroller: a chat opens at its top, and
  // going back lands where the list was left.
  const page = useRef<HTMLDivElement>(null);
  const listPlace = useRef(0);
  const reading = Boolean(selected);
  useLayoutEffect(() => {
    const scroller = page.current && scrollParent(page.current);
    if (scroller) scroller.scrollTop = reading ? 0 : listPlace.current;
  }, [reading]);

  const open = (chat: ArchivedChat) => {
    listPlace.current = (page.current && scrollParent(page.current)?.scrollTop) ?? 0;
    setOutcome(undefined); setSelected(chat); readConversation();
    setChildrenOffset(0); setChildren([]); setMoreChildren(false);
  };

  useResetOnChange([viewing, revision, sequence], () => { setLoading(true); setError(undefined); });
  useEffect(() => {
    if (!viewing) return;
    let active = true;
    void bridgeApi.replaySessionEvents(viewing.id, sequence, 200).then(events => {
      if (!active) return;
      setEvents(current => {
        if (sequence === 0) return events;
        const seen = new Set(current.map(event => event.sequence));
        return [...current, ...events.filter(event => !seen.has(event.sequence))];
      });
      setMoreContent(events.length === 200);
    }).catch(cause => { if (active) setError(friendlyError(cause, "Couldn't load this conversation.")); })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [viewing, revision, sequence]);

  useResetOnChange([selected, childrenOffset, revision], () => { if (selected) setChildrenLoading(true); });
  useEffect(() => {
    if (!selected) return;
    let active = true;
    void bridgeApi.listArchivedChats("", childrenOffset, selected.id).then(page => {
      if (active) { setChildren(page.chats); setMoreChildren(page.hasMore); }
    }).catch(cause => { if (active) setError(friendlyError(cause, "Couldn't load the chats inside this one.")); })
      .finally(() => { if (active) setChildrenLoading(false); });
    return () => { active = false; };
  }, [selected, childrenOffset, revision]);

  const readConversation = (chat?: ArchivedReadTarget) => {
    setConversation(chat); setSequence(0); setEvents([]); setMoreContent(false);
  };

  const unarchive = async (chat: ArchivedReadTarget) => {
    setBusy(true); setOutcome(undefined);
    try {
      await bridgeApi.unarchiveChat(chat.id);
      setOutcome({ failed: false, message: `"${chat.title}" returned to chat history. Its checkout was not restored.` });
      // Another archived chat or project can surface once this one leaves.
      setRevision(value => value + 1); archive.refresh();
      setSelected(undefined); setConversation(undefined);
    } catch (cause) { setOutcome({ failed: true, message: friendlyError(cause, `Couldn't unarchive "${chat.title}".`) }); }
    finally { setBusy(false); }
  };

  const restoreProject = async (project: ArchivedProject) => {
    setBusy(true); setOutcome(undefined);
    try {
      const result = await bridgeApi.unarchiveProject(project.id);
      setOutcome({ failed: false, message: unarchiveProjectNote(project.title, result) });
      setRevision(value => value + 1); archive.refresh();
    } catch (cause) { setOutcome({ failed: true, message: friendlyError(cause, `Couldn't restore "${project.title}".`) }); }
    finally { setBusy(false); }
  };

  return <SettingsPage title={PAGES.archives.label} description="Unarchive returns a chat to your history. Its worktree is not restored and no model starts.">
    <div ref={page} className="space-y-9">
    {error && <p role="alert" className="flex flex-wrap items-center gap-2 text-ui text-destructive">{error} <TextButton onClick={() => setRevision(value => value + 1)}>Retry</TextButton></p>}
    {selected ? <>
      <div className="flex flex-wrap items-center justify-between gap-3">
        {onBack && backLabel && selected.id === initialRead?.id
          ? <GhostButton onClick={onBack}><ArrowLeft size={14} /><span className="max-w-64 truncate">{backLabel}</span></GhostButton>
          : <GhostButton onClick={() => { setSelected(undefined); setConversation(undefined); }}><ArrowLeft size={14} /> All archived chats</GhostButton>}
        <GhostButton busy={busy} disabled={busy} onClick={() => void unarchive(selected)}><ArchiveRestore size={14} />{conversation ? "Unarchive root chat" : "Unarchive"}</GhostButton>
      </div>
      <SettingsGroup label={`Archived under ${selected.title}`} note="Workers and side chats stay readable here without unarchiving the root.">
        <div className="flex flex-wrap gap-2 p-3">
          <GhostButton onClick={() => readConversation()}>Root conversation</GhostButton>
          {children.map(child => <GhostButton key={child.id} ariaLabel={`Read ${child.title}`} onClick={() => readConversation(child)}>{child.title}</GhostButton>)}
          {childrenLoading && <SkeletonRegion label="Loading related conversations" className="flex gap-2"><Skeleton className="h-7 w-28 rounded-lg" /><Skeleton index={1} className="h-7 w-24 rounded-lg" /></SkeletonRegion>}
        </div>
        <div className="flex gap-2 px-3 pb-3">
          {childrenOffset > 0 && <GhostButton disabled={childrenLoading} onClick={() => setChildrenOffset(value => Math.max(0, value - 50))}>Previous related chats</GhostButton>}
          {moreChildren && <GhostButton disabled={childrenLoading} onClick={() => setChildrenOffset(value => value + 50)}>More related chats</GhostButton>}
        </div>
      </SettingsGroup>
      <SettingsGroup label={viewing?.title} note="Read-only transcript. Reasoning, tools and interactions use the same conversation view; historical actions are disabled.">
        <div className="relative h-[60dvh] min-h-64">
          {loading && events.length === 0
            ? <SkeletonRegion label="Loading conversation"><div className="flex flex-col gap-5 p-4"><Skeleton className="ml-auto h-10 w-2/5 rounded-card" /><SkeletonText index={1} /><SkeletonText index={2} lines={2} /></div></SkeletonRegion>
            : <AgentConversation key={viewing?.id} readOnly events={events} onResolve={RESOLVE_NOTHING} />}
        </div>
      </SettingsGroup>
      <div className="flex gap-2">
        {sequence > 0 && <GhostButton disabled={loading} onClick={() => { setEvents([]); setSequence(0); }}>Beginning</GhostButton>}
        {moreContent && <GhostButton busy={loading} disabled={loading} onClick={() => setSequence(events[events.length - 1]?.sequence ?? sequence)}>Load more history</GhostButton>}
      </div>
    </> : <>
      <div>
        <Field type="search" label="Search archived chats" placeholder="Search chats, terminals and projects" width="w-full" value={query} onChange={setQuery} />
        <ArchiveTabs value={tab} onChange={setTab} query={query} chats={archive.total} projects={shownProjects.length} />
      </div>
      {tab === "chats" && <ChatList archive={archive} busy={busy} onOpen={open} onUnarchive={chat => void unarchive(chat)} />}
      {tab === "terminals" && <ClosedTerminals query={query} onOpenTerminal={onOpenTerminal} />}
      {tab === "projects" && (shownProjects.length === 0
        ? <PaneState plain icon={APP_GLYPHS.projects} title={needle ? "No archived projects match your search." : "No archived projects."} />
        : <SettingsGroup note="Restore brings back the chats archived with a project.">
          <ul className="divide-y divide-foreground/8">
            {shownProjects.map(project => <li key={project.id}>
              <ListRow density="compact" rule="none" icon={APP_GLYPHS.projects} title={project.title}
                description={`${project.chats} ${project.chats === 1 ? "chat" : "chats"} · ${project.path ? shortPath(project.path) : "No folder"} · ${new Date(project.archivedAt).toLocaleDateString()}`}
                end={<GhostButton disabled={busy} ariaLabel={`Restore project ${project.title}`} onClick={() => void restoreProject(project)}><ArchiveRestore size={14} />Restore</GhostButton>} />
            </li>)}
          </ul>
        </SettingsGroup>)}
    </>}
    {outcome && <ResultBar message={outcome.message} failed={outcome.failed} onDismiss={() => setOutcome(undefined)} />}
    </div>
  </SettingsPage>;
}

/** The tab strip. It alone counts terminals: their history changes every few
 *  seconds while one prints, which would redraw the list or the reader. */
function ArchiveTabs({ value, onChange, query, chats, projects }: {
  value: ArchiveTab;
  onChange: (tab: ArchiveTab) => void;
  query: string;
  chats?: number | string;
  projects: number;
}) {
  const terminals = useClosedTerminals(query).length;
  return <AppTabs<ArchiveTab> label="Archive" value={value} onChange={onChange} className="mt-3" tabs={[
    { value: "chats", label: "Chats", count: chats },
    { value: "terminals", label: "Terminals", count: terminals },
    { value: "projects", label: "Projects", count: projects },
  ]} />;
}

function ChatList({ archive, busy, onOpen, onUnarchive }: {
  archive: ReturnType<typeof useArchivedChats>;
  busy: boolean;
  onOpen: (chat: ArchivedChat) => void;
  onUnarchive: (chat: ArchivedChat) => void;
}) {
  const { chats, error, more } = archive;
  const failure = error && <p role="alert" className="flex flex-wrap items-center gap-2 text-ui text-destructive">{error} <TextButton onClick={archive.retry}>Retry</TextButton></p>;
  if (archive.answered === undefined) return failure || <SkeletonRows label="Loading archived chats" rows={8} meta={false} density="flush" framed={false} />;
  return <div className="space-y-6">
    {chats.length === 0 && !more && !error && <PaneState plain icon={Archive} title={archive.answered.trim() ? "No archived chats match your search." : "No archived chats yet."} />}
    <DayGroups items={chats} at={chat => Date.parse(chat.archivedAt)} itemKey={chat => chat.id}>
      {chat => <ListRow density="compact" rule="none" chevron={false}
        lead={<HarnessMark harness={chat.harness} size={14} />}
        title={chat.title}
        description={`${chat.workspaceTitle ?? "Direct chat"} · ${harnessLabel(chat.harness)}`}
        onOpen={() => onOpen(chat)}
        end={<GhostButton disabled={busy} ariaLabel={`Unarchive ${chat.title}`} onClick={() => onUnarchive(chat)}><ArchiveRestore size={14} />Unarchive</GhostButton>} />}
    </DayGroups>
    {failure || (more && <RevealMore key={chats.length} label="Loading more archived chats" onReveal={archive.reveal} />)}
  </div>;
}
