import { useMemo, useState } from "react";
import { ChevronRight, Search, TerminalSquare } from "lucide-react";
import type { Workspace } from "../types";
import type { TerminalRecord, TerminalSearchHit } from "../terminal/types";
import { isClosedTerminal, terminalActivity, terminalTitle, terminalsByWorkspace, useTerminalHistory, useTerminalSearch } from "../terminal/history";
import { useNow } from "../useNow";
import { chatListTime } from "./sidebarChats";
import { HarnessMark } from "./harnessMarks";
import { cn } from "@/lib/utils";
import { InputGroup, InputGroupAddon, InputGroupInput } from "@/components/ui/input-group";
import { RowButton } from "@/components/ui/row";
import { Tip } from "@/components/ui/tooltip";

/** Agent Fleet's history of coding-agent sessions (Claude, Codex, ...),
 *  grouped by project, the shown project first and open. Plain shells are not
 *  listed. Closed sessions stay, dimmed, until their history is deleted;
 *  opening one reopens it with its saved output. Search looks through saved
 *  output. */
export function TerminalHistoryRail({ workspaces, currentWorkspaceId, chatTitle, onOpen }: {
  workspaces: Workspace[];
  currentWorkspaceId?: string;
  chatTitle?: (chatId: string) => string | undefined;
  onOpen: (record: TerminalRecord) => void;
}) {
  const history = useTerminalHistory();
  const now = useNow(60_000);
  const [query, setQuery] = useState("");
  const searching = query.trim().length >= 2;
  const searchHits = useTerminalSearch(query, searching);
  const hits = useMemo(() => searchHits.filter(hit => hit.record.agentId), [searchHits]);
  // A project is open when it is the shown one, unless the person folded it,
  // or when the person unfolded it.
  const [toggled, setToggled] = useState<ReadonlySet<string>>(new Set());
  const groups = useMemo(() => {
    const byWorkspace = terminalsByWorkspace(history.filter(record => record.agentId));
    const listed = workspaces.filter(workspace => byWorkspace.has(workspace.id));
    return [...listed.filter(w => w.id === currentWorkspaceId), ...listed.filter(w => w.id !== currentWorkspaceId)]
      .map(workspace => ({ workspace, terminals: byWorkspace.get(workspace.id)! }));
  }, [history, workspaces, currentWorkspaceId]);
  const projectTitle = (workspaceId: string) => workspaces.find(w => w.id === workspaceId)?.title;
  const toggle = (id: string) => setToggled(current => {
    const next = new Set(current);
    if (!next.delete(id)) next.add(id);
    return next;
  });
  return <aside aria-label="Agent history" className="flex w-64 shrink-0 flex-col border-r border-border bg-sidebar">
    <div className="flex shrink-0 items-center gap-2 px-3 pt-3 pb-2">
      <InputGroup className="flex-1">
        <InputGroupAddon><Search strokeWidth={1.6} aria-hidden="true" /></InputGroupAddon>
        <InputGroupInput type="text" value={query} onChange={event => setQuery(event.target.value)}
          onKeyDown={event => { if (event.key === "Escape") setQuery(""); }}
          placeholder="Search agent sessions" aria-label="Search agent history" />
      </InputGroup>
    </div>
    <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto px-2 pb-3">
      {searching
        ? <SearchResults hits={hits} now={now} projectTitle={projectTitle} onOpen={onOpen} />
        : groups.length
          ? groups.map(({ workspace, terminals }) => {
            const open = (workspace.id === currentWorkspaceId) !== toggled.has(workspace.id);
            return <section key={workspace.id} aria-label={workspace.title} className="flex flex-col gap-0.5" data-history-project={workspace.id}>
              <RowButton size="sm" tone="plain" aria-expanded={open} onClick={() => toggle(workspace.id)}>
                <ChevronRight size={11} strokeWidth={1.7} className={cn("shrink-0 transition-transform", open && "rotate-90")} aria-hidden="true" />
                <span className="min-w-0 flex-1 truncate font-medium">{workspace.title}</span>
                <span className="shrink-0 tabular-nums text-faint">{terminals.length}</span>
              </RowButton>
              {open && terminals.map(record => <HistoryRow key={record.terminalId} record={record} now={now}
                title={terminalTitle(record)} chatTitle={record.chatId ? chatTitle?.(record.chatId) : undefined} onOpen={() => onOpen(record)} />)}
            </section>;
          })
          : <p className="px-2 py-1 text-caption leading-relaxed text-muted-foreground">No coding agent sessions yet. Closed ones stay here with their output.</p>}
    </div>
  </aside>;
}

function SearchResults({ hits, now, projectTitle, onOpen }: {
  hits: TerminalSearchHit[];
  now: number;
  projectTitle: (workspaceId: string) => string | undefined;
  onOpen: (record: TerminalRecord) => void;
}) {
  if (!hits.length) return <p className="px-2 py-1 text-caption text-muted-foreground">No agent session matches.</p>;
  return <div aria-label="Matching agent sessions" className="flex flex-col gap-0.5">
    {hits.map(({ record, snippet }) => {
      const project = projectTitle(record.workspaceId);
      return <HistoryRow key={`${record.workspaceId}:${record.terminalId}`} record={record} now={now} snippet={snippet || undefined} indent="flat"
        title={project ? `${terminalTitle(record)} · ${project}` : terminalTitle(record)} onOpen={() => onOpen(record)} />;
    })}
  </div>;
}

const INDENT = { group: "pl-6", flat: "pl-2" } as const;

/** One terminal: its icon, title, whether it runs, and when it last moved.
 *  A closed terminal is dimmed; opening it reopens it. */
function HistoryRow({ record, title, now, chatTitle, snippet, indent = "group", onOpen }: {
  record: TerminalRecord;
  indent?: keyof typeof INDENT;
  title: string;
  now: number;
  chatTitle?: string;
  snippet?: string;
  onOpen: () => void;
}) {
  const closed = isClosedTerminal(record);
  const running = record.status === "running";
  const state = running ? "running" : closed ? "closed" : "ended";
  const time = chatListTime(terminalActivity(record), now);
  const tone = closed ? "text-muted-foreground/60" : "text-muted-foreground";
  return <Tip label={`${title} · ${state}${chatTitle ? ` · from ${chatTitle}` : ""}`} side="right">
    <RowButton size="bare" tone="default" onClick={onOpen} data-history-row={record.terminalId} data-terminal-state={state} className="w-full">
      <span className={cn("flex min-h-8 w-full min-w-0 items-center gap-2 py-1 pr-2", INDENT[indent])}>
        {record.agentId
          ? <HarnessMark harness={record.agentId} size={12} className={cn("shrink-0", tone)} />
          : <TerminalSquare size={12} strokeWidth={1.6} className={cn("shrink-0", tone)} aria-hidden="true" />}
        <span className="flex min-w-0 flex-1 flex-col">
          <span className={cn("truncate text-meta", tone)}>{title}</span>
          {snippet && <span className="truncate font-mono text-caption text-faint">{snippet}</span>}
        </span>
        {running && <span className="size-1.5 shrink-0 rounded-full bg-success" aria-label="Running" />}
        {time && <span className="shrink-0 tabular-nums text-caption text-faint">{time}</span>}
      </span>
    </RowButton>
  </Tip>;
}
