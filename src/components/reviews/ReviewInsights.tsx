import { useMemo, useState } from "react";
import { cn } from "@/lib/utils";
import { RowButton } from "@/components/ui/row";
import { Segmented } from "@/components/ui/segmented";
import type { ReviewJob, ReviewOverviewStats, ReviewSeverity } from "../../protocol/generated/protocol";

// Compact analytics module derived purely from the overview's jobs and stats:
// a stacked timeline of reviews or findings paired with a repository or
// decision breakdown. Uses Bridge's semantic tokens only.

type ChartMetric = "reviews" | "findings";

export interface ActivityBucket {
  key: string;
  label: string;
  reviews: number;
  posted: number;
  waiting: number;
  failed: number;
  other: number;
  findings: {
    total: number;
    critical: number;
    major: number;
    minor: number;
    nit: number;
  };
}

export interface RepositoryBreakdownRow {
  repo: string;
  reviews: number;
  findings: number;
  critical: number;
  waiting: number;
}

const DAY_MS = 24 * 60 * 60 * 1000;

const dayKeyUtc = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

const shortDayLabel = (isoDate: string): string => {
  const parsed = Date.parse(`${isoDate}T00:00:00Z`);
  if (Number.isNaN(parsed)) return isoDate;
  return new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", timeZone: "UTC" }).format(new Date(parsed));
};

const emptyBucket = (key: string): ActivityBucket => ({
  key,
  label: shortDayLabel(key),
  reviews: 0,
  posted: 0,
  waiting: 0,
  failed: 0,
  other: 0,
  findings: { total: 0, critical: 0, major: 0, minor: 0, nit: 0 },
});

const accumulateJob = (bucket: ActivityBucket, job: ReviewJob): void => {
  bucket.reviews += 1;
  if (job.status === "posted") bucket.posted += 1;
  else if (job.status === "drafted") bucket.waiting += 1;
  else if (job.status === "failed" || job.status === "interrupted") bucket.failed += 1;
  else bucket.other += 1;
  bucket.findings.total += job.findingCounts.total;
  bucket.findings.critical += job.findingCounts.critical;
  bucket.findings.major += job.findingCounts.major;
  bucket.findings.minor += job.findingCounts.minor;
  bucket.findings.nit += job.findingCounts.nit;
};

/** Bucket jobs across the selected period into evenly spaced calendar slots. */
export function buildActivityBuckets(jobs: ReviewJob[], period: 7 | 30 | "all", now: number): ActivityBucket[] {
  const todayStart = Math.floor(now / DAY_MS) * DAY_MS;
  const timestamps = jobs.map(job => Date.parse(job.createdAt)).filter(ts => !Number.isNaN(ts));

  let startDay: number;
  let endDay = todayStart;
  if (period === 7 || period === 30) {
    startDay = todayStart - (period - 1) * DAY_MS;
  } else {
    const earliest = timestamps.length > 0 ? Math.floor(Math.min(...timestamps) / DAY_MS) * DAY_MS : todayStart - 6 * DAY_MS;
    const latest = timestamps.length > 0 ? Math.floor(Math.max(...timestamps) / DAY_MS) * DAY_MS : todayStart;
    endDay = Math.max(todayStart, latest);
    startDay = Math.min(earliest, endDay - 6 * DAY_MS);
  }

  const totalDays = Math.max(1, Math.round((endDay - startDay) / DAY_MS) + 1);
  // Keep bar count sleek and legible: daily up to 30 days, otherwise <= 24 multi-day buckets.
  const stepDays = totalDays <= 30 ? 1 : Math.ceil(totalDays / 24);
  const slotCount = Math.ceil(totalDays / stepDays);
  const buckets: ActivityBucket[] = [];
  for (let i = 0; i < slotCount; i += 1) {
    const slotMs = startDay + i * stepDays * DAY_MS;
    buckets.push(emptyBucket(dayKeyUtc(slotMs)));
  }

  for (const job of jobs) {
    const parsed = Date.parse(job.createdAt);
    if (Number.isNaN(parsed)) continue;
    const dayMs = Math.floor(parsed / DAY_MS) * DAY_MS;
    const offsetDays = Math.round((dayMs - startDay) / DAY_MS);
    if (offsetDays < 0) continue;
    const idx = Math.min(buckets.length - 1, Math.floor(offsetDays / stepDays));
    if (idx >= 0 && idx < buckets.length) accumulateJob(buckets[idx], job);
  }

  return buckets;
}

/** Top repositories by review volume, then finding count. */
export function buildRepositoryBreakdown(jobs: ReviewJob[], limit = 5): RepositoryBreakdownRow[] {
  const byRepo = new Map<string, RepositoryBreakdownRow>();
  for (const job of jobs) {
    if (!job.repoOwner || !job.repoName) continue;
    const repo = `${job.repoOwner}/${job.repoName}`;
    const current = byRepo.get(repo) ?? { repo, reviews: 0, findings: 0, critical: 0, waiting: 0 };
    current.reviews += 1;
    current.findings += job.findingCounts.total;
    current.critical += job.findingCounts.critical;
    if (job.status === "drafted") current.waiting += 1;
    byRepo.set(repo, current);
  }
  return [...byRepo.values()]
    .sort((a, b) => b.reviews - a.reviews || b.findings - a.findings || a.repo.localeCompare(b.repo))
    .slice(0, limit);
}

const FINDING_SERIES: ReadonlyArray<{ key: ReviewSeverity; label: string; fill: string; dot: string }> = [
  { key: "critical", label: "Critical", fill: "fill-destructive", dot: "bg-destructive" },
  { key: "major", label: "Major", fill: "fill-warning", dot: "bg-warning" },
  { key: "minor", label: "Minor", fill: "fill-info", dot: "bg-info" },
  { key: "nit", label: "Nit", fill: "fill-muted-foreground/45", dot: "bg-muted-foreground/45" },
];

const REVIEW_SERIES: ReadonlyArray<{ key: "posted" | "waiting" | "failed" | "other"; label: string; fill: string; dot: string }> = [
  { key: "posted", label: "Posted", fill: "fill-success", dot: "bg-success" },
  { key: "waiting", label: "Needs you", fill: "fill-info", dot: "bg-info" },
  { key: "failed", label: "Failed", fill: "fill-destructive", dot: "bg-destructive" },
  { key: "other", label: "In progress", fill: "fill-muted-foreground/45", dot: "bg-muted-foreground/45" },
];

function ActivityChart({ buckets, metric }: { buckets: ActivityBucket[]; metric: ChartMetric }) {
  const [hovered, setHovered] = useState<number | null>(null);
  const totals = buckets.map(bucket => metric === "reviews" ? bucket.reviews : bucket.findings.total);
  const max = Math.max(1, ...totals);

  const width = 560;
  const height = 112;
  const padTop = 8;
  const padBottom = 6;
  const plotHeight = height - padTop - padBottom;
  const slotWidth = width / Math.max(1, buckets.length);
  const barWidth = Math.max(4, Math.min(20, slotWidth * 0.62));

  const active = hovered !== null ? buckets[hovered] : undefined;
  const midIndex = Math.floor((buckets.length - 1) / 2);
  const axisLabels = buckets.length <= 1
    ? [buckets[0]?.label ?? ""]
    : [buckets[0].label, buckets[midIndex].label, buckets[buckets.length - 1].label];

  const activeSummary = active
    ? metric === "reviews"
      ? `${active.label} · ${active.reviews} ${active.reviews === 1 ? "review" : "reviews"}`
      : `${active.label} · ${active.findings.total} ${active.findings.total === 1 ? "finding" : "findings"}`
    : undefined;

  return <div>
    <div className="mb-2 flex min-h-4 items-center justify-between text-caption text-muted-foreground">
      <span className="tabular-nums">{activeSummary ?? (metric === "reviews" ? "Daily reviews" : "Daily findings by severity")}</span>
      <span className="tabular-nums">Peak {max}</span>
    </div>
    <svg
      viewBox={`0 0 ${width} ${height}`}
      className="h-28 w-full overflow-visible"
      role="img"
      aria-label={metric === "reviews" ? "Reviews over time" : "Findings over time"}
      onMouseLeave={() => setHovered(null)}
    >
      <line x1={0} y1={padTop} x2={width} y2={padTop} className="stroke-border/50" strokeDasharray="2 3" strokeWidth={1} />
      <line x1={0} y1={padTop + plotHeight / 2} x2={width} y2={padTop + plotHeight / 2} className="stroke-border/40" strokeDasharray="2 3" strokeWidth={1} />
      <line x1={0} y1={padTop + plotHeight} x2={width} y2={padTop + plotHeight} className="stroke-border" strokeWidth={1} />

      {buckets.map((bucket, index) => {
        const xCenter = index * slotWidth + slotWidth / 2;
        const x = xCenter - barWidth / 2;
        const total = totals[index];
        const isHovered = hovered === index;

        const segments = metric === "reviews"
          ? REVIEW_SERIES.map(series => ({ key: series.key, count: bucket[series.key], fill: series.fill })).filter(item => item.count > 0)
          : FINDING_SERIES.map(series => ({ key: series.key, count: bucket.findings[series.key], fill: series.fill })).filter(item => item.count > 0);

        let cursorY = padTop + plotHeight;
        return <g
          key={bucket.key}
          onMouseEnter={() => setHovered(index)}
          className="cursor-default"
        >
          <rect
            x={index * slotWidth}
            y={0}
            width={slotWidth}
            height={height}
            className={isHovered ? "fill-accent/60" : "fill-transparent"}
          />
          {total === 0 ? (
            <rect
              x={x}
              y={padTop + plotHeight - 2}
              width={barWidth}
              height={2}
              rx={1}
              className="fill-border/90"
            />
          ) : segments.map((segment, segIdx) => {
            const segHeight = Math.max(2, (segment.count / max) * plotHeight);
            cursorY -= segHeight;
            const gap = segIdx > 0 ? 1 : 0;
            const drawHeight = Math.max(1.5, segHeight - gap);
            return <rect
              key={segment.key}
              x={x}
              y={cursorY}
              width={barWidth}
              height={drawHeight}
              rx={segIdx === segments.length - 1 ? 2 : 0.5}
              className={cn(segment.fill, "transition-opacity", hovered !== null && !isHovered && "opacity-45")}
            />;
          })}
          <title>{`${bucket.label}: ${total} ${metric === "reviews" ? "reviews" : "findings"}`}</title>
        </g>;
      })}
    </svg>
    <div className="mt-1.5 flex items-center justify-between text-micro tabular-nums text-muted-foreground">
      {axisLabels.map((label, idx) => <span key={`${label}-${idx}`}>{label}</span>)}
    </div>
    <div className="mt-3 flex flex-wrap items-center gap-x-3.5 gap-y-1 text-caption text-muted-foreground">
      {(metric === "reviews" ? REVIEW_SERIES : FINDING_SERIES).map(series => (
        <span key={series.key} className="inline-flex items-center gap-1.5">
          <span className={cn("size-1.5 rounded-full", series.dot)} aria-hidden="true" />
          {series.label}
        </span>
      ))}
    </div>
  </div>;
}

function DecisionBreakdown({ stats }: { stats: ReviewOverviewStats }) {
  const rows = [
    { label: "Kept", count: stats.kept, bar: "bg-success" },
    { label: "Edited", count: stats.edited, bar: "bg-info" },
    { label: "Dropped", count: stats.dropped, bar: "bg-muted-foreground/45" },
    { label: "Pending", count: stats.pending, bar: "bg-warning" },
  ];
  const total = Math.max(1, rows.reduce((sum, item) => sum + item.count, 0));

  return <div className="flex flex-col gap-3">
    <div className="flex items-baseline justify-between">
      <h2 className="text-ui font-medium text-foreground">Triage outcomes</h2>
      <span className="text-caption tabular-nums text-muted-foreground">{stats.findings.total} total</span>
    </div>
    <ul className="grid gap-2.5">
      {rows.map(row => {
        const pct = stats.findings.total > 0 ? Math.round((row.count / total) * 100) : 0;
        return <li key={row.label} className="grid gap-1">
          <div className="flex items-baseline justify-between text-meta">
            <span className="text-foreground">{row.label}</span>
            <span className="tabular-nums text-muted-foreground">{row.count} <span className="text-caption">({pct}%)</span></span>
          </div>
          <div className="h-1 w-full overflow-hidden rounded-full bg-muted">
            <div className={cn("h-full rounded-full", row.bar)} style={{ width: `${pct}%` }} />
          </div>
        </li>;
      })}
    </ul>
  </div>;
}

export function ReviewInsights({ jobs, stats, period, now, selectedRepository, onSelectRepository }: {
  jobs: ReviewJob[];
  stats: ReviewOverviewStats;
  period: 7 | 30 | "all";
  now: number;
  selectedRepository: string;
  onSelectRepository: (repository: string) => void;
}) {
  const [metric, setMetric] = useState<ChartMetric>("reviews");
  const buckets = useMemo(() => buildActivityBuckets(jobs, period, now), [jobs, period, now]);
  const repos = useMemo(() => buildRepositoryBreakdown(jobs), [jobs]);
  const showRepos = repos.length > 1 && !selectedRepository;
  const maxRepoReviews = Math.max(1, ...repos.map(row => row.reviews));

  if (jobs.length === 0) return null;

  return <section
    aria-label="Review activity"
    className="u-surface grid grid-cols-1 divide-y divide-border overflow-hidden rounded-card lg:grid-cols-[minmax(0,1.55fr)_minmax(0,1fr)] lg:divide-x lg:divide-y-0"
  >
    <div className="min-w-0 px-5 py-4">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-ui font-medium text-foreground">Activity</h2>
        <Segmented<ChartMetric>
          label="Activity metric"
          value={metric}
          options={[{ value: "reviews", label: "Reviews" }, { value: "findings", label: "Findings" }]}
          onChange={setMetric}
        />
      </div>
      <ActivityChart buckets={buckets} metric={metric} />
    </div>

    <div className="min-w-0 px-5 py-4">
      {showRepos ? (
        <div className="flex flex-col gap-3">
          <div className="flex items-baseline justify-between">
            <h2 className="text-ui font-medium text-foreground">Top repositories</h2>
            <span className="text-caption text-muted-foreground">Click to filter</span>
          </div>
          <ul className="-mx-2 grid gap-1">
            {repos.map(row => {
              const share = Math.round((row.reviews / maxRepoReviews) * 100);
              return <li key={row.repo}>
                <RowButton
                  size="bare"
                  data-repo-leader={row.repo}
                  onClick={() => onSelectRepository(selectedRepository === row.repo ? "" : row.repo)}
                  className="group"
                >
                  <span className="grid w-full gap-1 px-2 py-1.5">
                    <span className="flex items-baseline justify-between gap-2">
                      <span className="min-w-0 truncate font-mono text-meta text-foreground">{row.repo}</span>
                      <span className="shrink-0 text-caption tabular-nums text-muted-foreground">
                        {row.reviews} {row.reviews === 1 ? "review" : "reviews"} · {row.findings} {row.findings === 1 ? "finding" : "findings"}
                      </span>
                    </span>
                    <span className="block h-1 w-full overflow-hidden rounded-full bg-muted">
                      <span className="block h-full rounded-full bg-foreground/70 transition-all group-hover:bg-foreground" style={{ width: `${share}%` }} />
                    </span>
                  </span>
                </RowButton>
              </li>;
            })}
          </ul>
        </div>
      ) : (
        <DecisionBreakdown stats={stats} />
      )}
    </div>
  </section>;
}
