// The Run Cockpit: one Factory run at a glance. Lanes with what builds in
// them, the queue, spend against the tightest budget, the run's controls,
// and a task drawer: its verification and attestation beside a log that
// follows new lines while it is open.
import { useCallback, useEffect, useRef, useState } from "react";
import { GitBranch, Layers, ScrollText, X } from "lucide-react";
import { cn } from "@/lib/utils";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Card, CardPanel } from "@/components/ui/card";
import { PaneState } from "@/components/ui/pane";
import { RowButton } from "@/components/ui/row";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Skeleton } from "@/components/ui/skeleton";
import { bridgeApi } from "../../api";
import { friendlyError } from "../../errors";
import {
  RUN_STAGES,
  SCOPE_LABEL,
  TASK_STATE_LABEL,
  WORK_STAGE_LABEL,
  cockpitColumns,
  repoLabel,
  runControls,
  runSpend,
  spendMeters,
  type CockpitColumn,
  type SpendMeter,
} from "../../factoryCockpit";
import type { FactoryTask, FactoryTaskLogLine, RunCockpitResult } from "../../protocol/generated/protocol";
import { VerificationPanel, type VerificationApi } from "./VerificationPanel";

export type CockpitApi = Pick<typeof bridgeApi, "factoryRunCockpit" | "factoryTaskLog" | "factoryRunPause" | "factoryRunResume" | "factoryRunStop"> & VerificationApi;

const OVERLAY_LABEL = { running: "Running", paused: "Paused", stopped: "Stopped", failed: "Failed" } as const;

export function RunCockpit({ runId, api = bridgeApi, pollMs = 4_000, logPollMs = 1_500 }: {
  runId: string;
  api?: CockpitApi;
  /** How often the cockpit rereads the run. */
  pollMs?: number;
  /** How often an open log asks for new lines. */
  logPollMs?: number;
}) {
  const [cockpit, setCockpit] = useState<RunCockpitResult>();
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [confirmingStop, setConfirmingStop] = useState(false);
  const [openTask, setOpenTask] = useState<string>();

  const load = useCallback(async () => {
    try {
      const next = await api.factoryRunCockpit(runId);
      setCockpit(next);
      setError(undefined);
    } catch (failure) {
      setError(friendlyError(failure, "Couldn't read this run."));
    }
  }, [api, runId]);

  useEffect(() => {
    // oxlint-disable-next-line react/set-state-in-effect -- load sets state only from its answer, after an await
    void load();
    const timer = window.setInterval(() => void load(), pollMs);
    return () => window.clearInterval(timer);
  }, [load, pollMs]);

  const act = async (action: (runId: string) => Promise<unknown>, failed: string) => {
    setBusy(true);
    try {
      await action(runId);
      setConfirmingStop(false);
      await load();
    } catch (failure) {
      setError(friendlyError(failure, failed));
    } finally {
      setBusy(false);
    }
  };

  if (!cockpit) {
    if (error) return <PaneState icon={Layers} title="Run unavailable" role="alert">{error}</PaneState>;
    return <div aria-busy="true" aria-label="Loading the run" className="flex flex-col gap-3 p-4">
      <Skeleton className="h-6" width="title" />
      <Skeleton className="h-24 w-full rounded-card" />
    </div>;
  }

  const controls = runControls(cockpit);
  const columns = cockpitColumns(cockpit);
  const selected = cockpit.tasks.find(task => task.id === openTask);

  return <section aria-label="Run cockpit" className="flex min-h-0 flex-1 flex-col gap-4 p-4">
    <header className="flex flex-wrap items-center gap-3">
      <h2 className="text-heading font-semibold tracking-snug">Run</h2>
      <Badge variant={cockpit.run.overlay === "running" ? "success" : cockpit.run.overlay === "paused" ? "warning" : "muted"}>{OVERLAY_LABEL[cockpit.run.overlay]}</Badge>
      <span className="inline-flex items-center gap-1 text-caption text-muted-foreground"><GitBranch className="size-3" aria-hidden />{cockpit.run.baseBranch ?? "main"}</span>
      <div className="ml-auto flex items-center gap-2">
        {confirmingStop ? <>
          <span className="text-caption text-muted-foreground">Stop this run? Tasks in flight are abandoned.</span>
          <Button size="xs" variant="destructive" disabled={busy} onClick={() => void act(api.factoryRunStop, "Couldn't stop the run.")}>Stop run</Button>
          <Button size="xs" variant="ghost" disabled={busy} onClick={() => setConfirmingStop(false)}>Keep running</Button>
        </> : <>
          {controls.pause && <Button size="xs" variant="outline" disabled={busy} onClick={() => void act(api.factoryRunPause, "Couldn't pause the run.")}>Pause</Button>}
          {controls.resume && <Button size="xs" variant="outline" disabled={busy} onClick={() => void act(api.factoryRunResume, "Couldn't resume the run.")}>Resume</Button>}
          {controls.stop && <Button size="xs" variant="destructive-outline" disabled={busy} onClick={() => setConfirmingStop(true)}>Stop</Button>}
        </>}
      </div>
    </header>
    {error && <p role="alert" className="text-caption text-destructive">{error}</p>}

    <StageStrip current={cockpit.run.stage} />
    <SpendPanel cockpit={cockpit} />
    {cockpit.decisions.length > 0 && <Alert variant="warning" aria-label="Waiting on you">
      <AlertTitle>{cockpit.decisions.length === 1 ? "1 decision waits on you" : `${cockpit.decisions.length} decisions wait on you`}</AlertTitle>
      {cockpit.decisions.map(decision => <AlertDescription key={decision.id}>{decision.question}</AlertDescription>)}
    </Alert>}

    <div aria-label="Lanes" className="grid min-h-0 auto-cols-[minmax(12rem,1fr)] grid-flow-col gap-3 overflow-x-auto pb-1">
      {columns.map(column => <Column key={column.id} column={column} open={openTask} onOpen={setOpenTask} />)}
    </div>

    <Routes cockpit={cockpit} />

    {selected && <TaskDrawer key={selected.id} task={selected} api={api} pollMs={logPollMs} verifyPollMs={pollMs} onClose={() => setOpenTask(undefined)} />}
  </section>;
}

function StageStrip({ current }: { current: RunCockpitResult["run"]["stage"] }) {
  const at = RUN_STAGES.findIndex(stage => stage.stage === current);
  return <ol aria-label="Stages" className="flex flex-wrap items-center gap-1 text-caption">
    {RUN_STAGES.map((stage, index) => <li key={stage.stage} aria-current={index === at ? "step" : undefined}
      className={cn("rounded-chip px-2 py-0.5", index === at ? "bg-selection font-medium text-selection-foreground" : index < at ? "text-foreground" : "text-muted-foreground")}>
      {stage.label}
    </li>)}
  </ol>;
}

const LEVEL_BAR = { normal: "bg-primary", warning: "bg-warning", exhausted: "bg-destructive" } as const;
const LEVEL_TEXT = { normal: "text-muted-foreground", warning: "text-warning", exhausted: "text-destructive" } as const;

function SpendPanel({ cockpit }: { cockpit: RunCockpitResult }) {
  const meters = spendMeters(cockpit.budgets);
  const spent = runSpend(cockpit);
  return <Card aria-label="Spend"><CardPanel><div className="flex flex-col gap-2">
    <div className="flex flex-wrap items-baseline gap-x-3 text-caption text-muted-foreground">
      <span className="font-medium text-foreground">This run</span>
      <span className="tabular-nums">{spent.usd}</span>
      <span className="tabular-nums">{spent.tokens} tokens</span>
      <span className="tabular-nums">{spent.runtime}</span>
    </div>
    {meters.length === 0 ? <span className="text-caption text-muted-foreground">No budget limits this run.</span>
      : meters.map(meter => <Meter key={meter.dimension} meter={meter} />)}
  </div></CardPanel></Card>;
}

function Meter({ meter }: { meter: SpendMeter }) {
  const percent = Math.round(Math.min(1, meter.fraction) * 100);
  const where = `${SCOPE_LABEL[meter.scope]}${meter.monthly ? " this month" : ""}`;
  return <div data-level={meter.level} className="flex flex-col gap-1">
    <div className="flex items-baseline justify-between gap-2 text-caption">
      <span className="font-medium">{meter.label}</span>
      <span className={cn("tabular-nums", LEVEL_TEXT[meter.level])}>
        {meter.level === "exhausted" ? `Limit reached: ${meter.spent} of ${meter.limit} (${where})` : `${meter.spent} of ${meter.limit} (${where})`}
      </span>
    </div>
    <div role="meter" aria-label={`${meter.label} against the ${where} limit`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent}
      className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
      <div className={cn("h-full rounded-full", LEVEL_BAR[meter.level])} style={{ width: `${percent}%` }} />
    </div>
  </div>;
}

function Column({ column, open, onOpen }: { column: CockpitColumn; open?: string; onOpen: (taskId: string) => void }) {
  return <div role="group" aria-label={column.label} className="flex min-w-0 flex-col gap-2">
    <div className="flex items-baseline justify-between text-caption text-muted-foreground">
      <span className="font-medium text-foreground">{column.label}</span>
      <span className="tabular-nums">{column.tasks.length}</span>
    </div>
    {column.tasks.length === 0
      ? <span className="rounded-card border border-dashed border-border px-3 py-4 text-center text-caption text-muted-foreground">{column.id.startsWith("lane-") ? "Free" : "None"}</span>
      : column.tasks.map(task => <TaskCard key={task.id} task={task} open={open === task.id} onOpen={() => onOpen(task.id)} />)}
  </div>;
}

function TaskCard({ task, open, onOpen }: { task: FactoryTask; open: boolean; onOpen: () => void }) {
  const repo = repoLabel(task);
  return <RowButton size="bare" tone="surface" shape="panel" aria-pressed={open} aria-label={`${task.key}: ${task.title}`} onClick={onOpen}>
    <span className="flex w-full min-w-0 flex-col gap-1.5 p-3">
      <span className="flex items-center gap-2">
        <span className="font-mono text-caption text-muted-foreground">{task.key}</span>
        <span className="ml-auto text-caption tabular-nums text-muted-foreground" aria-label={`Attempt ${task.attempt} of ${task.maxAttempts}`}>{task.attempt}/{task.maxAttempts}</span>
      </span>
      <span className="truncate text-ui font-medium">{task.title}</span>
      <span className="flex flex-wrap gap-1">
        <Badge variant={task.state === "failed" ? "error" : task.state === "merged" ? "success" : "muted"}>{TASK_STATE_LABEL[task.state]}</Badge>
        {repo && <Badge variant="outline">{repo}</Badge>}
        {task.stackedOn && <Badge variant="info">on {task.stackedOn}</Badge>}
        {task.integrationState === "pending" && <Badge variant="warning">Rebase pending</Badge>}
        {task.integrationState === "conflict" && <Badge variant="error">Rebase conflict</Badge>}
      </span>
    </span>
  </RowButton>;
}

function Routes({ cockpit }: { cockpit: RunCockpitResult }) {
  return <div aria-label="Models" className="flex flex-wrap gap-x-4 gap-y-1 text-caption text-muted-foreground">
    {cockpit.routes.map(route => <span key={route.stage}>
      {WORK_STAGE_LABEL[route.stage]}: <span className={cn(route.model ? "text-foreground" : "text-warning")}>{route.model ?? "no model set up"}</span>
    </span>)}
  </div>;
}

const LOG_TEXT = { integrator: "text-info", verifier: "text-foreground", system: "text-muted-foreground", builder: "text-foreground" } as const;

function TaskDrawer({ task, api, pollMs, verifyPollMs, onClose }: { task: FactoryTask; api: CockpitApi; pollMs: number; verifyPollMs: number; onClose: () => void }) {
  const [lines, setLines] = useState<FactoryTaskLogLine[]>([]);
  const [error, setError] = useState<string>();
  const last = useRef(0);

  useEffect(() => {
    let live = true;
    const follow = async () => {
      try {
        const page = await api.factoryTaskLog(task.id, last.current || undefined);
        if (!live || page.lines.length === 0) return;
        last.current = page.lines[page.lines.length - 1].seq;
        setLines(current => [...current, ...page.lines]);
        setError(undefined);
      } catch (failure) {
        if (live) setError(friendlyError(failure, "Couldn't read this task's log."));
      }
    };
    void follow();
    const timer = window.setInterval(() => void follow(), pollMs);
    return () => { live = false; window.clearInterval(timer); };
  }, [api, task.id, pollMs]);

  return <Card aria-label={`Task ${task.key}`} className="flex max-h-[50vh] min-h-0 flex-col">
    <div className="flex items-center gap-2 border-b border-border px-3 py-2 text-caption">
      <ScrollText className="size-3.5 text-muted-foreground" aria-hidden />
      <span className="font-medium">{task.key}</span>
      <span className="truncate text-muted-foreground">{task.branch}</span>
      <Button className="ml-auto" size="icon-xs" variant="quiet" tooltip="Close task" aria-label="Close task" onClick={onClose}><X /></Button>
    </div>
    <div className="grid min-h-0 flex-1 grid-rows-[auto_minmax(0,1fr)] md:grid-cols-[minmax(16rem,22rem)_minmax(0,1fr)] md:grid-rows-1">
      <div className="flex min-h-0 flex-col border-b border-border md:border-r md:border-b-0">
        <ScrollArea className="min-h-0 flex-1">
          <VerificationPanel task={task} api={api} pollMs={verifyPollMs} />
        </ScrollArea>
      </div>
      <ScrollArea className="min-h-0">
        <ol aria-label="Log lines" className="flex flex-col px-3 py-2 font-mono text-caption">
          {lines.map(line => <li key={line.seq} className={cn("whitespace-pre-wrap", LOG_TEXT[line.stream])}>{line.text}</li>)}
          {lines.length === 0 && !error && <li className="text-muted-foreground">Nothing logged yet.</li>}
        </ol>
        {error && <p role="alert" className="px-3 pb-2 text-caption text-destructive">{error}</p>}
      </ScrollArea>
    </div>
  </Card>;
}
