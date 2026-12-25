import { useState } from "react";
import { CircleAlert, GitCompareArrows, Info, RotateCcw, Share2, Square, TriangleAlert } from "lucide-react";
import { Alert, AlertTitle } from "@/components/ui/alert";
import { SectionHeading } from "@/components/ui/app-page";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { DataGrid, DataGridCell, DataGridChevron, DataGridHead, DataGridLabel, DataGridOpen, DataGridRow } from "@/components/ui/data-grid";
import { MoreMenu } from "@/components/ui/more-menu";
import { PaneState } from "@/components/ui/pane";
import { ScreenHeading } from "@/components/ui/screen";
import { SkeletonRows } from "@/components/ui/skeleton";
import { AppScreen } from "../AppScreen";
import { HarnessMark } from "../harnessMarks";
import { bridgeApi } from "../../api";
import { friendlyError } from "../../errors";
import { harnessLabel } from "../../utils";
import { formatUsd } from "../../usageReport";
import type { AdapterDescriptor, Harness } from "../../types";
import type { BenchResult, BenchRunDetail } from "../../protocol/generated/protocol";
import { evidenceShort, FAMILY_LABEL, isSettled, isTerminal, modelName, plural, RUN_STATUS_NOTE, seconds, STRONGEST_FIRST, successWords, TIER_LABEL, TIER_SHORT } from "../../bench";
import { OutcomeBar, ResultState, RunStatusBadge, Tile, Tiles, useNow } from "./parts";
import { BenchShareDialog } from "./BenchShareDialog";
import { useBenchRead } from "./useBenchRead";

const COLUMNS = "grid-cols-[minmax(0,1fr)_8.5rem_20px] @min-[760px]/main:grid-cols-[minmax(0,1fr)_8.5rem_7.5rem_5.5rem_5rem_4.5rem_20px]";
const WIDE = "hidden @min-[760px]/main:block";

const runIsLive = (detail: BenchRunDetail) => !isTerminal(detail.run);

export function BenchRunView({ runId, adapters, onBack, onOpenResult, onCompare, onAgain }: {
  runId: string;
  adapters: AdapterDescriptor[];
  onBack: () => void;
  onOpenResult: (taskId: string) => void;
  onCompare: () => void;
  onAgain: (detail: BenchRunDetail) => void;
}) {
  const { value: detail, error, reload } = useBenchRead(runId, () => bridgeApi.benchRun(runId), runIsLive);
  const [stopping, setStopping] = useState(false);
  const [stopError, setStopError] = useState<string>();
  const [sharing, setSharing] = useState(false);
  const run = detail?.run;
  const live = !!run && !isTerminal(run);
  const name = run ? modelName(adapters, run) : "Benchmark";

  const stop = () => {
    setStopping(true);
    setStopError(undefined);
    bridgeApi.cancelBench(runId).then(reload, cause => setStopError(friendlyError(cause, "Couldn't stop the benchmark."))).finally(() => setStopping(false));
  };

  return <AppScreen app="bench" crumbs={[{ label: "Benchmarks", onClick: onBack }, { label: name }]}
    actions={run && (live
      ? <Button variant="outline" onClick={stop} loading={stopping}><Square aria-hidden="true" />Stop</Button>
      : <>
        <Button variant="ghost" onClick={onCompare}><GitCompareArrows aria-hidden="true" />Compare</Button>
        <Button variant="outline" onClick={() => setSharing(true)}><Share2 aria-hidden="true" />Share</Button>
        <MoreMenu label="More for this benchmark" actions={[{ label: "Run again", icon: RotateCcw, onSelect: () => onAgain(detail) }]} />
      </>)}>
    {!detail && !error && <SkeletonRows label="Loading the benchmark" rows={6} lead="icon" trailing />}
    {!detail && error && <PaneState icon={TriangleAlert} role="alert" title="Couldn't read this benchmark" action={<Button variant="outline" onClick={reload}>Try again</Button>}>{error}</PaneState>}
    {detail && run && <>
      <ScreenHeading title={name} lead={<HarnessMark harness={run.harness as Harness} size={20} />} action={<RunStatusBadge status={run.status} />}
        description={[harnessLabel(run.harness as Harness), run.effort && `${run.effort} effort`, plural(run.report.tasks, "chat"), run.judge ? `reviewed by ${modelName(adapters, run.judge)}` : "graded by tests only"].filter(Boolean).join(" · ")} />
      {(stopError ?? error) && <Alert role="alert" variant="error" className="mb-5"><CircleAlert aria-hidden="true" /><AlertTitle>{stopError ?? error}</AlertTitle></Alert>}
      {run.status === "failed" && <Alert role="alert" variant="error" className="mb-5"><CircleAlert aria-hidden="true" /><AlertTitle>{run.error ?? "The benchmark failed."}</AlertTitle></Alert>}
      {RUN_STATUS_NOTE[run.status] && <Alert variant="info" className="mb-5"><Info aria-hidden="true" /><AlertTitle>{RUN_STATUS_NOTE[run.status]}</AlertTitle></Alert>}

      <section aria-label="Progress" className="mb-7">
        <p role="status" className="mb-3 text-ui text-foreground/70 tabular-nums">{live ? <Progress detail={detail} /> : `${run.report.tasks - run.report.pending} of ${plural(run.report.tasks, "chat")} finished`}</p>
        <OutcomeBar report={run.report} ended={!live} />
      </section>

      <Tiles label="Results so far">
        <Tile label="Success rate" value={successWords(run).rate} sub={successWords(run).of} />
        <Tile label="Cost per resolved chat" value={run.report.costPerResolvedMicrousd == null ? "–" : formatUsd(run.report.costPerResolvedMicrousd)} sub={`${formatUsd(run.spentMicrousd)} of ${formatUsd(run.budgetCents * 10_000)} spent`} />
        <Tile label="Average time" value={run.report.averageWallMs == null ? "–" : seconds(run.report.averageWallMs)} sub="Per chat" />
        <Tile label="Follow-ups" value={String(run.report.correctiveTurns)} sub="Corrections it needed" />
      </Tiles>

      {/* Every kind of evidence has its line from the start, so the list of
          chats below never moves as results arrive. */}
      <section aria-label="Evidence" className="mt-9">
        <SectionHeading title="What the resolved chats rest on" description="Tests and a review are evidence that the work does what was asked. They cannot prove it. Each chat counts once, under its strongest evidence." className="mb-2" />
        <ul className="text-ui text-foreground/70">
          {STRONGEST_FIRST.filter(tier => run.tiers.includes(tier)).map(tier => <li key={tier} data-evidence={tier} className="flex min-h-9 items-center gap-3 border-b border-foreground/8 py-1.5 last:border-0">
            <span className="w-6 text-right font-medium text-foreground tabular-nums">{run.report.resolvedByTier.find(entry => entry.tier === tier)?.results ?? 0}</span>{tier === "checks" ? "Project checks alone" : tier === "proof" ? TIER_SHORT.proof : TIER_LABEL[tier]}
            {tier === "checks" && <Badge variant="muted">Weak evidence</Badge>}
          </li>)}
        </ul>
      </section>

      <section aria-label="Chats" className="mt-9">
        <SectionHeading title="Chats" count={detail.results.length} className="mb-3" />
        <DataGrid label="Results by chat" columns={COLUMNS}>
          <DataGridHead>
            <DataGridLabel>Chat</DataGridLabel><DataGridLabel>Result</DataGridLabel><DataGridLabel className={WIDE}>Evidence</DataGridLabel>
            <DataGridLabel end className={`${WIDE} mr-4`}>Follow-ups</DataGridLabel><DataGridLabel end className={`${WIDE} mr-4`}>Cost</DataGridLabel><DataGridLabel end className={`${WIDE} mr-3`}>Time</DataGridLabel><DataGridLabel srOnly>Open</DataGridLabel>
          </DataGridHead>
          {detail.results.map(result => <ResultRow key={result.task.taskId} result={result} ended={!live} onOpen={() => onOpenResult(result.task.taskId)} />)}
        </DataGrid>
      </section>
      <BenchShareDialog open={sharing} onClose={() => setSharing(false)} run={run} adapters={adapters} />
    </>}
  </AppScreen>;
}

/** What the run is on, with a clock that moves between reads. */
function Progress({ detail }: { detail: BenchRunDetail }) {
  const now = useNow(1_000);
  // One chat at a time, in order: the first without an answer is the one it is on.
  const at = detail.results.findIndex(result => !isSettled(result));
  const started = Date.parse(detail.run.startedAt);
  return <>{at < 0 ? "Finishing" : `Chat ${at + 1} of ${detail.results.length}: ${detail.results[at].task.title}`}
    {!Number.isNaN(started) && <span aria-hidden="true" className="text-foreground/60"> · {seconds(now - started)}</span>}
  </>;
}

function ResultRow({ result, ended, onOpen }: { result: BenchResult; ended: boolean; onOpen: () => void }) {
  const settled = isSettled(result);
  return <DataGridRow data-bench-task={result.task.taskId}>
    <DataGridCell ink="title">
      <DataGridOpen onOpen={onOpen}>{result.task.title}</DataGridOpen>
      <p className="mt-0.5 text-meta font-normal text-foreground/65">{FAMILY_LABEL[result.task.family]}{result.tier && <span data-narrow-tier="" className="@min-[760px]/main:hidden"> · {evidenceShort(result)}</span>}</p>
    </DataGridCell>
    <DataGridCell><ResultState result={result} ended={ended} /></DataGridCell>
    <DataGridCell className={WIDE}>{evidenceShort(result) ?? "–"}</DataGridCell>
    <DataGridCell end className={`${WIDE} mr-4`}>{settled ? result.correctiveTurns : "–"}</DataGridCell>
    <DataGridCell end className={`${WIDE} mr-4`}>{settled ? formatUsd(result.costMicrousd) : "–"}</DataGridCell>
    <DataGridCell end className={`${WIDE} mr-3`}>{settled ? seconds(result.wallMs) : "–"}</DataGridCell>
    <DataGridChevron />
  </DataGridRow>;
}
