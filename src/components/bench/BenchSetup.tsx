import { useEffect, useMemo, useState } from "react";
import { ChevronDown, CircleAlert, Info, MessagesSquare, TriangleAlert } from "lucide-react";
import { cn } from "@/lib/utils";
import { Alert, AlertAction, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { SectionHeading } from "@/components/ui/app-page";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { InputGroup, InputGroupAddon, InputGroupInput, InputGroupText } from "@/components/ui/input-group";
import { PaneState } from "@/components/ui/pane";
import { ScreenHeading } from "@/components/ui/screen";
import { SkeletonRows } from "@/components/ui/skeleton";
import { AppScreen } from "../AppScreen";
import { ChatModelControl } from "../ChatModelControl";
import { bridgeApi } from "../../api";
import { friendlyError } from "../../errors";
import type { AdapterDescriptor, Harness } from "../../types";
import type { BenchCandidates, BenchEstimate, BenchExclusion, BenchRun } from "../../protocol/generated/protocol";
import {
  canBenchmark, DEFAULT_PICKED, effortFor, estimateWords, EXCLUSION_LABEL, FAMILY_LABEL, MAX_PICKED, modelName, parseLimit, plural, roughly, suggestedLimitCents, type BenchRequest,
} from "../../bench";
import { Tile, Tiles } from "./parts";

const ESTIMATE_DELAY_MS = 150;
const NO_TASKS: BenchCandidates["tasks"] = [];

type Pick = { harness: string; model: string; effort: string | null };

/** The model asked for, or the first one that can run. */
function firstPick(adapters: readonly AdapterDescriptor[], request: BenchRequest): Pick | null {
  const usable = adapters.filter(adapter => canBenchmark(adapter.id) && adapter.available);
  const adapter = usable.find(item => item.id === request.harness) ?? usable.find(item => item.defaultModel) ?? usable[0];
  const model = (adapter?.id === request.harness ? request.model : undefined) ?? adapter?.defaultModel ?? adapter?.models[0]?.id;
  return adapter && model ? { harness: adapter.id, model, effort: adapter.id === request.harness ? request.effort ?? null : null } : null;
}

export function BenchSetup({ adapters, request, projectName, running, onBack, onStarted, onOpenRun }: {
  adapters: AdapterDescriptor[];
  request: BenchRequest;
  /** What the project of a chat's workspace is called. */
  projectName?: (workspaceId: string) => string | undefined;
  /** The run in progress: Bridge runs one at a time. */
  running?: BenchRun;
  onBack: () => void;
  onStarted: (run: BenchRun) => void;
  onOpenRun: (runId: string) => void;
}) {
  const [candidates, setCandidates] = useState<BenchCandidates>();
  const [readError, setReadError] = useState<string>();
  const [attempt, setAttempt] = useState(0);
  const [choice, setChoice] = useState<Pick | null>(null);
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set());
  const [typedLimit, setTypedLimit] = useState<string>();
  const [estimate, setEstimate] = useState<{ key: string; value?: BenchEstimate; error?: string }>();
  const [starting, setStarting] = useState(false);
  const [startError, setStartError] = useState<string>();
  const [everywhere, setEverywhere] = useState(false);
  const { sessionIds } = request;
  const workspaceId = everywhere ? undefined : request.workspaceId;
  const scope = workspaceId && (projectName?.(workspaceId) ?? "this project");

  useEffect(() => {
    let active = true;
    bridgeApi.benchCandidates({ ...(sessionIds && { sessionIds }), ...(workspaceId && { workspaceId }) }).then(found => {
      if (!active) return;
      setCandidates(found);
      setPicked(new Set(found.tasks.slice(0, sessionIds ? MAX_PICKED : DEFAULT_PICKED).map(task => task.taskId)));
    }, cause => { if (active) setReadError(friendlyError(cause, "Couldn't read your finished chats.")); });
    return () => { active = false; };
  }, [sessionIds, workspaceId, attempt]);
  const retry = () => { setReadError(undefined); setAttempt(count => count + 1); };
  const lookEverywhere = () => { setCandidates(undefined); setEverywhere(true); };

  const wanted = choice ?? firstPick(adapters, request);
  const pick = wanted && { ...wanted, effort: effortFor(adapters, wanted, wanted.effort) };
  const harness = pick?.harness, model = pick?.model;
  const tasks = candidates?.tasks ?? NO_TASKS;
  const taskIds = useMemo(() => tasks.filter(task => picked.has(task.taskId)).map(task => task.taskId), [tasks, picked]);
  // An estimate answers one selection; a late one for another never shows.
  const key = harness && model && taskIds.length > 0 ? JSON.stringify([harness, model, taskIds]) : "";
  useEffect(() => {
    if (!key) return;
    let active = true;
    const [askedHarness, askedModel, asked] = JSON.parse(key) as [string, string, string[]];
    const timer = setTimeout(() => {
      bridgeApi.benchEstimate({ taskIds: asked, harness: askedHarness, model: askedModel }).then(
        value => { if (active) setEstimate({ key, value }); },
        cause => { if (active) setEstimate({ key, error: friendlyError(cause, "Couldn't estimate this benchmark.") }); },
      );
    }, ESTIMATE_DELAY_MS);
    return () => { active = false; clearTimeout(timer); };
  }, [key]);
  const current = key && estimate?.key === key ? estimate : undefined;
  const words = current?.value && estimateWords(current.value, taskIds.length);
  // Nothing picked is not the same as still being worked out.
  const pending = key ? "…" : "–";
  const suggested = String(suggestedLimitCents(current?.value, taskIds.length) / 100);
  const limit = parseLimit(typedLimit ?? suggested);

  const start = () => {
    if (!pick || !current?.value || limit === null || starting) return;
    setStarting(true);
    setStartError(undefined);
    bridgeApi.startBench({ taskIds, harness: pick.harness, model: pick.model, effort: pick.effort, budgetCents: limit })
      .then(onStarted, cause => { setStartError(friendlyError(cause, "Couldn't start the benchmark.")); setStarting(false); });
  };
  const toggle = (taskId: string) => setPicked(now => {
    const next = new Set(now);
    if (!next.delete(taskId)) next.add(taskId);
    return next;
  });

  const full = picked.size >= MAX_PICKED;
  const usable = adapters.filter(adapter => canBenchmark(adapter.id));
  return <AppScreen app="bench" crumbs={[{ label: "Benchmarks", onClick: onBack }, { label: "New benchmark" }]}
    actions={<Button onClick={start} loading={starting} disabled={!current?.value || limit === null || !!running}>Start benchmark</Button>}>
    <ScreenHeading title="New benchmark" description="Bridge replays requests from your finished chats on this model, each in its own copy of the repository, and grades the result against the change you accepted. Your files are not touched." />

    {running && <Alert variant="info" className="mb-5"><Info aria-hidden="true" /><AlertTitle>A benchmark is already running</AlertTitle><AlertDescription>Bridge runs one at a time.</AlertDescription><AlertAction><Button variant="outline" onClick={() => onOpenRun(running.runId)}>Open it</Button></AlertAction></Alert>}
    {startError && <Alert role="alert" variant="error" className="mb-5"><CircleAlert aria-hidden="true" /><AlertTitle>{startError}</AlertTitle></Alert>}

    {readError && !candidates && <PaneState icon={TriangleAlert} role="alert" title="Couldn't read your finished chats" action={<Button variant="outline" onClick={retry}>Try again</Button>}>{readError}</PaneState>}
    {!candidates && !readError && <SkeletonRows label="Finding chats that can be replayed" rows={6} lead="icon" trailing />}

    {candidates && tasks.length === 0 && <>
      <PaneState icon={MessagesSquare} title={sessionIds ? "None of these chats can be used" : `No finished chats to use ${scope ? `in ${scope} ` : ""}yet`} action={scope ? <Button variant="outline" onClick={lookEverywhere}>All projects</Button> : sessionIds && <Button variant="outline" onClick={onBack}>All benchmarks</Button>}>
        A benchmark needs a chat that started from a known commit and ended in a change you kept, such as a merged pull request.
      </PaneState>
      <Excluded excluded={candidates.excluded} asked={sessionIds} found={0} open />
    </>}

    {candidates && tasks.length > 0 && <>
      <div className="mb-6 flex flex-wrap items-end gap-x-8 gap-y-4">
        <div>
          <p className="mb-1.5 text-meta font-medium text-foreground/65">Model</p>
          {pick
            ? <ChatModelControl adapters={usable} harness={pick.harness as Harness} model={pick.model} placement="down" roleLabel="Benchmark" restartNote={false} maxWidthClassName="max-w-[280px]"
              effort={pick.effort} onEffortChange={effort => setChoice({ ...pick, effort })}
              onChange={(nextHarness, nextModel) => {
                const named = nextModel ?? adapters.find(adapter => adapter.id === nextHarness)?.defaultModel;
                if (named) setChoice({ harness: nextHarness, model: named, effort: nextHarness === pick.harness ? pick.effort : null });
              }} />
            : <p className="text-ui text-foreground/70">No agent that can be benchmarked is ready. Sign in to Claude Code, Codex or OpenCode.</p>}
        </div>
        <div>
          <label htmlFor="bench-limit" className="mb-1.5 block text-meta font-medium text-foreground/65">Stop at</label>
          <InputGroup className="w-28">
            <InputGroupAddon><InputGroupText>$</InputGroupText></InputGroupAddon>
            <InputGroupInput id="bench-limit" inputMode="decimal" value={typedLimit ?? suggested} aria-invalid={limit === null || undefined} aria-describedby={limit === null ? "bench-limit-error" : undefined} onChange={event => setTypedLimit(event.currentTarget.value)} />
          </InputGroup>
        </div>
        {limit === null && <p id="bench-limit-error" role="alert" className="pb-1.5 text-meta text-destructive">Enter an amount from $1 to $10,000.</p>}
      </div>

      <Tiles label="Estimate">
        <Tile label="Estimated cost" value={words?.cost ?? pending} sub="The model's own work" />
        <Tile label="Tokens" value={words?.tokens ?? pending} sub="As the original chats used" />
        <Tile label="Time" value={current?.value ? roughly(current.value.wallMs) : pending} sub="One chat at a time" />
        <Tile label="Reviewer" value={current?.value ? current.value.judge ? modelName(adapters, current.value.judge) : "None" : pending}
          sub={current?.value && !current.value.judge ? "Only tests can grade. Sign in to an agent of another company for a reviewer." : "Another company's model"} />
      </Tiles>
      {words?.note && <p className="mt-3 text-meta text-foreground/70">{words.note}</p>}
      {current?.error && <Alert role="alert" variant="error" className="mt-4"><CircleAlert aria-hidden="true" /><AlertTitle>{current.error}</AlertTitle></Alert>}

      <section aria-label="Chats" className="mt-9">
        <SectionHeading ruled title="Chats" count={taskIds.length} description={[scope && `From chats in ${scope}.`, full && `A benchmark takes at most ${MAX_PICKED} chats.`].filter(Boolean).join(" ") || undefined}
          action={<>
            {scope && <Button variant="ghost" onClick={lookEverywhere}>All projects</Button>}
            <Button variant="ghost" disabled={taskIds.length === Math.min(tasks.length, MAX_PICKED)} onClick={() => setPicked(new Set(tasks.slice(0, MAX_PICKED).map(task => task.taskId)))}>Select all</Button>
            <Button variant="ghost" disabled={taskIds.length === 0} onClick={() => setPicked(new Set())}>Clear</Button>
          </>} />
        <ul>
          {tasks.map(task => {
            const on = picked.has(task.taskId);
            return <li key={task.taskId} className="border-b border-foreground/8 last:border-0">
              <label className="flex min-h-14 items-center gap-4 py-2.5 select-none hover:bg-foreground/3">
                <Checkbox checked={on} disabled={!on && full} onCheckedChange={() => toggle(task.taskId)} aria-label={task.title} className="ml-1" />
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-ui font-medium text-foreground">{task.title}</span>
                  <span className="mt-0.5 block text-meta text-foreground/65">
                    {[!scope && projectName?.(task.workspaceId), FAMILY_LABEL[task.family], plural(task.changedFiles, "file"), task.pullRequest ? `#${task.pullRequest}` : null, task.original && modelName(adapters, task.original)].filter(Boolean).join(" · ")}
                  </span>
                </span>
              </label>
            </li>;
          })}
        </ul>
        <Excluded excluded={candidates.excluded} asked={sessionIds} found={tasks.length} open={!!sessionIds} />
      </section>
    </>}
  </AppScreen>;
}

/** The chats left out, counted by reason and named on request. */
function Excluded({ excluded, asked, found, open: startOpen }: { excluded: BenchCandidates["excluded"]; asked?: readonly string[]; found: number; open: boolean }) {
  const [open, setOpen] = useState(startOpen);
  const byReason = new Map<BenchExclusion, string[]>();
  for (const chat of excluded) byReason.set(chat.reason, [...byReason.get(chat.reason) ?? [], chat.title]);
  const groups = [...byReason].sort((left, right) => right[1].length - left[1].length);
  // Incognito chats and workers are never named by core, not even as left out.
  const unknown = asked ? Math.max(0, asked.length - found - excluded.length) : 0;
  if (excluded.length === 0 && unknown === 0) return null;
  return <div className="mt-5" data-bench-excluded="">
    {excluded.length > 0 && <Button variant="ghost" aria-expanded={open} onClick={() => setOpen(value => !value)}>
      <ChevronDown aria-hidden="true" className={cn("transition-transform", !open && "-rotate-90")} />{plural(excluded.length, "chat")} cannot be used
    </Button>}
    {open && <dl className="mt-2 pl-3 text-ui">
      {groups.map(([reason, titles]) => <div key={reason} className="border-b border-foreground/8 py-3 last:border-0">
        <dt className="text-foreground/70">{EXCLUSION_LABEL[reason]}<span className="ml-1.5 text-meta text-foreground/60 tabular-nums">{titles.length}</span></dt>
        <dd className="mt-1 text-meta text-foreground/65 wrap-anywhere">{titles.slice(0, 12).join(" · ")}{titles.length > 12 && ` · and ${titles.length - 12} more`}</dd>
      </div>)}
    </dl>}
    {unknown > 0 && <p className="mt-2 px-3 text-meta text-foreground/65">{plural(unknown, "other chat")} you picked cannot be benchmarked, such as an incognito chat.</p>}
  </div>;
}
