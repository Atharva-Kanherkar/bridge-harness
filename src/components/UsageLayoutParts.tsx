import { useCallback, useState } from "react";
import { Skeleton, SkeletonRegion } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";
import { harnessLabel } from "../utils";
import type { UsageSummaryResult } from "../types";
import { HarnessMark, harnessChartDot, harnessChartFill, harnessChartStroke } from "./harnessMarks";
import { formatPercent, formatTokens, formatUsd, type UsageMetric, type UsageReport, type UsageWindow, type UsageWindowDays } from "../usageReport";
import { axisFraction, evenTicks, TOKEN_KINDS, type TokenKind } from "../usageGeometry";
import { Tip } from "@/components/ui/tooltip";

// Pieces every Usage layout shares, so the honesty rules are written once:
// what an estimated cost rests on, the `~` on a partly unpriced cost,
// reasoning stated inside output, and keyboard scrubbing for charts.

export interface UsageLayoutProps {
  report: UsageReport;
  summary: UsageSummaryResult;
  periods: string[];
  window: UsageWindow;
  windowDays: UsageWindowDays;
  metric: UsageMetric;
}

/** A section of a layout: it starts on a hairline, it is not a card. */
export const LAYOUT_SECTION = "border-t border-foreground/8 pt-5";
export const EYEBROW = "text-meta font-medium text-foreground/65";

/** Achromatic ramp for the four parts of processed tokens: colour stays reserved for harnesses. */
export const KIND_SHADE: Record<TokenKind, { bg: string; opacity: number }> = {
  cacheReadTokens: { bg: "bg-foreground/80", opacity: 0.8 },
  cacheWriteTokens: { bg: "bg-foreground/50", opacity: 0.5 },
  uncachedInputTokens: { bg: "bg-foreground/30", opacity: 0.3 },
  outputTokens: { bg: "bg-foreground/20", opacity: 0.2 },
};

export function formatMetric(metric: UsageMetric): (value: number) => string {
  return metric === "cost" ? formatUsd : formatTokens;
}

export function windowTitle(days: UsageWindowDays): string {
  return days === 1 ? "Last 24 hours" : `Last ${days} days`;
}

export function periodNoun(window: UsageWindow): string {
  return window.resolution === "hour" ? "Hourly" : "Daily";
}

/** First load only: the figure and chart shapes until the first summary lands. Later loads keep the last figures on screen. */
export function UsageLoadingState() {
  return <SkeletonRegion label="Loading usage" className="space-y-7 pt-8">
    <div className="space-y-3">
      <Skeleton className="w-28" />
      <Skeleton index={1} className="h-9 w-44 max-w-full" />
    </div>
    <Skeleton index={2} className="h-44 w-full" />
  </SkeletonRegion>;
}

/** `~` after a cost whose window holds unpriced records: the figure is a floor, not a total. */
export function EstimateMark({ report, large }: { report: UsageReport; large?: boolean }) {
  if (report.costSource !== "unpriced") return null;
  // oxlint-disable-next-line shadcn/no-arbitrary-values -- the mark is a superscript sized to whichever hero figure it follows
  return <Tip label="Partly unpriced: some records have no known rate"><span className={cn("font-normal text-muted-foreground", large && "ml-1 align-top text-[0.42em] tracking-normal")}>~</span></Tip>;
}

/** What the cost rests on: rates, not a bill, and how much of it has a known rate. */
export function costNote(report: UsageReport): string {
  const bill = "Estimated from recorded tokens at API rates. Your subscription bill may differ.";
  switch (report.costSource) {
    case "unpriced": return `${bill} Partly unpriced: some records have no known rate.`;
    case "provider_reported": return "API estimate reported by the provider. Your subscription bill may differ.";
    default: return bill;
  }
}

/** One period's harnesses and total, floating beside the mark that is scrubbed. `at` is its 0 to 1 place on the axis. */
export function PeriodReadout({ label, rows, total, format, at, className }: {
  label: string;
  rows: readonly { harness: string; value: number }[];
  total: number;
  format: (value: number) => string;
  at: number;
  className?: string;
}) {
  return <div role="status" aria-live="polite" className={cn("u-glass-popover pointer-events-none absolute top-1 z-10 w-52 rounded-float px-3 py-2 text-meta", at > 0.62 ? "-translate-x-[calc(100%+12px)]" : "translate-x-3", className)} style={{ left: `${at * 100}%` }}>
    <div className="mb-1 text-muted-foreground">{label}</div>
    {rows.map(row => <div key={row.harness} className="flex items-center gap-2 leading-5">
      <span className={cn("size-2 rounded-full", harnessChartDot(row.harness))} aria-hidden="true" />
      <span className="flex-1 text-muted-foreground">{harnessLabel(row.harness)}</span>
      <span className="tabular-nums text-foreground">{format(row.value)}</span>
    </div>)}
    <div className="mt-1 flex items-center justify-between border-t border-foreground/10 pt-1 font-medium text-foreground"><span>Total</span><span className="tabular-nums">{format(total)}</span></div>
  </div>;
}

export function HarnessName({ harness, size = 13, className }: { harness: string; size?: number; className?: string }) {
  return <span className={cn("inline-flex min-w-0 items-center gap-2", className)}>
    <HarnessMark harness={harness} size={size} /><span className="truncate">{harnessLabel(harness)}</span>
  </span>;
}

/** A straight-segment trend scaled to its own peak. Decorative: the row it sits in carries the numbers. */
export function Sparkline({ values, harness, area, className }: { values: readonly number[]; harness?: string; area?: boolean; className?: string }) {
  const peak = Math.max(0, ...values);
  const width = 100;
  const height = 24;
  const points = values.map((value, index) => `${values.length <= 1 ? 0 : (index / (values.length - 1)) * width},${peak > 0 ? height - 1 - (value / peak) * (height - 3) : height - 1}`);
  const line = points.length ? `M${points.join(" L")}` : "";
  const stroke = harness ? harnessChartStroke(harness) : "stroke-foreground";
  return <svg viewBox={`0 0 ${width} ${height}`} preserveAspectRatio="none" className={cn("block h-5 w-24 overflow-visible", className)} aria-hidden="true">
    {area && line && <path d={`${line} L${width},${height} L0,${height} Z`} className={cn(harness ? harnessChartFill(harness) : "fill-foreground", "opacity-15")} />}
    {line && <path d={line} fill="none" className={stroke} strokeWidth={1.25} strokeLinejoin="round" vectorEffect="non-scaling-stroke" />}
  </svg>;
}

/** Where the processed tokens went, plus cache savings and reasoning stated as part of output. */
export function TokenComposition({ report, className }: { report: UsageReport; className?: string }) {
  const total = report.totals.processedTokens;
  return <section aria-label="Token composition" className={className}>
    <h2 className="text-body font-semibold text-foreground">Where the tokens went</h2>
    <div className="mt-4 flex h-2 gap-0.5" role="img" aria-label={TOKEN_KINDS.map(kind => `${kind.label} ${formatTokens(report.totals[kind.key])}`).join(", ")}>
      {total > 0 ? TOKEN_KINDS.filter(kind => report.totals[kind.key] > 0).map(kind => <span key={kind.key} className={cn("min-w-1 rounded-sm", KIND_SHADE[kind.key].bg)} style={{ flexGrow: report.totals[kind.key] }} />) : <span className="flex-1 rounded-sm bg-muted" />}
    </div>
    <dl className="mt-3 grid grid-cols-[repeat(auto-fit,minmax(10.5rem,1fr))] gap-x-6 gap-y-2">
      {TOKEN_KINDS.map(kind => <div key={kind.key} className="flex items-baseline gap-2 text-ui">
        <span className={cn("size-2 shrink-0 translate-y-[-1px] rounded-sm", KIND_SHADE[kind.key].bg)} aria-hidden="true" />
        <dt className="text-muted-foreground">{kind.label}</dt>
        <dd className="font-medium tabular-nums text-foreground">{formatTokens(report.totals[kind.key])}</dd>
        <dd className="text-meta tabular-nums text-muted-foreground/70">{formatPercent(total > 0 ? report.totals[kind.key] / total : 0)}</dd>
      </div>)}
    </dl>
    <p className="mt-4 text-ui text-muted-foreground">
      Cache reuse saved <span className="font-medium tabular-nums text-foreground">{formatUsd(report.totals.cacheSavingsMicrousd)}</span>.
    </p>
  </section>;
}

/** Hover or arrow-key position along a dense period axis. */
export function useScrub(count: number) {
  const [index, setIndex] = useState<number | null>(null);
  const clamp = useCallback((value: number) => Math.min(count - 1, Math.max(0, value)), [count]);
  const fromPointer = useCallback((event: React.PointerEvent<HTMLElement> | React.MouseEvent<HTMLElement>) => {
    const rect = event.currentTarget.getBoundingClientRect();
    if (rect.width === 0 || count === 0) return;
    const fraction = (event.clientX - rect.left) / rect.width;
    setIndex(count <= 1 ? 0 : clamp(Math.round(fraction * (count - 1))));
  }, [count, clamp]);
  const onKeyDown = useCallback((event: React.KeyboardEvent<HTMLElement>) => {
    if (count === 0) return;
    const moves: Record<string, (current: number) => number> = {
      ArrowLeft: current => current - 1,
      ArrowRight: current => current + 1,
      Home: () => 0,
      End: () => count - 1,
    };
    const move = moves[event.key];
    if (!move) return;
    event.preventDefault();
    setIndex(current => clamp(move(current ?? count - 1)));
  }, [count, clamp]);
  const active = index !== null && index < count ? index : null;
  return { index: active, setIndex, fromPointer, onKeyDown, clear: () => setIndex(null) };
}

/** Evenly spaced period labels. `slots` centres them under bars; otherwise they sit on the points of a line. */
export function AxisLabels({ count, label, slots, className }: { count: number; label: (index: number) => string; slots?: boolean; className?: string }) {
  return <div className={cn("relative h-4 text-meta tabular-nums text-muted-foreground/70", className)} aria-hidden="true">
    {evenTicks(count).map(tick => {
      if (count === 1) return <span key={tick} className="absolute left-1/2 -translate-x-1/2 whitespace-nowrap">{label(tick)}</span>;
      const first = tick === 0;
      const last = tick === count - 1;
      const left = first ? 0 : last ? 1 : slots ? (tick + 0.5) / count : axisFraction(tick, count);
      return <span key={tick} className={cn("absolute whitespace-nowrap", first ? "" : last ? "-translate-x-full" : "-translate-x-1/2")} style={{ left: `${left * 100}%` }}>{label(tick)}</span>;
    })}
  </div>;
}
