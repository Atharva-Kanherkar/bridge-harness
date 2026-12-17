import { useMemo, useState } from "react";
import { ChevronRight } from "lucide-react";
import { cn } from "@/lib/utils";
import { DataGrid, DataGridCell, DataGridHead, DataGridLabel, DataGridOpen, DataGridRow } from "@/components/ui/data-grid";
import { harnessLabel } from "../utils";
import { HarnessMark, harnessChartDot, harnessTintClass } from "./harnessMarks";
import { formatAxisUsd, formatPercent, formatPeriodLabel, formatTokens, formatUsd, niceScale } from "../usageReport";
import { harnessesByMetric, modelSeries, modelsOf, periodHarnessValue, stackColumns } from "../usageGeometry";
import { AxisLabels, formatMetric, LAYOUT_SECTION, PeriodReadout, periodNoun, Sparkline, TokenComposition, useScrub, type UsageLayoutProps } from "./UsageLayoutParts";

// Layout A: the ledger. Stacked columns show the window, then one row per
// provider with its tokens, share and cost; a row opens to its models.

/** Horizontal room the value axis keeps beside the plot. */
const AXIS = "mr-12";

function UsageBars({ report, window, metric }: UsageLayoutProps) {
  const harnesses = harnessesByMetric(report, metric);
  const columns = useMemo(() => stackColumns(report.periods, harnesses.map(entry => entry.harness), metric), [report.periods, harnesses, metric]);
  const scale = niceScale(Math.max(0, ...columns.map(column => column.total)), 2);
  const scrub = useScrub(columns.length);
  const format = formatMetric(metric);
  const title = `${periodNoun(window)} ${metric === "cost" ? "cost" : "processed tokens"}`;
  const at = scrub.index === null ? 0 : (scrub.index + 0.5) / columns.length;
  const label = (index: number) => formatPeriodLabel(columns[index].period, window.resolution, window.timeZone);
  if (scale.max === 0) return <p className="border-y border-foreground/8 py-16 text-center text-ui text-muted-foreground">No activity in this window.</p>;

  return <section aria-label={title}>
    <div className="relative">
      {scale.ticks.map(tick => <div key={tick} className="absolute inset-x-0 flex translate-y-1/2 items-center gap-3" style={{ bottom: `${(tick / scale.max) * 100}%` }} aria-hidden="true">
        <span className="flex-1 border-t border-foreground/9" />
        <span className="w-9 text-right text-meta tabular-nums text-foreground/65">{metric === "cost" ? formatAxisUsd(tick) : tick === 0 ? "0" : formatTokens(tick)}</span>
      </div>)}
      <div
        role="group"
        tabIndex={0}
        aria-label={`${title} stacked by provider. Use the arrow keys to read one ${window.resolution === "hour" ? "hour" : "day"}.`}
        onKeyDown={scrub.onKeyDown}
        onBlur={scrub.clear}
        onPointerLeave={scrub.clear}
        className={cn("relative flex h-44 rounded-app outline-none focus-visible:ring-2 focus-visible:ring-ring", AXIS)}
      >
        {columns.map((column, index) => <div key={column.period} data-period={column.period} onPointerEnter={() => scrub.setIndex(index)} className={cn("flex h-full min-w-0 flex-1 flex-col justify-end transition-opacity", scrub.index !== null && scrub.index !== index && "opacity-45")}>
          <div className="mx-auto flex w-18/25 origin-bottom flex-col-reverse overflow-hidden motion-safe:animate-chart-rise" style={{ height: `${(column.total / scale.max) * 100}%` }}>
            {column.segments.map(segment => <span key={segment.harness} data-series={segment.harness} className={harnessChartDot(segment.harness)} style={{ height: `${(segment.value / column.total) * 100}%` }} />)}
          </div>
        </div>)}
        {scrub.index !== null && <PeriodReadout label={label(scrub.index)} total={columns[scrub.index].total} format={format} at={at}
          rows={harnesses.map(entry => ({ harness: entry.harness, value: periodHarnessValue(report.periods[scrub.index!], entry.harness, metric) }))} />}
      </div>
    </div>
    <AxisLabels slots count={columns.length} label={label} className={cn("mt-3", AXIS)} />
  </section>;
}

/** One provider's models, inside its open row. */
function ProviderModels({ report, harness, metric }: Pick<UsageLayoutProps, "report" | "metric"> & { harness: string }) {
  return <ul aria-label={`${harnessLabel(harness)} models`} className="col-span-full grid grid-cols-subgrid pt-1 pb-2">
    {modelsOf(report, harness, metric).map(model => <li key={model.model} className="col-span-full grid h-8 grid-cols-subgrid items-center text-right text-ui tabular-nums text-foreground/70">
      <span className="flex min-w-0 items-center gap-2 pr-4 pl-8 text-left">
        <span className="truncate font-mono text-caption">{model.model}</span>
        {model.costSource === "unpriced" && <span className="shrink-0 text-meta text-muted-foreground">unpriced</span>}
        <Sparkline values={modelSeries(model, metric)} harness={harness} className="ml-auto hidden h-4 shrink-0 @2xl/usage:block" />
      </span>
      <span>{formatTokens(model.tokens)}</span>
      <span>{formatPercent(metric === "cost" ? model.costShare : report.totals.processedTokens > 0 ? model.tokens / report.totals.processedTokens : 0)}</span>
      <span>{formatUsd(model.costMicrousd)}</span>
      <span />
    </li>)}
  </ul>;
}

export function UsageLedger(props: UsageLayoutProps) {
  const { report, metric } = props;
  const [open, setOpen] = useState<string | null>(null);
  const harnesses = harnessesByMetric(report, metric);

  return <div className="space-y-9">
    <UsageBars {...props} />

    {harnesses.length > 0 && <DataGrid label="Usage by provider" columns="grid-cols-[minmax(0,2fr)_minmax(4rem,1fr)_minmax(4rem,1fr)_minmax(6.5rem,1fr)_28px]">
      <DataGridHead><DataGridLabel>Provider</DataGridLabel><DataGridLabel end>Tokens</DataGridLabel><DataGridLabel end>Share</DataGridLabel><DataGridLabel end>Estimated cost</DataGridLabel><DataGridLabel srOnly>Models</DataGridLabel></DataGridHead>
      {harnesses.map(entry => {
        const expanded = open === entry.harness;
        return <DataGridRow key={entry.harness} data-provider={entry.harness}>
          <DataGridCell lead={<span className={harnessTintClass(entry.harness)}><HarnessMark harness={entry.harness} size={19} /></span>}>
            <DataGridOpen expanded={expanded} onOpen={() => setOpen(expanded ? null : entry.harness)}>{harnessLabel(entry.harness)}</DataGridOpen>
          </DataGridCell>
          <DataGridCell end ink="strong">{formatTokens(entry.processedTokens)}</DataGridCell>
          <DataGridCell end ink="strong">{formatPercent(metric === "cost" ? entry.costShare : entry.tokenShare)}</DataGridCell>
          <DataGridCell end ink="strong">{formatUsd(entry.costMicrousd)}</DataGridCell>
          <div role="cell" className="flex justify-end"><ChevronRight size={15} strokeWidth={1.6} aria-hidden="true" className={cn("shrink-0 text-foreground/50 transition-transform group-hover/row:text-foreground", expanded && "rotate-90")} /></div>
          {expanded && <ProviderModels report={report} harness={entry.harness} metric={metric} />}
        </DataGridRow>;
      })}
    </DataGrid>}

    <TokenComposition report={report} className={LAYOUT_SECTION} />
  </div>;
}
