import { useCallback, useMemo, useState, type ReactNode } from "react";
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
import { ApprovalSlot } from "./ApprovalDock";
import { Markdown } from "./Markdown";
import { SteerComposer } from "./SteerComposer";
import { WorkerDiagnostics, reportedResult, summarizeChecks, workerDiagnostics, type ReportedResult } from "./WorkerControls";
import { workerStatus } from "./workerStatus";

// One agent's chat as the Agents pane shows it: the conversation Bridge draws
// for every chat, fed from the worker's own forest and its slice of the live
// stream, with the steer box where a chat keeps its composer. The pane used to
// open to a raw activity feed, frames printed as lines of mono text; this is
// the same messages, tool rows and approval cards the worker's own session
// view shows, so watching an agent from the dock loses nothing.
//
// One thing the chat cannot show on its own is the outcome. A worker reports
// inside a `bridge-worker-result` fence, which the transcript strips as wire
// chatter, so a worker that answers with only the fence would end on nothing.
// The typed result is drawn after the last row instead.
//
// Nor can it show a worker that has not spoken yet. Bridge opens the pane the
// moment a worker is delegated, before its first message, and an empty chat
// falls back to the new-chat greeting. A worker gets its own empty state: a
// spinner while it starts, a plain note if it ended without a word.

export function AgentChat({ session, runtime, liveEvents, reasons = [], onOpenSession, onSteer }: {
  session: Session;
  runtime?: WorkerRuntimeRecord;
  /** The global live stream; the worker's frames arrive under its own id. */
  liveEvents: AgentEvent[];
  reasons?: BridgeEvent[];
  onOpenSession?: (sessionId: string) => void;
  /** Send guidance into this worker. Omitted where steering is not offered. */
  onSteer?: (sessionId: string, text: string) => Promise<void>;
}) {
  const [approvalSlot, setApprovalSlot] = useState<HTMLElement | null>(null);
  const forest = usePolledSessionForest(session.id);
  const events = useMemo(() => liveEvents.filter(event => event.sessionId === session.id), [liveEvents, session.id]);
  const working = session.status === "working" || session.activeTurnId != null;
  // Mirrors the backend gate (session_input::worker_steer_gate) so the box is
  // not offered for a steer that would be refused.
  const steerable = runtime?.resultStatus !== "reported"
    && runtime?.lifecycleState !== "checkpointing"
    && (session.status === "working" || session.status === "waiting");
  // Live, but not yet taking steers: starting, resuming, or restored.
  const tone = workerStatus(session, runtime).tone;
  const active = tone === "working" || tone === "waiting";
  const hasDiagnostics = workerDiagnostics(reasons, session.id).length > 0;
  const lastResult = runtime?.lastResult;
  const resultStatus = runtime?.resultStatus;
  // Stable across stream frames, so the conversation's memo is not defeated by
  // a card that has not changed.
  const result = useMemo(() => reportedResult(resultStatus, lastResult), [lastResult, resultStatus]);
  const trailing = useMemo(() => result ? <ResultCard result={result} /> : null, [result]);
  // A finished worker that reported and recorded no message would otherwise end
  // on "No messages recorded", and the conversation draws `empty` instead of
  // `trailing`. Its result is the thing to show.
  const empty = useMemo(
    () => active ? <AgentStarting name={agentName(session.id)} /> : result ? <AgentResultOnly><ResultCard result={result} /></AgentResultOnly> : <AgentSilent />,
    [active, result, session.id],
  );
  // A worker's approval card is resolvable right here: it is the one place the
  // person is looking while the worker waits on them.
  // Stable per chat: a new handler each frame would redraw every transcript row.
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
        approvalSlot={approvalSlot}
      />
    </div>
    <ApprovalSlot slotRef={setApprovalSlot} className="max-h-1/2 px-3" />
    {onSteer && session.kind !== "harness_subagent" && <SteerComposer sessionId={session.id} steerable={steerable} starting={active && !steerable} onSteer={onSteer} className="shrink-0 border-t border-border px-3 py-2.5" />}
  </div>;
}

/// A worker that is live but has not said anything yet.
/// Drawn as the reply it is waiting for, not as a sentence about waiting.
function AgentStarting({ name }: { name: string }) {
  return <SkeletonRegion label={`${name} is starting`} className="absolute inset-0 mx-auto flex w-full max-w-3xl flex-col gap-6 px-6 pt-8">
    <SkeletonText lines={3} />
    <SkeletonText lines={2} index={1} className="w-4/5" />
  </SkeletonRegion>;
}

/// A finished worker's result when it recorded no message: the card, in the
/// transcript's own column, scrolling if it is taller than the pane.
function AgentResultOnly({ children }: { children: ReactNode }) {
  return <div className="absolute inset-0 overflow-y-auto overscroll-y-none px-3 pb-6 pt-3">
    <div className="mx-auto w-full min-w-0 max-w-conversation">{children}</div>
  </div>;
}

/// A worker that ended without a single message.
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

/// What the worker suggests doing next. "Finish" stands alone. Any other
/// action is the host's default for the status, so it shows only beside the
/// role or task the worker itself proposed.
function suggestedNextStep(result: ReportedResult): { headline: string; task?: string } | undefined {
  if (result.suggestedNextAction === "finish") return { headline: NEXT_ACTION_WORDS.finish };
  if (!result.suggestedRole && !result.suggestedTask) return undefined;
  const action = result.suggestedNextAction ? NEXT_ACTION_WORDS[result.suggestedNextAction] ?? result.suggestedNextAction.replaceAll("_", " ") : undefined;
  const role = result.suggestedRole ? `${result.suggestedRole.replaceAll("_", " ")} worker` : undefined;
  return { headline: [action, role].filter(Boolean).join(" · "), task: result.suggestedTask };
}

/// A list of short statements from the worker. No items, no heading. A long
/// list folds like the files and checks lists do.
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

/// The worker's typed result, as the last thing in its chat: status, summary,
/// and the files and checks it reports. Lists stay folded so a long run does
/// not bury the summary.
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
    {/* The worker's notes share one section: a rule under every short list
        made the card read as a form. */}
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
