import { ArrowLeft, Copy, Pause, Pencil, Play, Share2, ShieldCheck, Trash2, X } from "lucide-react";
import type { Project, Workflow, WorkflowRun } from "../../protocol/generated/protocol";
import { Button } from "@/components/ui/button";
import { ScreenHeading } from "../ui/screen";
import { RUN_STATUS_LABEL, relativeTime, runTone, triggerSummary } from "./format";
import { CHIP, Card, Dot, OwnerBadge, Section, StatusChip, ownerLabel } from "./parts";
import { stepFiles, stepServers } from "./WorkflowEditor";
import { RowButton } from "@/components/ui/row";
import { useNow } from "../../useNow";

function duration(run: WorkflowRun): string {
  if (!run.startedAt || !run.finishedAt) return "";
  const seconds = Math.max(0, Math.round((Date.parse(run.finishedAt) - Date.parse(run.startedAt)) / 1000));
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

function runTriggerLabel(run: WorkflowRun): string {
  if (run.triggerKind === "catch_up") return "catch-up";
  if (run.triggerKind === "manual") return run.dryRun ? "dry run" : "Run now";
  if (run.triggerKind === "event") return (run.eventCount ?? 0) > 1 ? `${run.eventCount} events` : run.event?.title ?? "event";
  return "schedule";
}

export function WorkflowDetail({ workflow, runs, projects, nextRunAt, busy, onBack, onRun, onToggle, onApprove, onEdit, onDelete, onOpenRun, onCopy, onShare, onRevoke }: {
  workflow: Workflow;
  runs: WorkflowRun[];
  projects: Project[];
  nextRunAt: string | null;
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
}) {
  const definition = workflow.definition;
  const step = definition.steps[0];
  const stepSummary = definition.steps.length === 1
    ? `${step.harness} · ${step.model}`
    : `${definition.steps.length} steps · ${definition.steps.map(candidate => candidate.harness).join(" → ")}`;
  const project = definition.projectId ? projects.find(candidate => candidate.id === definition.projectId)?.name ?? "missing project" : "No project";
  const now = useNow(60_000);
  // Approval and "always allow" are per person; an older daemon sends neither field.
  const approved = workflow.approvedByMe ?? workflow.approved;
  // Only the person's own grants: a definition's `alwaysAllow` never decides anything.
  const alwaysAllowed = workflow.myAlwaysAllow ?? [];
  // A shared workflow is the team's: approving it is for you only, and no one
  // deletes it here. A member who cannot write it copies it to change it.
  const shared = Boolean(workflow.owner);
  const readOnly = workflow.readOnly === true;
  const status = !approved ? { label: "needs approval", tone: "warn" as const }
    : !workflow.enabled ? { label: workflow.disabledReason === "project_removed" ? "project gone" : "paused", tone: "warn" as const }
    : { label: "active", tone: "ok" as const };
  const next = relativeTime(nextRunAt, now);
  const budget = definition.budget;

  return <div>
    <Button variant="text" size="xs" className="mb-3" onClick={onBack}><ArrowLeft size={12}/>Workflows</Button>
    <ScreenHeading title={definition.name}
      description={<span className="inline-flex flex-wrap items-center gap-2"><OwnerBadge owner={workflow.owner}/><StatusChip label={status.label} tone={status.tone}/><span>{[project, stepSummary, next ? `next run ${next}` : null].filter(Boolean).join(" · ")}</span></span>}
      action={<>
        {!approved && <Button size="xs" disabled={busy} onClick={onApprove}><ShieldCheck size={11}/>{shared ? "Approve for me" : "Approve"}</Button>}
        <Button size="xs" variant={approved ? "default" : "secondary"} disabled={busy || !approved || !workflow.enabled} onClick={() => onRun(false)}><Play size={11}/>Run now</Button>
        <Button size="xs" variant="secondary" disabled={busy || !workflow.enabled} onClick={() => onRun(true)}>Dry run</Button>
        <Button size="xs" variant="secondary" disabled={busy} onClick={onToggle}>{workflow.enabled ? <><Pause size={11}/>Pause</> : <><Play size={11}/>Resume</>}</Button>
        {!readOnly && <Button size="xs" variant="ghost" disabled={busy} onClick={onEdit}><Pencil size={11}/>Edit</Button>}
        {shared && onCopy && <Button size="xs" variant="ghost" disabled={busy} onClick={onCopy}><Copy size={11}/>Copy to personal</Button>}
        {!shared && onShare && <Button size="xs" variant="ghost" disabled={busy} onClick={onShare}><Share2 size={11}/>Share with team</Button>}
        {!readOnly && <Button size="xs" variant="ghost" disabled={busy} onClick={onDelete} aria-label={shared ? "Delete workflow for the team" : "Delete workflow"}><Trash2 size={11}/></Button>}
      </>}/>
    {shared && <p className="mb-4 text-caption text-muted-foreground">
      {`Shared by ${ownerLabel(workflow.owner)}. It runs on your Mac with your connectors, and approving it is for you only.`}
      {readOnly ? " Read-only: copy it to personal to change it." : ""}
    </p>}
    <div className="grid grid-cols-1 gap-5 lg:grid-cols-[minmax(0,1fr)_300px]">
      <Card>
        {definition.steps.length === 1
          ? <Section title="Instructions"><p className="whitespace-pre-wrap text-ui leading-relaxed text-foreground">{step.instructions}</p></Section>
          : <Section title="Steps">
            <ol className="space-y-3">
              {definition.steps.map((candidate, index) => {
                const worktree = stepFiles(definition, index) === "worktree";
                return <li key={index} className="rounded-panel border border-border bg-background/40 p-3">
                  <div className="flex flex-wrap items-center gap-2 text-caption text-muted-foreground">
                    <span className="font-semibold text-foreground">Step {index + 1}</span>
                    <span>{candidate.harness} · {candidate.model}</span>
                    {worktree ? <span className={CHIP}>worktree</span> : stepServers(definition, index).map(server => <span key={server} className={CHIP}>{server}</span>)}
                  </div>
                  <p className="mt-1.5 whitespace-pre-wrap text-ui leading-relaxed text-foreground">{candidate.instructions}</p>
                </li>;
              })}
            </ol>
          </Section>}
        {definition.expectedResult && <Section title="Expected result"><p className="text-meta text-muted-foreground">{definition.expectedResult}</p></Section>}
        <Section title="Last runs">
          {runs.length === 0 && <p className="text-caption text-muted-foreground">No runs yet.</p>}
          <div className="divide-y divide-border">{runs.map(run => <RowButton size="bare" tone="default" shape="card" key={run.id} onClick={() => onOpenRun(run)}><span className="flex w-full flex-wrap items-center gap-x-3 gap-y-0.5 py-2 text-meta">
            <Dot tone={runTone(run.status)}/>
            <span className="w-32 shrink-0 text-foreground">{RUN_STATUS_LABEL[run.status]}</span>
            <span className="w-24 shrink-0 text-muted-foreground">{relativeTime(run.createdAt, now)}</span>
            {/* One unit, so a narrow card drops how it ran, how long and how
                much to a second line together instead of a column at a time. */}
            <span className="flex min-w-56 flex-1 items-center gap-3">
              <span className="min-w-0 flex-1 truncate text-muted-foreground">{runTriggerLabel(run)}</span>
              <span className="w-14 shrink-0 text-right text-muted-foreground">{duration(run)}</span>
              <span className="w-20 shrink-0 text-right font-mono text-muted-foreground">{run.tokens ? `${run.tokens.toLocaleString()} tok` : ""}</span>
            </span>
          </span></RowButton>)}</div>
        </Section>
      </Card>
      <div className="space-y-4">
        <Card><Section title="Trigger">
          <p className="text-ui text-foreground">{triggerSummary(definition.trigger)}</p>
          {definition.trigger.kind === "schedule" && <p className="mt-0.5 font-mono text-caption text-muted-foreground">{definition.trigger.cron} · {definition.trigger.timezone}</p>}
        </Section></Card>
        <Card><Section title="Can use">
          {definition.files === "worktree" && <p className="text-meta text-foreground">Its own worktree of {project}</p>}
          {(definition.grants ?? []).length === 0 && definition.files === "none" && <p className="text-caption text-muted-foreground">No connectors. It can only answer from what it knows.</p>}
          {(definition.grants ?? []).map(grant => <div key={grant.server} className="flex flex-wrap items-center gap-2 py-1 text-meta">
            <span className="font-mono text-foreground">{grant.server}</span>
            {grant.read && <span className={CHIP}>read</span>}
            {grant.write === "ask" && <span className={CHIP}>write · asks</span>}
          </div>)}
          {alwaysAllowed.length > 0 && <div className="mt-2">
            <p className="text-caption text-muted-foreground">Always allowed by you</p>
            <ul className="mt-1">{alwaysAllowed.map(identity => {
              const tool = identity.split("__").pop();
              return <li key={identity} className="flex items-center justify-between gap-2 text-meta">
                <span className="min-w-0 truncate font-mono text-foreground">{tool}</span>
                {onRevoke && <Button variant="destructive-quiet" size="icon-xs" disabled={busy} onClick={() => onRevoke(identity)}
                  tooltip={`Stop always allowing ${tool}`}><X/></Button>}
              </li>;
            })}</ul>
          </div>}
        </Section></Card>
        <Card><Section title="Budget">
          <p className="text-meta text-muted-foreground">{Math.round(budget.maxWallSeconds / 60)} min · {budget.maxToolCalls} tool calls per run</p>
        </Section></Card>
        {(workflow.repoFilePath || workflow.repoFileError) && <Card><Section title="Repo file">
          {workflow.repoFilePath && <>
            <p className="break-all font-mono text-meta text-foreground">{workflow.repoFilePath}</p>
            <p className="mt-1 text-caption text-muted-foreground">Exported to the repository on save.</p>
          </>}
          {workflow.repoFileError && <p role="alert" className="mt-1.5 text-caption text-destructive">Couldn&apos;t export repo file: {workflow.repoFileError}</p>}
        </Section></Card>}
      </div>
    </div>
  </div>;
}
