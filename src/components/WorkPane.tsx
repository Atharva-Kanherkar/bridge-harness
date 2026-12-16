import { useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { ArrowUpRight, CloudOff, PanelRight, RotateCw, Square } from "lucide-react";
import type { SessionPullRequest, StopBackgroundTaskResult } from "../protocol/generated/protocol";
import { bridgeApi } from "../api";
import { formatElapsed, type BackgroundTaskView } from "../backgroundTasks";
import { chatPrKey, chatPrStatus, checkTone, freshness, orderChecks } from "../chatPullRequests";
import { orderPullRequests, shelfPhrase } from "../workSummary";
import { cn } from "@/lib/utils";
import { friendlyError } from "../errors";
import { AttachPullRequest, CHECK_ICON, PullRequestGlyph } from "./ChatPullRequests";
import { SHELF_TONE, TaskKindGlyph } from "./WorkShelf";
import { useBackgroundTasks } from "./useBackgroundTasks";
import { useNow } from "../useNow";
import { Button } from "@/components/ui/button";
import { RowButton } from "@/components/ui/row";
import { Tip } from "@/components/ui/tooltip";

// The detail behind the composer shelf: every pull request this chat opened
// or had attached, and every task its agent left running. One row grammar for
// both (glyph, name, status, time); one row open at a time. Nothing here
// floats over the conversation: the pane lives in the dock beside it.

export type WorkFocus = { number?: number; nonce: number };

const SECTION = "flex items-center gap-2 px-2 pb-1 pt-3 text-caption font-medium text-faint";

function PullRequestDetail({ pr, now, onFix, onOpenGithub, onRetry, retrying }: {
  pr: SessionPullRequest;
  now: number;
  onFix?: (pr: SessionPullRequest) => void;
  onOpenGithub?: (number: number, tab: "conversation" | "checks") => void;
  onRetry: () => void;
  retrying: boolean;
}) {
  const ordered = orderChecks(pr.checkDetails);
  const failing = pr.state === "open" && chatPrStatus(pr).phase === "failing";
  // The banner already says GitHub didn't answer; the detail only adds to it.
  const staleReason = pr.error ? friendlyError(pr.error, "") : "";
  return <div data-work-pr-detail className="mb-2 ml-[1.15rem] border-l border-border pl-3">
    {pr.stale && <div role="status" className="my-1.5 flex items-center gap-2 rounded-lg border border-border px-2.5 py-1.5 text-caption text-muted-foreground">
      <CloudOff size={12} className="shrink-0" aria-hidden="true" />
      <span className="min-w-0 flex-1">GitHub didn’t answer, so this is the last state Bridge saw{staleReason ? <Tip label={staleReason}><span className="block truncate text-micro text-faint">{staleReason}</span></Tip> : null}</span>
      <Button variant="outline" size="2xs" onClick={onRetry} disabled={retrying} loading={retrying}>
        <RotateCw size={11} aria-hidden="true" /> Retry
      </Button>
    </div>}
    {ordered.length > 0
      ? <ul aria-label={`Checks on #${pr.number}`} className="grid">
        {ordered.map((check, index) => {
          const tone = checkTone(check);
          const { icon: Icon, className, label } = CHECK_ICON[tone];
          return <li key={`${check.workflow}/${check.name}/${index}`} className="group/check flex h-7 min-w-0 items-center gap-2 text-meta">
            <Icon size={13} className={cn("shrink-0", className)} aria-label={label} />
            <span className="min-w-0 flex-1 truncate text-body">{check.name}</span>
            <span className="shrink-0 truncate text-caption text-faint">{tone === "skipped" ? "skipped" : check.workflow}</span>
            {check.logUrl && <a href={check.logUrl} target="_blank" rel="noreferrer" aria-label={`Logs for ${check.name}`} className={cn("inline-flex w-[2.6rem] shrink-0 items-center justify-end gap-0.5 rounded px-1 text-caption transition-colors hover:bg-accent hover:text-foreground", tone === "failed" ? "text-destructive" : "text-muted-foreground opacity-0 group-hover/check:opacity-100 focus-visible:opacity-100")}>
              Logs <ArrowUpRight size={10} aria-hidden="true" />
            </a>}
            {/* Every row keeps the Logs slot, so the workflow column lines up
                whether or not a check has a log yet. */}
            {!check.logUrl && <span className="w-[2.6rem] shrink-0" aria-hidden="true" />}
          </li>;
        })}
      </ul>
      : <p className="py-1.5 text-meta text-faint">{pr.state === "open" ? "No checks reported yet." : "Checks no longer matter on a settled pull request."}</p>}
    <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
      {failing && onFix && <Button variant="default" size="xs" onClick={() => onFix(pr)}>Fix the failing check</Button>}
      {onOpenGithub && <Button variant="outline" size="xs" onClick={() => onOpenGithub(pr.number, failing ? "checks" : "conversation")}>
        <PanelRight size={12} aria-hidden="true" /> Open in GitHub pane
      </Button>}
      <Button variant="outline" size="xs" render={<a href={pr.url} target="_blank" rel="noreferrer" />}>GitHub <ArrowUpRight size={11} aria-hidden="true" /></Button>
      <Tip label={pr.fetchedAt ?? undefined}><span className="ml-auto text-caption tabular-nums text-faint">{pr.stale ? "last known · " : "updated "}{freshness(pr.fetchedAt, now)}</span></Tip>
    </div>
  </div>;
}

function PullRequestRow({ pr, open, onToggle, rowRef, ...detail }: {
  pr: SessionPullRequest;
  open: boolean;
  onToggle: () => void;
  rowRef?: (element: HTMLButtonElement | null) => void;
  now: number;
  onFix?: (pr: SessionPullRequest) => void;
  onOpenGithub?: (number: number, tab: "conversation" | "checks") => void;
  onRetry: () => void;
  retrying: boolean;
}) {
  const phrase = shelfPhrase(pr);
  const detailId = useId();
  return <li data-work-pr={pr.number} className="min-w-0">
    <RowButton
      ref={rowRef}
      size="bare"
      shape="card"
      active={open}
      aria-expanded={open}
      aria-controls={open ? detailId : undefined}
      onClick={onToggle}
    ><span className="grid w-full min-w-0 grid-cols-[1rem_minmax(0,1fr)_auto] items-center gap-x-2.5 gap-y-0.5 px-2 py-2">
      <PullRequestGlyph pr={pr} />
      <span className="flex min-w-0 items-baseline gap-1.5 text-ui">
        <span className="shrink-0 tabular-nums text-muted-foreground">#{pr.number}</span>
        <span className="min-w-0 truncate text-foreground">{pr.title}</span>
      </span>
      <span className={cn("shrink-0 text-meta", SHELF_TONE[phrase.tone])}>{phrase.text}</span>
      <span className="col-start-2 flex min-w-0 items-center gap-2 font-mono text-caption text-faint">
        <span className="min-w-0 truncate">{pr.headBranch}</span>
        {pr.headSha && <span className="shrink-0">{pr.headSha.slice(0, 7)}</span>}
        {pr.stale && <CloudOff size={11} className="shrink-0" aria-label="Last known state" />}
      </span>
    </span></RowButton>
    {open && <div id={detailId}><PullRequestDetail pr={pr} {...detail} /></div>}
  </li>;
}

/** Where a person's Stop of one task stands. `since` is the refusal the row
 *  already showed when Stop was pressed, so only a newer one reads as failed. */
type TaskStop = { phase: "stopping"; since: string } | { phase: "failed"; reason: string };

function TaskRow({ task, harness, open, onToggle, stop, onStop }: {
  task: BackgroundTaskView;
  harness?: string | null;
  open: boolean;
  onToggle: () => void;
  stop?: TaskStop;
  /** Without it the row has no Stop. */
  onStop?: () => void;
}) {
  const stopping = stop?.phase === "stopping";
  const failure = stop?.phase === "failed" ? stop.reason : undefined;
  return <li data-work-task data-stop={stop?.phase} className="min-w-0">
    <div className="flex min-w-0 items-center gap-1">
      <Tip label={task.command}><RowButton
        size="bare"
        shape="card"
        active={open}
        aria-expanded={open}
        onClick={onToggle}
        className="min-w-0 flex-1"
      ><span className="grid w-full min-w-0 grid-cols-[1rem_minmax(0,1fr)_auto] items-center gap-x-2.5 gap-y-0.5 px-2 py-2">
        <span className="grid place-items-center"><TaskKindGlyph kind={task.kind} harness={harness} /></span>
        <span className="min-w-0 truncate text-ui text-foreground">{task.label}</span>
        <span className="shrink-0 text-meta tabular-nums text-faint">{task.elapsedMs !== undefined ? formatElapsed(task.elapsedMs) : ""}</span>
        {failure
          ? <span data-work-task-stop-error role="status" className="col-start-2 col-end-4 min-w-0 text-pretty text-caption text-destructive">Couldn’t stop · {failure}</span>
          : <span className="col-start-2 min-w-0 truncate text-caption text-faint">
            {stopping ? "Stopping" : task.kind === "watching" ? "Watching" : "Running"}{!stopping && task.detail ? <span className="font-mono"> · {task.detail}</span> : null}
          </span>}
      </span></RowButton></Tip>
      {/* A sibling of the row, never inside it: pressing Stop must not open the row. */}
      {onStop && <Button
        variant="ghost"
        size="2xs"
        className="shrink-0"
        loading={stopping}
        aria-label={`Stop ${task.label}`}
        onClick={onStop}
      ><Square size={10} aria-hidden="true" />Stop</Button>}
    </div>
    {/* Opens in place, like a PR's detail: the pane is for reading, not motion. */}
    {open && <div data-work-task-output className="mb-2 ml-[1.15rem] select-text rounded-md border border-border bg-code px-3 py-2 font-mono text-caption leading-relaxed">
      {task.outputTail.length > 0
        ? <pre className="max-h-48 overflow-auto whitespace-pre-wrap break-words text-muted-foreground">{task.outputTail.join("\n")}</pre>
        : <p className="text-muted-foreground">{task.logFiles.length
          ? <>Output goes to {task.logFiles.map((file, index) => <span key={file} className="whitespace-nowrap text-foreground/80">{file}{index < task.logFiles.length - 1 ? ", " : ""}</span>)}</>
          : "No output yet"}</p>}
      {task.command && <Tip label={task.command}><p className="mt-1.5 truncate border-t border-border pt-1.5 text-faint"><span aria-hidden="true">$ </span>{task.command}</p></Tip>}
    </div>}
  </li>;
}

/**
 * The Stop state of every task in the pane. A Stop reads "Stopping" until the
 * row leaves (the provider reported the exit) or a refusal arrives: the call's
 * own error, or the reason the provider gave on the task's row. A refusal
 * stays until the person presses Stop again, so a later progress line cannot
 * erase it. Nothing here ever claims a stop the provider did not report.
 */
function useTaskStops(tasks: BackgroundTaskView[], onStopTask?: (task: BackgroundTaskView) => Promise<StopBackgroundTaskResult>) {
  const [stops, setStops] = useState<Record<string, TaskStop>>({});
  // A refusal the provider reported since Stop was pressed turns the row to
  // failed. Adjusted during render, so the row never draws "Stopping" over it.
  const refused = tasks.filter(task => {
    const stop = stops[task.key];
    return stop?.phase === "stopping" && task.stopFailure && task.stopFailure.at !== stop.since;
  });
  if (refused.length) {
    setStops(current => {
      const next = { ...current };
      for (const task of refused) next[task.key] = { phase: "failed", reason: task.stopFailure!.reason };
      return next;
    });
  }
  const stateOf = (task: BackgroundTaskView): TaskStop | undefined => stops[task.key]
    ?? (task.stopFailure ? { phase: "failed", reason: task.stopFailure.reason } : undefined);
  const stop = (task: BackgroundTaskView) => {
    if (!onStopTask || stops[task.key]?.phase === "stopping") return;
    setStops(current => ({ ...current, [task.key]: { phase: "stopping", since: task.stopFailure?.at ?? "" } }));
    onStopTask(task).catch(error => {
      setStops(current => ({ ...current, [task.key]: { phase: "failed", reason: friendlyError(error, "Bridge couldn’t reach the agent") } }));
    });
  };
  return { stateOf, stop: onStopTask ? stop : undefined };
}

export function WorkPane({ overview, prs, tasks, harness, refreshing, focus, onAttach, onRetry, onFix, onOpenGithub, onEscape, onStopTask, openPullRequest }: {
  /** The chat overview, drawn above the pull requests and background work. */
  overview?: ReactNode;
  openPullRequest?: ReactNode;
  prs: SessionPullRequest[];
  tasks: BackgroundTaskView[];
  harness?: string | null;
  refreshing: boolean;
  /** Set by the shelf: open the pane on this PR. The nonce makes a repeat click count. */
  focus?: WorkFocus;
  onAttach: (reference: string) => Promise<unknown>;
  onRetry: () => void;
  onFix?: (pr: SessionPullRequest) => void;
  onOpenGithub?: (number: number, tab: "conversation" | "checks") => void;
  /** Escape hands focus back to whoever opened the pane. */
  onEscape?: () => void;
  /** Stop one background task. Without it the rows have no Stop. */
  onStopTask?: (task: BackgroundTaskView) => Promise<StopBackgroundTaskResult>;
}) {
  const ordered = orderPullRequests(prs);
  const [openPr, setOpenPr] = useState<string | null>(null);
  const [openTask, setOpenTask] = useState<string | null>(null);
  const rows = useRef(new Map<number, HTMLButtonElement>());
  const now = useNow(prs.length ? 15_000 : null);
  const stops = useTaskStops(tasks, onStopTask);
  const stoppable = tasks.filter(task => stops.stateOf(task)?.phase !== "stopping");

  // A shelf click names the PR to show: open it, bring it into view, focus it.
  // Without a number (several PRs) the worst one leads the list already.
  useEffect(() => {
    if (!focus) return;
    const target = focus.number !== undefined ? ordered.find(pr => pr.number === focus.number) : ordered[0];
    if (!target) return;
    // The pane often mounts with the request, so this opens the row in the
    // same pass that scrolls it into view and focuses it.
    // oxlint-disable-next-line react/set-state-in-effect -- a one-shot request from the shelf, handled once per nonce
    setOpenPr(chatPrKey(target));
    requestAnimationFrame(() => {
      const row = rows.current.get(target.number);
      row?.scrollIntoView?.({ block: "nearest" });
      row?.focus({ preventScroll: true });
    });
    // Only a new request moves the pane; a refetch of the same list must not.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focus?.nonce]);

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "Escape" || !onEscape) return;
    if (event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement) return;
    event.preventDefault();
    onEscape();
  };

  const empty = ordered.length === 0 && tasks.length === 0;
  return <div data-work-pane onKeyDown={onKeyDown} className="h-full overflow-y-auto overscroll-contain px-2 pb-4">
    {overview}
    {empty && !overview && <div className="px-2 pb-2 pt-6">
      <p className="text-ui font-medium text-foreground">Nothing running</p>
    </div>}
    <section aria-label="Pull requests">
      {(!empty || overview) && <h3 className={SECTION}>Pull requests<span className="tabular-nums">{ordered.length || ""}</span></h3>}
      {/* Under the overview, "Nothing running" would contradict a chat that is working: say what lands here instead. */}
      {empty && overview && <p className="px-2 pb-1 text-meta leading-relaxed text-faint">Pull requests this chat opens and work its agent leaves running show up here.</p>}
      {ordered.length > 0 && <ul className="grid gap-px">
        {ordered.map(pr => {
          const key = chatPrKey(pr);
          return <PullRequestRow
            key={key}
            pr={pr}
            open={openPr === key}
            onToggle={() => setOpenPr(current => current === key ? null : key)}
            rowRef={element => { if (element) rows.current.set(pr.number, element); else rows.current.delete(pr.number); }}
            now={now}
            onFix={onFix}
            onOpenGithub={onOpenGithub}
            onRetry={onRetry}
            retrying={refreshing}
          />;
        })}
      </ul>}
      <div className="flex flex-wrap items-start gap-2 px-1 pt-1"><AttachPullRequest onAttach={onAttach} />{openPullRequest}</div>
    </section>
    {tasks.length > 0 && <section aria-label="In the background">
      <div className="flex items-center justify-between gap-2 pr-1">
        <h3 className={SECTION}>In the background<span className="tabular-nums">{tasks.length}</span></h3>
        {/* One request per task: each refusal lands on its own row. */}
        {stops.stop && tasks.length > 1 && <Button variant="ghost" size="2xs" className="mt-2" disabled={!stoppable.length} onClick={() => stoppable.forEach(stops.stop!)}>Stop all</Button>}
      </div>
      <ul className="grid gap-px">
        {tasks.map(task => <TaskRow
          key={task.key}
          task={task}
          harness={harness}
          open={openTask === task.key}
          onToggle={() => setOpenTask(current => current === task.key ? null : task.key)}
          stop={stops.stateOf(task)}
          onStop={stops.stop && task.itemId ? () => stops.stop!(task) : undefined}
        />)}
      </ul>
    </section>}
  </div>;
}


/** The pane for the open chat, reading its background work itself. */
export function ChatWorkPane({ sessionId, ...props }: Omit<Parameters<typeof WorkPane>[0], "tasks"> & { sessionId: string }) {
  const { tasks } = useBackgroundTasks(sessionId);
  return <WorkPane tasks={tasks} onStopTask={task => bridgeApi.stopBackgroundTask(sessionId, task.itemId ?? task.key)} {...props} />;
}
