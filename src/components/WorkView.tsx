import { useEffect, useState } from "react";
import { SkeletonRows } from "@/components/ui/skeleton";
import { AlertCircle, ArrowUpRight, CalendarDays, CalendarRange, ExternalLink, RefreshCw } from "lucide-react";
import type { WorkBoard, WorkFactAction, WorkTask } from "../protocol/generated/protocol";
import { hasOpenableEvidence, sourceLabel, type TaskAction } from "./workTasks";
import { recentIntegrationActivity } from "./workActivity";
import { logoForSourceKind } from "./connectorLogos";
import { lastRunLine, toolsReadLine } from "./workDashboard";
import { Button } from "@/components/ui/button";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { AppPage } from "@/components/ui/app-page";
import { AppToolbar } from "@/components/ui/app-toolbar";
import { PaneState } from "@/components/ui/pane";
import { ScreenHeading } from "@/components/ui/screen";
import { friendlyError } from "../errors";

export type WorkActionOutcome = { ok: true } | { ok: false; reason: string };

export type WorkViewProps = {
  board?: WorkBoard;
  error?: string;
  refreshError?: string;
  onRefresh: () => void;
  onAction: (action: WorkFactAction) => Promise<WorkActionOutcome>;
  now?: Date;
  onTaskAction?: (task: WorkTask, action: TaskAction) => Promise<WorkActionOutcome>;
  onTogglePin?: (task: WorkTask) => Promise<WorkActionOutcome>;
  onOpenEvidence?: (task: WorkTask) => void;
  onOpenTask?: (task: WorkTask) => void;
  onRunBriefing?: () => void;
  onOpenSettings?: () => void;
};

export function WorkView({ board, error, refreshError, onRefresh, now, onOpenEvidence, onRunBriefing, onOpenSettings }: WorkViewProps) {
  const [clock, setClock] = useState(() => Date.now());
  useEffect(() => {
    if (now) return;
    const timer = window.setInterval(() => setClock(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, [now]);
  const currentTime = now ?? new Date(clock);
  const items = recentIntegrationActivity(board?.tasks ?? [], currentTime);
  const configured = board !== undefined && board.suggestions.state !== "not_configured";
  const running = board?.suggestions.state === "running";
  const refresh = configured && onRunBriefing ? onRunBriefing : onRefresh;

  const state = !board ? (error ? "error" : "loading")
    : items.length > 0 ? "populated"
    : !configured ? "setup"
    : running ? "loading"
    : "empty";
  // An empty board after a run that failed is not "no activity": it is unknown.
  const degraded = Boolean(refreshError) || board?.suggestions.state === "degraded";

  return <AppPage toolbar={<AppToolbar icon={CalendarRange} name="Work">
    {/* Nothing to refresh until a briefing is set up: the page offers that instead. */}
    {state !== "setup" && state !== "error" && <Button variant="ghost" disabled={running} loading={running} onClick={refresh}><RefreshCw aria-hidden="true" />Refresh</Button>}
  </AppToolbar>}>
    <section aria-label="Work">
      <ScreenHeading title="Past 24 hours" description={board && configured ? <span aria-live="polite">
        {board.latestRun && !running ? <span aria-label="Briefing status">{lastRunLine(board.latestRun, currentTime)} {toolsReadLine(board.sources)}</span> : "Activity from your connected integrations."}
      </span> : undefined} />

      {degraded && state !== "setup" && <Alert role="status" variant="warning" className="mb-4">
        <AlertCircle aria-hidden="true" />
        <AlertTitle>Could not refresh all activity</AlertTitle>
        <AlertDescription>{friendlyError(refreshError ?? board?.suggestions.detail, "Try again.")} Only items already read in the past 24 hours are shown.</AlertDescription>
      </Alert>}

      {state === "error" && <PaneState icon={AlertCircle} role="alert" title="Activity could not be loaded" action={<Button onClick={onRefresh}>Try again</Button>}>{error}</PaneState>}
      {state === "loading" && <SkeletonRows label={running ? "Reading your connected integrations" : "Loading activity"} rows={3} lead="dot" />}
      {state === "setup" && <PaneState icon={CalendarDays} title="Connect your work" action={onOpenSettings && <Button onClick={onOpenSettings}><ArrowUpRight aria-hidden="true" />Set up daily briefing</Button>}>
        Choose the tools and model for your daily briefing to see recent activity from GitHub, Slack and other sources.
      </PaneState>}
      {state === "empty" && <PaneState icon={CalendarDays} title={degraded ? "Nothing to show yet" : "No activity in the past 24 hours"} action={onOpenSettings && <Button variant="outline" onClick={onOpenSettings}>Briefing settings</Button>}>
        {degraded ? "Some sources could not be read. Refresh to try them again." : "Refresh to check your connected tools again, or change which tools the briefing reads."}
      </PaneState>}
      {state === "populated" && <ul aria-label="Integration activity">
        {items.map(item => {
          const Logo = logoForSourceKind(item.sourceKind);
          return <li key={item.id} className="flex gap-4 border-b border-foreground/8 py-4 last:border-0">
            <span className="mt-0.5 w-4.5 shrink-0 text-foreground/68" aria-hidden="true">{Logo && <Logo size={17} />}</span>
            <div className="min-w-0 flex-1">
              <h3 className="text-ui font-medium text-foreground wrap-anywhere">{item.title}</h3>
              <p className="mt-1 text-ui leading-relaxed text-foreground/70 wrap-anywhere">{item.why}</p>
              <p className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-meta text-foreground/65">
                <span>{sourceLabel(item)}</span>
                <time dateTime={item.sourceActivityAt!}>{new Date(item.sourceActivityAt!).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}</time>
              </p>
            </div>
            {onOpenEvidence && hasOpenableEvidence(item) && item.evidenceTarget?.kind === "externalLink" && <Button variant="outline" onClick={() => onOpenEvidence(item)}>
              <ExternalLink aria-hidden="true" />Open in {item.evidenceTarget.host}
            </Button>}
          </li>;
        })}
      </ul>}
    </section>
  </AppPage>;
}

export default WorkView;
