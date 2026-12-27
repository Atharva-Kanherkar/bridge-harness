import { useEffect, useState } from "react";
import { CircleAlert, Plus, TriangleAlert } from "lucide-react";
import { Alert, AlertTitle } from "@/components/ui/alert";
import { SectionHeading } from "@/components/ui/app-page";
import { Button } from "@/components/ui/button";
import { DataGrid, DataGridCell, DataGridChevron, DataGridHead, DataGridLabel, DataGridOpen, DataGridRow } from "@/components/ui/data-grid";
import { PaneState } from "@/components/ui/pane";
import { ScreenHeading } from "@/components/ui/screen";
import { SkeletonRows } from "@/components/ui/skeleton";
import { APP_GLYPHS } from "../apps/registry";
import { bridgeApi } from "../api";
import { formatUsd } from "../usageReport";
import { harnessLabel } from "../utils";
import type { AdapterDescriptor, Harness } from "../types";
import type { BenchRun } from "../protocol/generated/protocol";
import { isTerminal, modelName, plural, seconds, successWords, type BenchRequest } from "../bench";
import { useResetOnChange } from "../useResetOnChange";
import { AppScreen } from "./AppScreen";
import { HarnessMark } from "./harnessMarks";
import { relativeTime } from "./workDashboard";
import { BenchCompare } from "./bench/BenchCompare";
import { BenchResultView } from "./bench/BenchResultView";
import { BenchRunView } from "./bench/BenchRunView";
import { BenchSetup } from "./bench/BenchSetup";
import { RunStatusBadge, useNow } from "./bench/parts";
import { useBenchRead } from "./bench/useBenchRead";

// Bridge Bench: replay the person's own finished chats on a model and grade
// the results. This file holds where the app is; each place is its own file
// under `bench/`. Core owns the runs and their numbers.

type Place =
  | { at: "runs" }
  | { at: "setup"; request: BenchRequest }
  | { at: "run"; runId: string }
  | { at: "result"; runId: string; taskId: string }
  | { at: "compare"; runId: string };

const NO_RUNS: BenchRun[] = [];
const anyLive = (runs: BenchRun[]) => runs.some(run => !isTerminal(run));

export function BenchPage({ adapters, projectName, request, onRequestOpened, onOpenChat }: {
  adapters: AdapterDescriptor[];
  /** What the project of a chat's workspace is called. */
  projectName?: (workspaceId: string) => string | undefined;
  /** What opened the app: a model from the picker, or chats from the sidebar. */
  request?: BenchRequest | null;
  /** The request is on screen. The host drops it, so coming back to the app
   *  later does not open the same setup again. */
  onRequestOpened?: () => void;
  onOpenChat?: (sessionId: string) => void;
}) {
  const [place, setPlace] = useState<Place>(request ? { at: "setup", request } : { at: "runs" });
  useResetOnChange([request?.key], () => { if (request) setPlace({ at: "setup", request }); });
  useEffect(() => { if (request) onRequestOpened?.(); }, [request, onRequestOpened]);
  const { value, error, reload } = useBenchRead("runs", bridgeApi.listBenchRuns, anyLive);
  const runs = value ?? NO_RUNS;
  const home = () => { setPlace({ at: "runs" }); reload(); };
  const openRun = (runId: string) => setPlace({ at: "run", runId });
  const setup = (from: Omit<BenchRequest, "key"> = {}) => setPlace({ at: "setup", request: { key: 0, ...from } });
  const named = (runId: string) => { const run = runs.find(item => item.runId === runId); return run ? modelName(adapters, run) : "Benchmark"; };

  if (place.at === "setup") return <BenchSetup key={`${place.request.key}:${place.request.sessionIds?.join()}`} adapters={adapters} request={place.request} projectName={projectName} running={runs.find(run => !isTerminal(run))} onBack={home}
    onStarted={run => { openRun(run.runId); reload(); }} onOpenRun={openRun} />;
  if (place.at === "run") return <BenchRunView key={place.runId} runId={place.runId} adapters={adapters} onBack={home}
    onOpenResult={taskId => setPlace({ at: "result", runId: place.runId, taskId })}
    onCompare={() => { setPlace({ at: "compare", runId: place.runId }); reload(); }}
    onAgain={({ run, results }) => setup({ harness: run.harness, model: run.model, effort: run.effort ?? undefined, sessionIds: results.map(result => result.task.sessionId) })} />;
  if (place.at === "result") return <BenchResultView runId={place.runId} taskId={place.taskId} runName={named(place.runId)} ended={runs.some(run => run.runId === place.runId && isTerminal(run))} onBack={home} onRun={() => openRun(place.runId)} onOpenChat={onOpenChat} />;
  const base = place.at === "compare" ? runs.find(run => run.runId === place.runId) : undefined;
  if (base) return <BenchCompare key={base.runId} base={base} runs={runs} adapters={adapters} onBack={home} onRun={() => openRun(base.runId)} />;

  return <AppScreen app="bench" actions={<Button onClick={() => setup()}><Plus aria-hidden="true" />New benchmark</Button>}>
    <ScreenHeading title="Benchmarks" description="How well a model does the work you have already had done: your own chats, replayed and graded on this machine." />
    {error && value && <Alert role="alert" variant="error" className="mb-5"><CircleAlert aria-hidden="true" /><AlertTitle>{error}</AlertTitle></Alert>}
    {!value && !error && <SkeletonRows label="Loading benchmarks" rows={4} lead="icon" trailing />}
    {!value && error && <PaneState icon={TriangleAlert} role="alert" title="Couldn't read your benchmarks" action={<Button variant="outline" onClick={reload}>Try again</Button>}>{error}</PaneState>}
    {value && runs.length === 0 && <PaneState icon={APP_GLYPHS.bench} title="No benchmarks yet" action={<Button variant="outline" onClick={() => setup()}>New benchmark</Button>}>
      Pick a model and Bridge replays your finished chats on it, then grades each result against the change you accepted. You see the estimate before anything is spent.
    </PaneState>}
    {runs.length > 0 && <section aria-label="History">
      <SectionHeading title="History" count={runs.length} className="mb-3" />
      <RunsTable runs={runs} adapters={adapters} onOpen={openRun} />
    </section>}
  </AppScreen>;
}

const WIDE = "hidden @min-[760px]/main:block";

function RunsTable({ runs, adapters, onOpen }: { runs: BenchRun[]; adapters: AdapterDescriptor[]; onOpen: (runId: string) => void }) {
  const now = new Date(useNow(60_000));
  return <DataGrid label="Benchmarks" columns="grid-cols-[minmax(0,1fr)_7.5rem_20px] @min-[760px]/main:grid-cols-[minmax(0,1fr)_8.5rem_7rem_6rem_6.5rem_7rem_20px]">
    <DataGridHead>
      <DataGridLabel>Model</DataGridLabel><DataGridLabel>Success rate</DataGridLabel><DataGridLabel end className={`${WIDE} mr-4`}>Per resolved</DataGridLabel><DataGridLabel end className={`${WIDE} mr-4`}>Time</DataGridLabel>
      <DataGridLabel className={`${WIDE} ml-4`}>Status</DataGridLabel><DataGridLabel end className={`${WIDE} mr-3`}>Started</DataGridLabel><DataGridLabel srOnly>Open</DataGridLabel>
    </DataGridHead>
    {runs.map(run => {
      const success = successWords(run);
      return <DataGridRow key={run.runId} data-bench-run={run.runId}>
        <DataGridCell ink="title" lead={<HarnessMark harness={run.harness as Harness} size={17} />}>
          <DataGridOpen label={`Open ${modelName(adapters, run)}, started ${relativeTime(run.startedAt, now)}`} onOpen={() => onOpen(run.runId)}>{modelName(adapters, run)}</DataGridOpen>
          <p className="mt-0.5 truncate text-meta font-normal text-foreground/65">{[harnessLabel(run.harness as Harness), run.effort && `${run.effort} effort`, plural(run.report.tasks, "chat")].filter(Boolean).join(" · ")}</p>
        </DataGridCell>
        <DataGridCell ink="strong">{success.rate}<p className="mt-0.5 text-meta text-foreground/65">{success.of}</p></DataGridCell>
        <DataGridCell end className={`${WIDE} mr-4`}>{run.report.costPerResolvedMicrousd == null ? "–" : formatUsd(run.report.costPerResolvedMicrousd)}</DataGridCell>
        <DataGridCell end className={`${WIDE} mr-4`}>{run.report.averageWallMs == null ? "–" : seconds(run.report.averageWallMs)}</DataGridCell>
        <DataGridCell className={`${WIDE} ml-4`}><RunStatusBadge status={run.status} /></DataGridCell>
        <DataGridCell end className={`${WIDE} mr-3`}>{relativeTime(run.startedAt, now)}</DataGridCell>
        <DataGridChevron />
      </DataGridRow>;
    })}
  </DataGrid>;
}
