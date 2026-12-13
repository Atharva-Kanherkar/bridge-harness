import { createElement } from "react";
import { Pause, Play } from "lucide-react";
import type { WorkflowSummary } from "../../protocol/generated/protocol";
import { Button } from "@/components/ui/button";
import { RowButton } from "@/components/ui/row";
import { cn } from "@/lib/utils";
import { HarnessMark, harnessTintClass } from "../harnessMarks";
import { costLine, harnessName, nextRunLabel, runAgo, runStatusLabel, shortTrigger } from "./format";
import { RUN_STATUS_GLYPH, workflowGlyph } from "./glyphs";
import { OwnerBadge } from "./parts";

/** What the Filter menu narrows the library to. */
export type LibraryFilter = "all" | "needs" | "failed" | "active" | "paused";

export const LIBRARY_FILTERS: ReadonlyArray<{ value: LibraryFilter; label: string }> = [
  { value: "all", label: "All" },
  { value: "needs", label: "Needs you" },
  { value: "failed", label: "Failed" },
  { value: "active", label: "Active" },
  { value: "paused", label: "Paused" },
];

/** Granted connectors Claude says cannot be reached, as "Slack needs sign-in". */
export function connectorTrouble(row: WorkflowSummary): string | null {
  const blocked = (row.connectors ?? []).filter(status => status.state === "needs_sign_in" || status.state === "missing");
  if (blocked.length === 0) return null;
  return blocked.map(status => `${status.server.replace(/^claude\.ai /, "")} ${status.state === "missing" ? "is no longer connected" : "needs sign-in"}`).join(", ");
}

/** A workflow that waits on the person: unapproved, waiting, failed, or cut off from a connector or its repo file. */
export function needsYou(row: WorkflowSummary): boolean {
  const last = row.lastRun?.status;
  return !row.approved || last === "waiting_approval" || last === "failed" || Boolean(connectorTrouble(row)) || Boolean(row.repoFileError);
}

/** Rows a search and a filter keep, in the library's order. */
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

// One grid for the header and every row. Wide: five columns. Below 760 px of
// main the trigger folds under the name; below 540 px each row stacks its
// fields with labels beside a run button.
const GRID = "grid grid-cols-[minmax(0,1fr)_minmax(36px,max-content)] @min-[540px]/main:grid-cols-[minmax(0,1.6fr)_minmax(0,1fr)_minmax(0,1fr)_minmax(36px,max-content)] @min-[760px]/main:grid-cols-[minmax(0,2.3fr)_minmax(0,1.8fr)_minmax(0,1.65fr)_minmax(0,1.3fr)_minmax(36px,max-content)]";
const SUBGRID = "col-span-full grid grid-cols-subgrid";
const HEAD = "mt-4 mb-1 text-meta font-medium text-foreground/65";
const STACKED_LABEL = "mr-2 text-meta text-foreground/65 @min-[540px]/main:hidden";

/**
 * The workflow library: what each workflow is, what starts it, how its last
 * run went and when it runs next, with a run button at the end of the row.
 * The row opens the workflow; the run button and Reconnect never do.
 */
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
  const status = last ? RUN_STATUS_GLYPH[last.status] : null;
  const next = row.disabledReason === "project_removed" && !row.enabled ? { label: "Project gone", paused: true } : nextRunLabel(row, now);
  const trouble = connectorTrouble(row);
  const cost = costLine(row.averageRunCostMicrousd, row.monthlyCostEstimateMicrousd);
  const trigger = `${shortTrigger(row.trigger)}${row.files === "worktree" ? " · worktree" : ""}`;
  return <div role="row"
    className={cn(SUBGRID, "group/row min-h-[68px] animate-row-rise items-center border-b border-foreground/8 py-3 last:border-0 @min-[540px]/main:py-0")}>
    {/* Stretch the name button's hit area across the data columns only.
        Cells stay under the row in the accessibility tree. */}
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
              {/* Marks drawn in page ink take the line's softer ink; tinted ones keep their colour. */}
              <HarnessMark harness={row.harness} size={13} className={harnessTintClass(row.harness) === "text-foreground" ? "text-current" : undefined} />
              <span className="truncate">{`${harnessName(row.harness)} · ${project}${cost ? ` · ${cost}` : ""}`}</span>
            </span>
            <span className="truncate @min-[760px]/main:hidden">{trigger}</span>
          </span>
          {trouble && <span className="mt-1.5 block text-caption text-foreground">{trouble} in Claude.</span>}
          {row.repoFileError && <span role="alert" className="mt-1.5 block text-caption text-destructive">Repo file export failed: {row.repoFileError}</span>}
        </span>
      </span>
      <span role="cell" className="hidden pr-4 text-ui wrap-anywhere text-foreground/70 @min-[760px]/main:block">{trigger}</span>
      <span role="cell" className="mt-1.5 flex items-center pr-4 pl-7.75 @min-[540px]/main:mt-0 @min-[540px]/main:block @min-[540px]/main:pl-0">
        <span className={STACKED_LABEL}>Last run</span>
        {last && status
          ? <span className="block">
            <span className="flex items-center gap-2 text-ui text-foreground">{createElement(status.icon, { size: 15, strokeWidth: 1.6, "aria-hidden": true, className: cn("shrink-0", status.tint) })}{runStatusLabel(last.status)}</span>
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
        ? <Button variant="toolbar-outline" size="toolbar" onClick={onReconnect}>Reconnect</Button>
        : <Button variant="toolbar" size="icon-toolbar" aria-label={`Run ${row.name} now`} tooltip="Run now" disabled={busy || !row.approved || !row.enabled} onClick={onRun}><Play strokeWidth={1.6} /></Button>}
    </span>
  </div>;
}
