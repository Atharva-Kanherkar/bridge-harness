import { useMemo, useState, type ReactNode } from "react";
import { ChevronRight, Globe, MessageSquare, TriangleAlert } from "lucide-react";
import { cn } from "@/lib/utils";
import { Alert, AlertTitle } from "@/components/ui/alert";
import { SectionHeading } from "@/components/ui/app-page";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { PaneState } from "@/components/ui/pane";
import { RowButton } from "@/components/ui/row";
import { ScreenHeading } from "@/components/ui/screen";
import { SkeletonRows } from "@/components/ui/skeleton";
import { AppScreen } from "../AppScreen";
import { PatchView } from "../DiffView";
import { bridgeApi } from "../../api";
import { formatTokens, formatUsd } from "../../usageReport";
import { decidingTier, isSettled, patchFiles, plural, seconds, TIER_LABEL, TIER_MEANING, TIER_STATUS_LABEL, VERDICT_LABEL } from "../../bench";
import type { BenchResultDetail, BenchSpeaker } from "../../protocol/generated/protocol";
import { ResultState } from "./parts";
import { useBenchRead } from "./useBenchRead";

const shortStamp = (stamp: string) => stamp.slice(0, 10);
const SPEAKER: Record<BenchSpeaker, string> = { person: "Request", agent: "Model", tool: "Tool" };

/** Everything behind one verdict: each tier, both changes, what ran, and the
 *  conversation that produced it. */
export function BenchResultView({ runId, taskId, runName, ended, onBack, onRun, onOpenChat }: {
  runId: string;
  taskId: string;
  runName: string;
  /** The run is over: a chat without a verdict will never get one. */
  ended: boolean;
  onBack: () => void;
  onRun: () => void;
  onOpenChat?: (sessionId: string) => void;
}) {
  const { value: detail, error, reload } = useBenchRead(`${runId}/${taskId}`, () => bridgeApi.benchResult(runId, taskId), (read: BenchResultDetail) => !ended && !isSettled(read.result));
  const result = detail?.result;
  const settled = !!result && isSettled(result);
  return <AppScreen app="bench" crumbs={[{ label: "Benchmarks", onClick: onBack }, { label: runName, onClick: onRun }, { label: result?.task.title ?? "Result" }]}
    actions={result && onOpenChat && <Button variant="ghost" onClick={() => onOpenChat(result.task.sessionId)}><MessageSquare aria-hidden="true" />Original chat</Button>}>
    {!detail && !error && <SkeletonRows label="Loading the result" rows={5} />}
    {!detail && error && <PaneState icon={TriangleAlert} role="alert" title="Couldn't read this result" action={<Button variant="outline" onClick={reload}>Try again</Button>}>{error}</PaneState>}
    {detail && result && <>
      <ScreenHeading title={result.task.title} action={<span className="text-ui text-foreground"><ResultState result={result} ended={ended} /></span>}
        description={settled ? [`${formatUsd(result.costMicrousd)}`, seconds(result.wallMs), `${formatTokens(result.tokensIn + result.tokensOut)} tokens`, result.correctiveTurns > 0 && `${plural(result.correctiveTurns, "follow-up")} needed`].filter(Boolean).join(" · ") : undefined} />
      {result.error && <Alert variant="warning" className="mb-5"><TriangleAlert aria-hidden="true" /><AlertTitle>{result.verdict ? `${VERDICT_LABEL[result.verdict]}: ` : ""}{result.error}</AlertTitle></Alert>}
      {result.outsideLookups > 0 && <Alert variant="warning" className="mb-5"><Globe aria-hidden="true" /><AlertTitle>The model looked things up online {result.outsideLookups === 1 ? "once" : `${result.outsideLookups} times`}. If this repository is public, it could have found the finished change.</AlertTitle></Alert>}

      {result.tiers.length > 0 && <section aria-label="Evidence">
        <SectionHeading title="Evidence" className="mb-1" />
        <ul>
          {result.tiers.map(entry => <li key={entry.tier} data-tier={entry.tier} className="flex items-start gap-4 border-b border-foreground/8 py-3 last:border-0">
            <div className="min-w-0 flex-1">
              <p className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-ui font-medium text-foreground">{TIER_LABEL[entry.tier]}{entry.tier === decidingTier(result) && <Badge variant="muted">Decided the result</Badge>}</p>
              <p className="mt-1 text-ui text-foreground/70 wrap-anywhere">{entry.summary}</p>
              <p className="mt-1 text-meta text-foreground/65">{TIER_MEANING[entry.tier]}</p>
            </div>
            <Badge variant={entry.status === "passed" ? "success" : entry.status === "failed" ? "error" : "muted"} className="mt-0.5">{TIER_STATUS_LABEL[entry.status]}</Badge>
          </li>)}
        </ul>
      </section>}

      <section aria-label="Request" className="mt-9">
        <SectionHeading title="Request" className="mb-2" />
        <p className="max-w-prose text-ui leading-relaxed whitespace-pre-wrap text-foreground/70 wrap-anywhere">{detail.request}</p>
        <p className="mt-3 text-meta text-foreground/65">Started from commit <span className="font-mono">{shortStamp(result.task.startCommit)}</span>.{result.repositoryHead && <> Graded at commit <span className="font-mono">{shortStamp(result.repositoryHead)}</span>{result.dirtyDigest && <>, content <span className="font-mono">{shortStamp(result.dirtyDigest)}</span></>}.</>}</p>
      </section>

      <Changes accepted={detail.referencePatch} replay={detail.replayPatch} settled={settled} ended={ended} />

      {detail.evidence.length > 0 && <section aria-label="What ran" className="mt-9">
        <SectionHeading title="What ran" className="mb-1" />
        {detail.evidence.map((entry, at) => <Fold key={at} title={entry.label} note={entry.passed === true ? "Passed" : entry.passed === false ? "Failed" : "No result"} startOpen={entry.passed === false}>
          <pre className="max-h-80 overflow-auto rounded-control bg-code p-3 font-mono text-meta leading-relaxed whitespace-pre-wrap text-foreground/80 wrap-anywhere">{entry.output || "It printed nothing."}</pre>
        </Fold>)}
      </section>}

      {detail.transcript.length > 0 && <section aria-label="Conversation" className="mt-9">
        <SectionHeading title="Conversation" className="mb-1" />
        <Fold title={plural(detail.transcript.length, "entry", "entries")} note="Request, replies and tool calls" startOpen={false}>
          <ol className="max-h-120 overflow-auto">
            {detail.transcript.map((entry, at) => <li key={at} className="flex gap-4 border-b border-foreground/8 py-2 last:border-0">
              <span className="w-16 shrink-0 text-meta text-foreground/65">{entry.speaker === "person" && at > 0 ? "Follow-up" : SPEAKER[entry.speaker]}</span>
              <span className={cn("min-w-0 flex-1 whitespace-pre-wrap wrap-anywhere", entry.speaker === "tool" ? "font-mono text-meta text-foreground/65" : "text-ui text-foreground/80")}>{entry.text}</span>
            </li>)}
          </ol>
        </Fold>
      </section>}
    </>}
  </AppScreen>;
}

/** Both changes, lined up by file. */
function Changes({ accepted, replay, settled, ended }: { accepted: string; replay: string; settled: boolean; ended: boolean }) {
  const files = useMemo(() => {
    const left = patchFiles(accepted), right = patchFiles(replay);
    return [...new Set([...left.keys(), ...right.keys()])].map(path => ({ path, accepted: left.get(path), replay: right.get(path) }));
  }, [accepted, replay]);
  if (files.length === 0) return null;
  const pane = (label: string, patch: string | undefined, path: string, missing: string) => <div aria-label={label} role="group" className="min-w-0">
    <p className="mb-1.5 text-meta text-foreground/65 @min-[900px]/main:hidden">{label}</p>
    {patch ? <PatchView patch={patch} path={path} foldAfterHunks={2} className="max-h-120 rounded-control" /> : <p className="rounded-control border border-dashed border-foreground/12 px-3 py-4 text-meta text-foreground/65">{missing}</p>}
  </div>;
  return <section aria-label="Changes" className="mt-9">
    <SectionHeading title="Changes" count={files.length} className="mb-2" />
    <div aria-hidden="true" className="hidden grid-cols-2 gap-5 pb-2 text-meta font-medium text-foreground/65 @min-[900px]/main:grid"><span>What you accepted</span><span>What this model did</span></div>
    {files.map(file => <Fold key={file.path} title={file.path} mono note={!file.replay && settled ? "Only in yours" : !file.accepted ? "Only in the model's" : undefined} startOpen={files.length <= 3}>
      <div className="grid gap-5 @min-[900px]/main:grid-cols-2">
        {pane("What you accepted", file.accepted, file.path, "Your change did not touch this file.")}
        {pane("What this model did", file.replay, file.path, settled ? "This model did not touch this file." : ended ? "This chat was not graded." : "Nothing to show until this chat is graded.")}
      </div>
    </Fold>)}
  </section>;
}

function Fold({ title, note, mono = false, startOpen, children }: { title: string; note?: string; mono?: boolean; startOpen: boolean; children: ReactNode }) {
  const [open, setOpen] = useState(startOpen);
  return <div className="border-b border-foreground/8 py-1 last:border-0">
    <RowButton size="sm" tone="muted" aria-expanded={open} onClick={() => setOpen(value => !value)}>
      <ChevronRight size={14} strokeWidth={1.6} aria-hidden="true" className={cn("shrink-0 transition-transform", open && "rotate-90")} />
      <span className={cn("min-w-0 flex-1 truncate text-left text-foreground", mono && "font-mono")}>{title}</span>
      {note && <span className="shrink-0 text-meta text-foreground/65">{note}</span>}
    </RowButton>
    {open && <div className="pt-1 pb-3">{children}</div>}
  </div>;
}
