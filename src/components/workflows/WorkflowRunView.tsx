import { createElement, useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Bell, Check, Circle, ExternalLink, MessageSquare, ShieldCheck, Square, X, type LucideIcon } from "lucide-react";
import { bridgeApi } from "../../api";
import { friendlyError } from "../../errors";
import { openExternalUrl } from "../../externalLinks";
import type { AgentEvent } from "../../types";
import { readWireKind } from "../../transcript/wire";
import type { ForkSessionResult, Workflow, WorkflowRun } from "../../protocol/generated/protocol";
import { RowButton } from "@/components/ui/row";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { HarnessMark } from "../harnessMarks";
import { ScreenHeading } from "../ui/screen";
import { Markdown } from "../Markdown";
import { ACTIVE_RUN_STATUSES, RUN_STATUS_LABEL, formatCost, harnessName, ordinal, relativeTime } from "./format";
import { ErrorNote, Note, RunStatus, errorText, membershipFailureText } from "./parts";
import { SkeletonDot, SkeletonRows } from "@/components/ui/skeleton";
import { useNow } from "../../useNow";

const TRIGGER_LABEL: Record<WorkflowRun["triggerKind"], string> = { manual: "Run now", schedule: "schedule", catch_up: "catch-up", event: "event", chain: "chained" };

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

const STEP_GLYPH: Record<Step["icon"], { icon: LucideIcon; tint: string }> = {
  ok: { icon: Check, tint: "text-foreground/65" },
  denied: { icon: X, tint: "text-foreground/65" },
  ask: { icon: Bell, tint: "text-info" },
  say: { icon: MessageSquare, tint: "text-foreground/65" },
  wait: { icon: Circle, tint: "text-foreground/50" },
};

/** A run's name: when it started. */
export const runTitle = (run: WorkflowRun) => `Run · ${new Date(run.startedAt ?? run.createdAt).toLocaleString([], { dateStyle: "medium", timeStyle: "short" })}`;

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

/**
 * One run, read like a page: how it stands, what it found, its steps, and
 * every call it made. Its actions go in the screen's toolbar (`toolbar`), or
 * beside the title where there is none.
 */
export function WorkflowRunView({ workflow, run, toolbar, onContinue, queuePosition = null, removed = false }: {
  workflow: Workflow;
  run: WorkflowRun;
  toolbar?: HTMLElement | null;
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

  const actions = <>
    {active && <Button variant="ghost" disabled={busy} onClick={() => void act(() => bridgeApi.cancelWorkflowRun(run.id), "Couldn't stop the run.")}><Square aria-hidden="true"/>Stop</Button>}
    {!removed && <Button disabled={busy || !sessionId} onClick={() => void continueInChat()}><MessageSquare aria-hidden="true"/>Continue in chat</Button>}
  </>;

  return <div className="max-w-3xl">
    {toolbar && createPortal(actions, toolbar)}
    <ScreenHeading title={runTitle(run)} description={<span className="flex flex-wrap items-center gap-x-3 gap-y-1"><RunStatus status={run.status}/><span>{meta}</span></span>} action={toolbar === undefined ? actions : undefined}/>
    <div className="space-y-3 empty:hidden">
      {run.event && <Note><p className="text-meta text-foreground/65">{eventCount > 1 ? `Started by ${eventCount} events, first:` : "Started by"}</p>
        <p className="mt-0.5">{run.event.url
          ? <Button variant="link" size="inline" onClick={() => void openExternalUrl(run.event!.url!)}>{run.event.title}<ExternalLink aria-hidden="true"/></Button>
          : run.event.title}</p></Note>}
      {removed && <Note role="status">This workflow is no longer on this Mac, so this run cannot go on or be continued.</Note>}
      {!removed && run.status === "queued" && !run.sessionId && <Note><p>{queuedLine(queuePosition)}</p><p className="mt-0.5 text-meta text-foreground/65">At most a few workflows run at once, so your plan is not spent in one burst. Change it in Workflow settings.</p></Note>}
      {/* A shared run that could not confirm the person is still in the team:
          one plain line, with core's reason (signed out, offline) under it. */}
      {run.failureCode === "membership_unconfirmed" ? <Note><p>{membershipFailureText(workflow.owner)}</p>
        {run.summary && <p className="mt-1 text-meta text-foreground/65">{run.summary}</p>}</Note>
      : run.summary && <div className="pt-1 pb-2"><p className="text-body leading-relaxed whitespace-pre-wrap text-foreground/85 wrap-anywhere">{run.summary}</p>{run.failureCode && <p className="mt-1.5 font-mono text-meta text-foreground/65">{run.failureCode}</p>}
        {run.failureCode === "connector_unavailable" && <Button variant="outline" className="mt-3" onClick={() => void openExternalUrl(CLAUDE_CONNECTORS_URL)}><ExternalLink aria-hidden="true"/>Reconnect in Claude</Button>}</div>}
    </div>
    {stepRows.length > 1 && <section className="mt-7">
      <h2 id="run-steps" className="mb-1 text-body font-semibold">Steps</h2>
      <ol aria-labelledby="run-steps">
        {stepRows.map(row => {
          const reading = row.sessionId !== null && row.sessionId === sessionId;
          const line = <span className="flex min-h-11 w-full min-w-0 items-center gap-4 py-2">
            <span className="grid size-7 shrink-0 place-items-center font-mono text-meta text-foreground/65 tabular-nums"><span className="sr-only">Step </span>{row.index + 1}</span>
            <span className="min-w-0 flex-1">
              <span className="flex flex-wrap items-center gap-x-3 gap-y-0.5">
                <span className={cn("flex items-center gap-2 text-ui text-foreground", reading && "font-medium")}><HarnessMark harness={row.agent} size={13}/>{harnessName(row.agent)}</span>
                <span className="text-meta text-foreground/65">{row.status}</span>
              </span>
              {row.summary && <span className="mt-0.5 block text-meta wrap-anywhere text-foreground/65">{row.summary}</span>}
            </span>
            {row.sessionId && <span className="shrink-0 text-meta text-foreground/65">{reading ? "Shown below" : "Show"}</span>}
          </span>;
          return <li key={row.index} className="border-b border-foreground/8 last:border-0">
            {row.sessionId
              ? <RowButton size="bare" shape="app" tone="plain" aria-pressed={reading} active={reading} onClick={() => setChosen(row.sessionId === run.sessionId ? null : row.sessionId)}>{line}</RowButton>
              : line}
          </li>;
        })}
      </ol>
    </section>}
    <section className="mt-7">
      <h2 className="mb-1 text-body font-semibold">What it did</h2>
      {!run.sessionId && <p className="py-2 text-ui text-foreground/65">{run.status === "skipped" ? "Skipped: another run of this workflow was still going." : run.status === "queued" && !removed ? "It starts when a slot frees." : "This run has not started a conversation."}</p>}
      {sessionId && steps.length === 0 && (active
        ? <SkeletonRows label="Working" rows={3} lead="dot" framed={false} density="menu" />
        : <p className="py-2 text-ui text-foreground/65">Nothing was recorded for this run.</p>)}
      {steps.length > 0 && <ol>{steps.map(step => <li key={step.key} className="flex items-start gap-4 border-b border-foreground/8 py-3 last:border-0">
        <span className="grid size-5 w-7 shrink-0 place-items-center">
          {step.icon === "wait" && active ? <SkeletonDot /> : createElement(STEP_GLYPH[step.icon].icon, { size: 15, strokeWidth: 1.6, "aria-hidden": true, className: STEP_GLYPH[step.icon].tint })}
        </span>
        <div className="min-w-0 flex-1">
          <p className={cn("text-ui wrap-anywhere text-foreground", step.icon === "say" ? "font-medium" : "font-mono text-meta leading-5")}>{step.title}</p>
          {step.icon === "say"
            // What the agent said reads as it would in a chat. It may quote
            // event text written by others, so no rich fences.
            ? <div className="mt-1 text-ui break-words text-foreground/75 [&_.md]:text-ui!"><Markdown text={step.detail} richFences={false}/></div>
            : <p className="mt-0.5 text-meta whitespace-pre-wrap break-words text-foreground/65">{step.detail}</p>}
          {step.pending && !removed && <div className="mt-3 flex flex-wrap gap-1.5">
            <Button variant="outline" disabled={busy} onClick={() => void act(() => bridgeApi.resolveApproval(sessionId!, step.pending!.sequence, "accept"), "Couldn't allow that step.")}><Check aria-hidden="true"/>Allow once</Button>
            <Button variant="ghost" disabled={busy} onClick={() => void act(() => bridgeApi.alwaysAllowWorkflowTool(workflow.id, sessionId!, step.pending!.sequence, step.identity ?? step.title), "Couldn't allow that tool for this workflow.")}><ShieldCheck aria-hidden="true"/>Always allow for this workflow</Button>
            <Button variant="ghost" disabled={busy} onClick={() => void act(() => bridgeApi.resolveApproval(sessionId!, step.pending!.sequence, "decline"), "Couldn't decline that step.")}><X aria-hidden="true"/>Decline</Button>
          </div>}
        </div>
      </li>)}</ol>}
    </section>
    <ErrorNote message={error}/>
    {!removed && <p className="mt-6 text-meta text-foreground/65">This run is read-only. Continue in chat to keep going by hand in a normal chat.</p>}
  </div>;
}
