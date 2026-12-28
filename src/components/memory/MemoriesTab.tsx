import { useState, type ReactNode } from "react";
import { FolderGit2, ListFilter, Plus, SearchX } from "lucide-react";
import { APP_GLYPHS } from "../../apps/registry";
import { Alert, AlertAction, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { DisclosureRow } from "@/components/ui/disclosure";
import { FilterMenu } from "@/components/ui/filter-menu";
import { MoreMenu } from "@/components/ui/more-menu";
import { PaneState } from "@/components/ui/pane";
import { ScreenHeading } from "@/components/ui/screen";
import type { RailGroup } from "@/components/ui/section-rail";
import { SkeletonRows } from "@/components/ui/skeleton";
import { MEMORY_PAGE_SIZE } from "../../api";
import type { MemoryRecord } from "../../types";
import type { Undo } from "../../useUndo";
import { MemoryCleanup } from "../MemoryCleanup";
import { Answer, MemoryRow, rowMeta } from "./MemoryRow";
import { count, day, groupBySource, KINDS, kindPlural, rowKey } from "./model";
import { NoRows, RowGroup, Sections } from "./sections";
import { ChatName } from "./story";
import type { Shelf, useMemoryData } from "./useMemoryData";

/** `topic:<id>` for a topic; a project's section is its own `project:` scope. */
export type MemorySection = "learned" | "new-chats" | "waiting" | "retired" | "projects" | `topic:${string}` | `project:${string}`;

/** The chats whose memories are listed before "Show more". */
const CHAT_PAGE = 12;

export function MemoriesTab({ memory, shelves, undo, section, onSection, query, openId, busy, onQuery, onAdd, onAnswer, onRestore, onUseMemory, onError }: {
  memory: ReturnType<typeof useMemoryData>;
  shelves: Record<string, Shelf>;
  undo: Undo;
  section: MemorySection;
  onSection: (section: MemorySection) => void;
  query: string;
  onQuery: (query: string) => void;
  openId: string | null;
  busy: boolean;
  onAdd: () => void;
  onAnswer: (records: readonly MemoryRecord[], keep: boolean) => void;
  onRestore: (record: MemoryRecord) => void;
  onUseMemory: () => void;
  onError: (message: string) => void;
}) {
  const { data, topics, sources, suggestions } = memory;
  const [kind, setKind] = useState("all");
  const [chatsShown, setChatsShown] = useState(CHAT_PAGE);
  const [showRetired, setShowRetired] = useState(false);

  const here = (records: readonly MemoryRecord[]) => records.filter(record => !undo.hidden.has(rowKey(record)));
  const active = data.active?.records;
  const waiting = data.proposed?.records ?? [];
  const byId = new Map([...(active ?? []), ...waiting].map(record => [record.id, record]));
  const usesOf = new Map((data.stats?.perRecord ?? []).map(stat => [stat.id, stat.recalls]));
  const projects = data.projects ?? [];
  const waitingIn = (scopeKey: string, listed: number) => shelves[scopeKey] ? here(shelves[scopeKey].proposed.records).length : listed;
  const kept = projects.filter(project => project.active + project.waiting + project.retired > 0);
  const inTopic = (topic: { records: readonly { id: string }[] }) => topic.records.flatMap(({ id }) => byId.get(id) ?? []);
  const shownTopics = topics.filter(topic => inTopic(topic).length > 0);
  const waitingTotal = here(waiting).length + projects.reduce((sum, project) => sum + waitingIn(project.scopeKey, project.waiting), 0);

  const groups: RailGroup<MemorySection>[] = [
    { items: [
      { value: "learned", label: "Learned from chats", count: active && here(active).length },
      { value: "new-chats", label: "New chats know", count: data.newChat?.items.length },
      { value: "waiting", label: "Waiting for you", count: waitingTotal },
    ] },
    ...(shownTopics.length > 0 ? [{ label: "About you", items: shownTopics.map(topic => ({ value: `topic:${topic.id}` as const, label: topic.name, count: here(inTopic(topic)).length })) }] : []),
    { label: "About your projects", items: kept.length > 0
      ? kept.map(project => ({ value: project.scopeKey as MemorySection, label: project.name, count: shelves[project.scopeKey] ? here(shelves[project.scopeKey].active.records).length + waitingIn(project.scopeKey, 0) : project.active + project.waiting }))
      : [{ value: "projects", label: "Your projects" }] },
    { items: [{ value: "retired", label: "Retired", count: data.retired?.total }] },
  ];
  // A topic or project can go while it is on screen.
  const current = groups.some(group => group.items.some(item => item.value === section)) || (section.startsWith("topic:") && !active) ? section : "learned";

  const from = (record: MemoryRecord) => record.sourceSessionId ? sources.get(record.sourceSessionId)?.title : undefined;
  const row = (record: MemoryRecord, named: boolean) => <MemoryRow key={record.id} record={record}
    meta={rowMeta(record, { from: named ? from(record) : undefined, uses: usesOf.get(record.id), sure: record.status === "proposed" })}
    end={record.status === "proposed" ? <Answer record={record} disabled={busy} onAnswer={keep => onAnswer([record], keep)} />
      : record.status === "expired" ? <Button variant="outline" size="compact" disabled={busy} onClick={() => onRestore(record)}>Restore</Button> : undefined} />;
  const rememberAll = (records: readonly MemoryRecord[]) => here(records).length > 1
    && <Button variant="ghost" size="compact" disabled={busy} className="-mr-2 shrink-0" onClick={() => onAnswer(here(records), true)}>Remember all {here(records).length}</Button>;
  const waitingGroup = (records: readonly MemoryRecord[]) => records.length > 0
    && <RowGroup title="Waiting for you" open={here(records).length > 0} action={rememberAll(records)}>{records.map(record => row(record, true))}</RowGroup>;

  if (query.trim()) {
    const words = query.trim().toLowerCase();
    const listed = [...(active ?? []), ...waiting, ...projects.flatMap(project => [...(shelves[project.scopeKey]?.active.records ?? []), ...(shelves[project.scopeKey]?.proposed.records ?? [])])];
    const found = listed.filter(record => `${record.body}\n${from(record) ?? ""}`.toLowerCase().includes(words));
    return <Sections label="Memory sections" groups={groups} value={current} onChange={next => { onQuery(""); onSection(next); }}>
      <ScreenHeading title={found.length === 0 ? "Nothing matches" : `${count(here(found).length, "memory", "memories")} for “${query.trim()}”`} description="Searches what Bridge remembers and the names of your chats." />
      {found.length === 0
        ? <PaneState plain icon={SearchX} title="No memories match your search" action={<Button variant="outline" onClick={() => onQuery("")}>Show all memories</Button>}>Try another word.</PaneState>
        : <div className="border-t border-foreground/8">{found.map(record => row(record, true))}</div>}
    </Sections>;
  }

  const kindFilter = <FilterMenu label="Filter by type" icon={ListFilter} value={kind} onChange={setKind}
    options={[{ value: "all", label: "All types" }, ...KINDS.map(item => ({ value: item as string, label: kindPlural(item) }))]} />;
  const ofKind = (records: readonly MemoryRecord[]) => kind === "all" ? records : records.filter(record => record.kind === kind);
  const noneOfKind = <PaneState plain icon={ListFilter} title={`No ${kindPlural(kind).toLowerCase()} here`} action={<Button variant="outline" onClick={() => setKind("all")}>Show all types</Button>} />;
  const loading = <div data-testid="memory-loading"><SkeletonRows label="Loading memories" rows={6} density="flush" /></div>;
  const lost = (label: string): ReactNode => <SkeletonRows label={label} rows={5} density="flush" />;

  const learned = () => {
    if (!active) return loading;
    if (active.length === 0) return <PaneState plain icon={APP_GLYPHS.memory} title="Nothing remembered yet" action={<Button variant="outline" onClick={onAdd}><Plus aria-hidden="true" />Add a memory</Button>}>Tell an agent how you like things, or add one yourself. Bridge keeps it for every chat after.</PaneState>;
    const chats = groupBySource(ofKind(active), sources);
    if (chats.length === 0) return noneOfKind;
    // A memory opened from another tab is always listed.
    const opened = chats.findIndex(group => group.records.some(record => record.id === openId));
    const shown = Math.max(chatsShown, opened + 1);
    return <>
      {chats.slice(0, shown).map((group, index) => <RowGroup key={group.key} index={index} name={group.title} note={group.at && day(group.at)} open={here(group.records).length > 0}
        title={group.chat ? <ChatName heading chat={group.chat} /> : group.title}>
        {group.records.map(record => row(record, false))}
      </RowGroup>)}
      {chats.length > shown && <Button variant="ghost" className="-ml-3" onClick={() => setChatsShown(shown + CHAT_PAGE)}>Show {Math.min(CHAT_PAGE, chats.length - shown)} more</Button>}
    </>;
  };

  const newChats = () => {
    const known = data.newChat;
    if (!known) return lost("Checking what a new chat knows");
    if (!known.enabled) return <PaneState plain icon={APP_GLYPHS.memory} title="New chats start without your memories" action={<Button variant="outline" disabled={busy} onClick={onUseMemory}>Turn on</Button>}>Memory is off for new chats. What Bridge remembers stays here.</PaneState>;
    const used = Math.min(100, Math.round((known.charsUsed / Math.max(known.charsMax, 1)) * 100));
    return <>
      <div className="mb-6">
        <div role="meter" aria-label="Room used in a new chat" aria-valuenow={used} aria-valuemin={0} aria-valuemax={100} className="h-1 overflow-hidden rounded-full bg-foreground/10">
          <div className="h-full origin-left rounded-full bg-foreground/60 motion-safe:animate-meter-fill" style={{ width: `${used}%` }} />
        </div>
        <p className="mt-2 text-meta text-foreground/65 tabular-nums">{known.charsUsed.toLocaleString()} of {known.charsMax.toLocaleString()} characters{known.leftOut > 0 && `. ${count(known.leftOut, "memory", "memories")} did not fit`}</p>
      </div>
      {known.items.length === 0 ? <NoRows>There is nothing to tell a new chat yet.</NoRows>
        : <div className="border-t border-foreground/8">{known.items.map(item => {
          const record = byId.get(item.recordId);
          return record ? row(record, true) : <DisclosureRow key={item.recordId} title={item.body} />;
        })}</div>}
    </>;
  };

  const everyWaiting = [...waiting, ...projects.flatMap(project => shelves[project.scopeKey]?.proposed.records ?? [])];
  const waitingLists = () => {
    if (!data.proposed) return lost("Loading what is waiting");
    const sorted = new Set(topics.flatMap(topic => topic.records.map(record => record.id)));
    const unsorted = waiting.filter(record => !sorted.has(record.id));
    const lists = [
      ...topics.map(topic => ({ key: topic.id, title: topic.name, records: waiting.filter(record => topic.records.some(({ id }) => id === record.id)) })),
      { key: "new", title: topics.length > 0 ? "Not sorted yet" : "From your chats", records: unsorted },
      ...projects.map(project => ({ key: project.scopeKey, title: project.name, records: shelves[project.scopeKey]?.proposed.records ?? [] })),
    ].filter(list => list.records.length > 0);
    return lists.length === 0 || waitingTotal === 0 ? <NoRows>You have answered everything.</NoRows>
      : lists.map((list, index) => <RowGroup key={list.key} index={index} title={list.title} open={here(list.records).length > 0} action={rememberAll(list.records)} note={here(list.records).length}>
        {list.records.map(record => row(record, true))}
      </RowGroup>);
  };
  const days = data.retention?.proposalTtlDays ?? 7;
  const crowded = data.retention && data.retention.heldProposals >= data.retention.maxProposals * 0.8;

  const project = kept.find(entry => entry.scopeKey === current);
  const topic = shownTopics.find(entry => `topic:${entry.id}` === current);
  const shelf = project && shelves[project.scopeKey];

  const body = () => {
    if (current === "new-chats") return <>
      <ScreenHeading title="What a new chat already knows" description={data.newChat?.enabled
        ? `Every new chat gets ${data.newChat.items.length === active?.length ? "these" : `these ${data.newChat.items.length} of your ${active?.length ?? 0}`} memories before your first message, the most useful first.`
        : "What Bridge tells a chat before your first message."} />
      {newChats()}
    </>;
    if (current === "waiting") return <>
      <ScreenHeading title={waitingTotal > 0 || !data.proposed ? "Should Bridge remember these?" : "Nothing is waiting"}
        description={waitingTotal > 0
          ? <>Bridge heard these in your chats and wasn't sure. Anything you leave goes away after {days} days.{crowded && ` ${data.retention!.heldProposals} of ${data.retention!.maxProposals} places are taken; when they are full, Bridge stops looking for new ones.`}</>
          : "When Bridge isn't sure about something, it asks you here."}
        action={waitingTotal > 1 && <MoreMenu label="Answer all" tone="secondary" width={240} actions={[
          { label: `Remember all ${waitingTotal}`, disabled: busy, onSelect: () => onAnswer(here(everyWaiting), true) },
          { label: `Say no to all ${waitingTotal}`, destructive: true, disabled: busy, onSelect: () => onAnswer(here(everyWaiting), false) },
        ]} />} />
      {waitingLists()}
    </>;
    if (current === "retired") return <>
      <ScreenHeading title="Retired" description="Memories that ran out or went unused. No chat gets them until you restore one." />
      {!data.retired ? lost("Loading retired memories")
        : data.retired.records.length === 0 ? <NoRows>Nothing is retired.</NoRows>
        : <>
          <div className="border-t border-foreground/8">{data.retired.records.map(record => row(record, true))}</div>
          {data.retired.more && <Button variant="ghost" className="mt-2 -ml-3" loading={memory.readingRetired} disabled={memory.readingRetired} onClick={memory.moreRetired}>Show {Math.min(MEMORY_PAGE_SIZE, data.retired.total - data.retired.records.length)} more</Button>}
        </>}
    </>;
    if (current === "projects") return <>
      <ScreenHeading title="Your projects" description="Decisions, rules and facts about one project. Only its chats know them." />
      {projects.length === 0
        ? <PaneState plain icon={FolderGit2} title="No GitHub projects yet">Add a project with a GitHub remote. Bridge then keeps what your chats settle about it here.</PaneState>
        : <NoRows>Nothing yet. When you settle something about a project in a chat, it lands here. You can also move a memory to a project.</NoRows>}
    </>;
    if (project) return <>
      <ScreenHeading title={project.name} description="Only chats in this project know these, and they stay on this Mac." action={kindFilter} />
      {!shelf ? lost("Loading project knowledge") : <>
        {waitingGroup(shelf.proposed.records)}
        {shelf.active.records.length === 0 ? <NoRows>Nothing saved about this project yet.</NoRows>
          : ofKind(shelf.active.records).length === 0 ? noneOfKind
          : <div className="border-t border-foreground/8">{ofKind(shelf.active.records).map(record => row(record, true))}</div>}
        {shelf.retired.records.length > 0 && <div className="mt-6"><DisclosureRow title="Retired" meta={count(shelf.retired.records.length, "memory", "memories")} open={showRetired} onToggle={() => setShowRetired(shown => !shown)}>
          {shelf.retired.records.map(record => row(record, true))}
        </DisclosureRow></div>}
      </>}
    </>;
    if (topic) {
      const records = inTopic(topic);
      const saved = ofKind(records.filter(record => record.status === "active"));
      return <>
        <ScreenHeading title={topic.name} description={topic.summary || undefined} action={kindFilter} />
        {waitingGroup(records.filter(record => record.status === "proposed"))}
        {saved.length > 0 ? <div className="border-t border-foreground/8">{saved.map(record => row(record, true))}</div> : kind !== "all" && noneOfKind}
      </>;
    }
    return <>
      <ScreenHeading title="What Bridge learned from your chats" description="You say it once. Bridge remembers it, and later chats already know it." action={active && active.length > 0 && kindFilter} />
      <MemoryCleanup found={suggestions} onError={onError} />
      {learned()}
    </>;
  };

  const full = data.budget !== undefined && data.budget.held >= data.budget.max;
  return <Sections label="Memory sections" groups={groups} value={current} onChange={onSection}>
    {full && <Alert role="status" variant="warning" className="mb-7">
      <AlertTitle>Memory is full</AlertTitle>
      <AlertDescription>Bridge holds {data.budget!.held} of {data.budget!.max} memories, so it can't save another one. Forget some you no longer need, or let unused ones retire.</AlertDescription>
      {current !== "learned" && <AlertAction><Button variant="ghost" onClick={() => onSection("learned")}>Show memories</Button></AlertAction>}
    </Alert>}
    {body()}
  </Sections>;
}
