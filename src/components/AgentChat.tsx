import { useCallback, useMemo, type ReactNode } from "react";
import { Check, Minus, X } from "lucide-react";
import { Tip } from "./ui/tooltip";
import { SkeletonRegion, SkeletonText } from "@/components/ui/skeleton";
import { bridgeApi } from "../api";
import { usePolledSessionForest } from "../forest";
import type { AgentEvent, ApprovalDecision, BridgeEvent, Session, WorkerRuntimeRecord } from "../types";
import type { InteractionResolutionResult, QuestionAction } from "../protocol/generated/protocol";
import { cn } from "@/lib/utils";
import { agentName } from "./agentIdentity";
import { AgentConversation } from "./AgentConversation";
import { Markdown } from "./Markdown";
import { SteerComposer } from "./SteerComposer";
import { WorkerDiagnostics, reportedResult, summarizeChecks, workerDiagnostics, type ReportedResult } from "./WorkerControls";
import { workerStatus } from "./workerStatus";

export function AgentChat({ session, runtime, liveEvents, reasons = [], onOpenSession, onSteer }: {
  session: Session;
  runtime?: WorkerRuntimeRecord;
  liveEvents: AgentEvent[];
  reasons?: BridgeEvent[];
  onOpenSession?: (sessionId: string) => void;
  onSteer?: (sessionId: string, text: string) => Promise<void>;
}) {
  const forest = usePolledSessionForest(session.id);
  const events = useMemo(() => liveEvents.filter(event => event.sessionId === session.id), [liveEvents, session.id]);
  const working = session.status === "working" || session.activeTurnId != null;
  const steerable = runtime?.resultStatus !== "reported"
    && runtime?.lifecycleState !== "checkpointing"
    && (session.status === "working" || session.status === "waiting");
  const tone = workerStatus(session, runtime).tone;
  const active = tone === "working" || tone === "waiting";
  const hasDiagnostics = workerDiagnostics(reasons, session.id).length > 0;
  const lastResult = runtime?.lastResult;
  const resultStatus = runtime?.resultStatus;
  const result = useMemo(() => reportedResult(resultStatus, lastResult), [lastResult, resultStatus]);
  const trailing = useMemo(() => result ? <ResultCard result={result} /> : null, [result]);
  const empty = useMemo(
    () => active ? <AgentStarting name={agentName(session.id)} /> : result ? <AgentResultOnly><ResultCard result={result} /></AgentResultOnly> : <AgentSilent />,
    [active, result, session.id],
  );
  const sessionId = session.id;
  const resolve = useCallback((eventId: number, decision: ApprovalDecision, optionId?: string): Promise<InteractionResolutionResult | void> => bridgeApi.resolveApproval(sessionId, eventId, decision, optionId), [sessionId]);
  const answer = useCallback((eventId: number, action: QuestionAction, answers: Record<string, string[]>): Promise<InteractionResolutionResult | void> => bridgeApi.resolveQuestion(sessionId, eventId, action, answers), [sessionId]);

  return <div role="region" aria-label={`Agent ${session.title || session.label}`} className="flex h-full min-h-0 flex-col">
    {hasDiagnostics && <div className="shrink-0 border-b border-border px-3 py-1"><WorkerDiagnostics reasons={reasons} sessionId={session.id} /></div>}
    <div className="relative min-h-0 flex-1 overflow-hidden">
      <AgentConversation
        session={session}
        events={events}
        forestEntries={forest?.entries}
        activeProcessEntries={forest?.activeProcessEntries}
        entryWindow={forest?.entryWindow}
        activeLeafId={forest?.head?.activeEntryId}
        continuationFidelity={session.continuationFidelity}
        working={working}
        onResolve={resolve}
        onAnswerQuestion={answer}
        onOpenSession={onOpenSession}
        preview={false}
        density="compact"
        trailing={trailing}
        empty={empty}
      />
    </div>
    {onSteer && session.kind !== "harness_subagent" && <SteerComposer sessionId={session.id} steerable={steerable} starting={active && !steerable} onSteer={onSteer} className="shrink-0 border-t border-border px-3 py-2.5" />}
  </div>;
}

function AgentStarting({ name }: { name: string }) {
  return <SkeletonRegion label={`${name} is starting`} className="absolute inset-0 mx-auto flex w-full max-w-3xl flex-col gap-6 px-6 pt-8">
    <SkeletonText lines={3} />
    <SkeletonText lines={2} index={1} className="w-4/5" />
  </SkeletonRegion>;
}

function AgentResultOnly({ children }: { children: ReactNode }) {
  return <div className="absolute inset-0 overflow-y-auto overscroll-y-none px-3 pb-6 pt-3">
    <div className="mx-auto w-full min-w-0 max-w-conversation">{children}</div>
  </div>;
}

function AgentSilent() {
  return <div className="absolute inset-0 grid place-items-center px-6 text-center">
    <p className="text-caption text-muted-foreground">No messages recorded</p>
  </div>;
}

const RESULT_TONE: Record<string, { dot: string; text: string }> = {
  completed: { dot: "bg-success", text: "text-success" },
  failed: { dot: "bg-destructive", text: "text-destructive" },
};

const NEXT_ACTION_WORDS: Record<string, string> = {
  finish: "Finish",
  retry: "Retry",
  follow_up: "Follow up",
  request_approval: "Ask for approval",
};

function suggestedNextStep(result: ReportedResult): { headline: string; task?: string } | undefined {
  if (result.suggestedNextAction === "finish") return { headline: NEXT_ACTION_WORDS.finish };
  if (!result.suggestedRole && !result.suggestedTask) return undefined;
  const action = result.suggestedNextAction ? NEXT_ACTION_WORDS[result.suggestedNextAction] ?? result.suggestedNextAction.replaceAll("_", " ") : undefined;
  const role = result.suggestedRole ? `${result.suggestedRole.replaceAll("_", " ")} worker` : undefined;
  return { headline: [action, role].filter(Boolean).join(" · "), task: result.suggestedTask };
}

const FOLD_AFTER = 5;
const NOTE_LABEL = "block font-medium text-muted-foreground";
function ResultList({ title, items }: { title: string; items: string[] }) {
  if (items.length === 0) return null;
  const list = <ul className="mt-0.5 list-disc space-y-0.5 pl-4 text-foreground/85 marker:text-muted-foreground">{items.map((item, index) => <li key={`${index}:${item}`} className="break-words">{item}</li>)}</ul>;
  if (items.length > FOLD_AFTER) return <details>
    <summary className="cursor-pointer font-medium text-muted-foreground">{title} ({items.length})</summary>
    {list}
  </details>;
  return <div>
    <b className={NOTE_LABEL}>{title}</b>
    {list}
  </div>;
}

function ResultCard({ result }: { result: ReportedResult }) {
  const tone = RESULT_TONE[result.status ?? ""] ?? { dot: "bg-warning", text: "text-warning" };
  const checks = summarizeChecks(result.tests);
  const nextStep = suggestedNextStep(result);
  const hasNotes = result.risks.length > 0 || result.remainingWork.length > 0 || result.decisions.length > 0;
  return <section aria-label="Worker result" className="min-w-0 overflow-hidden rounded-panel border border-border bg-card">
    <header className="flex items-center gap-2 px-3.5 pb-2 pt-2.5">
      <span className={cn("size-[7px] flex-none rounded-full", tone.dot)} aria-hidden="true" />
      <b className="text-ui font-medium text-foreground">Result</b>
      {result.status && <span className={cn("text-caption font-semibold", tone.text)}>{result.status.replaceAll("_", " ")}</span>}
    </header>
    {result.summary && <div className="border-t border-border px-3.5 py-2.5 text-meta leading-relaxed text-foreground/85"><Markdown text={result.summary} /></div>}
    {(hasNotes || nextStep) && <div className="space-y-2 border-t border-border px-3.5 py-2.5 text-caption leading-relaxed">
      <ResultList title="Risks" items={result.risks} />
      <ResultList title="Remaining work" items={result.remainingWork} />
      <ResultList title="Decisions" items={result.decisions} />
      {nextStep && <div>
        <b className={NOTE_LABEL}>Suggested next step</b>
        {nextStep.headline && <p className="mt-0.5 break-words text-foreground/85">{nextStep.headline}</p>}
        {nextStep.task && <p className="mt-0.5 break-words text-foreground/85">{nextStep.task}</p>}
      </div>}
    </div>}
    {result.filesChanged.length > 0 && <details className="border-t border-border px-3.5 py-2 text-caption text-muted-foreground">
      <summary className="cursor-pointer">{result.filesChanged.length} file{result.filesChanged.length === 1 ? "" : "s"} changed</summary>
      <ul className="mt-1.5 space-y-0.5">{result.filesChanged.map(path => <li key={path} className="truncate font-mono text-foreground/80">{path}</li>)}</ul>
    </details>}
    {checks && <details className="border-t border-border px-3.5 py-2 text-caption text-muted-foreground">
      <summary className={cn("cursor-pointer", checks.tone === "failing" ? "text-destructive" : checks.tone === "passing" ? "text-success" : "text-muted-foreground")}>{checks.text}</summary>
      <ul className="mt-1.5 space-y-0.5">{result.tests.map((test, index) => <li key={`${index}:${test.command}`} className="flex items-center gap-1.5 font-mono text-foreground/80">
        {test.status === "failed" ? <X size={11} className="shrink-0 text-destructive" aria-hidden="true" /> : test.status === "passed" ? <Check size={11} className="shrink-0 text-success" aria-hidden="true" /> : <Minus size={11} className="shrink-0 text-muted-foreground" aria-hidden="true" />}
        <Tip label={test.command}><span className="min-w-0 truncate">{test.command}</span></Tip>
      </li>)}</ul>
    </details>}
  </section>;
}
