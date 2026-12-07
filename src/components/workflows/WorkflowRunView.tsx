import { useCallback, useEffect, useRef, useState } from "react";
import { ArrowLeft, Bell, Check, Circle, ExternalLink, MessageSquare, ShieldCheck, Square, X } from "lucide-react";
import { bridgeApi } from "../../api";
import { friendlyError } from "../../errors";
import { openExternalUrl } from "../../externalLinks";
import type { AgentEvent } from "../../types";
import { readWireKind } from "../../transcript/wire";
import type { ForkSessionResult, Workflow, WorkflowRun } from "../../protocol/generated/protocol";
import { RowButton } from "@/components/ui/row";
import { Button } from "@/components/ui/button";
import { ScreenHeading } from "../ui/screen";
import { Markdown } from "../Markdown";
import { ACTIVE_RUN_STATUSES, RUN_STATUS_LABEL, formatCost, harnessName, ordinal, relativeTime, runTone } from "./format";
import { Card, ErrorNote, StatusChip, errorText, membershipFailureText } from "./parts";
import { SkeletonDot, SkeletonRows } from "@/components/ui/skeleton";
import { useNow } from "../../useNow";

const TRIGGER_LABEL: Record<WorkflowRun["triggerKind"], string> = { manual: "Run now", schedule: "schedule", catch_up: "catch-up", event: "event" };

/** Where a person signs a claude.ai connector back in. */
export const CLAUDE_CONNECTORS_URL = "https://claude.ai/settings/connectors";

/** What a queued run is waiting for, in words. */
export function queuedLine(position: number | null | undefined): string {
  return position ? `Waiting for a free slot: ${ordinal(position)} in line.` : "Waiting for a free slot.";
}

type Step = { key: string; icon: "ok" | "denied" | "ask" | "say" | "wait"; title: string; detail: string; identity?: string; pending?: AgentEvent };

/** `mcp__claude_ai_Slack__slack_send_message` reads as `Slack · slack_send_message`. */
export function toolLabel(identity: string): string {
  const match = /^mcp__(.+?)__(.+)$/.exec(identity);
  if (!match) return identity;
  return `${match[1].replace(/^claude_ai_/, "").replace(/_/g, " ")} · ${match[2]}`;
}

/** What Bridge or the person decided about a write, in words. */
function decisionText(resolution: Record<string, unknown>): string {
  const byWorkflow = resolution.resolvedBy === "workflow";
  const reason = typeof resolution.reason === "string" ? resolution.reason : "";
  if (resolution.decision === "accept") return byWorkflow ? "always allowed for this workflow" : "allowed by you";
  if (byWorkflow && reason.startsWith("dry run")) return "dry run: recorded as a preview, not sent";
  return byWorkflow ? reason || "declined by Bridge" : "declined by you";
}

/** The agent's text without the machine-read result block: the summary shows it. */
function withoutResultBlock(text: string): string {
  return text.replace(/\n?```workflow-result[\s\S]*?```/g, "").trim();
}

/**
 * The run's transcript, reduced to what a person reviewing it needs: one row
 * per tool call (its events share an `itemId`), saying what was decided and
 * whether it ran, and what the agent said.
 */
export function runSteps(events: AgentEvent[], active = true): Step[] {
  const resolutions = new Map<number, Record<string, unknown>>();
  for (const event of events) {
    const kind = readWireKind(event.kind);
    if (kind === "permission.resolved" || kind === "permission.resolving" || kind === "approval.resolved") {
      const data = event.data as Record<string, unknown>;
      const id = Number(data.requestEventId ?? data.eventId);
      if (Number.isFinite(id)) resolutions.set(id, data);
    }
  }
  type Call = Step & { decided?: string; outcome?: "ran" | "failed"; failure?: string };
  const steps: Call[] = [];
  const calls = new Map<string, Call>();
  const call = (event: AgentEvent, identity: string): Call => {
    const key = event.itemId ?? `s${event.sequence}`;
    let found = calls.get(key);
    if (!found) {
      found = { key, icon: "wait", title: toolLabel(identity), identity, detail: "" };
      calls.set(key, found);
      steps.push(found);
    }
    return found;
  };
  for (const event of events) {
    const data = event.data as Record<string, unknown>;
    const kind = readWireKind(event.kind);
    if (kind === "tool.started") {
      call(event, String(data.toolName ?? data.name ?? event.title ?? "tool"));
    } else if (kind === "permission.requested") {
      const current = call(event, String(data.tool_name ?? event.title ?? "tool"));
      const resolution = resolutions.get(event.sequence) ?? (data.resolvedBy ? data : undefined);
      if (resolution) current.decided = decisionText(resolution);
      else if (event.status === "settling" || event.status === "resolved") current.decided = "decided";
      else current.pending = event;
    } else if (kind === "tool.completed" && event.itemId && calls.has(event.itemId)) {
      const current = calls.get(event.itemId)!;
      current.outcome = event.status === "failed" ? "failed" : "ran";
      current.failure = event.text ?? undefined;
    } else if ((kind === "assistant.message" || kind === "message.completed") && (event.role ?? "assistant") === "assistant" && event.text) {
      const text = withoutResultBlock(event.text);
      if (text) steps.push({ key: `m${event.sequence}`, icon: "say", title: "Agent", detail: text });
    }
  }
  return steps.map(({ decided, outcome, failure, ...step }) => {
    if (step.icon === "say") return step;
    if (step.pending) return { ...step, icon: "ask", detail: "write: asking you" };
    if (outcome === "ran") return { ...step, icon: "ok", detail: decided ? `${decided}, then ran` : "ran" };
    if (outcome === "failed" || decided) return { ...step, icon: "denied", detail: decided ?? (failure ? friendlyError(failure, "failed") : "failed") };
    return { ...step, detail: active ? "running" : "did not finish" };
  });
}

/** The most events one replay call returns. */
const REPLAY_PAGE = 1000;
/** A ceiling on pages, so a cursor that stops moving cannot loop forever. */
const MAX_REPLAY_PAGES = 50;

/**
 * Every durable event of a run, oldest first. A long run outgrows one page
 * (a call is several events), and its pending approval and last message are
 * at the end, so a run read only from its first page could never be answered
 * here.
 */
export async function allSessionEvents(sessionId: string): Promise<AgentEvent[]> {
  const events: AgentEvent[] = [];
  let after = 0;
  for (let page = 0; page < MAX_REPLAY_PAGES; page += 1) {
    const batch = await bridgeApi.replaySessionEvents(sessionId, after, REPLAY_PAGE);
    events.push(...batch);
    const last = batch.at(-1)?.sequence;
    if (batch.length < REPLAY_PAGE || last === undefined || last <= after) break;
    after = last;
  }
  return events;
}

/** One row of a multi-step run's step list. */
export type RunStepRow = { index: number; agent: string; status: string; summary: string | null; sessionId: string | null };

/** Every step of a run, started or not, for its step list. */
export function runStepRows(workflow: Workflow, run: WorkflowRun): RunStepRow[] {
  const started = run.steps ?? [];
  const count = Math.max(workflow.definition.steps.length, started.length);
  const active = ACTIVE_RUN_STATUSES.includes(run.status);
  return Array.from({ length: count }, (_, index) => {
    const step = started.find(candidate => candidate.index === index);
    if (step) return { index, agent: step.harness, status: RUN_STATUS_LABEL[step.status], summary: step.summary ?? null, sessionId: step.sessionId };
    return { index, agent: workflow.definition.steps[index]?.harness ?? "", status: active ? "not started yet" : "did not start", summary: null, sessionId: null };
  });
}

export function WorkflowRunView({ workflow, run, onBack, onContinue, queuePosition = null, removed = false }: {
  workflow: Workflow;
  run: WorkflowRun;
  onBack: () => void;
  onContinue: (result: ForkSessionResult) => void;
  /** Its place in line, when it waits for a free slot. */
  queuePosition?: number | null;
  /** The workflow, and so this run, is no longer on this Mac: what is shown
   *  is the last the run was sent, and nothing can act on it. */
  removed?: boolean;
}) {
  const [loaded, setLoaded] = useState<{ sessionId: string; events: AgentEvent[] } | null>(null);
  const request = useRef(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // The step a person chose to read; otherwise the current or last one.
  const [chosen, setChosen] = useState<string | null>(null);
  const active = !removed && ACTIVE_RUN_STATUSES.includes(run.status);
  const sessionId = chosen ?? run.sessionId;
  const stepRows = runStepRows(workflow, run);
  const events = loaded && loaded.sessionId === sessionId ? loaded.events : [];
  const now = useNow(60_000);

  const load = useCallback(async () => {
    const version = ++request.current;
    if (!sessionId) return;
    try {
      const events = await allSessionEvents(sessionId);
      if (version !== request.current) return;
      setLoaded({ sessionId, events });
      setError(null);
    } catch (reason) {
      if (version === request.current) setError(errorText(reason, "Couldn't load this run's steps."));
    }
  }, [sessionId]);

  useEffect(() => {
    // oxlint-disable-next-line react/set-state-in-effect -- load sets state only after an await
    void load();
    return () => { request.current += 1; };
  }, [load, run.status]);
  useEffect(() => {
    if (!active) return;
    const timer = window.setInterval(() => void load(), 2000);
    return () => window.clearInterval(timer);
  }, [active, load]);

  const act = async (work: () => Promise<unknown>, fallback?: string) => {
    setBusy(true);
    setError(null);
    try {
      await work();
      await load();
    } catch (reason) {
      setError(errorText(reason, fallback));
    } finally {
      setBusy(false);
    }
  };

  const continueInChat = () => act(async () => {
    if (!sessionId) throw new Error("This run has no conversation to continue.");
    const forest = await bridgeApi.sessionForest(sessionId);
    const last = [...forest.entries].sort((a, b) => b.sequence - a.sequence)[0];
    if (!last) throw new Error("This run has no conversation to continue.");
    onContinue(await bridgeApi.forkSession(sessionId, last.id, `${workflow.definition.name} (continued)`, null, null, "shared"));
  }, "Couldn't continue this run in a chat.");

  const steps = runSteps(events, active && sessionId === run.sessionId);
  const when = run.startedAt ?? run.createdAt;
  const tokens = run.tokens ? `${run.tokens.toLocaleString()} tokens` : null;
  const cost = formatCost(run.costMicrousd);
  const eventCount = run.eventCount ?? 0;
  const meta = [workflow.definition.projectId ? null : "No project", eventCount > 1 ? `${eventCount} events` : TRIGGER_LABEL[run.triggerKind], run.dryRun ? "dry run" : null,
    run.missedSlots > 0 ? `${run.missedSlots} missed slot${run.missedSlots === 1 ? "" : "s"}` : null, relativeTime(when, now), tokens,
    cost ? `≈ ${cost}` : null, run.quotaUnknown ? "quota unknown" : null].filter(Boolean).join(" · ");

  return <div>
    <Button variant="text" size="xs" className="mb-3" onClick={onBack}><ArrowLeft size={12}/>{workflow.definition.name}</Button>
    <ScreenHeading title={`Run · ${new Date(when).toLocaleString([], { dateStyle: "medium", timeStyle: "short" })}`}
      description={<span className="inline-flex flex-wrap items-center gap-2"><StatusChip label={RUN_STATUS_LABEL[run.status]} tone={runTone(run.status)}/><span>{meta}</span></span>}
      action={<>
        {active && <Button size="xs" variant="ghost" disabled={busy} onClick={() => void act(() => bridgeApi.cancelWorkflowRun(run.id), "Couldn't stop the run.")}><Square size={11}/>Stop</Button>}
        {!removed && <Button size="xs" variant="secondary" disabled={busy || !sessionId} onClick={() => void continueInChat()}><MessageSquare size={11}/>Continue in chat</Button>}
      </>}/>
    {run.event && <Card className="mb-3"><p className="text-caption font-medium text-muted-foreground">{eventCount > 1 ? `Started by ${eventCount} events, first:` : "Started by"}</p>
      <p className="mt-0.5 text-ui text-foreground">{run.event.url
        ? <Button variant="link" size="inline" onClick={() => void openExternalUrl(run.event!.url!)}>{run.event.title}<ExternalLink size={11}/></Button>
        : run.event.title}</p></Card>}
    {removed && <Card className="mb-3"><p role="status" className="text-ui text-foreground">This workflow is no longer on this Mac, so this run cannot go on or be continued.</p></Card>}
    {!removed && run.status === "queued" && !run.sessionId && <Card className="mb-3"><p className="text-ui text-foreground">{queuedLine(queuePosition)}</p><p className="mt-0.5 text-caption text-muted-foreground">At most a few workflows run at once, so your plan is not spent in one burst. Change it in Workflow settings.</p></Card>}
    {/* A shared run that could not confirm the person is still in the team:
        one plain line, with core's reason (signed out, offline) under it. */}
    {run.failureCode === "membership_unconfirmed" ? <Card className="mb-3"><p className="text-ui leading-relaxed text-foreground">{membershipFailureText(workflow.owner)}</p>
      {run.summary && <p className="mt-1 text-caption text-muted-foreground">{run.summary}</p>}</Card>
    : run.summary && <Card className="mb-3"><p className="text-ui leading-relaxed text-foreground">{run.summary}</p>{run.failureCode && <p className="mt-1 font-mono text-caption text-muted-foreground">{run.failureCode}</p>}
      {run.failureCode === "connector_unavailable" && <Button size="xs" variant="secondary" className="mt-2" onClick={() => void openExternalUrl(CLAUDE_CONNECTORS_URL)}><ExternalLink size={11}/>Reconnect in Claude</Button>}</Card>}
    {stepRows.length > 1 && <ol aria-label="Steps" className="mb-3 divide-y divide-border overflow-hidden rounded-panel border border-border">
      {stepRows.map(row => <li key={row.index}>
        <RowButton size="lg" shape="flush" disabled={!row.sessionId} aria-pressed={row.sessionId !== null && row.sessionId === sessionId}
          onClick={() => { if (row.sessionId) setChosen(row.sessionId === run.sessionId ? null : row.sessionId); }}
          active={Boolean(row.sessionId && row.sessionId === sessionId)} className="w-full min-w-0 items-baseline">
          <span className="shrink-0 text-caption font-medium text-muted-foreground">Step {row.index + 1}</span>
          <span className="min-w-0 flex-1">
            <span className="flex flex-wrap items-center gap-2 text-ui text-foreground">{harnessName(row.agent)}<span className="text-caption text-muted-foreground">{row.status}</span></span>
            {row.summary && <span className="mt-0.5 block break-words text-caption text-muted-foreground">{row.summary}</span>}
          </span>
        </RowButton>
      </li>)}
    </ol>}
    <div className="rounded-panel border border-border bg-card px-4 py-2">
      {!run.sessionId && <p className="py-3 text-caption text-muted-foreground">{run.status === "skipped" ? "Skipped: another run of this workflow was still going." : run.status === "queued" && !removed ? "It starts when a slot frees." : "This run has not started a conversation."}</p>}
      {sessionId && steps.length === 0 && (active
        ? <SkeletonRows label="Working" rows={3} lead="dot" framed={false} density="menu" />
        : <p className="py-3 text-caption text-muted-foreground">Nothing was recorded for this run.</p>)}
      <div className="divide-y divide-border">{steps.map(step => <div key={step.key} className="flex items-start gap-3 py-2.5">
        <div className={`mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-md border ${step.icon === "ask" ? "border-foreground text-foreground" : "border-border text-muted-foreground"}`}>
          {step.icon === "ok" ? <Check size={12}/> : step.icon === "denied" ? <X size={12}/> : step.icon === "ask" ? <Bell size={12}/> : step.icon === "wait" ? (active ? <SkeletonDot /> : <Circle size={12}/>) : <MessageSquare size={12}/>}
        </div>
        <div className="min-w-0 flex-1">
          <p className={`${step.icon === "say" ? "font-sans" : "font-mono"} text-meta text-foreground`}>{step.title}</p>
          {step.icon === "say"
            // What the agent said reads as it would in a chat. It may quote
            // event text written by others, so no rich fences.
            ? <div className="mt-0.5 break-words text-caption text-muted-foreground [&_.md]:text-caption!"><Markdown text={step.detail} richFences={false}/></div>
            : <p className="mt-0.5 whitespace-pre-wrap break-words text-caption text-muted-foreground">{step.detail}</p>}
          {step.pending && !removed && <div className="mt-2.5 flex flex-wrap gap-1.5">
            <Button size="xs" disabled={busy} onClick={() => void act(() => bridgeApi.resolveApproval(sessionId!, step.pending!.sequence, "accept"), "Couldn't allow that step.")}><Check size={10}/>Allow once</Button>
            <Button size="xs" variant="secondary" disabled={busy} onClick={() => void act(() => bridgeApi.alwaysAllowWorkflowTool(workflow.id, sessionId!, step.pending!.sequence, step.identity ?? step.title), "Couldn't allow that tool for this workflow.")}><ShieldCheck size={10}/>Always allow for this workflow</Button>
            <Button size="xs" variant="ghost" disabled={busy} onClick={() => void act(() => bridgeApi.resolveApproval(sessionId!, step.pending!.sequence, "decline"), "Couldn't decline that step.")}><X size={10}/>Decline</Button>
          </div>}
        </div>
      </div>)}</div>
    </div>
    <ErrorNote message={error}/>
    {!removed && <p className="mt-3 text-caption text-muted-foreground">This run is read-only. Continue in chat to keep going by hand in a normal chat.</p>}
  </div>;
}
