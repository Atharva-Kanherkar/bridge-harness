import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ChevronRight, CircleAlert, CircleCheck, RefreshCw, Search, Send, SquareArrowOutUpRight, X } from "lucide-react";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { InputGroup, InputGroupAddon, InputGroupInput } from "@/components/ui/input-group";
import { RowButton } from "@/components/ui/row";
import { Segmented } from "@/components/ui/segmented";
import { SelectField } from "@/components/ui/select";
import { Tip } from "@/components/ui/tooltip";
import { SCREEN_CONTENT, ScreenHeading } from "@/components/ui/screen";
import { bridgeApi } from "../../api";
import { friendlyError } from "../../errors";
import { relativeTime } from "../workDashboard";
import { formatTokens, formatUsd } from "../../usageReport";
import { HarnessMark } from "../harnessMarks";
import { GithubMarkdown } from "../github/GithubMarkdown";
import { ReviewDraft } from "../github/ReviewDraft";
import { ReviewActivity } from "./ReviewActivity";
import { ReviewInsights } from "./ReviewInsights";
import { ReviewSettings } from "./ReviewSettings";
import type { AdapterDescriptor } from "../../types";
import { formatElapsed } from "../github/ReviewJobs";
import { harnessLabel, REVIEW_STATUS, SEVERITIES, SEVERITY_TEXT, type ReviewStatusTone } from "../github/reviewLabels";
import type {
  ReviewFindingDecision, ReviewHarnessStats, ReviewJob, ReviewJobDetail, ReviewOverview, ReviewOverviewFinding, ReviewOverviewStats, ReviewSeverity,
} from "../../protocol/generated/protocol";
import { Skeleton, SkeletonDot, SkeletonRegion, SkeletonRows, SkeletonText } from "@/components/ui/skeleton";
import { useLatest } from "../../useLatest";
import { useResetOnChange } from "../../useResetOnChange";

// Every PR review Bridge ran, across repositories: what is waiting for the
// person, what is running, the numbers for a period, how each reviewer does,
// and every review and finding. A row opens the same triage as the GitHub
// pane. Kept current by `reviews/job_updated`.

type Period = 7 | 30 | "all";
type JobFilter = "all" | "waiting" | "running" | "posted" | "failed";
type Tab = "reviews" | "findings";

const PERIODS: { value: Period; label: string }[] = [{ value: 7, label: "7 days" }, { value: 30, label: "30 days" }, { value: "all", label: "All" }];
const JOB_FILTERS: { value: JobFilter; label: string }[] = [
  { value: "all", label: "All" }, { value: "waiting", label: "Needs you" }, { value: "running", label: "Running" }, { value: "posted", label: "Posted" }, { value: "failed", label: "Failed" },
];
const SURFACE = "u-surface overflow-hidden rounded-card";
const EYEBROW = "text-caption font-medium text-muted-foreground";
/** Coalesce bursts of job updates (a review emits one per step) into one read. */
const REFETCH_DELAY_MS = 400;

const SEVERITY_FILL: Record<ReviewSeverity, string> = {
  critical: "bg-destructive",
  major: "bg-warning",
  minor: "bg-info",
  nit: "bg-muted-foreground/45",
};

const SEVERITY_PILL: Record<ReviewSeverity, string> = {
  critical: "bg-destructive/10 text-destructive",
  major: "bg-warning/10 text-warning",
  minor: "bg-info/10 text-info",
  nit: "bg-muted text-muted-foreground",
};

const DECISION_LABEL: Record<ReviewFindingDecision, string> = {
  pending: "Not decided",
  kept: "Kept",
  edited: "Edited",
  dropped: "Dropped",
};

const DECISION_PILL: Record<ReviewFindingDecision, string> = {
  kept: "bg-success/10 text-success",
  edited: "bg-info/10 text-info",
  dropped: "bg-muted text-muted-foreground",
  pending: "text-muted-foreground",
};

const tone = (job: ReviewJob): ReviewStatusTone => REVIEW_STATUS[job.status].tone;
const matchesFilter = (job: ReviewJob, filter: JobFilter) =>
  filter === "all" || (filter === "waiting" ? job.status === "drafted" : filter === "posted" ? job.status === "posted" : filter === "failed" ? tone(job) === "failed" : tone(job) === "running");
const repoOf = (item: { repoOwner?: string | null; repoName?: string | null }) => item.repoOwner && item.repoName ? `${item.repoOwner}/${item.repoName}` : undefined;
const repositoryUrl = (job: ReviewJob) => { const repo = repoOf(job); return repo ? `https://github.com/${repo}` : undefined; };
const capitalize = (value: string) => value.charAt(0).toUpperCase() + value.slice(1);

/** `(kept + edited) / decided`, or undefined when nothing was decided: no
 *  decisions is not a 0% kept rate. */
export function keptRate(stats: Pick<ReviewOverviewStats, "kept" | "edited" | "dropped">): number | undefined {
  const decided = stats.kept + stats.edited + stats.dropped;
  return decided === 0 ? undefined : (stats.kept + stats.edited) / decided;
}

const percent = (value: number | undefined) => value === undefined ? "–" : `${Math.round(value * 100)}%`;
const seconds = (value: number | null | undefined) => value == null ? "–" : formatElapsed(value * 1000);

function Tile({ label, value, sub, children }: { label: string; value: string; sub?: ReactNode; children?: ReactNode }) {
  return <div data-tile={label} className="flex min-w-0 flex-col gap-1 bg-card px-5 py-4">
    <p className={EYEBROW}>{label}</p>
    <p className="font-display text-title font-medium tabular-nums tracking-tight text-foreground">{value}</p>
    {sub && <p className="text-caption text-muted-foreground">{sub}</p>}
    {children}
  </div>;
}

/** Findings by severity: slim segmented proportion bar with inline legend. */
function SeverityBar({ counts }: { counts: ReviewOverviewStats["findings"] }) {
  const present = SEVERITIES.filter(severity => counts[severity] > 0);
  if (counts.total === 0) return null;
  return <div className="mt-1.5">
    <div className="flex h-1 gap-0.5 overflow-hidden rounded-full bg-muted" role="img" aria-label={present.map(severity => `${counts[severity]} ${severity}`).join(", ")}>
      {present.map(severity => <span key={severity} className={cn("h-full first:rounded-l-full last:rounded-r-full", SEVERITY_FILL[severity])} style={{ flexGrow: counts[severity] }} />)}
    </div>
    <p className="mt-1.5 flex flex-wrap gap-x-2.5 gap-y-0.5 text-caption tabular-nums text-muted-foreground">
      {present.map(severity => <span key={severity} className="inline-flex items-center gap-1">
        <span className={cn("size-1.5 rounded-full", SEVERITY_FILL[severity])} aria-hidden="true" />
        {counts[severity]} {severity}
      </span>)}
    </p>
  </div>;
}

function SeverityPill({ severity }: { severity: ReviewSeverity }) {
  return <span className={cn("inline-flex items-center gap-1.5 rounded-badge px-2 py-0.5 text-caption font-medium whitespace-nowrap", SEVERITY_PILL[severity])}>
    <span className={cn("size-1.5 shrink-0 rounded-full", SEVERITY_FILL[severity])} aria-hidden="true" />
    {capitalize(severity)}
  </span>;
}

function StatusLabel({ job, now }: { job: ReviewJob; now: number }) {
  const status = REVIEW_STATUS[job.status];
  const Icon = status.tone === "failed" ? CircleAlert : status.tone === "done" ? CircleCheck : null;
  const since = status.tone === "running" && job.status !== "posting" ? Date.parse(job.startedAt ?? job.createdAt) : NaN;
  return <span className={cn(
    "inline-flex items-center gap-1.5 whitespace-nowrap rounded-badge px-2 py-0.5 text-caption font-medium",
    status.tone === "failed" && "bg-destructive/10 text-destructive",
    status.tone === "done" && "bg-success/10 text-success",
    status.tone === "waiting" && "bg-info/10 text-info",
    status.tone === "running" && "bg-muted text-foreground",
    status.tone === "quiet" && "bg-muted text-muted-foreground",
  )}>
    {status.tone === "running" ? <SkeletonDot /> : Icon ? <Icon size={11} aria-hidden="true" /> : <span className="size-1.5 rounded-full bg-info" aria-hidden="true" />}
    {status.label}
    {!Number.isNaN(since) && <span className="font-mono text-micro tabular-nums text-muted-foreground">{formatElapsed(now - since)}</span>}
  </span>;
}

function Reviewers({ harnesses }: { harnesses: string[] }) {
  return <span className="inline-flex flex-wrap items-center gap-1">
    {harnesses.map(harness => <span key={harness} className="inline-flex items-center gap-1 rounded-chip border border-border bg-background px-1.5 py-0.5 text-caption font-medium text-foreground">
      <HarnessMark harness={harness} size={11} />
      {harnessLabel(harness)}
    </span>)}
  </span>;
}

function Counts({ job }: { job: ReviewJob }) {
  if (!["drafted", "posting", "posted"].includes(job.status)) return <span className="text-caption text-muted-foreground">–</span>;
  if (job.findingCounts.total === 0) return <span className="text-caption text-muted-foreground">None</span>;
  return <span className="inline-flex flex-wrap items-center gap-2 text-caption tabular-nums">
    {SEVERITIES.filter(severity => job.findingCounts[severity] > 0).map(severity => (
      <span key={severity} className={cn("inline-flex items-center gap-1 whitespace-nowrap font-medium", SEVERITY_TEXT[severity])}>
        <span className={cn("size-1.5 rounded-full", SEVERITY_FILL[severity])} aria-hidden="true" />
        {job.findingCounts[severity]} {severity}
      </span>
    ))}
  </span>;
}

function QueuePane({ title, accent, jobs, empty, now, onOpen }: {
  title: string;
  accent: "waiting" | "running";
  jobs: ReviewJob[];
  empty: string;
  now: number;
  onOpen: (job: ReviewJob) => void;
}) {
  return <section aria-label={title} className="flex min-w-0 flex-col">
    <header className="flex items-center justify-between gap-2 border-b border-border/70 px-4 py-2.5">
      <h2 className="flex items-center gap-2 text-ui font-medium text-foreground">
        {accent === "running" && jobs.length > 0
          ? <SkeletonDot />
          : <span className={cn("size-1.5 rounded-full", jobs.length > 0 ? "bg-info" : "bg-muted-foreground/30")} aria-hidden="true" />}
        {title}
      </h2>
      <span className={cn(
        "rounded-badge px-2 py-0.5 text-caption font-medium tabular-nums",
        accent === "waiting" && jobs.length > 0 ? "bg-foreground text-background" : "bg-muted text-muted-foreground",
      )}>{jobs.length}</span>
    </header>
    {jobs.length === 0
      ? <p className="px-4 py-3.5 text-meta text-muted-foreground">{empty}</p>
      : <ul className="divide-y divide-border/60">{jobs.map(job => <li key={job.id}>
          <RowButton shape="flush" size="bare" data-open-job={job.id} onClick={() => onOpen(job)} className="group block">
            <div className="w-full px-4 py-3">
              <div className="flex w-full items-center gap-2.5">
                <Tip label={job.prTitle ?? undefined}><span className="min-w-0 flex-1 truncate text-ui font-medium text-foreground">{job.prTitle ?? `Pull request #${job.number}`}</span></Tip>
                <StatusLabel job={job} now={now} />
                <ChevronRight size={14} aria-hidden="true" className="shrink-0 text-muted-foreground/45 transition-transform group-hover:translate-x-0.5 group-hover:text-foreground" />
              </div>
              <div className="mt-1.5 flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
                <span className="truncate font-mono text-caption text-muted-foreground">{repoOf(job) ?? "Repository"} #{job.number}</span>
                <span className="flex flex-wrap items-center gap-2">
                  <Reviewers harnesses={job.harnesses} />
                  {job.status === "drafted" && <Counts job={job} />}
                </span>
              </div>
            </div>
          </RowButton>
        </li>)}</ul>}
  </section>;
}

function ReviewersTable({ rows }: { rows: ReviewHarnessStats[] }) {
  return <section aria-label="Reviewers" className={SURFACE}>
    <header className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 border-b border-border/70 px-5 py-3">
      <h2 className="text-ui font-medium text-foreground">Reviewers</h2>
      <p className="text-caption text-muted-foreground">Kept rate is what you kept or edited of what you decided. A finding both reviewers flagged counts for each.</p>
    </header>
    {rows.length === 0
      ? <p className="px-5 py-4 text-meta text-muted-foreground">No reviewer has run in this period.</p>
      : <div className="overflow-x-auto"><table className="w-full min-w-[600px] text-left text-meta">
          <thead><tr className="border-b border-border/70 bg-muted/25 text-caption text-muted-foreground">
            <th scope="col" className="py-2 pl-5 pr-3 font-medium">Reviewer</th>
            {["Reviews", "Failed", "Findings", "Kept rate", "Median time", "Spend"].map(head => (
              <th key={head} scope="col" className="py-2 px-3 text-right font-medium last:pr-5">{head}</th>
            ))}
          </tr></thead>
          <tbody className="divide-y divide-border/60">{rows.map(row => {
            const rate = row.kept + row.dropped === 0 ? undefined : row.kept / (row.kept + row.dropped);
            return <tr key={row.harness} data-reviewer={row.harness} className="transition-colors hover:bg-accent/50">
              <th scope="row" className="py-2.5 pl-5 pr-3 font-medium text-foreground">
                <span className="inline-flex items-center gap-2">
                  <HarnessMark harness={row.harness} size={14} />
                  {harnessLabel(row.harness)}
                </span>
              </th>
              <td className="px-3 py-2.5 text-right tabular-nums text-foreground">{row.passes}</td>
              <td className={cn("px-3 py-2.5 text-right tabular-nums", row.failed > 0 ? "font-medium text-destructive" : "text-muted-foreground")}>{row.failed}</td>
              <td className="px-3 py-2.5 text-right tabular-nums text-foreground">{row.findings}</td>
              <td className="px-3 py-2.5 text-right tabular-nums">
                <span className="inline-flex items-center justify-end gap-2">
                  {rate !== undefined && <span className="hidden h-1 w-12 overflow-hidden rounded-full bg-muted sm:inline-block" aria-hidden="true">
                    <span className="block h-full rounded-full bg-foreground/75" style={{ width: `${Math.round(rate * 100)}%` }} />
                  </span>}
                  <span className={rate === undefined ? "text-muted-foreground" : "font-medium text-foreground"}>{percent(rate)}</span>
                </span>
              </td>
              <td className="px-3 py-2.5 text-right tabular-nums text-muted-foreground">{seconds(row.medianSeconds)}</td>
              <td className="py-2.5 pl-3 pr-5 text-right tabular-nums">
                {row.spendMicrousd === 0
                  ? <Tip label="This harness reports no cost"><span className="text-caption text-muted-foreground">Not reported</span></Tip>
                  : <span className="text-foreground">{formatUsd(row.spendMicrousd)}</span>}
              </td>
            </tr>;
          })}</tbody>
        </table></div>}
  </section>;
}

function ReviewsTable({ jobs, filter, now, onOpen }: { jobs: ReviewJob[]; filter: JobFilter; now: number; onOpen: (job: ReviewJob) => void }) {
  const shown = jobs.filter(job => matchesFilter(job, filter));
  if (shown.length === 0) {
    return <p className="px-5 py-8 text-center text-meta text-muted-foreground">
      {jobs.length === 0 ? "No reviews in this period. Start one from a pull request's Review button in the GitHub pane." : "No reviews match this filter."}
    </p>;
  }
  return <div className="overflow-x-auto"><table className="w-full min-w-[720px] text-left text-meta">
    <thead><tr className="border-b border-border/70 bg-muted/25 text-caption text-muted-foreground">
      <th scope="col" className="py-2 pl-5 pr-3 font-medium">Pull request</th>
      <th scope="col" className="px-3 py-2 font-medium">Reviewers</th>
      <th scope="col" className="px-3 py-2 font-medium">Status</th>
      <th scope="col" className="px-3 py-2 font-medium">Findings</th>
      <th scope="col" className="py-2 pl-3 pr-5 text-right font-medium">Started</th>
    </tr></thead>
    <tbody className="divide-y divide-border/60">{shown.map(job => <tr
      key={job.id}
      data-job-row={job.id}
      onClick={() => onOpen(job)}
      className="group cursor-pointer transition-colors hover:bg-accent/55"
    >
      <td className="max-w-[340px] py-2.5 pl-5 pr-3">
        <RowButton size="bare" tone="plain" onClick={event => { event.stopPropagation(); onOpen(job); }}>
          <span className="min-w-0 flex-1">
            <Tip label={job.prTitle ?? undefined}><span className="block truncate text-ui font-medium text-foreground">{job.prTitle ?? `Pull request #${job.number}`}</span></Tip>
            <span className="mt-0.5 flex flex-wrap items-center gap-1.5 text-caption text-muted-foreground">
              <span className="truncate font-mono">{repoOf(job) ?? "Repository"} #{job.number}</span>
              {job.trigger === "push" && <span className="rounded-sm bg-muted px-1.5 py-px text-micro text-muted-foreground">On push</span>}
              {job.incrementalFromSha && <span className="rounded-sm bg-muted px-1.5 py-px text-micro text-muted-foreground">Re-review</span>}
            </span>
          </span>
        </RowButton>
      </td>
      <td className="px-3 py-2.5"><Reviewers harnesses={job.harnesses} /></td>
      <td className="px-3 py-2.5"><StatusLabel job={job} now={now} /></td>
      <td className="px-3 py-2.5"><Counts job={job} /></td>
      <td className="whitespace-nowrap py-2.5 pl-3 pr-5 text-right text-caption tabular-nums text-muted-foreground">
        <span className="inline-flex items-center justify-end gap-1.5">
          {relativeTime(job.createdAt, new Date(now))}
          <ChevronRight size={13} aria-hidden="true" className="text-muted-foreground/40 transition-transform group-hover:translate-x-0.5 group-hover:text-foreground" />
        </span>
      </td>
    </tr>)}</tbody>
  </table></div>;
}

function FindingsTable({ findings, query, severity, onOpenJob }: {
  findings: ReviewOverviewFinding[];
  query: string;
  severity: ReviewSeverity | "all";
  onOpenJob: (jobId: string) => void;
}) {
  const needle = query.trim().toLowerCase();
  const shown = findings.filter(item =>
    (severity === "all" || item.finding.severity === severity)
    && (!needle || [item.finding.title, item.finding.body, item.finding.path, repoOf(item) ?? "", item.prTitle ?? ""].some(text => text.toLowerCase().includes(needle))));

  if (shown.length === 0) {
    return <p className="px-5 py-8 text-center text-meta text-muted-foreground">{findings.length === 0 ? "No findings in this period." : "No findings match."}</p>;
  }

  return <ul className="divide-y divide-border/60">{shown.map(item => <li key={item.finding.id} className="min-w-0">
    <RowButton size="bare" shape="flush" data-finding-row={item.finding.id} onClick={() => onOpenJob(item.finding.jobId)} className="group">
      <span className="grid w-full grid-cols-[88px_minmax(0,1fr)_auto] items-center gap-3.5 px-5 py-3">
        <span><SeverityPill severity={item.finding.severity} /></span>
        <span className="min-w-0">
          <span className="block truncate text-ui font-medium text-foreground">{item.finding.title}</span>
          <span className="mt-0.5 block truncate font-mono text-caption text-muted-foreground">
            {item.finding.path}:{item.finding.line} · {repoOf(item)} #{item.number}
          </span>
        </span>
        <span className="flex items-center gap-2.5">
          <span className="flex flex-col items-end gap-1 text-caption text-muted-foreground">
            <span className={cn("rounded-badge px-2 py-0.5 text-caption font-medium", DECISION_PILL[item.finding.decision])}>
              {DECISION_LABEL[item.finding.decision]}
            </span>
            <span className="text-caption text-muted-foreground">
              {[item.harnesses.map(harnessLabel).join(" and "), item.finding.postedAt && "posted", item.finding.fixedInSha && "fixed later"].filter(Boolean).join(" · ")}
            </span>
          </span>
          <ChevronRight size={14} aria-hidden="true" className="text-muted-foreground/40 transition-transform group-hover:translate-x-0.5 group-hover:text-foreground" />
        </span>
      </span>
    </RowButton>
  </li>)}</ul>;
}

type DetailTab = "findings" | "activity";

const openingTab = (job: ReviewJob): DetailTab => tone(job) === "running" ? "activity" : "findings";

function JobDetail({ jobId, fallback, now, onClose, onOpenChat }: { jobId: string; fallback?: ReviewJob; now: number; onClose: () => void; onOpenChat?: (sessionId: string) => void }) {
  const [detail, setDetail] = useState<ReviewJobDetail>();
  // A review still working opens on what it is doing; a finished one on what it found.
  const [picked, setView] = useState<DetailTab | undefined>(() => fallback && openingTab(fallback));
  const [error, setError] = useState<string>();
  const closeRef = useRef<HTMLButtonElement>(null);
  const load = useCallback(() => {
    bridgeApi.getReview(jobId).then(setDetail, cause => setError(friendlyError(cause, "Couldn't load this review.")));
  }, [jobId]);
  useResetOnChange([jobId], () => { setDetail(undefined); setError(undefined); });
  useEffect(() => { load(); }, [load]);
  // The fresh job from the overview (live) wins over the detail's snapshot.
  const job = fallback ?? detail?.job;
  // Opened from the sidebar's Active group before the overview arrived: the
  // tab is chosen once the job is known, not from the empty first render.
  useResetOnChange([job === undefined], () => { if (job) setView(current => current ?? openingTab(job)); });
  const view = picked ?? "findings";
  useEffect(() => { closeRef.current?.focus(); }, [jobId]);
  useEffect(() => {
    if (fallback && detail && (fallback.status !== detail.job.status || fallback.harnesses.join() !== detail.job.harnesses.join() || fallback.handoffAt !== detail.job.handoffAt)) load();
  }, [fallback?.status, fallback?.harnesses.join(), fallback?.handoffAt]); // eslint-disable-line react-hooks/exhaustive-deps

  return <div className="fixed inset-0 z-40 flex justify-end bg-scrim backdrop-blur-xs" onMouseDown={event => { if (event.target === event.currentTarget) onClose(); }}>
    <aside role="dialog" aria-modal="true" aria-label="Review" data-review-detail={jobId} onKeyDown={event => { if (event.key === "Escape") { event.stopPropagation(); onClose(); } }}
      className="flex h-full w-full max-w-[660px] flex-col border-l border-border bg-background shadow-xl">
      <header className="border-b border-border px-5 py-4">
        <div className="flex items-start justify-between gap-3">
          {job ? <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
              <p className="font-mono text-caption text-muted-foreground">{repoOf(job)} #{job.number}</p>
              {repositoryUrl(job) && <a href={`${repositoryUrl(job)}/pull/${job.number}`} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 text-caption text-muted-foreground transition-colors hover:text-foreground">Open on GitHub <SquareArrowOutUpRight size={11} aria-hidden="true" /></a>}
              {job.postedReviewUrl && <a href={job.postedReviewUrl} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 text-caption font-medium text-foreground hover:underline">Posted review <SquareArrowOutUpRight size={11} aria-hidden="true" /></a>}
            </div>
            <h2 className="mt-1 text-heading font-semibold tracking-tight text-foreground">{job.prTitle ?? `Pull request #${job.number}`}</h2>
            <div className="mt-2.5 flex flex-wrap items-center gap-2">
              <StatusLabel job={job} now={now} />
              <Reviewers harnesses={job.harnesses} />
            </div>
            {job.handoffSessionId && <p data-handoff className="mt-3 flex flex-wrap items-center gap-1.5 rounded-md border border-border bg-muted/40 px-3 py-2 text-meta text-muted-foreground">
              <Send size={12} aria-hidden="true" /> Sent to
              {onOpenChat
                ? <Button variant="link" size="inline" onClick={() => onOpenChat(job.handoffSessionId!)}>{job.handoffChat ?? "its chat"}</Button>
                : <span className="font-medium text-foreground">{job.handoffChat ?? "its chat"}</span>}
              {job.handoffAt && <span>{relativeTime(job.handoffAt, new Date(now))}</span>}
            </p>}
            {!job.handoffSessionId && job.handoffNote && <p data-handoff className="mt-3 rounded-md border border-border bg-muted/40 px-3 py-2 text-meta text-muted-foreground">{job.handoffNote}</p>}
          </div> : <SkeletonRegion label="Loading review" className="flex flex-1 flex-col gap-2"><Skeleton className="h-2.5 w-24" /><Skeleton className="h-5 w-3/5" /><Skeleton className="h-3 w-40" /></SkeletonRegion>}
          <Button ref={closeRef} variant="quiet" size="icon-sm" onClick={onClose} aria-label="Close review" tooltip="Close"><X aria-hidden="true" /></Button>
        </div>
      </header>
      <div className="flex items-center justify-between border-b border-border px-5 py-2.5">
        <Segmented<DetailTab> label="Review view" value={view} options={[{ value: "findings", label: "Findings" }, { value: "activity", label: "Activity" }]} onChange={setView} />
        {job && <span className="text-caption tabular-nums text-muted-foreground">{relativeTime(job.createdAt, new Date(now))}</span>}
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
        {error && <p role="alert" className="mb-3 rounded-md border border-destructive/30 bg-destructive/5 px-3 py-2 text-meta text-destructive">{error}</p>}
        {view === "activity" && job && <ReviewActivity jobId={jobId} passes={detail?.passes ?? []} running={tone(job) === "running"} repositoryUrl={repositoryUrl(job)} />}
        {view === "findings" && <div className="space-y-4">
          {job?.error && <p role="alert" className="rounded-md border border-destructive/30 bg-destructive/5 px-3 py-2 text-meta text-destructive">{friendlyError(job.error, "The review stopped because of an error.")}</p>}
          {!detail && !error && <SkeletonRegion label="Loading review details" className="space-y-4"><SkeletonText lines={3} /><SkeletonRows rows={2} /></SkeletonRegion>}
          {detail?.summary && <section aria-label="Summary" className="rounded-lg border border-border bg-card p-3.5">
            <h3 className={cn(EYEBROW, "mb-1.5")}>Summary</h3>
            <div className="text-meta leading-relaxed text-foreground"><GithubMarkdown text={detail.summary} repositoryUrl={job ? repositoryUrl(job) : undefined} /></div>
          </section>}
          {detail && detail.passes.length > 0 && <section aria-label="Passes" className="overflow-hidden rounded-lg border border-border bg-card">
            <h3 className={cn(EYEBROW, "border-b border-border/70 px-3.5 py-2")}>Reviewers</h3>
            <ul className="divide-y divide-border/60">{detail.passes.map(pass => {
              const took = pass.startedAt && pass.finishedAt ? Date.parse(pass.finishedAt) - Date.parse(pass.startedAt) : NaN;
              return <li key={pass.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3.5 py-2 text-meta">
                <span className="inline-flex w-24 items-center gap-1.5 font-medium text-foreground">
                  <HarnessMark harness={pass.harness} size={12} />
                  {harnessLabel(pass.harness)}
                </span>
                <span className={cn("text-caption font-medium", pass.status === "failed" ? "text-destructive" : pass.status === "done" ? "text-success" : "text-muted-foreground")}>
                  {pass.status === "done" ? "Done" : pass.status === "failed" ? "Failed" : pass.status === "running" ? "Running" : "Cancelled"}
                </span>
                {!Number.isNaN(took) && <span className="tabular-nums text-caption text-muted-foreground">{formatElapsed(took)}</span>}
                <span className="tabular-nums text-caption text-muted-foreground">{formatTokens(pass.tokensIn + pass.tokensOut)} tokens</span>
                <span className="ml-auto tabular-nums text-caption text-muted-foreground">{pass.costMicrousd === 0 ? "cost not reported" : formatUsd(pass.costMicrousd)}</span>
                {pass.error && <span className="basis-full text-caption text-destructive">{friendlyError(pass.error, "This reviewer stopped because of an error.")}</span>}
              </li>;
            })}</ul>
          </section>}
          {job?.status === "drafted"
            ? <section aria-label="Triage" className="overflow-hidden rounded-lg border border-border bg-card [&>[data-review-draft]]:border-t-0"><ReviewDraft job={job} repositoryUrl={repositoryUrl(job)} onPosting={() => load()} /></section>
            : detail && detail.findings.length > 0 && <section aria-label="Findings" className="overflow-hidden rounded-lg border border-border bg-card">
                <h3 className={cn(EYEBROW, "border-b border-border/70 px-3.5 py-2")}>Findings</h3>
                <ul className="divide-y divide-border/60">{detail.findings.map(finding => <li key={finding.id} className="px-3.5 py-2.5">
                  <div className="flex items-start justify-between gap-2">
                    <p className="flex flex-wrap items-center gap-2">
                      <SeverityPill severity={finding.severity} />
                      <span className="text-ui font-medium text-foreground">{finding.title}</span>
                    </p>
                    <span className={cn("shrink-0 rounded-badge px-2 py-0.5 text-caption font-medium", DECISION_PILL[finding.decision])}>{DECISION_LABEL[finding.decision]}</span>
                  </div>
                  <p className="mt-1 font-mono text-caption text-muted-foreground">{finding.path}:{finding.line}{finding.fixedInSha ? " · fixed later" : ""}</p>
                </li>)}</ul>
              </section>}
          {detail && job && tone(job) === "running" && detail.findings.length === 0 && <p className="text-meta text-muted-foreground">Findings appear when the review drafts. Activity shows what the reviewer is doing now.</p>}
        </div>}
      </div>
    </aside>
  </div>;
}

type Mode = "overview" | "settings";

export function ReviewsScreen({ onOpenChat, focusJob, onJobFocused }: {
  onOpenChat?: (sessionId: string) => void;
  /** Open on this job's detail: a review row in the sidebar's Active group. */
  focusJob?: string;
  /** The focus was taken: the host clears it, so coming back to Reviews later
   *  does not reopen the job. */
  onJobFocused?: () => void;
} = {}) {
  const [mode, setMode] = useState<Mode>("overview");
  const [adapters, setAdapters] = useState<AdapterDescriptor[]>();
  const [period, setPeriod] = useState<Period>(30);
  const [repository, setRepository] = useState<string>("");
  const [overview, setOverview] = useState<ReviewOverview>();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string>();
  const [tab, setTab] = useState<Tab>("reviews");
  const [jobFilter, setJobFilter] = useState<JobFilter>("all");
  const [findingQuery, setFindingQuery] = useState("");
  const [findingSeverity, setFindingSeverity] = useState<ReviewSeverity | "all">("all");
  const [openJob, setOpenJob] = useState<string | undefined>(focusJob);
  useResetOnChange([focusJob], () => {
    if (!focusJob) return;
    setMode("overview");
    setOpenJob(focusJob);
  });
  useEffect(() => { if (focusJob) onJobFocused?.(); }, [focusJob, onJobFocused]);
  const [now, setNow] = useState(() => Date.now());
  const query = useLatest({ period, repository });

  const read = useCallback(() => {
    const { period: days, repository: repo } = query.current;
    setLoading(true);
    bridgeApi.reviewOverview(days === "all" ? undefined : days, repo || undefined)
      .then(next => {
        // A later filter change may have landed first; keep only the current one.
        if (query.current.period === days && query.current.repository === repo) { setOverview(next); setError(undefined); setNow(Date.now()); }
      }, cause => setError(friendlyError(cause, "Couldn't load your reviews.")))
      .finally(() => setLoading(false));
  }, [query]);

  // oxlint-disable-next-line react/set-state-in-effect -- read raises its loading flag, shared with the refresh control, and sets the rest from its answer
  useEffect(() => { read(); }, [period, repository, read]);

  // The model catalog each reviewer can pick from.
  useEffect(() => {
    if (mode !== "settings" || adapters) return;
    let active = true;
    bridgeApi.health().then(health => { if (active) setAdapters(health.adapters); }, () => { if (active) setAdapters([]); });
    return () => { active = false; };
  }, [mode, adapters]);

  // Live: any job change rereads the overview, a burst of them once.
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let unlisten: (() => void) | undefined;
    let active = true;
    void bridgeApi.onReviewJobUpdated(() => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => { if (active) read(); }, REFETCH_DELAY_MS);
    }).then(stop => { if (active) unlisten = stop; else stop(); });
    return () => { active = false; if (timer) clearTimeout(timer); unlisten?.(); };
  }, [read]);

  // Running jobs show a clock.
  const anyRunning = overview?.jobs.some(job => tone(job) === "running") ?? false;
  useEffect(() => {
    if (!anyRunning) return;
    const tick = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(tick);
  }, [anyRunning]);

  const jobs = useMemo(() => overview?.jobs ?? [], [overview?.jobs]);
  const waiting = useMemo(() => jobs.filter(job => job.status === "drafted"), [jobs]);
  const running = useMemo(() => jobs.filter(job => tone(job) === "running"), [jobs]);
  const stats = overview?.stats;
  const rate = stats ? keptRate(stats) : undefined;
  const decided = stats ? stats.kept + stats.edited + stats.dropped : 0;
  const unpriced = overview?.harnesses.some(row => row.spendMicrousd === 0 && row.passes > 0) ?? false;
  const opened = openJob ? jobs.find(job => job.id === openJob) : undefined;

  return <div className="h-full min-h-0 overflow-y-auto">
    <div className={SCREEN_CONTENT}>
      <ScreenHeading
        title="Reviews"
        description={mode === "settings" ? "Each reviewer's model and effort, how reviews run, and where they go." : "Every pull request review Bridge ran: what needs you, how each reviewer does, and what was found."}
        className={mode === "overview" ? "mb-4" : undefined}
        action={<Segmented<Mode> label="Reviews view" value={mode} options={[{ value: "overview", label: "Overview" }, { value: "settings", label: "Settings" }]} onChange={setMode} />}
      />

      {mode === "overview" && <div className="mb-5 flex flex-wrap items-center justify-between gap-2 border-y border-border/70 py-2.5">
        <div className="flex flex-wrap items-center gap-2">
          <Segmented<Period> label="Period" value={period} options={PERIODS} onChange={setPeriod} />
          <SelectField label="Repository" size="sm" className="w-auto max-w-[240px]" value={repository} onChange={setRepository} options={[{ value: "", label: "All repositories" }, ...(overview?.repositories ?? []).map(repo => ({ value: repo, label: repo }))]} />
        </div>
        <div className="flex items-center gap-2">
          {running.length > 0 && <span className="inline-flex items-center gap-1.5 rounded-badge bg-muted px-2.5 py-1 text-caption font-medium tabular-nums text-foreground">
            <SkeletonDot />
            {running.length} running
          </span>}
          <Button variant="quiet" size="icon-sm" onClick={read} disabled={loading} loading={loading} aria-label="Refresh reviews" tooltip="Refresh"><RefreshCw aria-hidden="true" /></Button>
        </div>
      </div>}

      {mode === "settings" && (adapters
        ? <ReviewSettings adapters={adapters} />
        : <SkeletonRegion label="Loading the reviewers"><SkeletonRows rows={4} trailing /></SkeletonRegion>)}

      {mode === "overview" && error && <p role="alert" className="mb-4 rounded-md border border-destructive/30 bg-destructive/5 px-3.5 py-2.5 text-meta text-destructive">{error}</p>}

      {mode === "overview" && stats && <div className="space-y-5">
        <div className="grid grid-cols-1 gap-px overflow-hidden rounded-card border border-border bg-border sm:grid-cols-2 lg:grid-cols-3">
          <Tile
            label="Reviews"
            value={String(stats.reviews)}
            sub={[stats.posted && `${stats.posted} posted`, stats.waiting && `${stats.waiting} waiting`, stats.failed && `${stats.failed} failed`].filter(Boolean).join(" · ") || "None yet"}
          />
          <Tile label="Findings" value={String(stats.findings.total)} sub={stats.agreed > 0 ? `${stats.agreed} both reviewers flagged` : undefined}>
            <SeverityBar counts={stats.findings} />
          </Tile>
          <Tile label="Kept" value={percent(rate)} sub={decided === 0 ? "Nothing decided yet" : `${stats.kept + stats.edited} of ${decided} decided`}>
            {rate !== undefined && <div className="mt-1.5 h-1 w-full overflow-hidden rounded-full bg-muted" aria-hidden="true">
              <div className="h-full rounded-full bg-foreground/75" style={{ width: `${Math.round(rate * 100)}%` }} />
            </div>}
          </Tile>
          <Tile label="Fixed later" value={String(stats.fixedLater)} sub="Found fixed by a later review" />
          <Tile label="Median time" value={seconds(stats.medianSeconds)} sub="Start to draft" />
          <Tile label="Spend" value={formatUsd(stats.spendMicrousd)} sub={`${formatTokens(stats.tokensIn + stats.tokensOut)} tokens${unpriced ? " · some reviewers report no cost" : ""}`} />
        </div>

        <div className={cn(SURFACE, "grid grid-cols-1 divide-y divide-border lg:grid-cols-2 lg:divide-x lg:divide-y-0")}>
          <QueuePane
            title="Needs you"
            accent="waiting"
            jobs={waiting}
            empty="No drafts are waiting. A finished review shows up here to keep, drop or edit before it posts."
            now={now}
            onOpen={job => setOpenJob(job.id)}
          />
          <QueuePane
            title="Running"
            accent="running"
            jobs={running}
            empty="Nothing is running."
            now={now}
            onOpen={job => setOpenJob(job.id)}
          />
        </div>

        <ReviewInsights
          jobs={jobs}
          stats={stats}
          period={period}
          now={now}
          selectedRepository={repository}
          onSelectRepository={setRepository}
        />

        <ReviewersTable rows={overview.harnesses} />

        <section aria-label="History" className={SURFACE}>
          <div className="flex flex-wrap items-center justify-between gap-2.5 border-b border-border/70 px-4 py-2.5">
            <Segmented<Tab>
              label="History"
              value={tab}
              options={[{ value: "reviews", label: `Reviews ${jobs.length}` }, { value: "findings", label: `Findings ${overview.findings.length}` }]}
              onChange={setTab}
            />
            {tab === "reviews" ? (
              <Segmented<JobFilter> label="Show reviews" value={jobFilter} options={JOB_FILTERS} onChange={setJobFilter} />
            ) : (
              <div className="flex min-w-0 flex-1 flex-wrap items-center justify-end gap-2">
                <InputGroup className="min-w-[200px] max-w-[300px] flex-1">
                  <InputGroupAddon><Search aria-hidden="true" /></InputGroupAddon>
                  <InputGroupInput size="sm" aria-label="Search findings" value={findingQuery} onChange={event => setFindingQuery(event.target.value)} placeholder="Search titles, files and pull requests" />
                </InputGroup>
                <Segmented<ReviewSeverity | "all">
                  label="Severity"
                  value={findingSeverity}
                  options={[{ value: "all", label: "All" }, ...SEVERITIES.map(value => ({ value, label: capitalize(value) }))]}
                  onChange={setFindingSeverity}
                />
              </div>
            )}
          </div>
          {tab === "reviews"
            ? <ReviewsTable jobs={jobs} filter={jobFilter} now={now} onOpen={job => setOpenJob(job.id)} />
            : <FindingsTable findings={overview.findings} query={findingQuery} severity={findingSeverity} onOpenJob={setOpenJob} />}
        </section>
      </div>}

      {mode === "overview" && !stats && loading && <SkeletonRegion label="Loading reviews" className="space-y-5">
        <div className="grid grid-cols-1 gap-px overflow-hidden rounded-card border border-border bg-border sm:grid-cols-2 lg:grid-cols-3">
          {Array.from({ length: 6 }, (_, tile) => <div key={tile} className="bg-card px-5 py-4"><Skeleton index={tile} className="h-14 rounded-md" /></div>)}
        </div>
        <div className="grid gap-4 lg:grid-cols-2"><SkeletonRows rows={3} /><SkeletonRows rows={3} /></div>
        <SkeletonRows rows={5} />
      </SkeletonRegion>}
    </div>
    {openJob && <JobDetail jobId={openJob} fallback={opened} now={now} onClose={() => setOpenJob(undefined)} onOpenChat={onOpenChat ? sessionId => { setOpenJob(undefined); onOpenChat(sessionId); } : undefined} />}
  </div>;
}
