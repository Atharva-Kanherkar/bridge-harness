import { useEffect, useMemo, useState } from "react";
import { CircleAlert, GitCompareArrows, Info } from "lucide-react";
import { Alert, AlertAction, AlertTitle } from "@/components/ui/alert";
import { SectionHeading } from "@/components/ui/app-page";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { DataGrid, DataGridCell, DataGridHead, DataGridLabel, DataGridRow } from "@/components/ui/data-grid";
import { PaneState } from "@/components/ui/pane";
import { ScreenHeading } from "@/components/ui/screen";
import { SkeletonRows } from "@/components/ui/skeleton";
import { AppScreen } from "../AppScreen";
import { HarnessMark } from "../harnessMarks";
import { bridgeApi } from "../../api";
import { friendlyError } from "../../errors";
import { formatUsd } from "../../usageReport";
import type { AdapterDescriptor, Harness } from "../../types";
import type { BenchRun, BenchRunDetail } from "../../protocol/generated/protocol";
import { compareRuns, incomparable, modelName, plural, seconds, successWords, type Comparison } from "../../bench";
import { relativeTime } from "../workDashboard";
import { useNow, VerdictMark } from "./parts";

const MAX_COMPARED = 4;
const TEST_LABEL = { resolved: "Tests passed", unresolved: "Tests failed" };
/** One column per run, written out so Tailwind sees each template. */
const VERDICT_COLUMNS: Record<number, string> = {
  2: "grid-cols-[minmax(0,1fr)_repeat(2,minmax(7.5rem,9rem))]",
  3: "grid-cols-[minmax(0,1fr)_repeat(3,minmax(7.5rem,9rem))]",
  4: "grid-cols-[minmax(0,1fr)_repeat(4,minmax(7.5rem,9rem))]",
};

/** The runs to open with: those graded the same way, or failing that those
 *  over the same chats. */
function firstChosen(base: BenchRun, others: readonly BenchRun[]): string[] {
  const alike = others.filter(run => run.comparisonKey === base.comparisonKey);
  return [base, ...(alike.length > 0 ? alike : others)].slice(0, MAX_COMPARED).map(run => run.runId);
}

export function BenchCompare({ base, runs, adapters, onBack, onRun }: {
  base: BenchRun;
  /** Every run Bridge keeps, newest first. */
  runs: readonly BenchRun[];
  adapters: AdapterDescriptor[];
  onBack: () => void;
  onRun: () => void;
}) {
  const now = new Date(useNow(60_000));
  const others = useMemo(() => runs.filter(run => run.runId !== base.runId).map(run => ({ run, reason: incomparable(base, run) })), [base, runs]);
  const allowed = others.filter(other => !other.reason).map(other => other.run);
  const refused = others.filter(other => other.reason);
  const [chosen, setChosen] = useState<string[]>(() => firstChosen(base, allowed));
  // A finished run never changes, so each one is read once.
  const [details, setDetails] = useState<ReadonlyMap<string, BenchRunDetail>>(new Map());
  const [failure, setFailure] = useState<{ missing: string; error: string }>();
  const [attempt, setAttempt] = useState(0);
  const missing = chosen.filter(id => !details.has(id)).join(" ");
  useEffect(() => {
    if (!missing) return;
    let active = true;
    Promise.all(missing.split(" ").map(id => bridgeApi.benchRun(id))).then(found => {
      if (!active) return;
      setFailure(undefined);
      setDetails(known => new Map([...known, ...found.map(detail => [detail.run.runId, detail] as const)]));
    }, cause => { if (active) setFailure({ missing, error: friendlyError(cause, "Couldn't read these benchmarks.") }); });
    return () => { active = false; };
  }, [missing, attempt]);
  // A failure belongs to the runs it was reading; another choice drops it.
  const error = failure && failure.missing === missing ? failure.error : undefined;
  const retry = () => { setFailure(undefined); setAttempt(count => count + 1); };
  const ready = !missing && chosen.length > 1;
  const comparison = useMemo(() => ready ? compareRuns(chosen.map(id => details.get(id)!)) : undefined, [ready, chosen, details]);
  const name = (run: BenchRun) => `${modelName(adapters, run)}${run.effort ? `, ${run.effort}` : ""}`;
  const own = incomparable(base, base);

  return <AppScreen app="bench" crumbs={[{ label: "Benchmarks", onClick: onBack }, { label: modelName(adapters, base), onClick: onRun }, { label: "Compare" }]}>
    <ScreenHeading title="Compare" description="Only benchmarks over the same chats, from the same commits and with the same grader can sit side by side." />
    {error && <Alert role="alert" variant="error" className="mb-5"><CircleAlert aria-hidden="true" /><AlertTitle>{error}</AlertTitle><AlertAction><Button variant="outline" onClick={retry}>Try again</Button></AlertAction></Alert>}

    {own || allowed.length === 0
      ? <PaneState icon={GitCompareArrows} plain title="Nothing to compare with">{own ? `This benchmark cannot be compared. ${own}.` : "Run another model on the same chats to see them side by side. Open this benchmark's More menu and choose Run again."}</PaneState>
      : <>
        {comparison ? <Compared comparison={comparison} name={name} /> : chosen.length > 1 && !error ? <SkeletonRows label="Reading the benchmarks" rows={3} trailing /> : chosen.length < 2 && <p className="text-ui text-foreground/70">Pick at least one benchmark to compare with.</p>}
        <section aria-label="Benchmarks to compare" className="mt-9">
          <SectionHeading ruled title="Benchmarks over the same chats" count={allowed.length + 1} description={chosen.length >= MAX_COMPARED ? `At most ${MAX_COMPARED} at a time.` : undefined} />
          <ul>{[base, ...allowed].map(run => {
            const on = chosen.includes(run.runId);
            return <li key={run.runId} className="border-b border-foreground/8 last:border-0">
              <label className="flex min-h-12 items-center gap-4 py-2 select-none">
                <Checkbox className="ml-1" checked={on} disabled={run.runId === base.runId || (!on && chosen.length >= MAX_COMPARED)} aria-label={`${name(run)}, ${relativeTime(run.startedAt, now)}`}
                  onCheckedChange={() => setChosen(now => on ? now.filter(id => id !== run.runId) : [...now, run.runId])} />
                <HarnessMark harness={run.harness as Harness} size={15} />
                <span className="min-w-0 flex-1 truncate text-ui font-medium text-foreground">{name(run)}</span>
                <span className="shrink-0 text-meta text-foreground/65 tabular-nums">{successWords(run).of} · {relativeTime(run.startedAt, now)}</span>
              </label>
            </li>;
          })}</ul>
        </section>
      </>}

    {refused.length > 0 && <section aria-label="Benchmarks that cannot be compared" className="mt-9">
      <SectionHeading ruled title="Cannot be compared with this one" count={refused.length} />
      <ul>{refused.map(({ run, reason }) => <li key={run.runId} data-refused-run={run.runId} className="flex min-h-11 items-center gap-4 border-b border-foreground/8 py-2 last:border-0">
        <HarnessMark harness={run.harness as Harness} size={15} className="text-foreground/65" />
        <span className="min-w-0 flex-1 truncate text-ui text-foreground/70">{name(run)}</span>
        <span className="shrink-0 text-meta text-foreground/65">{reason}</span>
      </li>)}</ul>
    </section>}
  </AppScreen>;
}

function Compared({ comparison, name }: { comparison: Comparison; name: (run: BenchRun) => string }) {
  const { basis, tasks, runs, left } = comparison;
  const total = tasks.length;
  if (total === 0) return <PaneState icon={GitCompareArrows} plain title="No chat they can all be judged on">{basis === "tests" ? "These runs were not graded the same way, so only test results compare, and no chat has usable tests in all of them." : "No chat got a verdict in every one of these benchmarks."}</PaneState>;
  const most = (value: (run: Comparison["runs"][number]) => number) => Math.max(1, ...runs.map(value));
  const costs = most(run => run.costMicrousd), times = most(run => run.wallMs);
  return <>
    {basis === "tests" && <Alert variant="info" className="mb-5"><Info aria-hidden="true" /><AlertTitle>Test results only. These runs were not graded the same way: a model cannot review its own family, so reviewers can differ, and only some runs may have searched for a counterexample.</AlertTitle></Alert>}
    <p className="mb-4 text-ui text-foreground/70">Over the {plural(total, "chat")} every benchmark here has {basis === "tests" ? "test results" : "a verdict"} for.{left > 0 && ` ${plural(left, "chat")} left out.`}</p>
    <DataGrid label="Benchmarks side by side" columns="grid-cols-[minmax(0,1.1fr)_minmax(0,1fr)_minmax(0,1fr)] @min-[760px]/main:grid-cols-[minmax(0,1.2fr)_minmax(0,1fr)_minmax(0,1fr)_minmax(0,1fr)_5.5rem]">
      <DataGridHead>
        <DataGridLabel>Model</DataGridLabel><DataGridLabel>{basis === "tests" ? "Passed the tests" : "Resolved"}</DataGridLabel><DataGridLabel>Cost per chat</DataGridLabel>
        <DataGridLabel className="hidden @min-[760px]/main:block">Time per chat</DataGridLabel><DataGridLabel end className="hidden @min-[760px]/main:block">Follow-ups</DataGridLabel>
      </DataGridHead>
      {runs.map(entry => <DataGridRow key={entry.run.runId} data-compared-run={entry.run.runId}>
        <DataGridCell ink="title" lead={<HarnessMark harness={entry.run.harness as Harness} size={15} />}>{name(entry.run)}</DataGridCell>
        <DataGridCell ink="strong"><Bar value={entry.resolved} of={total} text={`${entry.resolved} of ${total}`} /></DataGridCell>
        <DataGridCell ink="strong"><Bar value={entry.costMicrousd} of={costs} text={formatUsd(entry.costMicrousd)} /></DataGridCell>
        <DataGridCell ink="strong" className="hidden @min-[760px]/main:block"><Bar value={entry.wallMs} of={times} text={seconds(entry.wallMs)} /></DataGridCell>
        <DataGridCell end className="hidden @min-[760px]/main:block">{entry.correctiveTurns}</DataGridCell>
      </DataGridRow>)}
    </DataGrid>

    <section aria-label="Chat by chat" className="mt-9 overflow-x-auto">
      <SectionHeading title="Chat by chat" count={total} className="mb-3" />
      <DataGrid label="Verdicts by chat" columns={VERDICT_COLUMNS[runs.length]} className={runs.length > 2 ? "min-w-160" : undefined}>
        <DataGridHead><DataGridLabel>Chat</DataGridLabel>{runs.map(entry => <DataGridLabel key={entry.run.runId}><span className="block truncate">{name(entry.run)}</span></DataGridLabel>)}</DataGridHead>
        {tasks.map(({ task, verdicts }) => <DataGridRow key={task.taskId} className="min-h-11">
          <DataGridCell ink="strong"><span className="block truncate">{task.title}</span></DataGridCell>
          {verdicts.map((verdict, at) => <DataGridCell key={runs[at].run.runId}><VerdictMark verdict={verdict} label={basis === "tests" ? TEST_LABEL[verdict] : undefined} /></DataGridCell>)}
        </DataGridRow>)}
      </DataGrid>
    </section>
  </>;
}

/** A value over its bar. Every bar in a column starts at zero on one scale,
 *  and the number is printed, so length is never the only way to read it. */
function Bar({ value, of, text }: { value: number; of: number; text: string }) {
  return <>
    <span className="tabular-nums">{text}</span>
    <span aria-hidden="true" className="mt-1.5 block h-1.5 rounded-xs bg-foreground/6"><span data-bar="" className="block h-full rounded-xs bg-foreground/75" style={{ width: `${Math.min(100, value / of * 100)}%` }} /></span>
  </>;
}
