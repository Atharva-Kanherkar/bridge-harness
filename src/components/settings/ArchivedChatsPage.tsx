import { useEffect, useState } from "react";
import { Skeleton, SkeletonRegion, SkeletonRows, SkeletonText } from "@/components/ui/skeleton";
import { Archive, ArrowLeft, ArchiveRestore } from "lucide-react";
import { bridgeApi } from "../../api";
import { friendlyError } from "../../errors";
import type { ArchivedChat, ArchivedProject } from "../../protocol/generated/protocol";
import { unarchiveProjectNote } from "../../projectArchive";
import { shortPath } from "../ProjectsScreen";
import type { AgentEvent } from "../../types";
import { Field, GhostButton, SettingsGroup, SettingsPage, TextButton } from "./kit";
import { PAGES } from "./sections";
import { AgentConversation } from "../AgentConversation";
import { RowButton } from "@/components/ui/row";
import { useResetOnChange } from "../../useResetOnChange";
import { ClosedTerminals } from "./ClosedTerminals";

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
  const [offset, setOffset] = useState(0);
  const [chats, setChats] = useState<ArchivedChat[]>([]);
  const [hasMore, setHasMore] = useState(false);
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
  const [note, setNote] = useState<string>();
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

  useResetOnChange([query, offset, viewing, revision, sequence], () => { setLoading(true); setError(undefined); });
  useEffect(() => {
    let active = true;
    const request = viewing
      ? bridgeApi.replaySessionEvents(viewing.id, sequence, 200).then(page => {
          if (!active) return;
          setEvents(current => {
            if (sequence === 0) return page;
            const seen = new Set(current.map(event => event.sequence));
            return [...current, ...page.filter(event => !seen.has(event.sequence))];
          });
          setMoreContent(page.length === 200);
        })
      : bridgeApi.listArchivedChats(query, offset).then(page => {
          if (!active) return;
          setChats(page.chats); setHasMore(page.hasMore);
        });
    void request.catch(cause => { if (active) setError(friendlyError(cause, viewing ? "Couldn't load this conversation." : "Couldn't load your archived chats.")); })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [query, offset, viewing, revision, sequence]);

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
    setBusy(true); setError(undefined);
    try {
      await bridgeApi.unarchiveChat(chat.id);
      setNote(`"${chat.title}" returned to chat history. Its checkout was not restored.`);
      setSelected(undefined); setConversation(undefined); setOffset(0); setRevision(value => value + 1);
    } catch (cause) { setError(friendlyError(cause, `Couldn't unarchive "${chat.title}".`)); }
    finally { setBusy(false); }
  };

  const restoreProject = async (project: ArchivedProject) => {
    setBusy(true); setError(undefined);
    try {
      const result = await bridgeApi.unarchiveProject(project.id);
      setNote(unarchiveProjectNote(project.title, result));
      setOffset(0); setRevision(value => value + 1);
    } catch (cause) { setError(friendlyError(cause, `Couldn't restore "${project.title}".`)); }
    finally { setBusy(false); }
  };

  return <SettingsPage title={PAGES.archives.label} description="Your projects and conversations, kept for reference. Unarchive returns a chat to history without restoring its worktree or starting a model.">
    {error && <p role="alert" className="flex flex-wrap items-center gap-2 text-ui text-destructive">{error} <TextButton onClick={() => setRevision(value => value + 1)}>Retry</TextButton></p>}
    {note && <p role="status" className="text-ui text-muted-foreground">{note}</p>}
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
            : <AgentConversation key={viewing?.id} readOnly events={events} onResolve={() => undefined} />}
        </div>
      </SettingsGroup>
      <div className="flex gap-2">
        {sequence > 0 && <GhostButton disabled={loading} onClick={() => { setEvents([]); setSequence(0); }}>Beginning</GhostButton>}
        {moreContent && <GhostButton busy={loading} disabled={loading} onClick={() => setSequence(events[events.length - 1]?.sequence ?? sequence)}>Load more history</GhostButton>}
      </div>
    </> : <>
      <Field type="search" label="Search archived chats" placeholder="Search by chat or project name" width="w-full" value={query} onChange={next => { setQuery(next); setOffset(0); }} />
      {shownProjects.length > 0 && <SettingsGroup label="Projects" note="Restoring a project brings back the chats archived with it. Worktrees are not restored and no model starts.">
        <ul className="divide-y divide-border">
          {shownProjects.map(project => <li key={project.id} className="flex flex-wrap items-center gap-3 p-4">
            <span className="min-w-0 flex-1">
              <span className="block truncate text-ui font-medium text-foreground">{project.title}</span>
              <span className="mt-1 block truncate text-meta text-muted-foreground">{project.chats} {project.chats === 1 ? "chat" : "chats"} · {project.path ? shortPath(project.path) : "No folder"} · {new Date(project.archivedAt).toLocaleDateString()}</span>
            </span>
            <GhostButton disabled={busy} ariaLabel={`Restore project ${project.title}`} onClick={() => void restoreProject(project)}><ArchiveRestore size={14} />Restore</GhostButton>
          </li>)}
        </ul>
      </SettingsGroup>}
      {loading ? <SkeletonRows label="Loading archived chats" rows={4} trailing /> : <SettingsGroup label="Conversations">
        {chats.length === 0 ? <div className="p-8 text-center text-muted-foreground"><Archive size={24} className="mx-auto mb-3" /><p className="text-ui">{query ? "No archived chats match your search." : "No archived chats yet."}</p></div> : <ul className="divide-y divide-border">
          {chats.map(chat => <li key={chat.id} className="flex flex-wrap items-center gap-3 p-4">
            <RowButton size="bare" tone="default" shape="card" onClick={() => { setSelected(chat); readConversation(); setChildrenOffset(0); setChildren([]); setMoreChildren(false); }}><span className="min-w-0 flex-1">
              <span className="block truncate text-ui font-medium text-foreground">{chat.title}</span>
              <span className="mt-1 block text-meta text-muted-foreground">{chat.workspaceTitle ?? "Direct chat"} · {chat.harness} · {new Date(chat.archivedAt).toLocaleDateString()}</span>
            </span></RowButton>
            <GhostButton disabled={busy} ariaLabel={`Unarchive ${chat.title}`} onClick={() => void unarchive(chat)}><ArchiveRestore size={14} />Unarchive</GhostButton>
          </li>)}
        </ul>}
      </SettingsGroup>}
      <div className="flex items-center gap-3">
        {offset > 0 && <GhostButton disabled={loading} onClick={() => setOffset(value => Math.max(0, value - 50))}>Previous</GhostButton>}
        {hasMore && <GhostButton disabled={loading} onClick={() => setOffset(value => value + 50)}>Next page</GhostButton>}
      </div>
      <ClosedTerminals query={query} onOpenTerminal={onOpenTerminal} />
    </>}
  </SettingsPage>;
}
