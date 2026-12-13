import { createElement, type ReactNode } from "react";
import { ChevronRight, Clock3, Copy, Ellipsis, FileCode2, Pause, PencilLine, Play, ScanLine, ShieldCheck, Timer, Trash2, Users, X, Zap, type LucideIcon } from "lucide-react";
import type { Project, Workflow, WorkflowGrant, WorkflowRun } from "../../protocol/generated/protocol";
import { Button } from "@/components/ui/button";
import { MenuItem, MenuPanel, MenuSeparator, useMenuPanel } from "@/components/ui/menu-panel";
import { RowButton } from "@/components/ui/row";
import { cn } from "@/lib/utils";
import { HarnessMark, harnessTintClass } from "../harnessMarks";
import { harnessName, nextRunSentence, runStamp, runStatusLabel, triggerSummary } from "./format";
import { stepFiles, stepServers } from "./WorkflowEditor";
import { RUN_STATUS_GLYPH } from "./glyphs";
import { OwnerBadge, ownerLabel } from "./parts";
import { useNow } from "../../useNow";

export type WorkflowDetailProps = {
  workflow: Workflow;
  runs: WorkflowRun[];
  projects: Project[];
  nextRunAt: string | null;
  estimatedCost?: string | null;
  busy: boolean;
  onBack: () => void;
  onRun: (dryRun: boolean) => void;
  onToggle: () => void;
  onApprove: () => void;
  onEdit: () => void;
  onDelete: () => void;
  onOpenRun: (run: WorkflowRun) => void;
  /** "Copy to personal", offered on a shared workflow. */
  onCopy?: () => void;
  /** "Share with team", offered on a personal workflow when the person is in a team. */
  onShare?: () => void;
  /** Take back one of the person's own "always allow" grants. */
  onRevoke?: (toolIdentity: string) => void;
};

function duration(run: WorkflowRun): string {
  if (!run.startedAt || !run.finishedAt) return "";
  const seconds = Math.max(0, Math.round((Date.parse(run.finishedAt) - Date.parse(run.startedAt)) / 1000));
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

/** How a run started, when it was not its schedule: "Dry run", "Catch-up", the event. */
function runTriggerLabel(run: WorkflowRun): string | null {
  if (run.triggerKind === "catch_up") return "Catch-up";
  if (run.triggerKind === "manual") return run.dryRun ? "Dry run" : "Run now";
  if (run.triggerKind === "event") return (run.eventCount ?? 0) > 1 ? `${run.eventCount} events` : run.event?.title ?? "event";
  return null;
}

/** Approval and "always allow" are per person; an older daemon sends neither field. */
const approvedByMe = (workflow: Workflow) => workflow.approvedByMe ?? workflow.approved;

/** "GitHub · Read", "Notion · Ask before writing", "Slack · Read, ask before writing". */
export function grantLine(grant: WorkflowGrant): string {
  const server = grant.server.replace(/^claude\.ai /, "");
  const asks = grant.write === "ask";
  if (grant.read && asks) return `${server} · Read, ask before writing`;
  if (asks) return `${server} · Ask before writing`;
  return `${server} · ${grant.read ? "Read" : "No access"}`;
}

/** A step's heading and body: the first line names it when the instructions have more than one. */
export function stepText(instructions: string, index: number): { title: string; body: string } {
  const [first, ...rest] = instructions.split("\n");
  const body = rest.join("\n").trim();
  if (body && first.trim() && first.trim().length <= 80) return { title: first.trim(), body };
  return { title: `Step ${index + 1}`, body: instructions.trim() };
}

/**
 * The details toolbar's actions: Dry run, Run now (or Approve first), and the
 * More menu with the rarer ones. A shared workflow is the team's: approving it
 * is for you only, and a member who cannot write it copies it to change it.
 */
export function WorkflowDetailActions({ workflow, busy, onRun, onToggle, onApprove, onEdit, onDelete, onCopy, onShare }: WorkflowDetailProps) {
  const menu = useMenuPanel<HTMLButtonElement>({ width: 208, height: 220, gap: 11 });
  const approved = approvedByMe(workflow);
  const shared = Boolean(workflow.owner);
  const readOnly = workflow.readOnly === true;
  const choose = (action: () => void) => () => { menu.close(); action(); };
  return <>
    <Button variant="toolbar" size="toolbar" disabled={busy || !workflow.enabled} onClick={() => onRun(true)}><ScanLine strokeWidth={1.6}/>Dry run</Button>
    {!approved && <Button variant="toolbar-primary" size="toolbar" disabled={busy} onClick={onApprove}><ShieldCheck strokeWidth={1.6}/>{shared ? "Approve for me" : "Approve"}</Button>}
    <Button variant={approved ? "toolbar-primary" : "toolbar"} size="toolbar" disabled={busy || !approved || !workflow.enabled} onClick={() => onRun(false)}><Play strokeWidth={1.6}/>Run now</Button>
    <Button ref={menu.triggerRef} variant="toolbar" size="icon-toolbar" aria-label="More" tooltip="More" aria-haspopup="menu" aria-expanded={menu.open} onClick={menu.toggle}><Ellipsis strokeWidth={1.6}/></Button>
    <MenuPanel controller={menu} label="Workflow actions" look="app">
      {!readOnly && <MenuItem look="app" label="Edit workflow" leading={<PencilLine size={15} strokeWidth={1.6} aria-hidden="true"/>} disabled={busy} onClick={choose(onEdit)}/>}
      <MenuItem look="app" label={workflow.enabled ? "Pause" : "Resume"} leading={createElement(workflow.enabled ? Pause : Play, { size: 15, strokeWidth: 1.6, "aria-hidden": true })} disabled={busy} onClick={choose(onToggle)}/>
      {!shared && onShare && <MenuItem look="app" label="Share with team" leading={<Users size={15} strokeWidth={1.6} aria-hidden="true"/>} disabled={busy} onClick={choose(onShare)}/>}
      {shared && onCopy && <MenuItem look="app" label="Copy to personal" leading={<Copy size={15} strokeWidth={1.6} aria-hidden="true"/>} disabled={busy} onClick={choose(onCopy)}/>}
      {!readOnly && <>
        <MenuSeparator look="app"/>
        <MenuItem look="app" destructive label="Delete workflow" ariaLabel={shared ? "Delete workflow for the team" : "Delete workflow"} leading={<Trash2 size={15} strokeWidth={1.6} aria-hidden="true"/>} disabled={busy} onClick={choose(onDelete)}/>
      </>}
    </MenuPanel>
  </>;
}

/** The details page under the toolbar: the steps and recent runs, and what the workflow may use. */
export function WorkflowDetail({ workflow, runs, projects, nextRunAt, estimatedCost, busy, onOpenRun, onRevoke }: WorkflowDetailProps) {
  const definition = workflow.definition;
  const project = definition.projectId ? projects.find(candidate => candidate.id === definition.projectId)?.name ?? "missing project" : "No project";
  const now = useNow(60_000);
  const approved = approvedByMe(workflow);
  // Only the person's own grants: a definition's `alwaysAllow` never decides anything.
  const alwaysAllowed = workflow.myAlwaysAllow ?? [];
  const shared = Boolean(workflow.owner);
  const readOnly = workflow.readOnly === true;
  const status = !approved ? { label: "Needs approval", dot: "bg-warning" }
    : !workflow.enabled ? { label: workflow.disabledReason === "project_removed" ? "Project gone" : "Paused", dot: workflow.disabledReason === "project_removed" ? "bg-warning" : "bg-foreground/40" }
    : { label: "Active", dot: "bg-success" };
  const next = approved && workflow.enabled ? nextRunSentence(nextRunAt, now) : null;
  const budget = definition.budget;
  const minutes = Math.round(budget.maxWallSeconds / 60);
  const trigger = definition.trigger;
  const grants = definition.grants ?? [];

  return <div className="wrap-anywhere">
    <header className="mb-5 flex items-center">
      <div className="min-w-0">
        <h1 className="font-display text-title font-semibold tracking-tight text-foreground">{definition.name}</h1>
        <div className="mt-1.5 text-ui text-foreground/70">
          <span className="flex flex-wrap items-center gap-2">
            <span aria-hidden="true" className={cn("size-1.5 shrink-0 rounded-full", status.dot)}/>
            {[status.label, project, next].filter(Boolean).join(" · ")}
            <OwnerBadge owner={workflow.owner}/>
          </span>
        </div>
      </div>
    </header>
    {shared && <p className="-mt-1 mb-5 text-meta text-foreground/65">
      {`Shared by ${ownerLabel(workflow.owner)}. It runs on your Mac with your connectors, and approving it is for you only.`}
      {readOnly ? " Read-only: copy it to personal to change it." : ""}
    </p>}
    <div className="grid grid-cols-1 gap-9 @min-[760px]/main:grid-cols-[minmax(0,1fr)_230px]">
      <div className="min-w-0 pt-2">
        <h2 className="mb-5 text-body font-semibold">Steps</h2>
        <ol>{definition.steps.map((step, index) => {
          const text = stepText(step.instructions, index);
          const access = stepFiles(definition, index) === "worktree" ? "Worktree" : stepServers(definition, index).join(", ");
          return <li key={index} className="relative flex gap-4 pb-6">
            {index < definition.steps.length - 1 && <div aria-hidden="true" className="absolute top-7 bottom-0 left-3.5 border-l border-foreground/12"/>}
            <div className="grid size-7 shrink-0 place-items-center font-mono text-meta text-foreground/65 tabular-nums">{index + 1}</div>
            <div className="min-w-0 flex-1">
              <div className="flex min-h-7 flex-wrap items-center gap-x-4 text-ui font-medium text-foreground">
                <span className="min-w-0">{text.title}</span>
                <span className="ml-auto flex items-center gap-2 text-meta text-foreground/68">
                  <HarnessMark harness={step.harness} size={13} className={harnessTintClass(step.harness) === "text-foreground" ? "text-current" : undefined}/>
                  {`${harnessName(step.harness)} · ${step.model}`}
                </span>
              </div>
              {definition.steps.length > 1 && <p className="text-meta text-foreground/65">{access || "No connectors or files"}</p>}
              <p className="mt-1 max-w-[414px] whitespace-pre-wrap text-body leading-relaxed text-foreground/70">{text.body}</p>
            </div>
          </li>;
        })}</ol>
        {definition.expectedResult && <>
          <h2 className="mt-3 mb-2 text-body font-semibold">Expected result</h2>
          <p className="mb-6 max-w-[414px] text-body leading-relaxed text-foreground/70">{definition.expectedResult}</p>
        </>}
        <h2 className="mt-3 mb-2 text-body font-semibold">Recent runs</h2>
        {runs.length === 0 && <p className="text-ui text-foreground/65">No runs yet.</p>}
        <div>{runs.map(run => {
          const glyph = RUN_STATUS_GLYPH[run.status];
          const how = runTriggerLabel(run);
          return <div key={run.id} className="h-[46px] border-b border-foreground/8 last:border-0"><RowButton size="cells" tone="plain" shape="app" onClick={() => onOpenRun(run)} className="h-full">
            <span className="mr-7 flex shrink-0 items-center gap-2 text-ui text-foreground">{createElement(glyph.icon, { size: 15, strokeWidth: 1.6, "aria-hidden": true, className: cn("shrink-0", glyph.tint) })}{runStatusLabel(run.status)}</span>
            <span className="min-w-0 truncate text-ui text-foreground/70">{runStamp(run.createdAt, now)}{how ? ` · ${how}` : ""}</span>
            <span className="mr-7 ml-auto shrink-0 pl-7 font-mono text-meta text-foreground/68 tabular-nums">{duration(run)}</span>
            <ChevronRight size={15} strokeWidth={1.6} aria-hidden="true" className="shrink-0 text-foreground/50"/>
          </RowButton></div>;
        })}</div>
      </div>
      <div className="h-fit border-foreground/10 @min-[760px]/main:mt-28 @min-[760px]/main:border-l @min-[760px]/main:pl-7">
        {trigger.kind === "schedule"
          ? <Fact icon={Clock3} label="Schedule"><p>{triggerSummary(trigger)}</p><p className="mt-1">{trigger.timezone}</p></Fact>
          : <Fact icon={Zap} label="Trigger"><p>{triggerSummary(trigger)}</p></Fact>}
        <Fact icon={ShieldCheck} label="Access">
          {grants.map(grant => <p key={grant.server} className="mt-1 first:mt-0">{grantLine(grant)}</p>)}
          {definition.files === "worktree" && <p className="mt-1 first:mt-0">Its own worktree of {project}</p>}
          {grants.length === 0 && definition.files === "none" && <p className="text-foreground/70">No connectors. It can only answer from what it knows.</p>}
          {alwaysAllowed.length > 0 && <div className="mt-3">
            <p className="text-meta text-foreground/65">Always allowed by you</p>
            <ul className="mt-1">{alwaysAllowed.map(identity => {
              const tool = identity.split("__").pop();
              return <li key={identity} className="flex items-center justify-between gap-2">
                <span className="min-w-0 truncate font-mono text-meta">{tool}</span>
                {onRevoke && <Button variant="destructive-quiet" size="icon-xs" disabled={busy} onClick={() => onRevoke(identity)}
                  aria-label={`Stop always allowing ${tool}`} tooltip={`Stop always allowing ${tool}`}><X/></Button>}
              </li>;
            })}</ul>
          </div>}
        </Fact>
        <Fact icon={Timer} label="Budget per run">
          <p>{`${minutes} ${minutes === 1 ? "minute" : "minutes"} · ${budget.maxToolCalls} tool calls`}</p>
          {estimatedCost && <p className="mt-1 text-meta text-foreground/65">{estimatedCost}</p>}
        </Fact>
        {(workflow.repoFilePath || workflow.repoFileError) && <Fact icon={FileCode2} label="Repo file">
          {workflow.repoFilePath && <>
            <p className="break-all font-mono text-meta">{workflow.repoFilePath}</p>
            <p className="mt-1 text-meta text-foreground/65">Exported to the repository on save.</p>
          </>}
          {workflow.repoFileError && <p role="alert" className="mt-1.5 text-meta text-destructive">Couldn&apos;t export repo file: {workflow.repoFileError}</p>}
        </Fact>}
      </div>
    </div>
  </div>;
}

/** One fact in the side column: a labelled glyph over its value. */
function Fact({ icon: Icon, label, children }: { icon: LucideIcon; label: string; children: ReactNode }) {
  return <section aria-label={label} className="mb-7 text-ui text-foreground last:mb-0">
    <h3 className="mb-2 flex items-center gap-2 text-meta font-normal text-foreground/68"><Icon size={15} strokeWidth={1.6} aria-hidden="true"/>{label}</h3>
    {children}
  </section>;
}
