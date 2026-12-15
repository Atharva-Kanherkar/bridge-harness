import { useId, useMemo } from "react";
import { cn } from "@/lib/utils";
import { harnessLabel } from "../utils";
import { harnessChartFill, harnessChartOnFill } from "./harnessMarks";
import { formatAxisUsd, formatPercent, formatPeriodLabel, formatTokens, formatUsd, niceScale } from "../usageReport";
import { harnessesByMetric, modelValue, periodHarnessValue, stackColumns, TOKEN_KINDS, treemap } from "../usageGeometry";
import { AxisLabels, formatMetric, KIND_SHADE, LAYOUT_SECTION, PeriodReadout, periodNoun, useScrub, type UsageLayoutProps } from "./UsageLayoutParts";

// Layout D: discrete stacked columns instead of curves, so no bar ever draws
// a value between two real periods, beside a treemap where each model's area
// is its share of the metric. The table stays one disclosure away.

const COLUMNS = { width: 560, height: 250, left: 44, top: 8, bottom: 4 };
const TREE = { width: 360, height: 262 };
/** Depth by rank inside a harness: the largest model is the full hue. */
const RANK_OPACITY = [0.92, 0.68, 0.5, 0.38];

export function UsageMosaic({ report, window, metric }: UsageLayoutProps) {
  const format = formatMetric(metric);
  const id = useId().replace(/:/g, "");
  const harnesses = harnessesByMetric(report, metric);
  const columns = useMemo(() => stackColumns(report.periods, harnesses.map(entry => entry.harness), metric), [report.periods, harnesses, metric]);
  const scale = niceScale(Math.max(0, ...columns.map(column => column.total)), 4);
  const plotWidth = COLUMNS.width - COLUMNS.left;
  const plotHeight = COLUMNS.height - COLUMNS.top - COLUMNS.bottom;
  const slot = plotWidth / Math.max(1, columns.length);
  const bar = slot * 0.64;
  const y = (value: number) => COLUMNS.top + plotHeight - (scale.max > 0 ? (value / scale.max) * plotHeight : 0);
  const scrub = useScrub(columns.length);
  const hovered = scrub.index;
  const groups = useMemo(() => treemap(report, metric, { x: 0, y: 0, w: TREE.width, h: TREE.height }), [report, metric]);
  const title = `${periodNoun(window)} ${metric === "cost" ? "cost" : "processed tokens"}`;
  const hoverLeft = hovered === null ? 0 : (COLUMNS.left + (hovered + 0.5) * slot) / COLUMNS.width;

  return <div className="space-y-7">
    <div className="grid gap-x-8 gap-y-7 @2xl/usage:grid-cols-[minmax(0,1.45fr)_minmax(0,1fr)]">
      <section aria-label={title} className={cn(LAYOUT_SECTION, "relative min-w-0")}>
        <div className="mb-3 flex items-center justify-between gap-3">
          <h2 className="text-body font-semibold text-foreground">{title}</h2>
          <span className="text-meta text-muted-foreground">stacked by harness</span>
        </div>
        <div
          role="group"
          tabIndex={0}
          aria-label={`${title} stacked by harness. Use the arrow keys to read one ${window.resolution === "hour" ? "hour" : "day"}.`}
          onKeyDown={scrub.onKeyDown}
          onBlur={scrub.clear}
          onPointerMove={event => {
            const rect = event.currentTarget.getBoundingClientRect();
            const x = ((event.clientX - rect.left) / rect.width) * COLUMNS.width - COLUMNS.left;
            if (x < 0 || columns.length === 0) { scrub.clear(); return; }
            scrub.setIndex(Math.min(columns.length - 1, Math.floor(x / slot)));
          }}
          onPointerLeave={scrub.clear}
          className="relative rounded-lg outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <svg viewBox={`0 0 ${COLUMNS.width} ${COLUMNS.height}`} className="block h-auto w-full" role="img" aria-label={`${title} by harness`}>
            <defs>{columns.map((column, index) => <clipPath key={column.period} id={`${id}-c${index}`}><rect x={COLUMNS.left + index * slot + (slot - bar) / 2} y={y(column.total)} width={bar} height={Math.max(0, y(0) - y(column.total))} rx={Math.min(3, bar / 2)} /></clipPath>)}</defs>
            {scale.ticks.map(tick => <g key={tick}>
              <line x1={COLUMNS.left} x2={COLUMNS.width} y1={y(tick)} y2={y(tick)} className={tick === 0 ? "stroke-border" : "stroke-border/60"} />
              <text x={COLUMNS.left - 8} y={y(tick) + 4} textAnchor="end" className="fill-muted-foreground/70 text-meta tabular-nums">{metric === "cost" ? formatAxisUsd(tick) : tick === 0 ? "0" : format(tick)}</text>
            </g>)}
            {columns.map((column, index) => <g key={column.period} clipPath={`url(#${id}-c${index})`} className={cn("transition-opacity", hovered !== null && hovered !== index && "opacity-45")}>
              {column.segments.map(segment => <rect key={segment.harness} x={COLUMNS.left + index * slot + (slot - bar) / 2} y={y(segment.end)} width={bar} height={Math.max(0.6, y(segment.start) - y(segment.end) - 1.2)} className={harnessChartFill(segment.harness)} />)}
            </g>)}
          </svg>
          <AxisLabels slots count={columns.length} label={tick => formatPeriodLabel(columns[tick].period, window.resolution, window.timeZone)} className="ml-[7.86%] mt-1" />
          {hovered !== null && <PeriodReadout label={formatPeriodLabel(columns[hovered].period, window.resolution, window.timeZone)} rows={harnesses.map(entry => ({ harness: entry.harness, value: periodHarnessValue(report.periods[hovered], entry.harness, metric) }))} total={columns[hovered].total} format={format} at={hoverLeft} className="top-6" />}
        </div>
      </section>

      <section aria-label="By model" className={cn(LAYOUT_SECTION, "min-w-0")}>
        <div className="mb-3 flex items-center justify-between gap-3">
          <h2 className="text-body font-semibold text-foreground">By model</h2>
          <span className="text-meta text-muted-foreground">area = {metric === "cost" ? "cost" : "tokens"}</span>
        </div>
        {groups.length === 0 ? <p className="py-10 text-center text-meta text-muted-foreground">No activity in this window.</p> : <svg viewBox={`0 0 ${TREE.width} ${TREE.height}`} className="block h-auto w-full" role="img" aria-label={`Treemap of ${metric === "cost" ? "cost" : "processed tokens"} by harness and model`}>
          {groups.flatMap(group => group.tiles.map((tile, rank) => {
            const x = tile.x + 1.5, top = tile.y + 1.5, w = Math.max(0, tile.w - 3), h = Math.max(0, tile.h - 3);
            const model = tile.item;
            const ink = harnessChartOnFill(group.harness, Math.min(rank, RANK_OPACITY.length - 1));
            return <g key={`${model.harness}:${model.model}`}>
              <rect x={x} y={top} width={w} height={h} rx={4} className={harnessChartFill(group.harness)} fillOpacity={RANK_OPACITY[Math.min(rank, RANK_OPACITY.length - 1)]}>
                <title>{`${harnessLabel(model.harness)} · ${model.model}: ${format(modelValue(model, metric))}${model.costSource === "unpriced" ? " (unpriced)" : ""}`}</title>
              </rect>
              {w > 70 && h > 40 ? <>
                <text x={x + 9} y={top + 18} className={cn("pointer-events-none font-mono text-caption", ink)}>{model.model.length > Math.floor(w / 7.2) ? `${model.model.slice(0, Math.max(3, Math.floor(w / 7.2) - 1))}…` : model.model}</text>
                <text x={x + 9} y={top + 34} className={cn("pointer-events-none text-meta tabular-nums opacity-75", ink)}>{format(modelValue(model, metric))}{metric === "tokens" ? ` · ${formatUsd(model.costMicrousd)}` : ""}</text>
              </> : w > 44 && h > 22 ? <text x={x + 7} y={top + 15} className={cn("pointer-events-none text-micro tabular-nums opacity-80", ink)}>{format(modelValue(model, metric))}</text> : null}
            </g>;
          }))}
        </svg>}
      </section>
    </div>

    <section aria-label="Token composition" className={cn(LAYOUT_SECTION, "grid grid-cols-2 gap-y-5 @2xl/usage:grid-cols-5")}>
      {TOKEN_KINDS.map(kind => <div key={kind.key} className="border-foreground/8 pr-4 @2xl/usage:border-l @2xl/usage:pl-5 @2xl/usage:first:border-l-0 @2xl/usage:first:pl-0">
        <div className="flex items-center gap-1.5 text-meta text-muted-foreground"><span className={cn("size-2 rounded-sm", KIND_SHADE[kind.key].bg)} aria-hidden="true" />{kind.label}</div>
        <div className="mt-1 text-lg tracking-tight tabular-nums text-foreground">{formatTokens(report.totals[kind.key])}</div>
        <div className="text-meta tabular-nums text-muted-foreground/70">{formatPercent(report.totals.processedTokens > 0 ? report.totals[kind.key] / report.totals.processedTokens : 0)} of processed</div>
      </div>)}
      <div className="border-foreground/8 pr-4 @2xl/usage:border-l @2xl/usage:pl-5">
        <div className="text-meta text-muted-foreground">Cache saved</div>
        <div className="mt-1 text-lg tracking-tight tabular-nums text-foreground">{formatUsd(report.totals.cacheSavingsMicrousd)}</div>
        <div className="text-meta text-muted-foreground/70">reasoning {formatTokens(report.totals.reasoningTokens)}, inside output</div>
      </div>
    </section>
  </div>;
}
