import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { CalendarDays, CircleAlert, CircleCheck, FolderGit2, GitPullRequest, History, ListFilter, RefreshCw, Send, Settings2, SquareArrowOutUpRight, X } from "lucide-react";
import { cn } from "@/lib/utils";
import { Alert, AlertTitle } from "@/components/ui/alert";
import { SectionHeading } from "@/components/ui/app-page";
import { AppTabs } from "@/components/ui/app-tabs";
import { Button } from "@/components/ui/button";
import { DataGrid, DataGridCell, DataGridChevron, DataGridHead, DataGridLabel, DataGridOpen, DataGridRow } from "@/components/ui/data-grid";
import { FilterMenu } from "@/components/ui/filter-menu";
import { ListRow } from "@/components/ui/list-row";
import { PaneState } from "@/components/ui/pane";
import { ScreenHeading } from "@/components/ui/screen";
import { SearchReveal } from "@/components/ui/search-reveal";
import { Segmented } from "@/components/ui/segmented";
import { Tip } from "@/components/ui/tooltip";
import { APP_GLYPHS } from "../../apps/registry";
import { AppScreen } from "../AppScreen";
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

const PERIODS: { value: `${Period}`; label: string }[] = [{ value: "7", label: "7 days" }, { value: "30", label: "30 days" }, { value: "all", label: "All time" }];
const periodText = (period: Period) => period === "all" ? "" : ` in the last ${period} days`;
const JOB_FILTERS: { value: JobFilter; label: string }[] = [
  { value: "all", label: "All reviews" }, { value: "waiting", label: "Needs you" }, { value: "running", label: "Running" }, { value: "posted", label: "Posted" }, { value: "failed", label: "Failed" },
];
const SEVERITY_FILTERS: { value: ReviewSeverity | "all"; label: string }[] = [
  { value: "all", label: "All severities" }, ...SEVERITIES.map(value => ({ value, label: value.charAt(0).toUpperCase() + value.slice(1) })),
];
const LABEL = "text-meta font-medium text-foreground/65";
/** Coalesce bursts of job updates (a review emits one per step) into one read. */
const REFETCH_DELAY_MS = 400;

const SEVERITY_FILL: Record<ReviewSeverity, string> = {
  critical: "bg-destructive",
  major: "bg-warning",
  minor: "bg-info",
  nit: "bg-muted-foreground/45",
};

const DECISION_LABEL: Record<ReviewFindingDecision, string> = {
  pending: "Not decided",
  kept: "Kept",
  edited: "Edited",
  dropped: "Dropped",
};

const DECISION_TEXT: Record<ReviewFindingDecision, string> = {
  kept: "text-success",
  edited: "text-info",
  dropped: "text-foreground/65",
  pending: "text-foreground/65",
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
  return <div data-tile={label} className="min-w-0">
    <dt className={LABEL}>{label}</dt>
    <dd className="mt-1">
      <p className="font-display text-title font-semibold tracking-tight text-foreground tabular-nums">{value}</p>
      {sub && <p className="mt-1 text-meta text-foreground/65">{sub}</p>}
      {children}
    </dd>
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
    <p className="mt-1.5 flex flex-wrap gap-x-2.5 gap-y-0.5 text-meta tabular-nums text-muted-foreground">
      {present.map(severity => <span key={severity} className="inline-flex items-center gap-1">
        <span className={cn("size-1.5 rounded-full", SEVERITY_FILL[severity])} aria-hidden="true" />
        {counts[severity]} {severity}
      </span>)}
    </p>
  </div>;
}

function SeverityPill({ severity }: { severity: ReviewSeverity }) {
  return <span className={cn("inline-flex items-center gap-2 text-meta font-medium whitespace-nowrap", SEVERITY_TEXT[severity])}>
    <span className={cn("size-1.5 shrink-0 rounded-full", SEVERITY_FILL[severity])} aria-hidden="true" />
    {capitalize(severity)}
  </span>;
}

function StatusLabel({ job, now }: { job: ReviewJob; now: number }) {
  const status = REVIEW_STATUS[job.status];
  const Icon = status.tone === "failed" ? CircleAlert : status.tone === "done" ? CircleCheck : null;
  const since = status.tone === "running" && job.status !== "posting" ? Date.parse(job.startedAt ?? job.createdAt) : NaN;
  return <span className={cn(
    "inline-flex items-center gap-1.5 whitespace-nowrap text-meta",
    status.tone === "failed" ? "text-destructive" : status.tone === "done" ? "text-success" : status.tone === "waiting" ? "text-info" : status.tone === "running" ? "text-foreground" : "text-foreground/65",
  )}>
    {status.tone === "running" ? <SkeletonDot /> : Icon ? <Icon size={14} aria-hidden="true" /> : <span className={cn("size-1.5 rounded-full", status.tone === "waiting" ? "bg-info" : "bg-foreground/40")} aria-hidden="true" />}
    {status.label}
    {!Number.isNaN(since) && <span className="text-foreground/60 tabular-nums">{formatElapsed(now - since)}</span>}
  </span>;
}

function Reviewers({ harnesses }: { harnesses: string[] }) {
  return <span className="inline-flex flex-wrap items-center gap-x-3 gap-y-1">
    {harnesses.map(harness => <span key={harness} className="inline-flex items-center gap-1.5 text-meta text-foreground/70">
      <HarnessMark harness={harness} size={13} />
      {harnessLabel(harness)}
    </span>)}
  </span>;
}

function Counts({ job }: { job: ReviewJob }) {
  if (!["drafted", "posting", "posted"].includes(job.status)) return <span className="text-meta text-foreground/60">–</span>;
  if (job.findingCounts.total === 0) return <span className="text-meta text-foreground/60">None</span>;
  return <span className="inline-flex flex-wrap items-center gap-x-2.5 gap-y-1 text-meta tabular-nums">
    {SEVERITIES.filter(severity => job.findingCounts[severity] > 0).map(severity => (
      <span key={severity} className={cn("inline-flex items-center gap-1.5 whitespace-nowrap", SEVERITY_TEXT[severity])}>
        <span className={cn("size-1.5 rounded-full", SEVERITY_FILL[severity])} aria-hidden="true" />
        {job.findingCounts[severity]} {severity}
      </span>
    ))}
  </span>;
}

/** Reviews in one state that asks for attention. Nothing in it, no section. */
function Queue({ title, jobs, now, onOpen }: { title: string; jobs: ReviewJob[]; now: number; onOpen: (job: ReviewJob) => void }) {
  if (jobs.length === 0) return null;
  return <section aria-label={title} className="mt-8">
    <SectionHeading title={title} count={jobs.length} />
    <ul>{jobs.map(job => <li key={job.id} data-open-job={job.id} className="border-b border-foreground/8 last:border-0">
      <ListRow icon={GitPullRequest} title={job.prTitle ?? `Pull request #${job.number}`} onOpen={() => onOpen(job)}
        description={<>{repoOf(job) ?? "Repository"} #{job.number}</>}
        end={<span className="flex flex-wrap items-center justify-end gap-x-5 gap-y-1"><Reviewers harnesses={job.harnesses} />{job.status === "drafted" && <Counts job={job} />}<StatusLabel job={job} now={now} /></span>} />
    </li>)}</ul>
  </section>;
}

const REVIEWER_COLUMNS = "grid-cols-[minmax(8rem,1.6fr)_repeat(6,minmax(0,1fr))]";

function ReviewersTable({ rows }: { rows: ReviewHarnessStats[] }) {
  if (rows.length === 0) return null;
  return <section aria-label="Reviewers">
    <SectionHeading title="Reviewers" className="mb-4" description="Kept rate is what you kept or edited of what you decided. A finding both reviewers flagged counts for each." />
    <DataGrid label="Reviewers" columns={REVIEWER_COLUMNS}>
      <DataGridHead><DataGridLabel>Reviewer</DataGridLabel>{["Reviews", "Failed", "Findings", "Kept rate", "Median time", "Spend"].map(head => <DataGridLabel key={head} end>{head}</DataGridLabel>)}</DataGridHead>
      {rows.map(row => {
        const rate = row.kept + row.dropped === 0 ? undefined : row.kept / (row.kept + row.dropped);
        return <DataGridRow key={row.harness} data-reviewer={row.harness}>
          <DataGridCell ink="title" lead={<HarnessMark harness={row.harness} size={16} />}>{harnessLabel(row.harness)}</DataGridCell>
          <DataGridCell end>{row.passes}</DataGridCell>
          <DataGridCell end ink={row.failed > 0 ? "danger" : "default"}>{row.failed}</DataGridCell>
          <DataGridCell end>{row.findings}</DataGridCell>
          <DataGridCell end>{percent(rate)}</DataGridCell>
          <DataGridCell end>{seconds(row.medianSeconds)}</DataGridCell>
          <DataGridCell end>{row.spendMicrousd === 0 ? <Tip label="This harness reports no cost"><span className="text-foreground/60">Not reported</span></Tip> : formatUsd(row.spendMicrousd)}</DataGridCell>
        </DataGridRow>;
      })}
    </DataGrid>
  </section>;
}

const REVIEW_COLUMNS = "grid-cols-[minmax(0,2fr)_minmax(0,1fr)_minmax(0,.9fr)_minmax(0,1.1fr)_auto_auto]";

function ReviewsTable({ jobs, now, onOpen }: { jobs: ReviewJob[]; now: number; onOpen: (job: ReviewJob) => void }) {
  return <DataGrid label="Reviews" columns={REVIEW_COLUMNS}>
    <DataGridHead><DataGridLabel>Pull request</DataGridLabel><DataGridLabel>Reviewers</DataGridLabel><DataGridLabel>Status</DataGridLabel><DataGridLabel>Findings</DataGridLabel><DataGridLabel end>Started</DataGridLabel><DataGridLabel srOnly>Open</DataGridLabel></DataGridHead>
    {jobs.map(job => <DataGridRow key={job.id} data-job-row={job.id} className="min-h-17">
      <DataGridCell>
        <DataGridOpen onOpen={() => onOpen(job)}>{job.prTitle ?? `Pull request #${job.number}`}</DataGridOpen>
        <p className="mt-1 truncate text-meta text-foreground/65">{repoOf(job) ?? "Repository"} #{job.number}{job.trigger === "push" && " · on push"}{job.incrementalFromSha && (job.incrementalFromSha === job.headSha ? " · second look" : " · re-review")}</p>
      </DataGridCell>
      <DataGridCell><Reviewers harnesses={job.harnesses} /></DataGridCell>
      <DataGridCell><StatusLabel job={job} now={now} /></DataGridCell>
      <DataGridCell><Counts job={job} /></DataGridCell>
      <DataGridCell end gutter>{relativeTime(job.createdAt, new Date(now))}</DataGridCell>
      <DataGridChevron />
    </DataGridRow>)}
  </DataGrid>;
}

/** The findings a search and a severity leave. */
function matchFindings(findings: ReviewOverviewFinding[], query: string, severity: ReviewSeverity | "all") {
  const needle = query.trim().toLowerCase();
  return findings.filter(item =>
    (severity === "all" || item.finding.severity === severity)
    && (!needle || [item.finding.title, item.finding.body, item.finding.path, repoOf(item) ?? "", item.prTitle ?? ""].some(text => text.toLowerCase().includes(needle))));
}

const FINDING_COLUMNS = "grid-cols-[auto_minmax(0,1fr)_auto_auto]";

function FindingsTable({ findings, onOpenJob }: { findings: ReviewOverviewFinding[]; onOpenJob: (jobId: string) => void }) {
  return <DataGrid label="Findings" columns={FINDING_COLUMNS}>
    <DataGridHead><DataGridLabel>Severity</DataGridLabel><DataGridLabel>Finding</DataGridLabel><DataGridLabel end>Decision</DataGridLabel><DataGridLabel srOnly>Open</DataGridLabel></DataGridHead>
    {findings.map(item => <DataGridRow key={item.finding.id} data-finding-row={item.finding.id} className="min-h-17">
      <DataGridCell><SeverityPill severity={item.finding.severity} /></DataGridCell>
      <DataGridCell>
        <DataGridOpen onOpen={() => onOpenJob(item.finding.jobId)}>{item.finding.title}</DataGridOpen>
        <p className="mt-1 truncate text-meta text-foreground/65"><span className="font-mono text-caption">{item.finding.path}:{item.finding.line}</span> · {repoOf(item)} #{item.number}</p>
      </DataGridCell>
      <DataGridCell end gutter>
        <p className={DECISION_TEXT[item.finding.decision]}>{DECISION_LABEL[item.finding.decision]}</p>
        <p className="mt-1 text-meta text-foreground/65">{[item.harnesses.map(harnessLabel).join(" and "), item.finding.postedAt && "posted", item.finding.fixedInSha && "fixed later"].filter(Boolean).join(" · ")}</p>
      </DataGridCell>
      <DataGridChevron />
    </DataGridRow>)}
  </DataGrid>;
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
              {repositoryUrl(job) && <a href={`${repositoryUrl(job)}/pull/${job.number}`} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 text-meta text-muted-foreground transition-colors hover:text-foreground">Open on GitHub <SquareArrowOutUpRight size={11} aria-hidden="true" /></a>}
              {job.postedReviewUrl && <a href={job.postedReviewUrl} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 text-meta font-medium text-foreground hover:underline">Posted review <SquareArrowOutUpRight size={11} aria-hidden="true" /></a>}
            </div>
            <h2 className="mt-1 text-heading font-semibold tracking-tight text-foreground">{job.prTitle ?? `Pull request #${job.number}`}</h2>
            <div className="mt-2.5 flex flex-wrap items-center gap-2">
              <StatusLabel job={job} now={now} />
              <Reviewers harnesses={job.harnesses} />
            </div>
            {job.handoffSessionId && <p data-handoff className="mt-3 flex flex-wrap items-center gap-1.5 rounded-control bg-foreground/6 px-3 py-2 text-meta text-foreground/70">
              <Send size={12} aria-hidden="true" /> Sent to
              {onOpenChat
                ? <Button variant="link" size="inline" onClick={() => onOpenChat(job.handoffSessionId!)}>{job.handoffChat ?? "its chat"}</Button>
                : <span className="font-medium text-foreground">{job.handoffChat ?? "its chat"}</span>}
              {job.handoffAt && <span>{relativeTime(job.handoffAt, new Date(now))}</span>}
            </p>}
            {!job.handoffSessionId && job.handoffNote && <p data-handoff className="mt-3 rounded-control bg-foreground/6 px-3 py-2 text-meta text-foreground/70">{job.handoffNote}</p>}
          </div> : <SkeletonRegion label="Loading review" className="flex flex-1 flex-col gap-2"><Skeleton className="h-2.5 w-24" /><Skeleton className="h-5 w-3/5" /><Skeleton className="h-3 w-40" /></SkeletonRegion>}
          <Button ref={closeRef} variant="ghost" size="icon" onClick={onClose} aria-label="Close review" tooltip="Close"><X aria-hidden="true" /></Button>
        </div>
      </header>
      <div className="flex items-center justify-between border-b border-border px-5 py-2.5">
        <Segmented<DetailTab> label="Review view" value={view} options={[{ value: "findings", label: "Findings" }, { value: "activity", label: "Activity" }]} onChange={setView} />
        {job && <span className="text-meta tabular-nums text-muted-foreground">{relativeTime(job.createdAt, new Date(now))}</span>}
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
        {error && <p role="alert" className="mb-3 rounded-md border border-destructive/30 bg-destructive/5 px-3 py-2 text-meta text-destructive">{error}</p>}
        {view === "activity" && job && <ReviewActivity jobId={jobId} passes={detail?.passes ?? []} running={tone(job) === "running"} repositoryUrl={repositoryUrl(job)} />}
        {view === "findings" && <div className="space-y-7">
          {job?.error && <p role="alert" className="rounded-md border border-destructive/30 bg-destructive/5 px-3 py-2 text-meta text-destructive">{friendlyError(job.error, "The review stopped because of an error.")}</p>}
          {!detail && !error && <SkeletonRegion label="Loading review details" className="space-y-4"><SkeletonText lines={3} /><SkeletonRows rows={2} /></SkeletonRegion>}
          {detail?.summary && <section aria-label="Summary">
            <h3 className={cn(LABEL, "mb-1.5")}>Summary</h3>
            <div className="text-meta leading-relaxed text-foreground"><GithubMarkdown text={detail.summary} repositoryUrl={job ? repositoryUrl(job) : undefined} /></div>
          </section>}
          {detail && detail.passes.length > 0 && <section aria-label="Passes">
            <h3 className={cn(LABEL, "border-b border-foreground/8 pb-2")}>Reviewers</h3>
            <ul className="divide-y divide-foreground/8">{detail.passes.map(pass => {
              const took = pass.startedAt && pass.finishedAt ? Date.parse(pass.finishedAt) - Date.parse(pass.startedAt) : NaN;
              return <li key={pass.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 py-3 text-meta">
                <span className="inline-flex w-24 items-center gap-1.5 font-medium text-foreground">
                  <HarnessMark harness={pass.harness} size={12} />
                  {harnessLabel(pass.harness)}
                </span>
                <span className={cn("text-meta font-medium", pass.status === "failed" ? "text-destructive" : pass.status === "done" ? "text-success" : "text-muted-foreground")}>
                  {pass.status === "done" ? "Done" : pass.status === "failed" ? "Failed" : pass.status === "running" ? "Running" : "Cancelled"}
                </span>
                {!Number.isNaN(took) && <span className="tabular-nums text-meta text-muted-foreground">{formatElapsed(took)}</span>}
                <span className="tabular-nums text-meta text-muted-foreground">{formatTokens(pass.tokensIn + pass.tokensOut)} tokens</span>
                <span className="ml-auto tabular-nums text-meta text-muted-foreground">{pass.costMicrousd === 0 ? "cost not reported" : formatUsd(pass.costMicrousd)}</span>
                {pass.resumedFromSha && <span className="basis-full text-meta text-muted-foreground">Continued its review of <span className="font-mono">{pass.resumedFromSha.slice(0, 7)}</span></span>}
                {pass.error && <span className="basis-full text-meta text-destructive">{friendlyError(pass.error, "This reviewer stopped because of an error.")}</span>}
              </li>;
            })}</ul>
          </section>}
          {job?.status === "drafted"
            ? <section aria-label="Triage" className="-mx-5 border-t border-foreground/8 [&>[data-review-draft]]:border-t-0"><ReviewDraft job={job} repositoryUrl={repositoryUrl(job)} onPosting={() => load()} /></section>
            : detail && detail.findings.length > 0 && <section aria-label="Findings">
                <h3 className={cn(LABEL, "border-b border-foreground/8 pb-2")}>Findings</h3>
                <ul className="divide-y divide-foreground/8">{detail.findings.map(finding => <li key={finding.id} className="py-3">
                  <div className="flex items-start justify-between gap-2">
                    <p className="flex flex-wrap items-center gap-2">
                      <SeverityPill severity={finding.severity} />
                      <span className="text-ui font-medium text-foreground">{finding.title}</span>
                    </p>
                    <span className={cn("shrink-0 text-meta", DECISION_TEXT[finding.decision])}>{DECISION_LABEL[finding.decision]}</span>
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

/** The Reviews app: every pull request review Bridge ran. Its settings are a
 *  page inside it, one crumb deep. */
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

  const shownJobs = jobs.filter(job => matchesFilter(job, jobFilter));
  const findings = overview?.findings ?? [];
  const shownFindings = matchFindings(findings, findingQuery, findingSeverity);
  // Nothing in the period at all: one empty state, not five empty sections.
  const empty = !!overview && jobs.length === 0 && findings.length === 0;

  return <AppScreen app="reviews" crumbs={mode === "settings" ? [{ label: "Overview", onClick: () => setMode("overview") }, { label: "Review settings" }] : undefined}
    actions={mode === "overview" && <>
      <Button variant="ghost" size="icon" onClick={read} disabled={loading} loading={loading} aria-label="Refresh reviews" tooltip="Refresh"><RefreshCw aria-hidden="true" /></Button>
      <Button variant="ghost" size="icon" onClick={() => setMode("settings")} aria-label="Review settings" tooltip="Review settings"><Settings2 aria-hidden="true" /></Button>
    </>}>
    {mode === "settings" && <>
      <ScreenHeading title="Review settings" description="Each reviewer's model and effort, how reviews run, and where they go." />
      {adapters
        ? <ReviewSettings adapters={adapters} />
        : <SkeletonRows label="Loading the reviewers" rows={4} trailing />}
    </>}

    {mode === "overview" && <>
      <ScreenHeading title="Overview" className="mb-3" action={<>
        <FilterMenu label="Repository" tone="ghost" icon={FolderGit2} value={repository} onChange={setRepository} width={260}
          options={[{ value: "", label: "All repositories" }, ...(overview?.repositories ?? []).map(repo => ({ value: repo, label: repo }))]} />
        <FilterMenu label="Date range" icon={CalendarDays} value={`${period}` as `${Period}`} options={PERIODS} onChange={value => setPeriod(value === "all" ? "all" : Number(value) as Period)} />
      </>} />
      <AppTabs<Tab> label="Reviews view" value={tab} onChange={setTab} tabs={[
        { value: "reviews", label: "Reviews", count: jobs.length || undefined },
        { value: "findings", label: "Findings", count: findings.length || undefined },
      ]} end={!empty && overview && (tab === "reviews"
        ? <FilterMenu label="Show reviews" icon={ListFilter} tone="ghost" value={jobFilter} options={JOB_FILTERS} onChange={setJobFilter} />
        : <><SearchReveal label="Search findings" placeholder="Search findings" value={findingQuery} onChange={setFindingQuery} /><FilterMenu label="Severity" icon={ListFilter} tone="ghost" value={findingSeverity} options={SEVERITY_FILTERS} onChange={setFindingSeverity} /></>)} />

      {error && <Alert role="alert" variant="error" className="mt-5"><CircleAlert aria-hidden="true" /><AlertTitle>{error}</AlertTitle></Alert>}
      {!overview && loading && <SkeletonRows label="Loading reviews" rows={6} lead="icon" trailing className="mt-2" />}

      {empty && <PaneState icon={APP_GLYPHS.reviews} title={repository ? `No reviews of ${repository}${periodText(period)}` : `No reviews${periodText(period) || " yet"}`} action={<>
        {repository && <Button variant="outline" onClick={() => setRepository("")}>All repositories</Button>}
        {period !== "all" && <Button variant="outline" onClick={() => setPeriod("all")}><History aria-hidden="true" />See all time</Button>}
        <Button onClick={() => setMode("settings")}><Settings2 aria-hidden="true" />Review settings</Button>
      </>}>
        {period === "all" && !repository
          ? "Start one from a pull request's Review button in Pulls. You check its findings here before anything is posted."
          : "When a reviewer finishes, you can check its findings here before anything is posted."}
      </PaneState>}

      {!empty && overview && stats && tab === "reviews" && <>
        {jobFilter === "all" && <>
          <Queue title="Needs you" jobs={waiting} now={now} onOpen={job => setOpenJob(job.id)} />
          <Queue title="Running" jobs={running} now={now} onOpen={job => setOpenJob(job.id)} />
        </>}
        <section aria-label="History" className="mt-8">
          <SectionHeading title={JOB_FILTERS.find(item => item.value === jobFilter)!.label} count={shownJobs.length} className="mb-3" />
          {shownJobs.length > 0
            ? <ReviewsTable jobs={shownJobs} now={now} onOpen={job => setOpenJob(job.id)} />
            : <PaneState icon={ListFilter} plain title="No reviews match this filter" action={<Button variant="outline" onClick={() => setJobFilter("all")}>Show all reviews</Button>}>{jobs.length} {jobs.length === 1 ? "review" : "reviews"}{periodText(period)} in another state.</PaneState>}
        </section>
        {jobFilter === "all" && <div className="mt-12 space-y-12">
          <section aria-label="Summary">
            <SectionHeading title="Summary" className="mb-4" />
            <dl className="grid grid-cols-2 gap-x-8 gap-y-6 border-y border-foreground/8 py-6 @min-[760px]/main:grid-cols-3">
              <Tile label="Reviews" value={String(stats.reviews)}
                sub={[stats.posted && `${stats.posted} posted`, stats.waiting && `${stats.waiting} waiting`, stats.failed && `${stats.failed} failed`].filter(Boolean).join(" · ") || "None yet"} />
              <Tile label="Findings" value={String(stats.findings.total)} sub={stats.agreed > 0 ? `${stats.agreed} both reviewers flagged` : undefined}><SeverityBar counts={stats.findings} /></Tile>
              <Tile label="Kept" value={percent(rate)} sub={decided === 0 ? "Nothing decided yet" : `${stats.kept + stats.edited} of ${decided} decided`} />
              <Tile label="Fixed later" value={String(stats.fixedLater)} sub="Found fixed by a later review" />
              <Tile label="Median time" value={seconds(stats.medianSeconds)} sub="Start to draft" />
              <Tile label="Spend" value={formatUsd(stats.spendMicrousd)} sub={`${formatTokens(stats.tokensIn + stats.tokensOut)} tokens${unpriced ? " · some reviewers report no cost" : ""}`} />
            </dl>
          </section>
          <ReviewInsights jobs={jobs} stats={stats} period={period} now={now} selectedRepository={repository} onSelectRepository={setRepository} />
          <ReviewersTable rows={overview.harnesses} />
        </div>}
      </>}

      {!empty && overview && tab === "findings" && <section aria-label="Findings" className="mt-6">
        {shownFindings.length > 0
          ? <FindingsTable findings={shownFindings} onOpenJob={setOpenJob} />
          : findings.length === 0
            ? <PaneState icon={CircleCheck} title={`No findings${periodText(period)}`}>The reviews in this period reported nothing to fix.</PaneState>
            : <PaneState icon={ListFilter} title="No findings match" action={<Button variant="outline" onClick={() => { setFindingQuery(""); setFindingSeverity("all"); }}>Clear the filter</Button>}>{findings.length} {findings.length === 1 ? "finding is" : "findings are"} hidden by the search or severity.</PaneState>}
      </section>}
    </>}
    {openJob && <JobDetail jobId={openJob} fallback={opened} now={now} onClose={() => setOpenJob(undefined)} onOpenChat={onOpenChat ? sessionId => { setOpenJob(undefined); onOpenChat(sessionId); } : undefined} />}
  </AppScreen>;
}
