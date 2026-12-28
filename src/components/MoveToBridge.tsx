import { useEffect, useRef, useState } from "react";
import { CircleAlert, CircleCheck, Download, RotateCw } from "lucide-react";
import { useLatest } from "../useLatest";
import { bridgeApi } from "../api";
import { friendlyError } from "../errors";
import { importSourceLabel } from "../importSources";
import type { DetectedImportSource, ImportJob } from "../protocol/generated/protocol";
import { finishedLabel, folderLabel, importPercent, newerJob, sourceSummary, timeLeft } from "../moveToBridge";
import { ImportMark, ImportTransfer } from "./ImportTransfer";
import { SectionHeading } from "./ui/app-page";
import { RowButton } from "./ui/row";
import { RowChevron, ListRow } from "./ui/list-row";
import { Button } from "./ui/button";
import { Dialog, DialogHeader, DialogTitle, DialogPanel, DialogFooter, DialogPopup } from "./ui/dialog";
import { SkeletonRows } from "./ui/skeleton";
import { usePrefersReducedMotion } from "../motion";

function canImport(source: DetectedImportSource) {
  return source.supported && source.installed && (source.tool !== "conductor" || source.counts.workspaces > 0);
}

export function MoveToBridge({ sources, onError }: {
  sources: DetectedImportSource[] | null;
  onError: (message: string) => void;
}) {
  const [detail, setDetail] = useState<{ tool: string; report: boolean } | null>(null);
  const [jobs, setJobs] = useState<Record<string, ImportJob>>({});
  const [starting, setStarting] = useState<string | null>(null);

  const reportError = useLatest(onError);
  useEffect(() => {
    let cancelled = false;
    let stop: (() => void) | undefined;
    void bridgeApi.onImportProgress(next => {
      if (cancelled) return;
      setJobs(current => ({ ...current, [next.tool]: newerJob(current[next.tool] ?? null, next) }));
    }).then(unlisten => { if (cancelled) unlisten(); else stop = unlisten; });
    bridgeApi.importStatus().then(status => {
      if (cancelled) return;
      const known = status.jobs?.length ? status.jobs : status.job ? [status.job] : [];

      setJobs(current => {
        const merged = { ...current };
        for (const job of known) {
          const live = current[job.tool];
          if (!live || live.jobId === job.jobId) merged[job.tool] = newerJob(live ?? null, job);
        }
        return merged;
      });
    }).catch(error => { if (!cancelled) reportError.current(friendlyError(error, "Couldn't load import reports.")); });
    return () => { cancelled = true; stop?.(); };
  }, [reportError]);

  async function start(tool: string) {
    setDetail(null);
    setStarting(tool);
    try {
      const job = await bridgeApi.startImport(tool);
      setJobs(current => ({ ...current, [job.tool]: newerJob(current[job.tool] ?? null, job) }));
    } catch (error) { reportError.current(friendlyError(error, "Couldn't start the import.")); }
    finally { setStarting(null); }
  }

  const all = Object.values(jobs);
  const running = all.find(job => job.status === "running");
  const latest = running ?? all.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))[0];
  const busy = running?.tool ?? starting;
  const found = sources?.filter(source => source.installed).sort((a, b) => Number(canImport(b)) - Number(canImport(a))) ?? [];
  const absent = sources?.filter(source => !source.installed) ?? [];
  const selected = sources?.find(source => source.tool === detail?.tool);
  const result = detail && jobs[detail.tool];
  const report = (tool: string) => setDetail({ tool, report: true });

  function action(source: DetectedImportSource, primary = false) {
    if (!canImport(source)) return null;
    const again = jobs[source.tool] && jobs[source.tool].status !== "running";
    const label = again ? "Import again" : "Import";
    return <Button variant={primary ? "default" : "secondary"} data-import-action={source.tool}
      aria-label={label + " from " + source.label} loading={busy === source.tool} disabled={!!busy}
      onClick={() => void start(source.tool)}>
      {again ? <RotateCw /> : <Download />}{label}
    </Button>;
  }

  function row(source: DetectedImportSource) {
    const { tool, label, installed } = source;
    const job = jobs[tool];
    const empty = tool === "conductor" && !source.counts.workspaces;
    return <section key={tool} aria-label={label} data-import-tool={tool}>
      <ListRow rule="none" title={label} lead={<ImportMark tool={tool} />}
        description={installed && (empty ? "No workspaces to import" : sourceSummary(source, true))}
        end={!source.supported && installed ? "Coming soon" : action(source)}
        onOpen={() => setDetail({ tool, report: false })} openLabel={label + " import details"} />
      {job && !!job.warnings?.length && <ul data-import-warnings="" className="mb-3 space-y-1 text-meta text-warning wrap-anywhere">
        {[...new Set(job.warnings)].map(warning => <li key={warning}>{warning}</li>)}
      </ul>}
    </section>;
  }

  return <div className="space-y-7">
    {latest && (running ? <ImportProgress key={running.jobId} job={running} /> :
      <section>
        <SectionHeading title="Last import" className="mb-2" action={<span className="text-meta text-foreground/65">{finishedLabel(latest)}</span>} />
        <RowButton size="card" tone="choice" shape="panel" onClick={() => report(latest.tool)}
          aria-label={"View report for " + importSourceLabel(latest.tool)}>
          <ImportTransfer tool={latest.tool} />
          <span className="min-w-0 flex-1">
            <span className="font-medium">{importSourceLabel(latest.tool)}</span>
            <span className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-meta tabular-nums">
              {latest.status === "failed" ? <span className="text-destructive">Import stopped</span> :
              <span className="flex items-center gap-1.5"><CircleCheck size={14} className="text-success" />{latest.imported.toLocaleString()} imported</span>}
              {!!latest.workspaces && <span>{latest.workspaces.toLocaleString()} {latest.workspaces === 1 ? "workspace" : "workspaces"}</span>}
              {!!latest.errors?.length && !latest.failed && latest.status !== "failed" && <span className="text-destructive">Check report</span>}
              {latest.failed > 0 && <span className="flex items-center gap-1.5"><CircleAlert size={14} className="text-destructive" />{latest.failed.toLocaleString()} failed</span>}
            </span>
          </span>
          <span className="hidden font-medium @min-[440px]/settings:inline">View report</span>
          <RowChevron />
        </RowButton>
      </section>)}
    {sources === null ? <SkeletonRows label="Looking for other tools" rows={3} lead="icon" trailing /> :
      sources.length === 0 ? <p role="status" className="text-ui text-muted-foreground">No sources available. Try scanning again.</p> : <>
        {found.length > 0 && <section>
          <SectionHeading title="Found on this Mac" count={found.length} />
          <div className="divide-y divide-foreground/8">{found.map(row)}</div>
        </section>}
        {absent.length > 0 && <section>
          <SectionHeading title="Not found on this Mac" count={absent.length} />
          <div className="grid gap-x-8 @min-[380px]/settings:grid-cols-2">{absent.map(row)}</div>
        </section>}
      </>}
    <Dialog open={!!detail} onOpenChange={open => { if (!open) setDetail(null); }}>
      {detail && <DialogPopup>
        <DialogHeader><DialogTitle><span className="flex items-center gap-2"><ImportMark tool={detail.tool} />{selected?.label ?? importSourceLabel(detail.tool)}{detail.report && " import"}</span></DialogTitle></DialogHeader>
        <DialogPanel>
          {detail.report && result ? <ImportSummary job={result} /> : selected && <div className="space-y-3 text-ui">
            <p>{sourceSummary(selected)}</p>
            <p className="leading-relaxed text-foreground/70">{selected.note}</p>
            {result && result.status !== "running" && <ListRow title="Last import report" description={finishedLabel(result)} onOpen={() => report(detail.tool)} />}
          </div>}
        </DialogPanel>
        <DialogFooter>
          <Button variant={detail.report ? "default" : "secondary"} onClick={() => setDetail(null)}>{detail.report ? "Done" : "Close"}</Button>
          {!detail.report && selected && action(selected, true)}
        </DialogFooter>
      </DialogPopup>}
    </Dialog>
  </div>;
}
/** A number that glides to its new value instead of jumping. */
function useGliding(target: number): number {
  // Reduced motion (or no frames to draw on) shows the target as it is.
  const instant = usePrefersReducedMotion() || typeof requestAnimationFrame !== "function";
  const [shown, setShown] = useState(target);
  const from = useRef(target);
  useEffect(() => {
    if (instant) { from.current = target; return; }
    const origin = from.current;
    let start: number | null = null;
    let frame = 0;
    const step = (now: number) => {
      start ??= now;
      const t = Math.min(1, (now - start) / 450);
      const value = Math.round(origin + (target - origin) * (1 - (1 - t) ** 3));
      setShown(value);
      from.current = value;
      if (t < 1) frame = requestAnimationFrame(step);
    };
    frame = requestAnimationFrame(step);
    return () => cancelAnimationFrame(frame);
  }, [target, instant]);
  return instant ? target : shown;
}

/** The clock, once a second, so the time left keeps moving between batches. */
function useNow(): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  return now;
}


function ImportProgress({ job }: { job: ImportJob }) {
  const counting = job.total === 0;
  const percent = importPercent(job);
  const processed = useGliding(job.processed);
  const imported = useGliding(job.imported);
  const now = useNow();
  return <section aria-label="Import progress" data-import-job={job.status}>
    <div className="flex items-center gap-2 text-ui font-medium text-foreground">
      {counting ? "Finding your chats" : "Bringing your chats over"}
      {!counting && <span className="ml-auto text-meta tabular-nums text-muted-foreground">{percent}%</span>}
    </div>
    <div className="mt-3 flex items-center gap-3 text-ui"><ImportTransfer tool={job.tool} running />{importSourceLabel(job.tool)}</div>
    <div className="mt-4 h-1.5 w-full overflow-hidden rounded-full bg-muted">
      <div
        role="progressbar"
        aria-label="Import progress"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={counting ? undefined : percent}
        className="import-progress-sweep h-full rounded-full bg-foreground/80 transition-[width] duration-700 ease-out"
        style={{ width: counting ? "100%" : `${Math.max(percent, 2)}%`, opacity: counting ? 0.35 : 1 }}
      />
    </div>
    {!counting && <p className="mt-3 text-meta tabular-nums text-muted-foreground">
      <span className="text-foreground">{processed.toLocaleString()}</span> of {job.total.toLocaleString()}
      {" · "}<span data-import-result="imported">{imported.toLocaleString()}</span> came over
      {job.alreadyInBridge > 0 && <> · {job.alreadyInBridge.toLocaleString()} already in Bridge</>}
      <span className="block @min-[540px]/settings:float-right" data-import-time-left>{timeLeft(job, now)}</span>
    </p>}
    {job.currentProject && <p className="mt-1 truncate text-meta text-muted-foreground/80">Now reading {folderLabel(job.currentProject)}</p>}
    <p className="mt-3 text-meta text-muted-foreground">You can leave this page or close the window. Bridge lets you know when it is done.</p>
  </section>;
}

function Count({ value, tone = "muted", result }: { value: number; tone?: "muted" | "plain" | "warning"; result?: string }) {
  const color = tone === "warning" ? "text-warning" : tone === "plain" ? "text-foreground" : "text-muted-foreground";
  return <span data-import-result={result} className={`text-meta tabular-nums ${color}`}>{value.toLocaleString()}</span>;
}

function Stat({ label, children }: { label: string; children: React.ReactNode }) {
  return <div className="flex items-center justify-between gap-2"><dt className="text-meta text-muted-foreground">{label}</dt><dd>{children}</dd></div>;
}

function ImportSummary({ job }: { job: ImportJob }) {
  const failed = job.status === "failed";
  // One plain sentence per problem; the same sentence twice says nothing new.
  const errors = [...new Set((job.errors ?? []).map(error => friendlyError(error, "Part of the import didn't come over.")))];
  const warnings = [...new Set(job.warnings ?? [])];
  const notCarried = job.notCarried ?? [];

  return <div aria-label="Import result" data-import-report={job.tool} className="wrap-anywhere">
    <div className="flex items-baseline gap-2">
      <span className="text-ui font-medium text-foreground">{failed ? "Import stopped" : "Import finished"}</span>
      <span className="ml-auto text-meta text-muted-foreground">{finishedLabel(job)}</span>
    </div>
    <dl className="mt-2 grid gap-y-2">
      <Stat label="Imported"><Count value={job.imported} tone="plain" result="imported" /></Stat>
      {(job.workspaces ?? 0) > 0 && <Stat label="Workspaces"><Count value={job.workspaces ?? 0} tone="plain" result="workspaces" /></Stat>}
      <Stat label="Already in Bridge"><Count value={job.alreadyInBridge} result="skipped" /></Stat>
      {job.changed > 0 && <Stat label="Changed since the last import"><Count value={job.changed} /></Stat>}
      {job.leftOut > 0 && <Stat label={job.tool === "conductor" ? "Archived in Conductor, left out" : "Background runs left out"}><Count value={job.leftOut} /></Stat>}
      {job.failed > 0 && <Stat label="Could not be imported"><Count value={job.failed} tone="warning" /></Stat>}
    </dl>
    {(job.imported > 0 || (job.workspaces ?? 0) > 0) && <p className="mt-3 text-meta text-muted-foreground">{job.tool === "conductor"
      ? "The workspaces are in the sidebar under their project, in the same folders, so Conductor keeps working with them. Import Claude Code and Codex to bring their chats."
      : job.tool === "t3code"
        ? "The chats are in the sidebar under their workspace or project. T3 Code's worktrees are Bridge workspaces now, in the same folders, so T3 Code keeps working with them."
        : job.tool === "orca"
          ? "Your projects are arranged as Orca's sidebar was, in its groups and order. The chats are under their workspace or project, with each multi-agent run's workers under the chat that led it. Orca's worktrees and folders are Bridge workspaces now, in the same folders, so Orca keeps working with them."
          : job.tool === "superset"
            ? "The chats are in the sidebar under their workspace or project. Superset's workspaces are Bridge workspaces now, in the same folders, so Superset keeps working with them. Your agent configurations came over switched off, without their secret values."
            : "Imported chats are in the sidebar, under their project when Bridge knows the folder."}</p>}
    {warnings.length > 0 && <ul className="mt-3 space-y-1 rounded-control bg-warning/10 px-4 py-3 text-meta text-foreground" data-import-warnings="">
      {warnings.map(warning => <li key={warning}>{warning}</li>)}
    </ul>}
    {notCarried.length > 0 && <div className="mt-3">
      <p className="text-meta font-medium text-foreground">Skipped content</p>
      <ul className="mt-1 space-y-0.5 text-meta text-muted-foreground">{notCarried.map(item => <li key={item.text}>{item.count.toLocaleString()} × {item.text}</li>)}</ul>
    </div>}
    {errors.length > 0 && <ul className="mt-3 space-y-0.5 text-meta text-warning">
      {errors.map(error => <li key={error}>{error}</li>)}
    </ul>}
  </div>;
}
