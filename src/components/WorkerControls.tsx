import { ChevronRight } from "lucide-react";
import type { BridgeEvent, Session, WorkerRuntimeRecord } from "../types";

export function canStopWorker(session: Session, runtime?: WorkerRuntimeRecord): boolean {
  return !session.endedAt && !["completed", "cancelled", "stopped"].includes(runtime?.lifecycleState ?? session.status);
}

/** The typed result facts worth showing once a worker has reported. */
export type ReportedResult = {
  status?: string;
  summary?: string;
  filesChanged: string[];
  tests: { command: string; status: string }[];
  /** What the worker chose, what could go wrong, and what it left undone. */
  decisions: string[];
  risks: string[];
  remainingWork: string[];
  /** The host's next action for this result, as the wire names it. Only a suggested role or task is the worker's own suggestion. */
  suggestedNextAction?: string;
  suggestedRole?: string;
  suggestedTask?: string;
};

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.flatMap(entry => typeof entry === "string" && entry.trim() ? [entry.trim()] : []) : [];
}

function testList(value: unknown): { command: string; status: string }[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap(entry => {
    if (!entry || typeof entry !== "object") return [];
    const record = entry as Record<string, unknown>;
    return typeof record.command === "string" ? [{ command: record.command, status: typeof record.status === "string" ? record.status : "unknown" }] : [];
  });
}

/// A worker's result, once it has reported and not before: a `lastResult`
/// left from a previous run is not this run's outcome.
export function reportedResult(resultStatus: string | undefined, lastResult: WorkerRuntimeRecord["lastResult"] | undefined): ReportedResult | undefined {
  const last = resultStatus === "reported" ? lastResult : null;
  if (!last) return undefined;
  return {
    status: typeof last.status === "string" ? last.status : undefined,
    summary: text(last.summary),
    filesChanged: stringList(last.filesChanged),
    tests: testList(last.tests),
    decisions: stringList(last.decisions),
    risks: stringList(last.risks),
    remainingWork: stringList(last.remainingWork),
    suggestedNextAction: text(last.suggestedNextAction),
    suggestedRole: text(last.suggestedRole),
    suggestedTask: text(last.suggestedTask),
  };
}

export function workerClock(session: Session, runtime: WorkerRuntimeRecord | undefined, now: number): number {
  const end = session.endedAt ?? (runtime?.resultStatus === "reported" ? runtime.updatedAt : undefined);
  return end && Number.isFinite(Date.parse(end)) ? Date.parse(end) : now;
}

const DIAGNOSTICS: Record<string, string> = {
  "worker.route.selected": "Why this route",
  "worktree.dependencies": "Dependency installation",
  "worker.retry.declined": "Retry declined",
  "worker.retry.scheduled": "Retry scheduled",
  "router.harness_substituted": "Harness changed",
  "router.harness_quota_exhausted": "Provider limit reached",
  "router.no_eligible_route": "No eligible route",
  "capability.harness_disabled": "Harness disabled",
  "delegation.steer.refused": "Guidance refused",
  "delegation.steer.undeliverable": "Guidance not delivered",
};

export function workerDiagnostics(reasons: BridgeEvent[], sessionId: string) {
  return reasons.filter(reason => reason.entityId === sessionId && DIAGNOSTICS[reason.kind])
    .sort((a, b) => b.id - a.id).slice(0, 8)
    .map(reason => ({ ...reason, label: DIAGNOSTICS[reason.kind] }));
}

export function WorkerDiagnostics({ reasons, sessionId }: { reasons: BridgeEvent[]; sessionId: string }) {
  const diagnostics = workerDiagnostics(reasons, sessionId);
  if (!diagnostics.length) return null;
  // A quiet disclosure, drawn like the transcript's own: a chevron instead of
  // the browser's triangle, and the newest reason with a count beside it.
  return <details data-worker-diagnostics className="group min-w-0 [&_summary::-webkit-details-marker]:hidden">
    <summary className="flex min-h-7 cursor-pointer list-none items-center gap-1.5 text-meta text-muted-foreground transition-colors hover:text-foreground">
      <ChevronRight size={12} className="shrink-0 transition-transform group-open:rotate-90" aria-hidden="true" />
      <span className="min-w-0 truncate font-medium text-foreground/85">{diagnostics[0].label}</span>
      {diagnostics.length > 1 && <span className="shrink-0 tabular-nums">{diagnostics.length} events</span>}
    </summary>
    <ol className="mb-1 ml-[18px] mt-1 space-y-2 border-l border-border pl-3">{diagnostics.map(reason => <li key={reason.id}><p className="text-caption font-medium text-foreground">{reason.label}</p><p className="whitespace-pre-wrap break-words text-caption leading-relaxed text-muted-foreground">{reason.body}</p></li>)}</ol>
  </details>;
}

/// How a worker's checks went, in one wording for every surface. Passing is
/// exactly "passed", failing exactly "failed", skipped exactly "skipped"; any
/// other status is unknown and is never counted as passing.
export type CheckSummary = { text: string; tone: "failing" | "passing" | "neutral" };

export function summarizeChecks(tests: readonly { status: string }[]): CheckSummary | undefined {
  if (tests.length === 0) return undefined;
  const count = (status: string) => tests.filter(test => test.status === status).length;
  const failing = count("failed");
  const passing = count("passed");
  const skipped = count("skipped");
  const unknown = tests.length - failing - passing - skipped;
  const checks = (n: number) => `${n} check${n === 1 ? "" : "s"}`;
  const extras: string[] = [];
  if (skipped > 0) extras.push(`${skipped} skipped`);
  if (unknown > 0) extras.push(`${unknown} unknown`);
  let head: string;
  if (failing > 0) head = `${failing} of ${checks(tests.length)} failing`;
  else if (passing > 0) head = `${checks(passing)} passing`;
  else {
    // Nothing passed and nothing failed: lead with what there is, once.
    extras.shift();
    head = skipped > 0 ? `${checks(skipped)} skipped` : `${checks(unknown)} unknown`;
  }
  return { text: [head, ...extras].join(" · "), tone: failing > 0 ? "failing" : unknown === 0 && skipped === 0 ? "passing" : "neutral" };
}
