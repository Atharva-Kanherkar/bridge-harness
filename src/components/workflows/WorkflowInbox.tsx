import { createElement, useCallback, useEffect, useState } from "react";
import { Check, X } from "lucide-react";
import { bridgeApi } from "../../api";
import { friendlyError } from "../../errors";
import type { WorkflowRun } from "../../protocol/generated/protocol";
import { Button } from "@/components/ui/button";
import { SectionHeading } from "@/components/ui/app-page";
import { Badge } from "@/components/ui/badge";
import { ListRow } from "@/components/ui/list-row";
import { RUN_STATUS_LABEL, relativeTime, runStatusLabel, runTone } from "./format";
import { RUN_STATUS_GLYPH } from "./glyphs";
import { runSteps, toolLabel } from "./WorkflowRunView";
import { Dot, ErrorNote } from "./parts";
import { Skeleton, SkeletonRegion } from "@/components/ui/skeleton";
import { useNow } from "../../useNow";

/** Results newest first; among runs of the same moment, unread first. */
export function orderResults(runs: WorkflowRun[]): WorkflowRun[] {
  return [...runs].sort((a, b) => b.createdAt.localeCompare(a.createdAt) || Number(b.unread) - Number(a.unread));
}

/** The pending write of a run waiting for approval, answerable in place. */
function PendingRow({ run, workflowName, onAnswered, onOpenRun }: { run: WorkflowRun; workflowName: string; onAnswered: () => void; onOpenRun: (run: WorkflowRun) => void }) {
  const [pending, setPending] = useState<{ sequence: number; identity: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (!run.sessionId) return;
    bridgeApi.replaySessionEvents(run.sessionId, 0, 200, true).then(events => {
      const step = runSteps(events).reverse().find(candidate => candidate.pending);
      setPending(step?.pending ? { sequence: step.pending.sequence, identity: step.identity ?? step.title } : null);
    }).catch(reason => setError(friendlyError(reason, "Couldn't load the pending change.")));
  }, [run.sessionId, run.status]);
  const answer = async (work: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await work();
      onAnswered();
    } catch (reason) {
      setError(friendlyError(reason, "Couldn't answer the request. Try again."));
    } finally {
      setBusy(false);
    }
  };
  return <ListRow lead={<RunGlyph run={run}/>} title={`${workflowName} wants to change something`} onOpen={() => onOpenRun(run)} chevron={false}
    description={<>
      {pending ? toolLabel(pending.identity) : <SkeletonRegion label="Loading the request" className="mt-1.5"><Skeleton className="h-2.5 w-40" /></SkeletonRegion>}
      <ErrorNote message={error}/>
    </>}
    end={pending && run.sessionId && <>
      <Button variant="outline" disabled={busy} onClick={() => void answer(() => bridgeApi.resolveApproval(run.sessionId!, pending.sequence, "accept"))}><Check aria-hidden="true"/>Allow once</Button>
      <Button variant="ghost" disabled={busy} onClick={() => void answer(() => bridgeApi.alwaysAllowWorkflowTool(run.workflowId, run.sessionId!, pending.sequence, pending.identity))}>Always allow for this workflow</Button>
      <Button variant="ghost" disabled={busy} onClick={() => void answer(() => bridgeApi.resolveApproval(run.sessionId!, pending.sequence, "decline"))}><X aria-hidden="true"/>Decline</Button>
    </>}/>;
}

function RunGlyph({ run }: { run: WorkflowRun }) {
  const glyph = RUN_STATUS_GLYPH[run.status];
  return createElement(glyph.icon, { size: 17, strokeWidth: 1.6, "aria-hidden": true, className: glyph.tint });
}

/** What started a run, as the inbox says it. */
function startedBy(run: WorkflowRun): string {
  if (run.triggerKind === "chain") return "the workflow before it";
  if (run.triggerKind === "catch_up") return `catch-up for ${run.missedSlots} missed slot${run.missedSlots === 1 ? "" : "s"}`;
  if (run.triggerKind === "manual") return run.dryRun ? "dry run" : "Run now";
  if (run.triggerKind === "event") return (run.eventCount ?? 0) > 1 ? `${run.eventCount} events` : run.event?.title ?? "event";
  return "schedule";
}

export function WorkflowInbox({ runs, names, onOpenRun, onChanged }: {
  runs: WorkflowRun[];
  /** Workflow id to name. */
  names: Map<string, string>;
  onOpenRun: (run: WorkflowRun) => void;
  onChanged: () => void;
}) {
  const now = useNow(60_000);
  const name = useCallback((run: WorkflowRun) => names.get(run.workflowId) ?? "A workflow", [names]);
  const waiting = runs.filter(run => run.status === "waiting_approval" || run.status === "waiting_quota");
  const results = orderResults(runs.filter(run => !["waiting_approval", "waiting_quota", "queued", "running"].includes(run.status)));
  return <div className="mt-6">
    <SectionHeading title="Needs you" count={waiting.length || undefined}/>
    {waiting.length === 0 && <p className="mt-1 text-ui text-foreground/65">Nothing is waiting for you.</p>}
    {waiting.map(run => run.status === "waiting_approval"
      ? <PendingRow key={run.id} run={run} workflowName={name(run)} onAnswered={onChanged} onOpenRun={onOpenRun}/>
      : <ListRow key={run.id} lead={<RunGlyph run={run}/>} title={`${name(run)} is waiting for quota`} description={relativeTime(run.createdAt, now)} onOpen={() => onOpenRun(run)}/>)}
    <SectionHeading title="Results" className="mt-8"/>
    {results.length === 0 && <p className="mt-1 text-ui text-foreground/65">No runs yet.</p>}
    {results.map(run => <ListRow key={run.id} lead={<RunGlyph run={run}/>} title={name(run)} badge={run.unread && <Badge variant="muted">New</Badge>} onOpen={() => onOpenRun(run)}
      description={<>
        {[runStatusLabel(run.status), startedBy(run), relativeTime(run.finishedAt ?? run.createdAt, now), run.tokens ? `${run.tokens.toLocaleString()} tokens` : null].filter(Boolean).join(" · ")}
        {run.summary && <span className="mt-1 line-clamp-2 max-w-3xl leading-relaxed">{run.summary}</span>}
      </>}/>)}
  </div>;
}

/** Mission Control's strip of active workflow runs. */
export const activeWorkflowRuns = (runs: WorkflowRun[]) => runs.filter(run => ["queued", "running", "waiting_approval", "waiting_quota"].includes(run.status));

/** Active runs as chips in Mission Control's board bar. */
export function WorkflowRunsStrip({ runs, names, onOpenRun }: { runs: WorkflowRun[]; names: Map<string, string>; onOpenRun: (run: WorkflowRun) => void }) {
  const active = activeWorkflowRuns(runs);
  if (active.length === 0) return null;
  return <div role="group" aria-label="Workflows running" className="flex min-w-0 items-center gap-1.5 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
    {active.map(run => <Button variant="outline" size="compact" className="max-w-48 shrink-0" key={run.id} onClick={() => onOpenRun(run)}>
      <Dot tone={runTone(run.status)}/><span className="min-w-0 truncate">{names.get(run.workflowId) ?? "Workflow"} · {RUN_STATUS_LABEL[run.status]}</span>
    </Button>)}
  </div>;
}
