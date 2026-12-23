import { useEffect, useState } from "react";
import { Archive, Check, ChevronRight, FolderGit2, PencilLine, Trash2, UserRound } from "lucide-react";
import { Count, SectionHeading } from "@/components/ui/app-page";
import { Button } from "@/components/ui/button";
import { DataGrid, DataGridCell, DataGridHead, DataGridLabel, DataGridOpen, DataGridRow } from "@/components/ui/data-grid";
import { FilterMenu } from "@/components/ui/filter-menu";
import { PaneState } from "@/components/ui/pane";
import { ScreenHeading } from "@/components/ui/screen";
import { SkeletonRows } from "@/components/ui/skeleton";
import { Textarea } from "@/components/ui/textarea";
import { cn } from "@/lib/utils";
import { bridgeApi, MEMORY_PAGE_SIZE } from "../api";
import { friendlyError } from "../errors";
import type { MemoryProject, MemoryRecord } from "../types";
import { ACCOUNT_SCOPE, bodyLength, firstLine, KIND_LABEL, MAX_MEMORY_BODY_CHARS, MemoryDetail, readMemoryPages, ShowMore, type Kind, type MemoryList, type MemoryStatus } from "./MemoryParts";
import { relative } from "./UsageInsights";

type Shelf = Record<MemoryStatus, MemoryList> & { scopeKey: string };
const FIRST_PAGE: Record<MemoryStatus, number> = { active: 0, proposed: 0, expired: 0 };

const itemCount = (count: number) => count === 0 ? "Nothing yet" : count === 1 ? "1 item" : `${count} items`;
const kindLabel = (record: MemoryRecord) => KIND_LABEL[record.kind as Kind] ?? record.kind;

/**
 * What Bridge knows about each repository rather than about the person. The
 * Memory screen reads the projects; this reads the lists of the one shown,
 * again whenever `projects` is read again.
 */
export function ProjectMemories({ projects, onError }: { projects: MemoryProject[] | undefined; onError: (message: string) => void }) {
  const [picked, setPicked] = useState<string | null>(null);
  const [want, setWant] = useState(FIRST_PAGE);
  const [shelf, setShelf] = useState<Shelf>();
  const [openRecord, setOpenRecord] = useState<string | null>(null);
  const [editing, setEditing] = useState<{ id: string; body: string } | null>(null);
  const [showRetired, setShowRetired] = useState(false);
  const [busy, setBusy] = useState(false);
  const project = projects?.find(entry => entry.scopeKey === picked) ?? projects?.[0];
  const scopeKey = project?.scopeKey;

  useEffect(() => {
    if (!scopeKey) return;
    let live = true;
    Promise.all([
      readMemoryPages("active", want.active, undefined, scopeKey),
      readMemoryPages("proposed", want.proposed, undefined, scopeKey),
      readMemoryPages("expired", want.expired, undefined, scopeKey),
    ]).then(([active, proposed, expired]) => {
      if (live) setShelf({ scopeKey, active, proposed, expired });
    }).catch(error => {
      if (live) onError(friendlyError(error, "Couldn't load what Bridge knows about this project."));
    });
    return () => { live = false; };
  }, [scopeKey, projects, want, onError]);

  const act = async (work: () => Promise<unknown>, fallback: string) => {
    setBusy(true);
    try { await work(); }
    catch (error) { onError(friendlyError(error, fallback)); }
    finally { setBusy(false); }
  };
  const moveToPerson = (record: MemoryRecord) => act(() => bridgeApi.moveMemoryRecord(record.id, ACCOUNT_SCOPE), "Couldn't move that memory.");
  const save = () => act(async () => {
    if (!editing) return;
    await bridgeApi.supersedeMemoryRecord(editing.id, editing.body);
    setEditing(null);
    setOpenRecord(null);
  }, "Couldn't save that change.");
  const more = (status: MemoryStatus, list: MemoryList) => list.cursor && <ShowMore
    remaining={list.total - list.records.length}
    loading={want[status] > list.records.length}
    disabled={busy}
    onClick={() => setWant(current => ({ ...current, [status]: list.records.length + MEMORY_PAGE_SIZE }))}
  />;

  if (projects === undefined) return <SkeletonRows label="Loading projects" rows={5} meta={false} trailing />;
  if (!project) return <PaneState icon={FolderGit2} title="No GitHub projects yet">Add a project with a GitHub remote. Bridge then keeps what your chats settle about it here.</PaneState>;

  const shown = shelf?.scopeKey === scopeKey ? shelf : undefined;
  const editedLength = editing ? bodyLength(editing.body) : 0;
  const { active, proposed, expired } = shown ?? {};

  return <div>
    <ScreenHeading title={`What Bridge knows about ${project.name}`} className="mb-2" action={<FilterMenu<string>
      label="Project"
      icon={FolderGit2}
      width={280}
      value={project.scopeKey}
      onChange={next => { setPicked(next); setWant(FIRST_PAGE); setOpenRecord(null); setEditing(null); setShowRetired(false); }}
      options={projects.map(entry => ({ value: entry.scopeKey, label: entry.name, hint: itemCount(entry.active + entry.waiting) }))}
    />} />
    <p className="mb-6 text-meta text-muted-foreground">Decisions, rules and facts about this project. Only chats in it get them, and they stay on this Mac.</p>
    {!active || !proposed || !expired
      ? <SkeletonRows label="Loading project knowledge" rows={5} meta={false} trailing />
      : <>
        {proposed.total > 0 && <section aria-label="Waiting for review" className="mb-9">
          <SectionHeading title="Waiting for review" className="mb-2" />
          <ul className="divide-y divide-foreground/8 border-y border-foreground/8">
            {proposed.records.map(record => <li key={record.id} className="flex flex-wrap items-start gap-3 py-3.5">
              <div className="min-w-0 flex-1 basis-64">
                <p className="whitespace-pre-wrap break-words text-ui leading-relaxed text-foreground">{record.body}</p>
                <p className="mt-1 text-meta text-faint">{kindLabel(record)}{record.supersedes && <> · replaces an earlier version</>}</p>
              </div>
              <div className="flex shrink-0 items-center gap-1">
                {!record.supersedes && <Button variant="ghost" disabled={busy} onClick={() => void moveToPerson(record)}>Move to Memories</Button>}
                <Button variant="ghost" disabled={busy} onClick={() => void act(() => bridgeApi.rejectMemoryRecord(record.id), "Couldn't reject that proposal.")}>Reject</Button>
                <Button disabled={busy} onClick={() => void act(() => bridgeApi.approveMemoryRecord(record.id), "Couldn't approve that proposal.")}><Check aria-hidden="true" />Approve</Button>
              </div>
            </li>)}
          </ul>
          {more("proposed", proposed)}
        </section>}
        {active.total === 0
          ? <PaneState icon={FolderGit2} title="Nothing saved about this project yet">When you settle something about it in a chat, it lands here. You can also move a saved memory here from Memories.</PaneState>
          : <DataGrid label="Saved about this project" columns="grid-cols-[minmax(6rem,1.3fr)_minmax(0,6fr)_24px]">
            <DataGridHead><DataGridLabel>Type</DataGridLabel><DataGridLabel>Memory</DataGridLabel><DataGridLabel srOnly>Details</DataGridLabel></DataGridHead>
            {active.records.map(record => {
              const open = openRecord === record.id;
              return <DataGridRow key={record.id} data-memory={record.id} className="min-h-16">
                <DataGridCell>{kindLabel(record)}</DataGridCell>
                <DataGridCell><DataGridOpen expanded={open} onOpen={() => { setOpenRecord(open ? null : record.id); setEditing(null); }}><span className={cn("font-normal", open ? "sr-only" : "block truncate")}>{record.body}</span></DataGridOpen>
                  {open && <span aria-hidden="true">{firstLine(record.body)}</span>}</DataGridCell>
                <div role="cell" className="flex justify-end"><ChevronRight size={15} strokeWidth={1.6} aria-hidden="true" className={cn("shrink-0 text-foreground/50 transition-transform group-hover/row:text-foreground", open && "rotate-90")} /></div>
                {open && (editing?.id === record.id
                  ? <div className="relative z-10 col-span-full mt-1 pb-3">
                    <Textarea rows={3} aria-label="Edit project memory" value={editing.body} disabled={busy} onChange={event => setEditing({ id: record.id, body: event.target.value })} />
                    <div className="mt-3 flex items-center justify-end gap-2">
                      {editedLength > MAX_MEMORY_BODY_CHARS && <p className="mr-auto text-meta text-destructive">Memories are capped at {MAX_MEMORY_BODY_CHARS} characters.</p>}
                      <Button variant="ghost" disabled={busy} onClick={() => setEditing(null)}>Cancel</Button>
                      <Button disabled={busy || editedLength === 0 || editedLength > MAX_MEMORY_BODY_CHARS} onClick={() => void save()}>Update</Button>
                    </div>
                  </div>
                  : <MemoryDetail record={record} replaced={record.supersedes ? "Replaced or moved from an earlier memory" : undefined} actions={<>
                    <Button variant="outline" aria-label="Move to Memories" disabled={busy} onClick={() => void moveToPerson(record)}><UserRound aria-hidden="true" />Move to Memories</Button>
                    <Button variant="outline" aria-label="Edit" disabled={busy} onClick={() => setEditing({ id: record.id, body: record.body })}><PencilLine aria-hidden="true" />Edit</Button>
                    <Button variant="destructive-ghost" aria-label="Forget" disabled={busy} onClick={() => void act(() => bridgeApi.deleteMemoryRecord(record.id), "Couldn't forget that memory.")}><Trash2 aria-hidden="true" />Forget</Button>
                  </>} />)}
              </DataGridRow>;
            })}
          </DataGrid>}
        {more("active", active)}
        {expired.total > 0 && <section aria-label="Retired project memories" className="mt-5">
          <Button variant="ghost" className="-ml-3" aria-expanded={showRetired} onClick={() => setShowRetired(value => !value)}>
            <Archive aria-hidden="true" />Retired<Count>{expired.total}</Count>
            <ChevronRight aria-hidden="true" className={cn("transition-transform", showRetired && "rotate-90")} />
          </Button>
          {showRetired && <>
            <ul className="mt-2 divide-y divide-foreground/8 border-y border-foreground/8">
              {expired.records.map(record => <li key={record.id} className="flex flex-wrap items-center gap-4 py-3.5">
                <div className="min-w-0 flex-1 basis-64">
                  <p className="whitespace-pre-wrap break-words text-ui leading-relaxed text-foreground/80">{record.body}</p>
                  <p className="mt-1 text-meta text-muted-foreground">{kindLabel(record)}{record.validTo && <> · retired {relative(record.validTo)}</>}</p>
                </div>
                <Button variant="outline" disabled={busy} onClick={() => void act(() => bridgeApi.restoreMemoryRecord(record.id), "Couldn't restore that memory.")}>Restore</Button>
              </li>)}
            </ul>
            {more("expired", expired)}
          </>}
        </section>}
      </>}
  </div>;
}
