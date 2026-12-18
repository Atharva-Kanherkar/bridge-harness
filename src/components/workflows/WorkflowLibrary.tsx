import { createElement } from "react";
import { Pause, Play } from "lucide-react";
import type { WorkflowSummary } from "../../protocol/generated/protocol";
import { Button } from "@/components/ui/button";
import { RowButton } from "@/components/ui/row";
import { cn } from "@/lib/utils";
import { HarnessMark, harnessTintClass } from "../harnessMarks";
import { costLine, harnessName, nextRunLabel, runAgo, shortTrigger } from "./format";
import { workflowGlyph } from "./glyphs";
import { OwnerBadge, RunStatus } from "./parts";

export type LibraryFilter = "all" | "needs" | "failed" | "active" | "paused";

export const LIBRARY_FILTERS: ReadonlyArray<{ value: LibraryFilter; label: string }> = [
  { value: "all", label: "All" },
  { value: "needs", label: "Needs you" },
  { value: "failed", label: "Failed" },
  { value: "active", label: "Active" },
  { value: "paused", label: "Paused" },
];

export function connectorTrouble(row: WorkflowSummary): string | null {
  const blocked = (row.connectors ?? []).filter(status => status.state === "needs_sign_in" || status.state === "missing");
  if (blocked.length === 0) return null;
  return blocked.map(status => `${status.server.replace(/^claude\.ai /, "")} ${status.state === "missing" ? "is no longer connected" : "needs sign-in"}`).join(", ");
}

export function needsYou(row: WorkflowSummary): boolean {
  const last = row.lastRun?.status;
  return !row.approved || last === "waiting_approval" || last === "failed" || Boolean(connectorTrouble(row)) || Boolean(row.repoFileError);
}

export function filterLibrary(rows: readonly WorkflowSummary[], query: string, filter: LibraryFilter): WorkflowSummary[] {
  const needle = query.trim().toLowerCase();
  return rows.filter(row => {
    if (needle && !row.name.toLowerCase().includes(needle)) return false;
    switch (filter) {
      case "all": return true;
      case "needs": return needsYou(row);
      case "failed": return row.lastRun?.status === "failed";
      case "active": return row.approved && row.enabled;
      case "paused": return !row.enabled;
    }
  });
}

const GRID = "grid grid-cols-[minmax(0,1fr)_minmax(36px,max-content)] @min-[540px]/main:grid-cols-[minmax(0,1.6fr)_minmax(0,1fr)_minmax(0,1fr)_minmax(36px,max-content)] @min-[760px]/main:grid-cols-[minmax(0,2.3fr)_minmax(0,1.8fr)_minmax(0,1.65fr)_minmax(0,1.3fr)_minmax(36px,max-content)]";
const SUBGRID = "col-span-full grid grid-cols-subgrid";
const HEAD = "mt-4 mb-1 text-meta font-medium text-foreground/65";
const STACKED_LABEL = "mr-2 text-meta text-foreground/65 @min-[540px]/main:hidden";

export function WorkflowLibrary({ rows, projectName, now, busy, onOpen, onRun, onReconnect }: {
  rows: readonly WorkflowSummary[];
  projectName: ReadonlyMap<string, string>;
  now: number;
  busy: boolean;
  onOpen: (id: string) => void;
  onRun: (id: string) => void;
  onReconnect: () => void;
}) {
  return <div role="table" aria-label="Workflows" className={GRID}>
    <div role="row" className={cn(SUBGRID, "hidden @min-[540px]/main:grid")}>
      <span role="columnheader" className={HEAD}>Workflow</span>
      <span role="columnheader" className={cn(HEAD, "hidden @min-[760px]/main:block")}>Trigger</span>
      <span role="columnheader" className={HEAD}>Last run</span>
      <span role="columnheader" className={HEAD}>Next run</span>
      <span role="columnheader" aria-label="Run" className={HEAD} />
    </div>
    {rows.map(row => <LibraryRow key={row.id} row={row} project={row.projectId ? projectName.get(row.projectId) ?? "missing project" : "No project"} now={now} busy={busy}
      onOpen={() => onOpen(row.id)} onRun={() => onRun(row.id)} onReconnect={onReconnect} />)}
  </div>;
}

function LibraryRow({ row, project, now, busy, onOpen, onRun, onReconnect }: {
  row: WorkflowSummary;
  project: string;
  now: number;
  busy: boolean;
  onOpen: () => void;
  onRun: () => void;
  onReconnect: () => void;
}) {
  const last = row.lastRun;
  const next = row.disabledReason === "project_removed" && !row.enabled ? { label: "Project gone", paused: true } : nextRunLabel(row, now);
  const trouble = connectorTrouble(row);
  const cost = costLine(row.averageRunCostMicrousd, row.monthlyCostEstimateMicrousd);
  const trigger = `${shortTrigger(row.trigger)}${row.files === "worktree" ? " · worktree" : ""}`;
  return <div role="row"
    className={cn(SUBGRID, "group/row min-h-[68px] animate-row-rise items-center border-b border-foreground/8 py-3 last:border-0 @min-[540px]/main:py-0")}>
    <div role="presentation"
      className="relative col-span-1 flex min-w-0 flex-col items-start self-stretch @min-[540px]/main:col-span-3 @min-[540px]/main:grid @min-[540px]/main:grid-cols-subgrid @min-[540px]/main:items-center @min-[760px]/main:col-span-4">
      <span role="cell" className="flex w-full min-w-0 items-center gap-3.5 pr-4 wrap-anywhere text-foreground">
        {createElement(workflowGlyph(row), { size: 17, strokeWidth: 1.6, "aria-hidden": true, className: "shrink-0 text-foreground/68 transition-colors group-hover/row:text-foreground" })}
        <span className="min-w-0">
          <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
            <RowButton size="stretched" tone="default" shape="app" onClick={onOpen}>{row.name}</RowButton>
            <OwnerBadge owner={row.owner} />
          </span>
          <span className="mt-1 flex min-w-0 items-center gap-1.5 text-meta text-foreground/65">
            <span className="hidden min-w-0 items-center gap-1.5 @min-[760px]/main:flex">
              <HarnessMark harness={row.harness} size={13} className={harnessTintClass(row.harness) === "text-foreground" ? "text-current" : undefined} />
              <span className="truncate">{`${harnessName(row.harness)} · ${project}${cost ? ` · ${cost}` : ""}`}</span>
            </span>
            <span className="truncate @min-[760px]/main:hidden">{trigger}</span>
          </span>
          {trouble && <span className="mt-1.5 block text-meta text-foreground">{trouble} in Claude.</span>}
          {row.repoFileError && <span role="alert" className="mt-1.5 block text-meta text-destructive">Repo file export failed: {row.repoFileError}</span>}
        </span>
      </span>
      <span role="cell" className="hidden pr-4 text-ui wrap-anywhere text-foreground/70 @min-[760px]/main:block">{trigger}</span>
      <span role="cell" className="mt-1.5 flex items-center pr-4 pl-7.75 @min-[540px]/main:mt-0 @min-[540px]/main:block @min-[540px]/main:pl-0">
        <span className={STACKED_LABEL}>Last run</span>
        {last
          ? <span className="block">
            <RunStatus status={last.status} />
            <span className="mt-1 hidden pl-5.75 text-meta text-foreground/65 @min-[540px]/main:block">{runAgo(last.createdAt, now)}</span>
          </span>
          : <span className="text-ui text-foreground/65">Never run</span>}
      </span>
      <span role="cell" className="mt-1 flex items-center pr-4 pl-7.75 text-ui text-foreground/70 @min-[540px]/main:mt-0 @min-[540px]/main:pl-0">
        <span className={STACKED_LABEL}>Next run</span>
        {next.paused && <Pause size={13} strokeWidth={1.6} aria-hidden="true" className="mr-1 shrink-0" />}{next.label}
      </span>
    </div>
    <span role="cell" className="flex items-center justify-end @min-[540px]/main:justify-start">
      {trouble
        ? <Button variant="outline" onClick={onReconnect}>Reconnect</Button>
        : <Button variant="ghost" size="icon" aria-label={`Run ${row.name} now`} tooltip="Run now" disabled={busy || !row.approved || !row.enabled} onClick={onRun}><Play strokeWidth={1.6} /></Button>}
    </span>
  </div>;
}
