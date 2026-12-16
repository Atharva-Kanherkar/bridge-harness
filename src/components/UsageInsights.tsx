import { useEffect, useMemo, useRef, useState } from "react";
import { SkeletonCards } from "@/components/ui/skeleton";
import { WandSparkles } from "lucide-react";
import { cn } from "@/lib/utils";
import { bridgeApi } from "../api";
import { errorMessage, friendlyError } from "../errors";
import { harnessLabel } from "../utils";
import type { UsageInsightsReport, UsageInsightsResult, UsageInsightTone } from "../types";
import { HarnessMark, harnessChartDot } from "./harnessMarks";
import { formatCount, formatTokens, formatUsd } from "../usageReport";
import { Button } from "@/components/ui/button";

// The Insights tab: one harness turn over Bridge's own records, rendered as
// charts whose numbers Bridge computed and prose the model wrote. The two are
// kept visibly apart — figures on marks, words in cards — so a reader can
// always tell which is which. Colour follows the harness; everything else is
// the achromatic chrome. Motion is one reveal per card, never a loop.

/** A section of the report: it starts on a hairline, it is not a card. */
export const SECTION = "border-t border-foreground/8 pt-5";

export const TONE: Record<UsageInsightTone, { dot: string; label: string }> = {
  neutral: { dot: "bg-muted-foreground/60", label: "Note" },
  good: { dot: "bg-success", label: "Good" },
  watch: { dot: "bg-foreground", label: "Watch" },
};

const LOADING_STEPS = ["Reading your usage ledger", "Sampling recent prompts", "Checking pull requests", "Asking your harness to write it up"];

export function rise(index: number): { className: string; style: React.CSSProperties } {
  return { className: "motion-safe:animate-insight-rise", style: { animationDelay: `${Math.min(index, 8) * 60}ms` } };
}

export function relative(iso: string): string {
  const minutes = Math.round((Date.now() - Date.parse(iso)) / 60_000);
  if (!Number.isFinite(minutes) || minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} h ago`;
  return `${Math.round(hours / 24)} d ago`;
}

/** Horizontal bars, one per harness, measured from a shared zero. */
function HarnessBars({ report }: { report: UsageInsightsReport }) {
  const [hover, setHover] = useState<string | null>(null);
  const peak = Math.max(1, ...report.harnesses.map(entry => entry.processedTokens));
  return <ul className="space-y-2.5" aria-label="Processed tokens by harness">
    {report.harnesses.map((entry, index) => {
      const width = (entry.processedTokens / peak) * 100;
      return <li key={entry.harness} {...rise(index)} className={cn("relative", rise(index).className)} onMouseEnter={() => setHover(entry.harness)} onMouseLeave={() => setHover(null)}>
        <div className="mb-1 flex items-baseline justify-between gap-3 text-meta">
          <span className="inline-flex min-w-0 items-center gap-1.5 text-foreground"><span className={cn("size-2 shrink-0 rounded-sm", harnessChartDot(entry.harness))} aria-hidden="true" /><HarnessMark harness={entry.harness} size={12} /><span className="truncate">{harnessLabel(entry.harness)}</span></span>
          <span className="shrink-0 tabular-nums text-muted-foreground">{formatTokens(entry.processedTokens)}</span>
        </div>
        <div className="h-3 w-full overflow-hidden rounded-sm bg-muted/60">
          <div className={cn("h-full origin-left rounded-r-sm motion-safe:animate-meter-fill", harnessChartDot(entry.harness))} style={{ width: `${Math.max(width, entry.processedTokens > 0 ? 1.5 : 0)}%` }} />
        </div>
        {hover === entry.harness && <div role="tooltip" className="u-glass-popover absolute right-0 top-full z-10 mt-1 rounded-float px-2.5 py-1.5 text-meta leading-4 tabular-nums">
          <div className="text-foreground">{formatUsd(entry.costMicrousd)} at API rates</div>
          <div className="text-muted-foreground">{formatCount(entry.records)} requests · {formatCount(entry.sessions)} sessions · {formatCount(entry.prompts)} prompts</div>
        </div>}
      </li>;
    })}
    {report.harnesses.length === 0 && <li className="text-meta text-muted-foreground">No usage in this window.</li>}
  </ul>;
}

/** Twenty-four columns: prompts sent per local hour. One hue; the peak is labelled. */
function HourColumns({ report }: { report: UsageInsightsReport }) {
  const [hover, setHover] = useState<number | null>(null);
  const peak = Math.max(1, ...report.hours.map(entry => entry.prompts));
  const peakHour = report.hours.reduce((best, entry) => (entry.prompts > best.prompts ? entry : best), report.hours[0] ?? { hour: 0, prompts: 0 });
  const total = report.hours.reduce((sum, entry) => sum + entry.prompts, 0);
  return <figure aria-label="Prompts by hour of day">
    <div className="relative flex h-28 items-end gap-0.5" onMouseLeave={() => setHover(null)}>
      {report.hours.map((entry, index) => <div key={entry.hour} className="group relative flex h-full flex-1 items-end" onMouseEnter={() => setHover(entry.hour)}>
        <div className={cn("w-full origin-bottom rounded-t-sm motion-safe:animate-chart-rise", entry.hour === peakHour.hour && entry.prompts > 0 ? "bg-foreground" : "bg-foreground/35 group-hover:bg-foreground/60")} style={{ height: `${Math.max((entry.prompts / peak) * 100, entry.prompts > 0 ? 3 : 1)}%`, animationDelay: `${index * 15}ms` }} />
        {hover === entry.hour && <div role="tooltip" className={cn("u-glass-popover pointer-events-none absolute bottom-full z-10 mb-1 whitespace-nowrap rounded-float px-2 py-1 text-meta tabular-nums", index > 15 ? "right-0" : "left-0")}>
          <span className="text-foreground">{formatCount(entry.prompts)} prompts</span> <span className="text-muted-foreground">at {String(entry.hour).padStart(2, "0")}:00</span>
        </div>}
      </div>)}
    </div>
    <div className="mt-1 flex justify-between text-meta tabular-nums text-muted-foreground" aria-hidden="true"><span>00</span><span>06</span><span>12</span><span>18</span><span>23</span></div>
    <figcaption className="mt-2 text-meta text-muted-foreground">{total === 0 ? "No prompts in this window." : <>Busiest at <span className="tabular-nums text-foreground">{String(peakHour.hour).padStart(2, "0")}:00</span>, {formatCount(peakHour.prompts)} of {formatCount(total)} prompts.</>}</figcaption>
  </figure>;
}

/** Processed tokens by day as a single area, with a crosshair on hover. */
function DayArea({ report }: { report: UsageInsightsReport }) {
  const plotRef = useRef<HTMLDivElement>(null);
  const [hover, setHover] = useState<number | null>(null);
  const days = report.days;
  const width = 600;
  const height = 120;
  const peak = Math.max(1, ...days.map(entry => entry.processedTokens));
  const points = useMemo(() => days.map((entry, index) => ({
    x: days.length <= 1 ? width / 2 : (index / (days.length - 1)) * width,
    y: height - (entry.processedTokens / peak) * (height - 8) - 4,
  })), [days, peak]);
  const line = points.map((point, index) => `${index === 0 ? "M" : "L"}${point.x.toFixed(1)} ${point.y.toFixed(1)}`).join(" ");
  const area = points.length ? `${line} L${points[points.length - 1].x.toFixed(1)} ${height} L${points[0].x.toFixed(1)} ${height} Z` : "";
  const onMove = (event: React.MouseEvent<HTMLDivElement>) => {
    const rect = plotRef.current?.getBoundingClientRect();
    if (!rect || rect.width === 0 || days.length === 0) return;
    setHover(Math.round(((event.clientX - rect.left) / rect.width) * (days.length - 1)));
  };
  const hovered = hover != null && hover >= 0 && hover < days.length ? hover : null;
  return <figure aria-label="Processed tokens by day">
    <div ref={plotRef} className="relative h-32 w-full" onMouseMove={onMove} onMouseLeave={() => setHover(null)}>
      <svg viewBox={`0 0 ${width} ${height}`} preserveAspectRatio="none" className="block h-full w-full overflow-visible text-foreground" role="img" aria-label={`${days.length} days of processed tokens`}>
        <line x1={0} x2={width} y1={height} y2={height} className="stroke-border" strokeWidth={1} vectorEffect="non-scaling-stroke" />
        {area && <path d={area} fill="currentColor" className="origin-bottom opacity-10 motion-safe:animate-chart-rise" />}
        {line && <path d={line} fill="none" stroke="currentColor" strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" vectorEffect="non-scaling-stroke" />}
        {hovered != null && <>
          <line x1={points[hovered].x} x2={points[hovered].x} y1={0} y2={height} className="stroke-foreground/40" strokeWidth={1} vectorEffect="non-scaling-stroke" />
          <circle cx={points[hovered].x} cy={points[hovered].y} r={4} fill="currentColor" className="stroke-background" strokeWidth={2} vectorEffect="non-scaling-stroke" />
        </>}
      </svg>
      {hovered != null && <div role="tooltip" className={cn("u-glass-popover pointer-events-none absolute top-1 z-10 rounded-float px-2.5 py-1.5 text-meta leading-4 tabular-nums", (hovered / Math.max(1, days.length - 1)) > 0.6 ? "-translate-x-[calc(100%+10px)]" : "translate-x-2.5")} style={{ left: `${(hovered / Math.max(1, days.length - 1)) * 100}%` }}>
        <div className="text-foreground">{formatTokens(days[hovered].processedTokens)} tokens</div>
        <div className="text-muted-foreground">{days[hovered].day} · {formatCount(days[hovered].prompts)} prompts</div>
      </div>}
    </div>
    <div className="mt-1 flex justify-between text-meta tabular-nums text-muted-foreground" aria-hidden="true">
      <span>{days[0]?.day.slice(5) ?? ""}</span><span>{days[days.length - 1]?.day.slice(5) ?? ""}</span>
    </div>
  </figure>;
}

/** Themes as one segmented bar plus the list it indexes. Ordered by share, so
 * an ink ramp by rank reads as "bigger is darker" rather than as identity. */
export function Themes({ report }: { report: Pick<UsageInsightsReport, "themes"> }) {
  const themes = [...report.themes].sort((a, b) => b.share - a.share);
  const shades = ["bg-foreground", "bg-foreground/75", "bg-foreground/55", "bg-foreground/40", "bg-foreground/28", "bg-foreground/18"];
  if (themes.length === 0) return <p className="text-meta text-muted-foreground">No themes were found in the sampled prompts.</p>;
  return <div>
    <div className="flex h-3 w-full gap-0.5 overflow-hidden rounded-sm" aria-hidden="true">
      {themes.map((theme, index) => <div key={theme.label} className={cn("h-full origin-left motion-safe:animate-meter-fill", shades[Math.min(index, shades.length - 1)])} style={{ width: `${Math.max(theme.share * 100, 1)}%`, animationDelay: `${index * 60}ms` }} />)}
    </div>
    <ul className="mt-3 space-y-2" aria-label="Prompt themes">
      {themes.map((theme, index) => <li key={theme.label} className={cn("flex items-start justify-between gap-3", rise(index + 1).className)} style={rise(index + 1).style}>
        <span className="inline-flex min-w-0 items-start gap-2">
          <span className={cn("mt-1.5 size-2 shrink-0 rounded-sm", shades[Math.min(index, shades.length - 1)])} aria-hidden="true" />
          <span className="min-w-0">
            <span className="block text-ui text-foreground">{theme.label}</span>
            {theme.example && <span className="block text-meta text-muted-foreground">{theme.example}</span>}
          </span>
        </span>
        <span className="shrink-0 text-ui tabular-nums text-muted-foreground">{Math.round(theme.share * 100)}%</span>
      </li>)}
    </ul>
  </div>;
}

/** The analysis is a named multi-step wait, so it narrates its step above the card shapes. */
function InsightsSkeleton({ step }: { step: number }) {
  return <div className="space-y-4">
    <p role="status" aria-live="polite" className="text-meta text-muted-foreground">{LOADING_STEPS[Math.min(step, LOADING_STEPS.length - 1)]}…</p>
    <SkeletonCards label="Loading insights" count={6} />
  </div>;
}

export function UsageInsights({ windowDays, onError }: { windowDays: number; onError: (message: string) => void }) {
  const [result, setResult] = useState<UsageInsightsResult | null>(null);
  const [loading, setLoading] = useState(true);
  const [step, setStep] = useState(0);

  // The read itself; its state lands from timers and the answer.
  const read = (refresh: boolean) => {
    const ticker = window.setInterval(() => setStep(current => current + 1), refresh ? 4_000 : 1_000);
    bridgeApi.usageInsights({ windowDays, refresh })
      .then(setResult)
      .catch(error => {
        setResult({ status: "failed", windowDays, detail: errorMessage(error) });
        onError(friendlyError(error, "Couldn't analyse your usage."));
      })
      .finally(() => { window.clearInterval(ticker); setLoading(false); });
  };
  const load = (refresh: boolean) => {
    setLoading(true);
    setStep(0);
    read(refresh);
  };

  // The stored report first; running the model is always an explicit click.
  // The first read starts already loading, at the first step.
  useEffect(() => { read(false); }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const report = result?.report ?? null;
  const analyseButton = <Button variant="outline" onClick={() => load(true)} disabled={loading} loading={loading}>
    <WandSparkles aria-hidden="true" />{report ? "Analyse again" : "Analyse my usage"}
  </Button>;

  if (loading && !report) return <InsightsSkeleton step={step} />;

  if (!report) {
    const status = result?.status ?? "empty";
    return <div className={"flex max-w-xl flex-col items-start gap-3"}>
      <h2 className="font-display text-heading font-semibold text-foreground">{status === "unavailable" ? "Insights need a harness" : status === "failed" ? "The analysis did not finish" : "Nothing analysed yet"}</h2>
      <p className="text-ui leading-relaxed text-foreground/70">{result?.detail ? friendlyError(result.detail, status === "failed" ? "The analysis stopped because of an error. Try again." : "Insights can't run right now.") : `Bridge reads your last ${windowDays} days of usage, a sample of recent prompts, and your open pull requests, then asks your harness to write up what it sees. Nothing is stored except the report.`}</p>
      {status !== "unavailable" && analyseButton}
    </div>;
  }

  return <div className="space-y-8">
    <section {...rise(0)} aria-label="Summary">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 max-w-3xl">
          <h2 className="font-display text-title font-semibold tracking-tight text-foreground">{report.headline}</h2>
          <p className="mt-2 text-ui leading-relaxed text-muted-foreground">{report.summary}</p>
        </div>
        {analyseButton}
      </div>
      <p className="mt-3 text-meta text-muted-foreground">
        {result?.harness && result?.model ? <>Written by {harnessLabel(result.harness)} · <span className="font-mono">{result.model}</span> · </> : null}
        {result?.generatedAt ? `${relative(result.generatedAt)} · ` : ""}{result?.windowDays} day window · {formatCount(report.promptsAnalysed)} prompts sampled. Figures on the charts are Bridge's own; the words are the model's.
      </p>
    </section>

    {report.highlights.length > 0 && <section className="grid gap-x-8 gap-y-5 @2xl/usage:grid-cols-3" aria-label="Highlights">
      {report.highlights.map((item, index) => <article key={item.title} className={cn(SECTION, "pt-4", rise(index + 1).className)} style={rise(index + 1).style}>
        <div className="mb-1 flex items-center gap-1.5 text-meta text-muted-foreground"><span className={cn("size-1.5 rounded-full", TONE[item.tone].dot)} aria-hidden="true" />{TONE[item.tone].label}</div>
        <h3 className="text-ui font-medium text-foreground">{item.title}</h3>
        <p className="mt-1 text-meta leading-relaxed text-muted-foreground">{item.detail}</p>
      </article>)}
    </section>}

    <section className="grid gap-x-8 gap-y-8 @3xl/usage:grid-cols-2" aria-label="Charts">
      <div className={cn(SECTION, rise(3).className)} style={rise(3).style}>
        <h3 className="mb-4 text-body font-semibold text-foreground">Where the tokens went</h3>
        <HarnessBars report={report} />
      </div>
      <div className={cn(SECTION, rise(4).className)} style={rise(4).style}>
        <h3 className="mb-4 text-body font-semibold text-foreground">When you prompt</h3>
        <HourColumns report={report} />
      </div>
      <div className={cn(SECTION, rise(5).className)} style={rise(5).style}>
        <h3 className="mb-4 text-body font-semibold text-foreground">Day by day</h3>
        <DayArea report={report} />
      </div>
      <div className={cn(SECTION, rise(6).className)} style={rise(6).style}>
        <h3 className="mb-4 text-body font-semibold text-foreground">What you ask for</h3>
        <Themes report={report} />
      </div>
    </section>

    <section className="grid gap-x-8 gap-y-8 @3xl/usage:grid-cols-[minmax(0,1fr)_minmax(0,1.4fr)]" aria-label="GitHub and recommendations">
      <div className={cn(SECTION, rise(7).className)} style={rise(7).style}>
        <h3 className="mb-4 text-body font-semibold text-foreground">Pull requests</h3>
        {report.github ? <dl className="grid grid-cols-2 gap-3">
          {[
            ["Open", report.github.openPrs],
            ["Drafts", report.github.draftPrs],
            ["Failing checks", report.github.failingChecks],
            ["Awaiting review", report.github.awaitingReview],
          ].map(([label, value]) => <div key={label as string}>
            <dt className="text-meta text-muted-foreground">{label}</dt>
            <dd className="font-display text-2xl font-semibold tabular-nums text-foreground">{formatCount(value as number)}</dd>
          </div>)}
          <p className="col-span-2 text-meta text-muted-foreground">Across {formatCount(report.github.repositories)} {report.github.repositories === 1 ? "repository" : "repositories"} Bridge has open.</p>
        </dl> : <p className="text-meta text-muted-foreground">GitHub was not available for this run. Install and sign in to the GitHub CLI to include pull requests.</p>}
      </div>
      <div className={cn(SECTION, rise(8).className)} style={rise(8).style}>
        <h3 className="mb-4 text-body font-semibold text-foreground">Try next</h3>
        <ol className="space-y-2.5" aria-label="Recommendations">
          {report.recommendations.map((item, index) => <li key={item} className="flex gap-3 text-ui text-foreground"><span className="shrink-0 font-mono text-caption tabular-nums text-muted-foreground">{String(index + 1).padStart(2, "0")}</span><span className="leading-relaxed">{item}</span></li>)}
          {report.recommendations.length === 0 && <li className="text-meta text-muted-foreground">No recommendations this time.</li>}
        </ol>
      </div>
    </section>
  </div>;
}
