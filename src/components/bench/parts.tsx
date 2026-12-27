import { useEffect, useState, type ReactNode } from "react";
import { CircleAlert, CircleCheck, CircleSlash, CircleX, Hourglass, type LucideIcon } from "lucide-react";
import { cn } from "@/lib/utils";
import { Badge } from "@/components/ui/badge";
import { SkeletonDot } from "@/components/ui/skeleton";
import { PHASE_LABEL, RUN_STATUS_LABEL, VERDICT_LABEL } from "../../bench";
import type { BenchReport, BenchResult, BenchRunStatus, BenchVerdict } from "../../protocol/generated/protocol";

/** A figure with its name above and what it is out of below. */
export function Tile({ label, value, sub }: { label: string; value: string; sub?: ReactNode }) {
  return <div data-tile={label} className="min-w-0">
    <dt className="text-meta font-medium text-foreground/65">{label}</dt>
    <dd className="mt-1">
      <p className="font-display text-title font-semibold tracking-tight break-words text-foreground tabular-nums">{value}</p>
      {sub && <p className="mt-1 text-meta text-foreground/65">{sub}</p>}
    </dd>
  </div>;
}

export function Tiles({ children, label }: { children: ReactNode; label: string }) {
  return <dl aria-label={label} className="grid grid-cols-2 gap-x-8 gap-y-6 border-y border-foreground/8 py-6 @min-[760px]/main:grid-cols-4">{children}</dl>;
}

const RUN_TONE: Record<BenchRunStatus, "info" | "muted" | "error"> = {
  running: "info", completed: "muted", cancelled: "muted", budget_reached: "muted", interrupted: "muted", failed: "error",
};
export function RunStatusBadge({ status }: { status: BenchRunStatus }) {
  return <Badge variant={RUN_TONE[status]}>{RUN_STATUS_LABEL[status]}</Badge>;
}

const VERDICT_MARK: Record<BenchVerdict, { icon: LucideIcon; tone: string }> = {
  resolved: { icon: CircleCheck, tone: "text-success" },
  unresolved: { icon: CircleX, tone: "text-destructive" },
  counterexample: { icon: CircleAlert, tone: "text-destructive" },
  infra_error: { icon: CircleSlash, tone: "text-foreground/60" },
};

/** A verdict in words, with a mark so it never rests on colour. `label` names
 *  an answer that rests on less than the whole verdict. */
export function VerdictMark({ verdict, label = VERDICT_LABEL[verdict] }: { verdict: BenchVerdict; label?: string }) {
  const { icon: Icon, tone } = VERDICT_MARK[verdict];
  return <span data-verdict={verdict} className="flex items-center gap-1.5 whitespace-nowrap"><Icon size={14} strokeWidth={1.8} aria-hidden="true" className={cn("shrink-0", tone)} />{label}</span>;
}

/** Where one chat stands: its verdict, or the phase it is in. `ended` is a run
 *  that stopped: what is left was never started. */
export function ResultState({ result, ended }: { result: BenchResult; ended: boolean }) {
  if (result.verdict) return <VerdictMark verdict={result.verdict} />;
  const working = !ended && result.phase !== "queued";
  return <span data-phase={result.phase} className="flex items-center gap-1.5 whitespace-nowrap">
    {working ? <SkeletonDot className="mx-px" /> : <Hourglass size={14} strokeWidth={1.6} aria-hidden="true" className="shrink-0 text-foreground/50" />}
    {ended ? "Not graded" : PHASE_LABEL[result.phase]}
  </span>;
}

const OUTCOMES = [
  { key: "resolved", label: "Resolved", fill: "bg-success" },
  { key: "unresolved", label: "Not resolved", fill: "bg-destructive" },
  { key: "counterexamples", label: "Counterexample found", fill: "bg-destructive/60" },
  { key: "infraErrors", label: "No verdict", fill: "bg-foreground/35" },
  { key: "pending", label: "Waiting", fill: "bg-foreground/12" },
] as const;

/** How the run's chats came out, one segment per outcome, named and counted. */
export function OutcomeBar({ report, ended }: { report: BenchReport; ended: boolean }) {
  const name = (key: string, label: string) => key === "pending" && ended ? "Not graded" : label;
  const shown = OUTCOMES.filter(outcome => report[outcome.key] > 0);
  return <div data-outcome-bar="">
    <div role="img" aria-label={shown.map(outcome => `${report[outcome.key]} ${name(outcome.key, outcome.label).toLowerCase()}`).join(", ")} className="flex h-2 gap-0.5">
      {shown.map(outcome => <span key={outcome.key} className={cn("min-w-1 rounded-xs transition-[flex-grow] duration-300 ease-out-bridge motion-reduce:transition-none", outcome.fill)} style={{ flexGrow: report[outcome.key] }} />)}
    </div>
    <ul className="mt-2.5 flex flex-wrap gap-x-5 gap-y-1 text-meta text-foreground/70">
      {OUTCOMES.filter(outcome => outcome.key !== "counterexamples" || report.counterexamples > 0).map(outcome => <li key={outcome.key} className={cn("flex items-center gap-1.5 tabular-nums", report[outcome.key] === 0 && "text-foreground/60")}>
        <span aria-hidden="true" className={cn("size-2 rounded-xs", outcome.fill)} />{name(outcome.key, outcome.label)} {report[outcome.key]}
      </li>)}
    </ul>
  </div>;
}

/** The time, moving every `everyMs`, for "5m ago" and running clocks. */
export function useNow(everyMs: number): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const tick = setInterval(() => setNow(Date.now()), everyMs);
    return () => clearInterval(tick);
  }, [everyMs]);
  return now;
}
