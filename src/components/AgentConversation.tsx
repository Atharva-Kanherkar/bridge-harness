import { recordStreamCommit, recordStreamPaintProxy } from "../streamTiming";
import { createContext, isValidElement, memo, useCallback, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { AnimatePresence, motion, useReducedMotion } from "framer-motion";
import { AlertTriangle, ArrowDown, ArrowUpRight, BookmarkPlus, Brain, Check, ChevronDown, ChevronRight, Circle, Copy, CornerDownRight, FileText, Gauge, GitFork, Info, Navigation, PanelRight, PenLine, Reply, RotateCcw, ShieldAlert, X } from "lucide-react";
import { APP_GLYPHS } from "../apps/registry";
import { alignTurns, answeredPending, attachmentUris, compactionInFlight, delegationChildSessionId, deliveryNotes, delegationFacet, foldWorkerDelegations, foldHarnessSubagents, groupItems, isToolItem, mergeConversationProjections, projectActiveProcesses, projectSessionConversation, reduceConversation, sameItem, sameItems, subagentLabel, subagentSource, toolCallDisplay, type ConversationItem, type DeliveryNote, type PendingMessage, type Rendered, type ToolVerb } from "../conversation";
import { isToolLive } from "../transcript/toolCall";
import { LAUNCH_STEPS, humanizeApprovalReason, humanizeCheckKind, humanizeCheckStatus, humanizeLaunchFailure, humanizeResolution, launchFailureStep } from "../humanize";
import { projectGreetingLines, welcomeHeadline, type GreetingPart } from "../greetings";
import { StreamingGreeting } from "./StreamingGreeting";
import { InterruptedMarker, isInterrupted, type CutOffReview } from "./InterruptedMarker";
import type { AgentEvent, ApprovalDecision, CompletionSummary, ContinuationFidelity, Session, SessionEntry, SessionStartupPhase, WorkerRepositoryBinding } from "../types";
import { latestUsageSnapshot, type UsageSnapshot } from "../usage";
import { describeError, describeFailure, friendlyError, type DescribedError } from "../errors";
import { failedTurn } from "../failedTurn";
import { foldRepeatedFailures, readProviderFailure } from "../providerFailure";
import { looksLikeDiff } from "./highlight";
import { useTranscriptWindow } from "./transcriptWindow";
import { PatchView } from "./DiffView";
import { CopyButton, FileLinkContext, Markdown, MentionText, parseFileRef, useCopy, type FileLinks } from "./Markdown";
import { ReplyQuoteCard } from "./ReplyContext";
import { parseReplyPrompt, replyCopyText, type ReplyTarget } from "../replyTo";
import { HtmlRenderCall } from "./HtmlRenderCall";
import { FrameActionsContext } from "../mcp-apps/frameActions";
import { RunInTerminalContext, type RunInTerminal } from "./RunInTerminal";
import { PersonalAppDraftCall } from "./PersonalAppDraftCall";
import { isPersonalAppItem } from "../transcript/personalApp";
import { isHtmlRenderItem } from "../transcript/htmlRender";
import { OutgoingCard } from "./OutgoingCard";
import { isOutgoingItem } from "../transcript/outgoing";
import { agentSharingApprovalId } from "../transcript/agentArtifactChange";
import { AgentSharingCard } from "./AgentSharingCard";
import { isShellRunItem } from "../transcript/shellRun";
import { ShellRunCard } from "./ShellRunCard";
import { openExternalUrl } from "../externalLinks";
import { harnessLabel, modelLabel } from "../utils";
import { cn } from "@/lib/utils";
import { useStickToBottom } from "./useStickToBottom";
import { Button } from "@/components/ui/button";
import { RowButton } from "@/components/ui/row";
import { Skeleton, SkeletonRegion, SkeletonDot } from "@/components/ui/skeleton";
import { Textarea } from "@/components/ui/textarea";
import { Tip } from "@/components/ui/tooltip";
import { MOTION_DURATION, useMotionStagger, useMotionTransition } from "../motion";
import { bridgeApi } from "../api";
import { SelectionActions } from "./SelectionActions";
import { computeTurnLiveState, type TurnLiveView } from "../startupNarration";
import { useAutoExpandEditActivity, useShowThinking, useToolCallsInChat } from "../transcriptSettings";
import { drawnItems, failedCall, hasWorkSince, lastAnswer } from "../transcript/toolCallsInChat";
import { HarnessMark } from "./harnessMarks";
import { useSmoothText } from "./smoothText";
import { CappedOutput, CommandPanel, EffectChip, toolIcon } from "./CommandOutput";
import { backgroundOutcome, backgroundTaskKey, type BackgroundWork } from "../backgroundTasks";
import { CHECK_LABEL } from "../transcript/checks";
import { FanOutCard } from "./FanOutCard";
import { fanOutWorkers, groupFanOuts, isQuietWorkerRow, sameFanOuts, summarizeFanOut, type FanOuts, type WorkerLookup } from "./workerFanOut";
import type { WorkerRuntimeRecord } from "../types";
import { reportedResult, summarizeChecks } from "./WorkerControls";

import { AutoPlanCard } from "./AutoPlanCard";
import { PromptMutationApprovalCard } from "./PromptMutationApprovalCard";
import { QuestionCard, type ResolveQuestion } from "./QuestionCard";
import { useProviderUsageOverviews } from "./UsageDot";
import { UsageResetRow } from "./UsageResetRow";
import { MarkedReview, TurnChangesCard, TurnEndBlock, TurnLine } from "./TurnChangesCard";
import { describeTurnEnds, keepStable as keepStableTurnEnds, type TurnEnd } from "../turnChanges";
import { keepStable, keepStableBlocks, sameRendered, transcriptBlocks, type TranscriptBlock } from "../transcript/blocks";
import type { InteractionResolutionResult, SessionEntryWindowSummary } from "../protocol/generated/protocol";
import type { EarlierHistory } from "../earlierHistory";
import { useNow } from "../useNow";
import { useLatest } from "../useLatest";
import { useResetOnChange } from "../useResetOnChange";

export type EarlierHistoryControl = Pick<EarlierHistory, "available" | "loading" | "failed" | "load">;

type ResolvePermission = (eventId: number, decision: ApprovalDecision, optionId?: string) => Promise<InteractionResolutionResult | void> | void;

const useIsomorphicLayoutEffect = typeof window === "undefined" ? useEffect : useLayoutEffect;

function providerLabel(harness?: string | null): string | undefined {
  return harness ? harnessLabel(harness) : undefined;
}

interface ErrorContext {
  harness?: string;
  provider?: string;
  snapshot: UsageSnapshot | null;
  allowReset?: boolean;
}

const BUBBLE = "ml-auto w-fit max-w-[85%] select-text whitespace-pre-wrap break-words rounded-bubble border border-border bg-bubble px-4 py-2.5 text-message text-foreground";
const NOTICE = "mb-4 rounded-panel border border-border bg-card px-3 py-2 text-xs text-muted-foreground";
const PANEL = "min-w-0 overflow-hidden rounded-panel border border-border bg-card";
const PANEL_FAILED = "min-w-0 overflow-hidden rounded-panel border border-destructive/30 bg-destructive/5";
const WELL = "block select-text rounded-md border border-border bg-code px-2.5 py-2 font-mono text-meta leading-relaxed whitespace-pre-wrap break-words overflow-x-auto text-foreground";

function TranscriptRow({ tone = "quiet", className, id, entryId, instant = false, children }: {
  tone?: "quiet" | "alert";
  className?: string;
  id?: string;
  entryId?: string;
  instant?: boolean;
  children: ReactNode;
}) {
  const alert = tone === "alert";
  const transition = useMotionTransition(alert ? MOTION_DURATION.reveal * 1.5 : MOTION_DURATION.reveal);
  return (
    <motion.div
      id={id}
      data-entry-id={entryId}
      className={className}
      initial={instant ? false : { opacity: 0, y: alert ? 12 : 6 }}
      animate={{ opacity: 1, y: 0 }}
      exit={{ opacity: 0, y: -4 }}
      transition={transition}
    >
      {children}
    </motion.div>
  );
}

function Disclosure({ open, className, children }: { open: boolean; className?: string; children: ReactNode }) {
  const transition = useMotionTransition();
  return (
    <AnimatePresence initial={false}>
      {open && (
        <motion.div
          className={cn("overflow-hidden", className)}
          initial={{ height: 0, opacity: 0 }}
          animate={{ height: "auto", opacity: 1 }}
          exit={{ height: 0, opacity: 0 }}
          transition={transition}
        >
          {children}
        </motion.div>
      )}
    </AnimatePresence>
  );
}

function StatusGlyph({ live, failed, succeeded }: { live: boolean; failed: boolean; succeeded: boolean }) {
  const transition = useMotionTransition(MOTION_DURATION.tick);
  const state = live ? "live" : failed ? "failed" : succeeded ? "ok" : "idle";
  return (
    <AnimatePresence mode="wait" initial={false}>
      {state !== "idle" && (
        <motion.span
          key={state}
          className="flex shrink-0 items-center"
          initial={{ opacity: 0, scale: 0.7 }}
          animate={{ opacity: 1, scale: 1 }}
          exit={{ opacity: 0, scale: 0.7 }}
          transition={transition}
        >
          {state === "live" && <SkeletonDot />}
          {state === "ok" && <Check size={12} className="text-success" aria-hidden="true"/>}
          {state === "failed" && <X size={12} className="text-destructive" aria-hidden="true"/>}
        </motion.span>
      )}
    </AnimatePresence>
  );
}

function summarize(items: ConversationItem[], live: boolean): string {
  const counts: Record<ToolVerb, number> = { edit: 0, read: 0, run: 0, search: 0, tool: 0 };
  let web = 0;
  const counted = new Set<string>();
  const files: Partial<Record<ToolVerb, Set<string>>> = { edit: new Set(), read: new Set() };
  for (const item of items) {
    if (!isToolItem(item)) continue;
    const call = toolCallDisplay(item);
    const identity = call.sourceCallId ?? item.identity ?? item.key;
    if (counted.has(identity)) continue;
    counted.add(identity);
    const named = files[call.verb];
    if (named) {
      const file = call.path ? `path:${call.path}` : `call:${identity}`;
      if (named.has(file)) continue;
      named.add(file);
    }
    counts[call.verb] += 1;
    if (call.verb === "search" && call.glyph === "globe") web += 1;
  }
  const code = counts.search - web;
  const noun = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
  const parts: string[] = [];
  if (counts.run) parts.push(live ? `running ${noun(counts.run, "command", "commands")}` : `ran ${noun(counts.run, "command", "commands")}`);
  if (counts.read) parts.push(live ? `reading ${noun(counts.read, "file", "files")}` : `read ${noun(counts.read, "file", "files")}`);
  if (counts.edit) parts.push(live ? `editing ${noun(counts.edit, "file", "files")}` : `edited ${noun(counts.edit, "file", "files")}`);
  if (code) parts.push(live ? "searching code" : "searched code");
  if (web) parts.push(live ? "searching the web" : "searched the web");
  if (counts.tool) parts.push(live ? `using ${noun(counts.tool, "tool", "tools")}` : `used ${noun(counts.tool, "tool", "tools")}`);
  if (!parts.length) return live ? "Working" : "Done";
  const text = parts.join(", ");
  return text.charAt(0).toUpperCase() + text.slice(1);
}

function formatThoughtDuration(ms: number): string {
  const total = Math.max(1, Math.round(ms / 1000));
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  if (minutes >= 60) return `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, "0")}m`;
  if (minutes === 0) return `${seconds}s`;
  return `${minutes}m ${String(seconds).padStart(2, "0")}s`;
}

function SubagentBlock({ agentType, prompt, output, status, live }: { agentType?: string; prompt?: string; output?: string; status?: "running" | "completed" | "failed"; live?: boolean }) {
  const childStatus = status ?? (live ? "running" : "completed");
  const isRunning = childStatus === "running";
  const isFailed = childStatus === "failed";
  return (
    <div className="space-y-3 bg-card px-3.5 py-3 sm:px-4">
      <header className="flex items-center gap-2">
        {isRunning ? <PulseDot size={7}/> : isFailed ? <X size={12} className="text-destructive" aria-hidden="true"/> : <Check size={12} className="text-success" aria-hidden="true"/>}
        <span className="text-meta font-medium text-foreground">{isRunning ? "Running subagent" : isFailed ? "Subagent failed" : "Subagent finished"}</span>
        {agentType && (
          <span className="ml-auto inline-flex items-center rounded-full border border-border px-2 py-0.5 font-mono text-caption text-muted-foreground">
            {agentType}
          </span>
        )}
      </header>
      {prompt && <SubagentSection label="Asked" text={prompt} markdown />}
      {output ? (
        <SubagentSection label="Result" text={output} />
      ) : isRunning ? (
        <p className="text-meta text-muted-foreground">Working — the result will appear here.</p>
      ) : null}
    </div>
  );
}

function SubagentSection({ label, text, markdown }: { label: string; text: string; markdown?: boolean }) {
  return (
    <section className="overflow-hidden rounded-lg border border-border bg-code">
      <div className="flex items-center justify-between border-b border-border bg-code-highlight px-3 py-1.5">
        <span className="text-caption font-semibold text-faint">{label}</span>
        <CopyButton text={text} />
      </div>
      <div className={cn("px-3.5 py-2.5", markdown && "max-h-[320px] overflow-auto")}>
        {markdown ? (
          <div className="text-ui leading-relaxed text-foreground"><Markdown text={text}/></div>
        ) : (
          <CappedOutput text={text} className="max-h-[260px] overflow-auto whitespace-pre-wrap break-words font-mono text-meta leading-relaxed text-muted-foreground"/>
        )}
      </div>
    </section>
  );
}

function SubagentChip({ item }: { item: ConversationItem }) {
  const source = subagentSource(item);
  const label = subagentLabel(item);
  if (!source || !label) return null;
  return <Tip label={source.title ? `Subagent: ${source.title}` : "Subagent work"}><span
    data-subagent={source.sessionId}
    className="inline-flex shrink-0 items-center gap-1 rounded-full border border-border px-1.5 py-px text-micro leading-4 text-muted-foreground"
  ><CornerDownRight size={10} aria-hidden="true" /><span className="sr-only">Subagent </span>{label}</span></Tip>;
}

type CheckState = "running" | "passed" | "failed" | "pending";

function checkState(call: ReturnType<typeof toolCallDisplay>, turnActive: boolean, runtimeActive: boolean): CheckState {
  if (call.status === "running") return isToolLive(call, turnActive, runtimeActive) ? "running" : "pending";
  if (call.status === "failed" || (call.exitCode !== undefined && call.exitCode !== 0) || call.check?.failures) return "failed";
  return call.status === "completed" ? "passed" : "pending";
}

const CHECK_STATE: Record<CheckState, { word: string; tone: string }> = {
  running: { word: "Running", tone: "text-warning" },
  passed: { word: "Passed", tone: "text-success" },
  failed: { word: "Failed", tone: "text-destructive" },
  pending: { word: "Pending", tone: "text-muted-foreground" },
};

function CheckGlyph({ state }: { state: CheckState }) {
  const transition = useMotionTransition(MOTION_DURATION.tick);
  return <AnimatePresence mode="wait" initial={false}>
    <motion.span key={state} className="flex size-3 shrink-0 items-center justify-center" initial={{ opacity: 0, scale: 0.7 }} animate={{ opacity: 1, scale: 1 }} exit={{ opacity: 0, scale: 0.7 }} transition={transition} aria-hidden="true">
      {state === "running" && <SkeletonDot />}
      {state === "passed" && <Check size={12} className="text-success"/>}
      {state === "failed" && <X size={12} className="text-destructive"/>}
      {state === "pending" && <Circle size={10} className="text-muted-foreground"/>}
    </motion.span>
  </AnimatePresence>;
}

const ActionRow = memo(function ActionRow({ item, turnActive = true }: { item: ConversationItem; turnActive?: boolean }) {
  const call = toolCallDisplay(item);
  const runtimeActive = useContext(RuntimeActive);
  const live = isToolLive(call, turnActive, runtimeActive);
  const failed = call.status === "failed";
  const body = call.patch ? "patch" : call.subagent ? "subagent" : call.command ? "command" : call.verb === "run" && call.output ? "terminal" : call.output ? "output" : null;
  const [toggled, setToggled] = useState<boolean | null>(null);
  const open = (toggled ?? !!call.patch) && !!body;
  const check = call.check && call.command ? { ...call.check, state: checkState(call, turnActive, runtimeActive) } : undefined;
  const label = check ? call.command! : call.statusLabel ? `${call.statusLabel}: ${call.target ?? item.title ?? "task"}` : call.intent ?? `${live ? call.doing : call.done}${call.target ? ` ${call.target}` : ""}`;
  const suffix = !check && call.command && !label.includes(call.command) ? call.command : undefined;
  const path = call.path && call.path !== call.target && !suffix ? call.path : undefined;
  const directory = path ? path.slice(0, Math.max(0, path.lastIndexOf("/"))) || "Workspace" : undefined;
  const links = useContext(FileLinkContext);
  const fileRef = path && (call.verb === "edit" || call.verb === "read") ? parseFileRef(path, links) : undefined;
  return (
    <motion.div className="min-w-0" variants={ROW_VARIANTS}>
      <div data-tool-row className="min-w-0 overflow-hidden">
        <div
          className={cn(
            "group/row flex min-h-7 w-full min-w-0 items-center gap-2 rounded-md px-1.5 text-meta text-muted-foreground transition-colors",
            body && "hover:bg-accent/50",
          )}
        >
          <Tip label={suffix ? `${label}\n${suffix}` : label}><RowButton
            size="bare"
            tone="plain"
            className={suffix ? "min-h-8 flex-1" : "min-h-8 w-auto"}
            tabIndex={body ? undefined : -1}
            aria-expanded={body ? open : undefined}
            onClick={() => body && setToggled(!open)}
          ><span className="flex min-w-0 flex-1 items-center gap-2 text-meta">
            {check ? <>
              <CheckGlyph state={check.state}/>
              <span data-check={check.kind} className="truncate font-mono text-meta text-foreground">{label}</span>
              <span className="shrink-0 text-muted-foreground">{CHECK_LABEL[check.kind]}</span>
              {check.summary && <span className="hidden truncate font-mono text-caption leading-5 text-faint sm:inline">{check.summary}</span>}
            </> : <>
              <span className="shrink-0 text-muted-foreground" aria-hidden="true">{toolIcon(call)}</span>
              <span data-tool-title className={cn("truncate", (live || open) && "text-foreground")}>{label}</span>
              {call.effect && <EffectChip effect={call.effect} className="hidden sm:inline-flex"/>}
              {suffix && <span data-tool-command className="hidden min-w-0 flex-1 truncate font-mono text-caption text-faint sm:block">{suffix}</span>}
            </>}
            <SubagentChip item={item}/>
          </span></RowButton></Tip>
          {path && (fileRef
            ? <Button
                variant="text" size="inline"
                onClick={() => links!.open(fileRef.path, fileRef.line)}
                aria-label={`Open ${fileRef.path} in Files`}
                tooltip={`Open ${fileRef.path} in Files`}
                className="hidden min-h-8 min-w-0 flex-1 justify-start sm:flex"
              ><span className="min-w-0 truncate">{directory}</span></Button>
            : <Tip label={path}><span data-tool-path className="hidden min-w-0 flex-1 truncate text-muted-foreground sm:block">{directory}</span></Tip>)}
          <Button variant="quiet" size="sm" className="ml-auto shrink-0"
            disabled={!body}
            aria-label={open ? "Collapse tool output" : "Expand tool output"}
            onClick={() => body && setToggled(!open)}
          >
            {call.verb === "edit" && call.additions !== undefined && (
              <span><b className="font-medium text-success">+{call.additions}</b> <b className="font-medium text-destructive">−{call.deletions ?? 0}</b></span>
            )}
            {call.durationMs !== undefined && <span className="text-muted-foreground">{formatThoughtDuration(call.durationMs)}</span>}
            {check && <span className={cn("text-caption", CHECK_STATE[check.state].tone)}>{call.statusLabel ?? CHECK_STATE[check.state].word}</span>}
            {!check && (live || failed) && <StatusGlyph live={live} failed={failed} succeeded={false}/>}
            {body && <ChevronRight size={12} className={cn("text-muted-foreground transition-transform", open && "rotate-90")} aria-hidden="true"/>}
          </Button>
        </div>
        <Disclosure open={open} className="my-1 ml-6 rounded-lg border border-border/60">
          {body === "patch" && <PatchView patch={call.patch ?? ""} path={call.path ?? ""} className="max-h-[360px]" foldAfterHunks={1}/>}
          {body === "subagent" && <SubagentBlock agentType={call.subagent?.agentType} prompt={call.subagent?.prompt} output={call.output} status={call.subagent?.status} live={live}/>}
          {body === "command" && <CommandPanel call={call} live={live}/>}
          {body === "terminal" && <CappedOutput text={call.output ?? ""} className="max-h-[260px] overflow-auto whitespace-pre-wrap break-words bg-code px-3.5 py-2.5 font-mono text-meta leading-relaxed text-muted-foreground"/>}
          {body === "output" && (looksLikeDiff(call.output ?? "")
            ? <PatchView patch={call.output ?? ""} path={call.path ?? ""} className="max-h-[320px] px-1" foldAfterHunks={2}/>
            : <CappedOutput text={call.output ?? ""} className="max-h-[320px] overflow-auto whitespace-pre-wrap break-words bg-code p-3 font-mono text-meta leading-relaxed text-muted-foreground"/>)}
        </Disclosure>
      </div>
    </motion.div>
  );
}, (previous, next) => previous.turnActive === next.turnActive && sameItem(previous.item, next.item));

const SELF_OPENING_STEPS = 3;

function currentCallTitle(call: ReturnType<typeof toolCallDisplay>): string {
  return call.passive ? `Watching${call.target ? ` ${call.target}` : ""}` : call.intent ?? `${call.doing}${call.target ? ` ${call.target}` : ""}`;
}

const NOW_CARD_DELAY_MS = 350;

const ActivityGroup = memo(function ActivityGroup({ items, turnActive, openRun = false, autoExpandEditActivity }: { items: ConversationItem[]; turnActive: boolean; openRun?: boolean; autoExpandEditActivity: boolean }) {
  const runtimeActive = useContext(RuntimeActive);
  const tools = useMemo(() => items.filter(isToolItem), [items]);
  const live = tools.some(item => isToolLive(toolCallDisplay(item), turnActive, runtimeActive));
  const active = live || openRun;
  const watching = live && tools.filter(item => isToolLive(toolCallDisplay(item), turnActive, runtimeActive)).every(item => toolCallDisplay(item).passive);
  const needsAgent = tools.some(failedCall);
  const checks = useMemo(() => {
    const latest = new Map<string, ConversationItem>();
    for (const item of tools) {
      const call = toolCallDisplay(item);
      if (!call.check || !call.command) continue;
      latest.delete(call.command);
      latest.set(call.command, item);
    }
    return [...latest.values()].slice(-4);
  }, [tools]);
  const glance = tools.length <= SELF_OPENING_STEPS && tools.some(item => !!toolCallDisplay(item).patch);
  const [toggled, setToggled] = useState<boolean | null>(null);
  const [failuresOnly, setFailuresOnly] = useState(false);
  const expanded = toggled ?? (autoExpandEditActivity && glance);
  const failedItems = useMemo(() => items.filter(item => isToolItem(item) && failedCall(item)), [items]);
  const focusFailures = failuresOnly && expanded && !active && needsAgent;
  const onToggle = () => {
    if (expanded) {
      setToggled(false);
      setFailuresOnly(false);
      return;
    }
    setToggled(true);
    setFailuresOnly(!active && needsAgent);
  };
  const stagger = useMotionStagger();
  const stepCount = new Set(tools.map(item => toolCallDisplay(item).sourceCallId ?? item.identity ?? item.key)).size;
  const currentItem = [...tools].reverse().find(item => isToolLive(toolCallDisplay(item), turnActive, runtimeActive));
  const current = currentItem ? toolCallDisplay(currentItem) : undefined;
  const progress = current?.progress ?? [...tools].reverse().map(toolCallDisplay).find(call => call.progress)?.progress;
  const currentKey = currentItem?.key;
  const immediateNowCard = !!current && (Boolean(current.output?.trim()) || Boolean(current.progress) || latestPlan(items).length > 0);
  const [delayedNowKey, setDelayedNowKey] = useState<string | null>(null);
  useEffect(() => {
    if (!currentKey || immediateNowCard) return;
    const id = window.setTimeout(() => setDelayedNowKey(currentKey), NOW_CARD_DELAY_MS);
    return () => window.clearTimeout(id);
  }, [currentKey, immediateNowCard]);
  const showNowCard = !!currentItem && !!current && !current.check && !expanded && (immediateNowCard || delayedNowKey === currentKey);
  const spans = tools
    .map(item => {
      const start = item.createdAt ? Date.parse(item.createdAt) : NaN;
      return { start, end: start + (toolCallDisplay(item).durationMs ?? 0) };
    })
    .filter(span => Number.isFinite(span.start));
  const workedMs = spans.length ? Math.max(...spans.map(s => s.end)) - Math.min(...spans.map(s => s.start)) : 0;
  const summary = summarize(items, live);
  const inlineCallTitle = current && !current.check && !expanded && !showNowCard ? currentCallTitle(current) : undefined;
  const headline = active ? watching ? "Watching" : "Working" : workedMs > 0 ? `Worked for ${formatThoughtDuration(workedMs)}` : summary;
  return (
    <div data-activity-group className="min-w-0">
      <Tip label={summary}><RowButton
        size="bare"
        tone="plain"
        className="group min-h-8"
        aria-expanded={expanded}
        onClick={onToggle}
      >
        {active && (watching ? <Circle size={7} className="shrink-0"/> : <PulseDot size={7}/>)}
        {!active && needsAgent && <AlertTriangle size={12} className="shrink-0 text-destructive" aria-hidden="true"/>}
        <span className="shrink-0">{headline}</span>
        {!active && needsAgent && <span className="shrink-0 text-destructive">· needs the agent</span>}
        {headline !== summary && <span className="shrink-0 text-meta text-faint">{summary}</span>}
        {inlineCallTitle && inlineCallTitle !== summary && <span className="min-w-0 truncate text-meta text-faint">· {inlineCallTitle}</span>}
        <span className="sr-only">{stepCount} step{stepCount === 1 ? "" : "s"}</span>
        <ChevronDown size={13} className={cn("shrink-0 text-faint transition-transform", expanded && "rotate-180")} aria-hidden="true"/>
      </RowButton></Tip>
      {checks.length > 0 && !expanded && <div data-check-list className="grid min-w-0 gap-px">
        {checks.map(item => <ActionRow key={item.key} item={item} turnActive={turnActive}/>)}
      </div>}
      {showNowCard && <NowCard item={currentItem} items={items}/>}
      {!expanded && progress && <p role="status" className="truncate px-1.5 pb-1 text-meta text-muted-foreground">{progress}</p>}
      <Disclosure open={expanded}>
        <motion.div
          className="grid min-w-0 gap-px pb-1"
          initial="hidden"
          animate="shown"
          variants={{ hidden: {}, shown: {} }}
          transition={stagger}
        >
          {(focusFailures ? failedItems : items).map(item => isToolItem(item)
            ? <ActionRow key={item.key} item={item} turnActive={turnActive}/>
            : <div key={item.key} className="min-w-0 px-1.5">
                {item.type === "plan" ? <PlanCard item={item}/> : <Reasoning item={item}/>}
              </div>)}
          {focusFailures && failedItems.length < items.length && (
            <RowButton
              size="sm"
              tone="muted"
              data-show-all-steps
              onClick={() => setFailuresOnly(false)}
            >Show all {stepCount} step{stepCount === 1 ? "" : "s"}</RowButton>
          )}
        </motion.div>
      </Disclosure>
    </div>
  );
}, (previous, next) => previous.turnActive === next.turnActive && previous.openRun === next.openRun && previous.autoExpandEditActivity === next.autoExpandEditActivity && sameItems(previous.items, next.items));

type NowStep = { step: string; state: "done" | "active" | "pending" };

function stepState(status: unknown): NowStep["state"] {
  const word = String(status ?? "").toLowerCase().replace(/[_\s-]/g, "");
  if (word === "completed" || word === "complete" || word === "done") return "done";
  if (word === "inprogress" || word === "active" || word === "running") return "active";
  return "pending";
}

function latestPlan(items: ConversationItem[]): NowStep[] {
  for (let index = items.length - 1; index >= 0; index--) {
    const item = items[index];
    if (item.type === "plan") {
      const steps = Array.isArray(item.data.plan) ? item.data.plan : Array.isArray(item.data.steps) ? item.data.steps : [];
      const read = steps.flatMap(entry => (entry && typeof entry === "object" && typeof (entry as { step?: unknown }).step === "string"
        ? [{ step: (entry as { step: string }).step, state: stepState((entry as { status?: unknown }).status) }]
        : []));
      if (read.length) return read;
    }
    if (isToolItem(item) && String(item.data.name ?? item.data.tool ?? "").toLowerCase() === "todowrite") {
      const state = item.data.state && typeof item.data.state === "object" ? item.data.state as Record<string, unknown> : {};
      const input = { ...(item.data.input as Record<string, unknown> | undefined), ...(state.input as Record<string, unknown> | undefined) };
      const todos = Array.isArray(input.todos) ? input.todos : [];
      const read = todos.flatMap(entry => (entry && typeof entry === "object" && typeof (entry as { content?: unknown }).content === "string"
        ? [{ step: (entry as { content: string }).content, state: stepState((entry as { status?: unknown }).status) }]
        : []));
      if (read.length) return read;
    }
  }
  return [];
}

function outputTail(output: string | undefined, lines = 3): string[] {
  if (!output) return [];
  return output.slice(-4000).split("\n").map(line => line.trimEnd()).filter(Boolean).slice(-lines);
}

function Elapsed({ since, className }: { since: number; className?: string }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, []);
  return <span className={className}>{formatThoughtDuration(Math.max(0, now - since))}</span>;
}

const SHOWN_PLAN_STEPS = 6;

function NowCard({ item, items }: { item: ConversationItem; items: ConversationItem[] }) {
  const call = toolCallDisplay(item);
  const title = currentCallTitle(call);
  const command = call.command && !title.includes(call.command) ? call.command : undefined;
  const tail = useMemo(() => outputTail(call.output), [call.output]);
  const plan = useMemo(() => latestPlan(items), [items]);
  const started = item.createdAt ? Date.parse(item.createdAt) : NaN;
  const shown = plan.slice(0, SHOWN_PLAN_STEPS);
  return (
    <div data-now-card className="my-1 min-w-0 rounded-panel border border-border bg-card px-3 py-2.5">
      <div className="flex min-w-0 items-center gap-2 text-ui">
        <SkeletonDot className="size-[13px]" />
        <span className="min-w-0 truncate font-medium text-foreground">{title}</span>
        {call.effect && <EffectChip effect={call.effect} className="hidden sm:inline-flex"/>}
        {Number.isFinite(started) && <Elapsed since={started} className="ml-auto shrink-0 text-caption tabular-nums text-muted-foreground"/>}
      </div>
      {command && <p className="mt-0.5 truncate pl-5.25 font-mono text-caption text-faint">{command}</p>}
      {tail.length > 0 && <div data-now-tail className="ml-[21px] mt-2 rounded-lg bg-code px-2.5 py-1.5 font-mono text-caption leading-relaxed text-muted-foreground">
        {tail.map((line, index) => <span key={index} className={cn("block truncate", index === tail.length - 1 && "text-foreground")}>{line}</span>)}
      </div>}
      {shown.length > 0 && <ol data-now-plan className="mt-2.5 flex flex-wrap gap-1.5 pl-5.25">
        {shown.map((step, index) => <li
          key={`${step.step}-${index}`}
          data-state={step.state}
          className={cn(
            "inline-flex max-w-full items-center gap-1.5 rounded-full border px-2 py-0.5 text-caption",
            step.state === "active" ? "border-transparent bg-accent text-foreground" : "border-border",
            step.state === "done" ? "text-foreground" : step.state === "pending" && "text-muted-foreground",
          )}
        >
          {step.state === "done" && <Check size={11} className="shrink-0 text-success" aria-hidden="true"/>}
          {step.state === "active" && <SkeletonDot className="size-[11px]" />}
          <span className="truncate">{step.step}</span>
        </li>)}
        {plan.length > SHOWN_PLAN_STEPS && <li className="inline-flex items-center px-1 text-caption text-muted-foreground">+{plan.length - SHOWN_PLAN_STEPS} more</li>}
      </ol>}
    </div>
  );
}

const ROW_VARIANTS = {
  hidden: { opacity: 0, y: 4 },
  shown: { opacity: 1, y: 0 },
};

function useTurnLiveState({ sessionId, switchingToLabel, compactingSince, hasPendingWork, stopping, waitingForUser, streamingThought, runningTool, streamingReply, hiddenWork, now }: {
  sessionId?: string;
  switchingToLabel: string | null;
  compactingSince: number | null;
  hasPendingWork: boolean;
  stopping: boolean;
  waitingForUser: boolean;
  streamingThought: boolean;
  runningTool: boolean;
  streamingReply: boolean;
  hiddenWork: boolean;
  now: number;
}): TurnLiveView {
  const reducedMotion = useReducedMotion() ?? false;
  const [phase, setPhase] = useState<SessionStartupPhase | null>(null);
  const [startedAt, setStartedAt] = useState<number | null>(null);

  useResetOnChange([sessionId], () => {
    setPhase(null);
    setStartedAt(null);
  });

  useEffect(() => {
    if (!sessionId) return;
    let live = true;
    let off: (() => void) | undefined;
    void bridgeApi.onSessionStartup(payload => {
      if (!live || payload.sessionId !== sessionId) return;
      setPhase(payload.phase);
    }).then(unlisten => {
      if (!live) { unlisten(); return; }
      off = unlisten;
    });
    return () => { live = false; off?.(); };
  }, [sessionId]);

  const timing = hasPendingWork || !!switchingToLabel;
  useResetOnChange([timing], () => {
    if (timing) return;
    setStartedAt(null);
    setPhase(null);
  });
  useEffect(() => {
    // oxlint-disable-next-line react/set-state-in-effect -- records the moment work began; the clock is read after commit
    if (timing) setStartedAt(value => value ?? Date.now());
  }, [timing]);

  return computeTurnLiveState({
    hasPendingWork,
    stopping,
    switchingToLabel,
    compactingSince,
    waitingForUser,
    streamingThought,
    runningTool,
    streamingReply,
    hiddenWork,
    latestPhase: phase,
    startedAt,
    now,
    reducedMotion,
  });
}

function useSettledAnswer(items: readonly ConversationItem[], turnActive: boolean): string | undefined {
  const latest = useMemo(() => lastAnswer(items), [items]);
  const [settled, setSettled] = useState(turnActive ? undefined : latest);
  if (turnActive) return settled;
  if (settled !== latest) setSettled(latest);
  return latest;
}

const TranscriptHarness = createContext<string | null | undefined>(undefined);

const ShowThinking = createContext(true);
const RuntimeActive = createContext(true);

function ThinkingRow({ harness, label = "Thinking", elapsedMs, collapsed, inline, preview, previewClassName, children }: {
  harness?: string | null;
  label?: string;
  elapsedMs?: number;
  collapsed?: boolean;
  inline?: boolean;
  preview?: string;
  previewClassName?: string;
  children?: ReactNode;
}) {
  const reducedMotion = useReducedMotion() ?? false;
  const context = useContext(TranscriptHarness);
  const mark = harness ?? context;
  const labelNode = !collapsed && (
    <span className="flex min-w-0 flex-1 items-baseline gap-2">
      <span data-pulse={reducedMotion ? undefined : ""} className={cn(preview ? "shrink-0" : "truncate", !reducedMotion && "thinking-word")}>{label}</span>
      {elapsedMs !== undefined && <span className="shrink-0 text-meta tabular-nums text-faint">{formatThoughtDuration(elapsedMs)}</span>}
      {preview && <span className={cn("min-w-0 flex-1 truncate text-meta font-normal text-faint", previewClassName)}>{preview}</span>}
    </span>
  );
  if (inline) {
    return (
      <span data-thinking-row className="flex min-w-0 flex-1 items-center gap-2.5 text-ui text-muted-foreground">
        <HarnessMark harness={mark} live={!reducedMotion}/>
        {labelNode}
      </span>
    );
  }
  return (
    <div data-thinking-row className="min-w-0">
      <div className="flex min-h-8 min-w-0 items-center gap-2.5 text-ui text-muted-foreground">
        <HarnessMark harness={mark} live={!reducedMotion}/>
        {labelNode}
      </div>
      {children}
    </div>
  );
}

function TurnStatusRow({ view, harness }: { view: TurnLiveView; harness?: string | null }) {
  if (!view.mounted) return null;
  const stopping = view.phase === "stopping";
  return (
    <div
      data-turn-status={view.phase}
      role={stopping ? "status" : undefined}
      aria-label={stopping ? "Stopping" : undefined}
      className="flex min-h-8 justify-start"
    >
      <ThinkingRow
        harness={harness}
        label={view.label}
        collapsed={view.quiet}
        elapsedMs={view.showElapsed ? view.elapsedSeconds * 1000 : undefined}
      />
    </div>
  );
}

function StallNotice({ onStop }: { onStop?: () => void }) {
  const [keepWaiting, setKeepWaiting] = useState(false);
  if (keepWaiting) return null;
  return (
    <div role="status" className={NOTICE}>
      <p>This turn has gone quiet. Stop it, or keep waiting.</p>
      <div className="mt-2 flex flex-wrap gap-2">
        <Button variant="outline" size="sm" onClick={() => onStop?.()}>Stop</Button>
        <Button variant="outline" size="sm" onClick={() => setKeepWaiting(true)}>Keep waiting</Button>
      </div>
    </div>
  );
}

const ACTIVE_SESSION_STATUSES = new Set(["starting", "working", "waiting", "checkpointing", "resuming", "warm"]);

const NO_EVENTS: AgentEvent[] = [];
const NO_PENDING_MESSAGES: readonly PendingMessage[] = [];
const NO_PENDING_ADOPTIONS: WorkerRepositoryBinding[] = [];
const NO_ANSWER: ResolveQuestion = async () => undefined;

export const AgentConversation = memo(function AgentConversation({ session, events = NO_EVENTS, forestEntries, activeProcessEntries, activeLeafId, repositoryDivergence, completion, continuationFidelity, now, onResolve, onAnswerQuestion = NO_ANSWER, onApproveAutoPlan, onRequestAutoPlanChanges, onRetryAutoPlan, onCancelAutoRun, onOpenSession, onWaiveCompletion, onRefreshBase, onRetryWorker, onOpenAgent, workerSessions, workerRuntimes, onStopWorker, onOpenAgents, onRetryCompaction, pendingAdoptions = NO_PENDING_ADOPTIONS, onResolveAdoption, preview, readOnly = false, working, pendingMessages = NO_PENDING_MESSAGES, queuedFollowUps = 0, highlightEntryId, onRemember, workspaceFiles, onOpenFile, onRunInTerminal, projectName, modelSwitch, onInterrupt, stopping, onAskAside, onCite, onFollowUp, onContinue, onReply, onRevealEntry, onBackgroundWork, entryWindow, olderPending = false, earlier, onForkSession, onRewindEntry, onRetryTurn, onEditTurn, onReviewChanges, cutOffReview, onFirstReview, leafEntryIds, density = "comfortable", besideOverview = false, leading, trailing, empty }: { session?: Session; projectName?: string; events?: AgentEvent[]; forestEntries?: SessionEntry[]; activeProcessEntries?: SessionEntry[]; activeLeafId?: string | null; repositoryDivergence?: string; completion?: CompletionSummary | null; continuationFidelity?: ContinuationFidelity; now?: number; onResolve: ResolvePermission; onAnswerQuestion?: ResolveQuestion; onApproveAutoPlan?: (planId: string) => Promise<void> | void; onRequestAutoPlanChanges?: (planId: string, revision: number) => void; onRetryAutoPlan?: (prompt: string) => Promise<void> | void; onCancelAutoRun?: () => Promise<void> | void; onOpenSession?: (sessionId: string) => void; onWaiveCompletion?: (attemptId: string, checkIds: string[], reason: string) => Promise<void>; onRefreshBase?: () => Promise<void>; onRetryWorker?: (childSessionId: string) => Promise<void>; onOpenAgent?: (childSessionId: string) => void; workerSessions?: readonly Session[]; workerRuntimes?: readonly WorkerRuntimeRecord[]; onStopWorker?: (childSessionId: string) => Promise<void>; onOpenAgents?: () => void; onRetryCompaction?: () => Promise<void>; pendingAdoptions?: WorkerRepositoryBinding[]; onResolveAdoption?: (childSessionId: string, decision: "adopt" | "discard") => Promise<void>; preview?: boolean; readOnly?: boolean; working?: boolean; pendingMessages?: readonly PendingMessage[]; queuedFollowUps?: number; highlightEntryId?: string | null; onRemember?: (text: string) => void; onForkSession?: (sessionId: string, entryId: string) => void; onRewindEntry?: (sessionId: string, entryId: string) => void; onRetryTurn?: RetryTurn; onEditTurn?: (prompt: ConversationItem) => void; onReviewChanges?: () => void; cutOffReview?: CutOffReview; onFirstReview?: () => void; leafEntryIds?: string[]; workspaceFiles?: readonly string[]; onOpenFile?: (path: string, line?: number) => void; onRunInTerminal?: RunInTerminal; modelSwitch?: { harness: string; label: string } | null; onInterrupt?: () => void; stopping?: boolean; onAskAside?: (quoted: string) => void; onCite?: (target: ReplyTarget) => void; onFollowUp?: (text: string) => void; onContinue?: () => void; onReply?: (item: ConversationItem) => void; onRevealEntry?: (entryId: string) => void; onBackgroundWork?: (work: BackgroundWork) => void; entryWindow?: SessionEntryWindowSummary; olderPending?: boolean; earlier?: EarlierHistoryControl; density?: "comfortable" | "compact"; besideOverview?: boolean; leading?: ReactNode; trailing?: ReactNode; empty?: ReactNode }) {
  const paintFrames = useRef<{ first?: number; second?: number; ids: string[] }>({ ids: [] });
  useIsomorphicLayoutEffect(() => {
    const pending = paintFrames.current;
    pending.ids.push(...recordStreamCommit(events));
    pending.ids = pending.ids.slice(-512);
    if (!pending.ids.length || pending.first !== undefined) return;
    pending.first = requestAnimationFrame(() => {
      pending.second = requestAnimationFrame(() => {
        recordStreamPaintProxy(pending.ids);
        pending.ids = [];
        pending.first = pending.second = undefined;
      });
    });
  }, [events]);
  useEffect(() => () => {
    const pending = paintFrames.current;
    if (pending.first !== undefined) cancelAnimationFrame(pending.first);
    if (pending.second !== undefined) cancelAnimationFrame(pending.second);
    pending.first = pending.second = undefined;
    pending.ids = [];
  }, []);
  const durableItems = useMemo(
    () => forestEntries?.length ? projectSessionConversation(forestEntries, activeLeafId ?? null) : [],
    [forestEntries, activeLeafId],
  );
  const visibleItems = useMemo(() => {
    const nextLiveItems = reduceConversation(events);
    const items = mergeConversationProjections(durableItems, nextLiveItems);
    const folded = foldWorkerDelegations(foldRepeatedFailures(foldHarnessSubagents(items)).filter(item => item.type !== "raw"
      && !(item.type === "activity" && item.tool?.pendingIdentity)
      && !isSessionStartMarker(item)));
    return alignTurns(folded);
  }, [durableItems, events]);
  const [showThinking] = useShowThinking();
  const [autoExpandEditActivity] = useAutoExpandEditActivity();
  const turnActive = working ?? ACTIVE_SESSION_STATUSES.has(session?.status ?? "");
  const latestTurn = visibleItems.at(-1)?.turn ?? 0;
  const [toolCallsInChat] = useToolCallsInChat();
  const settledAnswer = useSettledAnswer(visibleItems, turnActive);
  const drawn = useMemo(
    () => drawnItems(visibleItems, toolCallsInChat, { liveTurn: turnActive ? latestTurn : null, settledAnswer, keepEntryId: highlightEntryId }),
    [visibleItems, toolCallsInChat, turnActive, latestTurn, settledAnswer, highlightEntryId],
  );
  const renderedItems = useMemo(() => groupItems(drawn), [drawn]);
  const heldFanOuts = useRef<FanOuts | null>(null);
  const fanOuts = useMemo(() => {
    const next = groupFanOuts(drawn);
    if (drawn !== visibleItems) {
      const kept = new Set(drawn.map(item => item.key));
      for (const item of visibleItems) if (item.type === "delegation" && !kept.has(item.key)) next.absorbed.add(item.key);
    }
    /* oxlint-disable react/refs -- an identity cache, written as the value is derived */
    const previous = heldFanOuts.current;
    const stable = previous && sameFanOuts(previous, next) ? previous : next;
    heldFanOuts.current = stable;
    /* oxlint-enable react/refs */
    return stable;
  }, [drawn, visibleItems]);
  const latestResultKey = useMemo(() => {
    const latest = new Map<string, string>();
    for (const row of visibleItems) {
      if (row.type !== "delegation" || delegationFacet(row) !== "result") continue;
      const child = delegationChildSessionId(row);
      if (child) latest.set(child, row.key);
    }
    return JSON.stringify([...latest]);
  }, [visibleItems]);
  const latestResult = useMemo(() => new Map<string, string>(JSON.parse(latestResultKey) as [string, string][]), [latestResultKey]);
  const fanOutView = useMemo<FanOutView>(() => ({
    fanOuts,
    latestResult,
    lookup: { sessions: workerSessions, runtimes: workerRuntimes },
    readOnly,
    onOpenAgents,
    onStopWorkers: readOnly || !onStopWorker ? undefined : ids => Promise.all(ids.map(id => onStopWorker(id))).then(() => undefined),
  }), [fanOuts, workerSessions, workerRuntimes, readOnly, onOpenAgents, onStopWorker, latestResult]);
  const shownItems = useStableRows(showThinking
    ? renderedItems
    : renderedItems.filter(entry => entry.kind !== "item" || entry.item.type !== "reasoning"));
  const historySessionId = forestEntries?.[0]?.sessionId ?? (readOnly ? events[0]?.sessionId : undefined);
  const transcriptKey = session?.id ?? historySessionId ?? "preview";
  const transcriptIsForThisSession = !session || !historySessionId || historySessionId === session.id;
  const rememberedAway = useMemo(() => readPositions.get(transcriptKey)?.pinned === false, [transcriptKey]);
  const fullTranscript = !!highlightEntryId || rememberedAway;
  const { start: windowStart, instantBefore } = useTranscriptWindow(
    shownItems.length,
    transcriptKey,
    fullTranscript,
    transcriptIsForThisSession,
    index => shownItems[index]?.key,
  );

  const frameActions = useMemo(() => ({
    ask: readOnly ? undefined : onFollowUp,
    open: (url: string) => void openExternalUrl(url),
  }), [readOnly, onFollowUp]);
  const fileLinks = useMemo<FileLinks | null>(() => {
    if (!onOpenFile || !workspaceFiles?.length) return null;
    const paths = new Set(workspaceFiles);
    return { has: path => paths.has(path), open: onOpenFile };
  }, [workspaceFiles, onOpenFile]);

  const compaction = useMemo(() => turnActive ? compactionInFlight(events) : null, [turnActive, events]);
  const delivery = useMemo(() => readOnly ? new Map<string, DeliveryNote>() : deliveryNotes(visibleItems, queuedFollowUps, turnActive), [readOnly, visibleItems, queuedFollowUps, turnActive]);
  const errorContext: ErrorContext = useMemo(() => ({
    harness: session?.harness ?? undefined,
    provider: providerLabel(session?.harness),
    snapshot: latestUsageSnapshot(events),
    allowReset: session?.kind === "chat" && !readOnly && !preview,
  }), [session?.harness, session?.kind, events, readOnly, preview]);
  const runtimeActive = !readOnly && !["stopped", "failed", "completed", "cancelled"].includes(session?.status ?? "");
  const latestTurnItems = useMemo(
    () => turnActive ? visibleItems.filter(item => item.turn === latestTurn) : [],
    [turnActive, visibleItems, latestTurn],
  );
  const waitingForUser = latestTurnItems.some(item => (item.type === "approval" || item.type === "permission" || item.type === "question") && item.status === "pending");
  const streamingThought = latestTurnItems.some(item => item.type === "reasoning" && isStreamingText(item.status));
  const runningTool = latestTurnItems.some(item => isToolItem(item) && isToolLive(toolCallDisplay(item), turnActive, runtimeActive));
  const streamingReply = latestTurnItems.some(item => item.type === "message" && item.role === "assistant" && isStreamingText(item.status) && item.text.trim().length > 0);
  const streaming = streamingThought || runningTool || streamingReply;
  const hidesWork = toolCallsInChat !== "showAll";
  const heldTurnEnds = useRef<ReadonlyMap<string, TurnEnd>>(new Map());
  /* oxlint-disable react/refs -- identity cache for settled turn ends */
  const turnEnds = useMemo(() => keepStableTurnEnds(heldTurnEnds.current, describeTurnEnds(shownItems, visibleItems, {
    liveTurn: turnActive ? latestTurn : null,
    cwd: session?.cwd,
    sessionModel: session?.model,
    now,
    underPrompt: hidesWork,
  })), [shownItems, visibleItems, turnActive, latestTurn, session?.cwd, session?.model, now, hidesWork]);
  heldTurnEnds.current = turnEnds;
  /* oxlint-enable react/refs */
  const heldRows = useRef(new Map<string, RowView>());
  const heldBlocks = useRef(new Map<string, TranscriptBlock<RowView>>());
  const heldPlacement = useRef(new Map<string, string>());
  const optimisticHandoff = useRef<{ session: string; shownTexts: Map<string, number>; instantKeys: Set<string> }>({
    session: "",
    shownTexts: new Map(),
    instantKeys: new Set(),
  });
  const presenceKey = session?.id ?? "preview";
  const drawnRef = useRef<string | null>(null);
  const markDrawn = useCallback(() => { drawnRef.current = presenceKey; }, [presenceKey]);
  // oxlint-disable-next-line react/refs -- read to pick a block's entrance, which only its first render uses
  const entrance = drawnRef.current === presenceKey;
  const rowCommonProps = useMemo<RowCommon>(() => ({
    sessionId: session?.id ?? historySessionId,
    readOnly,
    autoExpandEditActivity,
    onResolve,
    onAnswerQuestion,
    onApproveAutoPlan: readOnly ? undefined : onApproveAutoPlan,
    onRequestAutoPlanChanges: readOnly ? undefined : onRequestAutoPlanChanges,
    onRetryAutoPlan: readOnly ? undefined : onRetryAutoPlan,
    onCancelAutoRun: readOnly ? undefined : onCancelAutoRun,
    onOpenSession,
    onRefreshBase: readOnly ? undefined : onRefreshBase,
    onRetryWorker: readOnly ? undefined : onRetryWorker,
    onOpenAgent,
    onRetryCompaction: readOnly ? undefined : onRetryCompaction,
    onRemember: readOnly ? undefined : onRemember,
    onReply: readOnly || preview ? undefined : onReply,
    onRevealEntry,
    onForkSession: readOnly ? undefined : onForkSession,
    onRewind: readOnly ? undefined : onRewindEntry,
    onRetryTurn,
    onEditTurn,
    onReviewChanges: readOnly ? undefined : onReviewChanges,
  }), [session?.id, historySessionId, readOnly, preview, autoExpandEditActivity, onResolve, onAnswerQuestion, onApproveAutoPlan, onRequestAutoPlanChanges, onRetryAutoPlan, onCancelAutoRun, onOpenSession, onRefreshBase, onRetryWorker, onOpenAgent, onRetryCompaction, onRemember, onReply, onRevealEntry, onForkSession, onRewindEntry, onRetryTurn, onEditTurn, onReviewChanges]);
  const firstChanges = useMemo(() => [...turnEnds.values()].find(end => end.changes)?.changes, [turnEnds]);
  const markedReview = useMemo(() => onFirstReview && !readOnly && onReviewChanges && firstChanges
    ? { changes: firstChanges, onReview: onFirstReview }
    : null, [onFirstReview, readOnly, onReviewChanges, firstChanges]);
  const processSnapshots = useMemo(() => projectActiveProcesses(activeProcessEntries, events), [activeProcessEntries, events]);
  const processIds = useMemo(() => new Set(processSnapshots.map(item => item.identity)), [processSnapshots]);
  const snapshotSequence = Math.max(0, ...forestEntries?.map(entry => entry.sequence) ?? []);
  const visibleTurns = new Map(visibleItems.map(item => [item.identity, item.turn]));
  const processCandidates = activeProcessEntries === undefined ? visibleItems : mergeConversationProjections(
    processSnapshots.map(item => ({ ...item, turn: visibleTurns.get(item.identity) ?? item.turn })), visibleItems,
  );
  const activeProcesses = [...new Map(processCandidates.filter(item => {
    if (!isToolItem(item)) return false;
    const call = toolCallDisplay(item);
    if (!call.background) return false;
    if (activeProcessEntries !== undefined && !processIds.has(item.identity) && item.sequence <= snapshotSequence) return false;
    return isToolLive(call, turnActive && item.turn === latestTurn, runtimeActive);
  }).map(item => [backgroundTaskKey(item), item])).values()];
  const activitySignature = activeProcesses.map(item => `${item.identity}:${item.eventId}:${item.text.length}`).join(":");
  const backgroundSignature = activeProcesses.map(item => {
    const call = toolCallDisplay(item);
    return `${item.identity}:${item.eventId}:${item.text.length}:${call.status}:${call.progress ?? ""}:${call.durationMs ?? ""}:${(call.output ?? "").length}`;
  }).join("|");
  const backgroundScope = readOnly || preview ? undefined : session?.id;
  const reportBackgroundWork = useLatest(onBackgroundWork);
  useEffect(() => {
    if (!backgroundScope || !onBackgroundWork) return;
    onBackgroundWork({
      scope: backgroundScope,
      items: activeProcesses,
      signature: backgroundSignature,
      outcomeOf: key => {
        for (const candidate of processCandidates) {
          if (!isToolItem(candidate) || backgroundTaskKey(candidate) !== key) continue;
          const outcome = backgroundOutcome(candidate);
          if (outcome) return outcome;
        }
        return undefined;
      },
    });
  });
  useEffect(() => {
    if (!backgroundScope) return;
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- the newest reporter is the one to tell; useLatest keeps it current
    return () => reportBackgroundWork.current?.({ scope: backgroundScope, items: [], signature: "", outcomeOf: () => undefined });
  }, [backgroundScope, reportBackgroundWork]);
  const hasPendingWork = !!working || pendingMessages.length > 0 || streamingThought;
  const liveNow = useNow(hasPendingWork || !!modelSwitch?.label || compaction?.since != null ? 250 : null);
  const turnLive = useTurnLiveState({
    sessionId: session?.id,
    switchingToLabel: modelSwitch?.label ?? null,
    compactingSince: compaction?.since ?? null,
    hasPendingWork,
    stopping: !!stopping,
    waitingForUser,
    streamingThought,
    runningTool,
    streamingReply,
    hiddenWork: hidesWork && turnActive && hasWorkSince(visibleItems, settledAnswer),
    now: liveNow,
  });
  if (!session && !preview && !readOnly) return <Empty title="No chat yet" copy="Start a chat from the sidebar, or open a workspace agent."/>;
  if (readOnly && !visibleItems.length) return <Empty title={events.length ? "No displayable transcript content" : "No recorded messages"} copy="This history segment has no renderable conversation events." />;
  const historyPending = !!session && !preview && forestEntries === undefined;
  if (historyPending && !visibleItems.length && !activeProcesses.length && !working && !modelSwitch && !pendingMessages.length && !completion && !pendingAdoptions.length && repositoryDivergence !== "diverged" && continuationFidelity !== "projected_at_boundary" && continuationFidelity !== "projected_mid_turn") return <ChatHistorySkeleton density={density} besideOverview={besideOverview} />;
  const cutOff = isInterrupted(session) && !working;
  if (!visibleItems.length && !activeProcesses.length && !working && !modelSwitch && !pendingMessages.length && !completion && !pendingAdoptions.length && repositoryDivergence !== "diverged" && continuationFidelity !== "projected_at_boundary" && continuationFidelity !== "projected_mid_turn" && !cutOff) return empty ?? <GreetingEmpty projectName={projectName} />;
  const answered = answeredPending(pendingMessages, visibleItems);
  const optimistic = pendingMessages.filter((message, index) => !answered.has(index) && (message.text.trim().length > 0 || (message.attachments?.length ?? 0) > 0));
  const seenPending = new Map<string, number>();
  const optimisticBubbles = optimistic.map(message => {
    const text = message.text.trim() ? message.text : "";
    const occurrence = seenPending.get(text) ?? 0;
    seenPending.set(text, occurrence + 1);
    return {
      key: text ? `pending-${text}:${occurrence}` : `pending-attachment-${occurrence}`,
      text,
      attachments: message.attachments ?? [],
      delivery: message.delivery,
    };
  });
  const retryable = !readOnly && !preview && !turnActive && !optimistic.length && (onRetryTurn || onEditTurn) ? failedTurn(visibleItems) : null;
  const lastEventAt = events.length ? new Date(events[events.length - 1]?.createdAt ?? 0).getTime() : 0;
  const clock = now ?? liveNow;
  const stalled = !!working && !stopping && !streaming && lastEventAt > 0 && clock - lastEventAt > 45_000;
  const tailLength = visibleItems.length ? visibleItems[visibleItems.length - 1].text.length : 0;
  const scrollSignature = `${visibleItems.length}:${tailLength}:${optimistic.length}:${working ? 1 : 0}:${turnLive.mounted ? turnLive.phase : "idle"}:${shownItems.length - windowStart}:${activitySignature}`;
  const populated = transcriptIsForThisSession && (visibleItems.length > 0 || optimisticBubbles.length > 0);
  let latestReplyKey: string | undefined;
  for (let index = drawn.length - 1; index >= 0 && latestReplyKey === undefined; index -= 1) {
    const item = drawn[index];
    if (item.type === "message" && item.role === "assistant") latestReplyKey = item.key;
  }
  const olderHidden = entryWindow ? Math.max(0, entryWindow.total - entryWindow.returned) : 0;
  const nearTop = earlier?.available && !earlier.loading && !earlier.failed && windowStart === 0 ? earlier.load : undefined;
  const retryFor = (entry: Rendered) => retryable && entry.kind === "item" && entry.item.key === retryable.errorKey ? retryable : null;
  /* oxlint-disable react/refs -- identity caches, read and written in render on purpose */
  if (optimisticHandoff.current.session !== transcriptKey) {
    optimisticHandoff.current = { session: transcriptKey, shownTexts: new Map(), instantKeys: new Set() };
  }
  const handoff = optimisticHandoff.current;
  let openActivityKey: string | undefined;
  if (working && !stopping && !waitingForUser) {
    for (let index = shownItems.length - 1; index >= 0; index -= 1) {
      const entry = shownItems[index];
      const entryTurn = entry.kind === "group" ? entry.items.at(-1)?.turn : entry.kind === "item" ? entry.item.turn : undefined;
      if (entryTurn !== latestTurn) break;
      if (entry.kind === "group") { openActivityKey = entry.key; break; }
      if (entry.kind === "item") {
        if (entry.item.type === "reasoning" || entry.item.type === "plan") continue;
        if (isToolItem(entry.item) && !isHtmlRenderItem(entry.item) && !isPersonalAppItem(entry.item) && !isOutgoingItem(entry.item) && !agentSharingApprovalId(entry.item) && !isShellRunItem(entry.item)) {
          openActivityKey = entry.key;
        }
        break;
      }
      break;
    }
  }
  const rows = keepStable(heldRows, shownItems.slice(windowStart).map((entry, index): RowView => {
    const item = entry.kind === "item" ? entry.item : undefined;
    const retry = retryFor(entry);
    if (item?.type === "message" && item.role === "user" && !heldRows.current.has(entry.key) && !handoff.instantKeys.has(entry.key)) {
      const trimmed = item.text.trim();
      const remaining = handoff.shownTexts.get(trimmed) ?? 0;
      if (remaining > 0) {
        if (remaining === 1) handoff.shownTexts.delete(trimmed);
        else handoff.shownTexts.set(trimmed, remaining - 1);
        handoff.instantKeys.add(entry.key);
      }
    }
    return {
      entry,
      instant: windowStart + index < instantBefore || handoff.instantKeys.has(entry.key),
      highlighted: !!highlightEntryId && item?.entryId === highlightEntryId,
      delivery: item ? delivery.get(item.key) : undefined,
      latest: item?.key === latestReplyKey,
      turnActive: turnActive && (entry.kind === "group" ? entry.items.some(row => row.turn === latestTurn) : item?.turn === latestTurn),
      openRun: entry.key === openActivityKey,
      rewindable: !!item && !!leafEntryIds?.includes(item.entryId ?? ""),
      errorContext: item?.type === "error" ? errorContext : undefined,
      retryPrompt: retry?.prompt,
      turnEnd: turnEnds.get(entry.key),
    };
  }), rowViewKey, sameRowView);
  for (const [text, count] of seenPending) {
    const trimmed = text.trim();
    handoff.shownTexts.set(trimmed, Math.max(handoff.shownTexts.get(trimmed) ?? 0, count));
  }
  const cut = transcriptBlocks(rows, rowViewKey, heldPlacement.current);
  heldPlacement.current = cut.placed;
  const blocks = keepStableBlocks(heldBlocks, cut.blocks);
  /* oxlint-enable react/refs */
  return <MarkedReview.Provider value={markedReview}><FanOutContext.Provider value={fanOutView}><TranscriptHarness.Provider value={session?.harness}><ShowThinking.Provider value={showThinking}><RuntimeActive.Provider value={runtimeActive}><FileLinkContext.Provider value={fileLinks}><ChatRunInTerminal.Provider value={onRunInTerminal ?? null}><FrameActionsContext.Provider value={frameActions}><ScrollFollow sessionKey={transcriptKey} populated={populated} signature={scrollSignature} live={turnActive} windowStart={windowStart} total={shownItems.length} headKey={shownItems[0]?.key} compensate={!fullTranscript} onNearTop={nearTop} className={cn("absolute inset-0 overflow-y-auto overscroll-y-none scroll-smooth [overflow-anchor:none]",
    density === "compact" ? "overflow-x-hidden px-3 pb-6 pt-3" : "px-4 py-5 pb-16 sm:px-8 sm:py-6", besideOverview && OVERVIEW_INSET)}>
    <div data-conversation-content className="mx-auto flex w-full min-w-0 max-w-conversation flex-col gap-5">
      {olderHidden > 0 && !earlier && <div role="status" className={NOTICE}>
        Showing the most recent {entryWindow!.returned.toLocaleString()} of {entryWindow!.total.toLocaleString()} events in this chat. {olderHidden.toLocaleString()} earlier {olderHidden === 1 ? "event is" : "events are"} kept in history but not rendered here.
      </div>}
      {pendingAdoptions.map(binding => <AdoptionCard key={binding.sessionId} binding={binding} onResolve={readOnly ? undefined : onResolveAdoption}/>)}
      {completion && <VerificationCard summary={completion} onWaive={readOnly ? undefined : onWaiveCompletion}/>}
      {repositoryDivergence === "diverged" && <div role="alert" className={NOTICE}>This branch&apos;s context predates the current file state.</div>}
      {continuationFidelity === "projected_at_boundary" && <div role="status" className={NOTICE}>Continuation restored from a phase-boundary projection; provider reasoning state was not transferred.</div>}
      {continuationFidelity === "projected_mid_turn" && <div role="alert" className={NOTICE}>Continuation fidelity degraded: context was projected mid-turn and provider reasoning state was lost.</div>}
      {olderPending || windowStart > 0 || (earlier?.available && !earlier.failed)
        ? <EarlierHistorySkeleton/>
        : earlier?.failed
        ? <div role="alert" className={cn(NOTICE, "flex items-center gap-3")}>
          <span className="min-w-0 flex-1">Couldn&apos;t load earlier messages.</span>
          <Button variant="outline" size="sm" className="shrink-0" onClick={earlier.load}>Try again</Button>
        </div>
        : leading}
      {preview && <div className="w-fit mx-auto mb-[22px] px-2.5 py-1 border border-dashed border-border rounded-full text-muted-foreground text-caption">Design preview — sample conversation</div>}
      {/* oxlint-disable-next-line react/refs -- `blocks` and `entrance` come from identity caches kept in refs on purpose */}
      {blocks.map(block => <TranscriptBlockRows key={`${presenceKey}:${block.key}`} rows={block.rows} common={rowCommonProps} entrance={entrance}/>)}
      <MarkDrawn mark={markDrawn}/>
      {optimisticBubbles.map(bubble => <TranscriptRow key={`${presenceKey}:${bubble.key}`}>
        {bubble.delivery && <DeliveryLabel note={bubble.delivery}/>}
        <div className={BUBBLE}>
          {bubble.text ? <UserText text={bubble.text} onRevealEntry={onRevealEntry}/> : null}
          {bubble.attachments.length > 0 && <div className="flex flex-wrap justify-end gap-1.5 pt-1.5">
            {bubble.attachments.map((dataUri, index) => <img key={index} src={dataUri} alt={`Image you attached, still sending ${index + 1}`} className="max-h-40 rounded-panel"/>)}
          </div>}
        </div>
      </TranscriptRow>)}
      <AnimatePresence initial={false} key={presenceKey}>
        {stalled && <TranscriptRow key="stalled"><StallNotice onStop={onInterrupt}/></TranscriptRow>}
      </AnimatePresence>
      <TurnStatusRow view={turnLive} harness={modelSwitch?.harness ?? compaction?.harness ?? session?.harness}/>
      {cutOff && <InterruptedMarker
        onContinue={readOnly || preview ? undefined : onContinue}
        review={cutOffReview}
        onReview={readOnly || preview ? undefined : onReviewChanges}
      />}
      {trailing}
      </div>
      {!readOnly && (onCite || onAskAside) && <SelectionActions key={session?.id} onCite={onCite} onAskAside={onAskAside}/>}
  </ScrollFollow></FrameActionsContext.Provider></ChatRunInTerminal.Provider></FileLinkContext.Provider></RuntimeActive.Provider></ShowThinking.Provider></TranscriptHarness.Provider></FanOutContext.Provider></MarkedReview.Provider>;
});

function AdoptionCard({ binding, onResolve }: { binding: WorkerRepositoryBinding; onResolve?: (childSessionId: string, decision: "adopt" | "discard") => Promise<void> }) {
  const [busy, setBusy] = useState<"adopt" | "discard" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const settling = binding.state === "settling";
  const act = async (decision: "adopt" | "discard") => {
    if (!onResolve) return;
    setBusy(decision); setError(null);
    try { await onResolve(binding.sessionId, decision); }
    catch (cause) { setError(friendlyError(cause, decision === "adopt" ? "Couldn't adopt the worker's changes." : "Couldn't discard the worker's changes.")); }
    finally { setBusy(null); }
  };
  return <div role="alert" className={PANEL}>
    <header className="flex flex-wrap items-center gap-x-2 gap-y-1 px-4 pt-3">
      <b className="text-ui font-semibold text-foreground">Worker changes are ready to review</b>
      {settling && <SkeletonDot label="Finishing" />}
    </header>
    <p className="mt-1 px-4 text-ui leading-relaxed text-muted-foreground">
      Adopt merges this worker’s changes into your workspace. Discard deletes them. Choose to finish this session.
    </p>
    <div className="flex flex-wrap items-start gap-x-3 gap-y-2 px-4 py-3">
    <details className="min-w-0 flex-1 basis-48 text-caption">
      <summary className="w-fit cursor-pointer rounded py-1 text-muted-foreground marker:text-muted-foreground hover:text-foreground">
        {binding.changedPaths.length} changed file{binding.changedPaths.length === 1 ? "" : "s"} · Review details
      </summary>
      {binding.changedPaths.length > 0 && <code className={`mt-2 max-h-40 overflow-y-auto ${WELL}`}>{binding.changedPaths.join("\n")}</code>}
      <p className="mt-2 break-all font-mono text-caption text-muted-foreground">{binding.diffstat ?? "No change summary"} · {binding.worktreeBranch}{binding.dirty ? " · uncommitted" : ""}</p>
      <p className="mt-1 break-all font-mono text-caption text-muted-foreground">{binding.worktreePath}</p>
    </details>

    <div className="ml-auto flex flex-wrap items-center justify-end gap-2">
      <Button disabled={!!busy || settling || !onResolve} loading={busy === "discard"} variant="outline" size="sm" onClick={() => act("discard")}>
        <X className="size-3" aria-hidden="true" /> Discard
      </Button>
      <Button disabled={!!busy || settling || !onResolve} loading={busy === "adopt"} size="sm" onClick={() => act("adopt")}>
        <Check className="size-3" aria-hidden="true" /> Adopt changes
      </Button>
    </div>
    </div>
    {error && <p className="mt-1.5 px-3.5 text-meta leading-relaxed text-destructive sm:px-4">{error}</p>}
  </div>;
}

function VerificationCard({ summary, onWaive }: { summary: CompletionSummary; onWaive?: (attemptId: string, checkIds: string[], reason: string) => Promise<void> }) {
  const [waiverOpen, setWaiverOpen] = useState(false);
  const [waiverReason, setWaiverReason] = useState("");
  const [waiving, setWaiving] = useState(false);
  const [waiverError, setWaiverError] = useState<string>();
  const unresolved = summary.checks.filter(check => check.required && check.status !== "passed");
  const waiverChecks = summary.verdict === "superseded" ? summary.checks.filter(check => check.required) : unresolved;
  const failedVerdict = summary.verdict === "changes_requested" || summary.verdict === "failed";
  const shell = failedVerdict ? PANEL_FAILED : PANEL;
  const title = summary.verdict === "verified" ? "Verified" : summary.verdict === "waived" ? "Verified with waiver" : summary.verdict === "changes_requested" ? "Changes requested" : summary.verdict === "superseded" ? "Evidence superseded" : summary.verdict === "failed" ? "Verification failed" : "Verifying";
  const statusIcon = (status: string) => status === "passed" ? <Check size={12} className="mt-0.5 shrink-0 text-success" aria-hidden="true"/> : status === "failed" ? <X size={12} className="mt-0.5 shrink-0 text-destructive" aria-hidden="true"/> : status === "skipped" || status === "blocked" || status === "stale" ? <AlertTriangle size={12} className="mt-0.5 shrink-0 text-warning" aria-hidden="true"/> : <Circle size={10} className="mt-1 shrink-0 text-muted-foreground" aria-hidden="true"/>;
  return <section aria-label="Completion verification" className={shell}>
    <details className="group/verification">
      <summary className="flex min-h-11 cursor-pointer list-none flex-wrap items-center gap-x-2 gap-y-1 px-4 py-2.5 text-ui [&::-webkit-details-marker]:hidden">
        <ChevronRight size={14} className="shrink-0 text-muted-foreground transition-transform group-open/verification:rotate-90" aria-hidden="true" />
        <strong className="font-semibold text-foreground">{title}</strong>
        <span className="text-caption text-muted-foreground">{summary.passedRequired} of {summary.totalRequired} required checks passed</span>
        {summary.reverifyReason && <span className="text-caption text-warning">{summary.reverifyReason}</span>}
        <span className="ml-auto text-caption text-muted-foreground">Proof and checks</span>
      </summary>
      <div className="space-y-2 border-t border-border px-4 py-3">
        <p className="break-all font-mono text-caption text-muted-foreground">Revision {summary.repository.head.slice(0, 12)} · {summary.repository.dirtyDigest === "clean" ? "clean" : `tree ${summary.repository.dirtyDigest.slice(0, 8)}`}</p>
        {!summary.markdownCommitted && <p className="text-caption text-muted-foreground">Verification record is saved locally and has not been committed.</p>}
        {summary.checks.map(check => <div key={check.checkId} className="flex items-start gap-2 text-xs text-muted-foreground">{statusIcon(check.status)}<div className="min-w-0 flex-1"><div className="flex flex-wrap gap-x-2"><span className="text-foreground">{check.command || check.checkId}</span><span>{humanizeCheckKind(check.kind)}</span>{check.verifierFamily && <span>· {check.verifierFamily}</span>}</div>{check.detail && <p className="mt-0.5 truncate font-mono text-caption">{check.detail}</p>}</div><span className="shrink-0 text-caption">{humanizeCheckStatus(check.status)}</span></div>)}
        {summary.waiverReason && <p className="mt-2 rounded-md border border-border bg-background px-2 py-1.5 text-xs text-warning">Waiver: {summary.waiverReason}</p>}
        {onWaive && waiverChecks.length > 0 && !["verified", "waived"].includes(summary.verdict) && (summary.verdict !== "superseded" || summary.canWaiveSuperseded) && <div className="pt-2">
          {!waiverOpen ? <Button variant="outline" size="sm" onClick={() => setWaiverOpen(true)}>{summary.verdict === "superseded" ? "Waive all required checks" : "Waive unresolved checks"}</Button> : <form onSubmit={event => { event.preventDefault(); const reason = waiverReason.trim(); if (!reason) { setWaiverError("Explain why these checks can be waived."); return; } setWaiving(true); setWaiverError(undefined); void onWaive(summary.attemptId, waiverChecks.map(check => check.checkId), reason).then(() => { setWaiverOpen(false); setWaiverReason(""); }).catch(error => setWaiverError(friendlyError(error, "Couldn't record the waiver."))).finally(() => setWaiving(false)); }} className="space-y-2 rounded-lg border border-border bg-background p-2.5">
            <p className="text-xs text-warning">This records human-approved risk for: {waiverChecks.map(check => check.command || check.checkId).join(", ")}. It remains distinct from Verified.</p>
            <Textarea autoFocus size="sm" value={waiverReason} onChange={event => setWaiverReason(event.target.value)} rows={2} placeholder="Reason for waiver" aria-label="Waiver reason"/>
            {waiverError && <p role="alert" className="text-xs text-destructive">{waiverError}</p>}
            <div className="flex flex-wrap gap-2"><Button variant="quiet" size="sm" type="submit" disabled={waiving} loading={waiving}>{`Waive ${waiverChecks.length} check${waiverChecks.length === 1 ? "" : "s"}`}</Button><Button variant="outline" size="sm" disabled={waiving} onClick={() => { setWaiverOpen(false); setWaiverError(undefined); }}>Cancel</Button></div>
          </form>}
        </div>}
      </div>
    </details>
  </section>;
}

const readPositions = new Map<string, { top: number; pinned: boolean }>();
const READ_POSITION_LIMIT = 64;

function rememberReadPosition(key: string, position: { top: number; pinned: boolean }) {
  readPositions.delete(key);
  readPositions.set(key, position);
  if (readPositions.size > READ_POSITION_LIMIT) {
    const oldest = readPositions.keys().next();
    if (!oldest.done) readPositions.delete(oldest.value);
  }
}

const PIN_SLACK = 80;
const SETTLE_MS = 1200;
const NEAR_TOP_SCREENS = 3;

function scrollInstantly(el: HTMLElement, top: number): number {
  const target = Math.max(0, Math.min(top, Math.max(0, el.scrollHeight - el.clientHeight)));
  if (typeof el.scrollTo === "function") el.scrollTo({ top: target, behavior: "instant" });
  else el.scrollTop = target;
  return target;
}

function ScrollFollow({ sessionKey, populated, signature, live = false, windowStart, total, headKey, compensate, onNearTop, className, children }: { sessionKey: string; populated: boolean; signature: string; live?: boolean; windowStart: number; total: number; headKey?: string; compensate: boolean; onNearTop?: () => void; className?: string; children: React.ReactNode }) {
  const ref = useRef<HTMLDivElement | null>(null);
  const pinned = useRef(true);
  const trackedFor = useRef<string | null>(null);
  const landed = useRef(false);
  const placedTop = useRef<number | null>(null);
  const settleUntil = useRef(0);
  const previousFrame = useRef<{ key: string; windowStart: number; total: number; headKey?: string; height: number } | null>(null);
  const [away, setAway] = useState(false);
  const jumpTransition = useMotionTransition(MOTION_DURATION.tick);

  const nearTop = useRef(onNearTop);
  useEffect(() => { nearTop.current = onNearTop; });
  const askAbove = useCallback((el: HTMLDivElement) => {
    if (!landed.current || trackedFor.current !== sessionKey) return;
    if (el.scrollTop <= el.clientHeight * NEAR_TOP_SCREENS) nearTop.current?.();
  }, [sessionKey]);

  const place = useCallback((el: HTMLDivElement, top: number, pin: boolean) => {
    pinned.current = pin;
    setAway(!pin);
    settleUntil.current = Date.now() + SETTLE_MS;
    const target = scrollInstantly(el, top);
    placedTop.current = target;
    return target;
  }, []);

  const land = useCallback((el: HTMLDivElement) => {
    const scrollable = Math.max(0, el.scrollHeight - el.clientHeight);
    const remembered = readPositions.get(sessionKey);
    if (remembered && !remembered.pinned && scrollable > 0) {
      landed.current = true;
      place(el, Math.min(remembered.top, scrollable), false);
      return;
    }
    landed.current = true;
    place(el, scrollable, true);
  }, [place, sessionKey]);

  const attach = useCallback((el: HTMLDivElement | null) => {
    ref.current = el;
    if (!el) return;
    if (trackedFor.current !== sessionKey) {
      trackedFor.current = sessionKey;
      landed.current = false;
      pinned.current = true;
      placedTop.current = null;
      previousFrame.current = null;
      setAway(false);
    }
    if (populated && !landed.current) land(el);
  }, [land, sessionKey, populated]);

  useIsomorphicLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const height = el.scrollHeight;
    const previous = previousFrame.current;
    previousFrame.current = { key: sessionKey, windowStart, total, headKey, height };
    if (!previous || previous.key !== sessionKey || pinned.current) return;
    const hydrated = compensate && total >= previous.total && windowStart < previous.windowStart;
    const prepended = windowStart === 0 && previous.windowStart === 0 && total > previous.total && headKey !== previous.headKey;
    if (!hydrated && !prepended) return;
    const delta = height - previous.height;
    if (delta === 0) return;
    const target = place(el, el.scrollTop + delta, false);
    rememberReadPosition(sessionKey, { top: target, pinned: false });
  });

  useIsomorphicLayoutEffect(() => {
    const el = ref.current;
    if (!el || trackedFor.current !== sessionKey) return;
    if (!landed.current) { if (populated) land(el); return; }
    if (pinned.current) place(el, el.scrollHeight, true);
  }, [land, place, sessionKey, populated, signature]);

  const liveRef = useRef(live);
  useEffect(() => { liveRef.current = live; }, [live]);
  useEffect(() => {
    const el = ref.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      if (trackedFor.current !== sessionKey || !pinned.current) return;
      if (!liveRef.current && Date.now() > settleUntil.current) return;
      place(el, el.scrollHeight, true);
    });
    observer.observe(el.firstElementChild ?? el);
    return () => observer.disconnect();
  }, [place, sessionKey]);

  useEffect(() => {
    const el = ref.current;
    if (el && onNearTop) askAbove(el);
  }, [askAbove, onNearTop, windowStart, total]);

  const jump = useCallback(() => {
    const el = ref.current;
    if (el) place(el, el.scrollHeight, true);
  }, [place]);

  return <><div ref={attach} className={className} onScroll={event => {
    const el = event.currentTarget;
    const placed = placedTop.current;
    placedTop.current = null;
    if (placed !== null && Math.abs(el.scrollTop - placed) <= 2) return;
    pinned.current = el.scrollHeight - el.scrollTop - el.clientHeight < PIN_SLACK;
    setAway(!pinned.current);
    rememberReadPosition(sessionKey, { top: el.scrollTop, pinned: pinned.current });
    askAbove(el);
  }}>{children}</div>
  <AnimatePresence>
    {away && <motion.button
      key="jump"
      type="button"
      aria-label="Jump to latest message"
      title="Jump to latest"
      initial={{ opacity: 0, y: 6 }}
      animate={{ opacity: 1, y: 0 }}
      exit={{ opacity: 0, y: 6 }}
      transition={jumpTransition}
      onClick={jump}
      className="u-glass-popover absolute bottom-10 left-1/2 z-10 -ml-4 inline-flex size-8 items-center justify-center rounded-full text-muted-foreground shadow-sm transition-colors hover:bg-accent hover:text-foreground"
    ><ArrowDown className="size-4" aria-hidden="true"/></motion.button>}
  </AnimatePresence></>;
}

function PulseDot({ size = 8 }: { size?: number }) {
  return <span className="inline-block flex-none rounded-full bg-muted-foreground/60 animate-thinking-pulse" style={{ width: size, height: size }} aria-hidden="true" />;
}

function isStreamingText(status?: string): boolean {
  return status === "streaming" || status === "inProgress";
}

function GreetingEmpty({ projectName }: { projectName?: string }) {
  const greeting = welcomeHeadline(projectName);
  const lines = useMemo(() => projectGreetingLines(projectName), [projectName]);
  return <Empty title={greeting.headline} parts={greeting.parts} lines={lines} />;
}

const SKELETON_ROWS: readonly { kind: "user" | "prose" | "tool"; bars: readonly string[] }[] = [
  { kind: "user", bars: ["w-2/5"] },
  { kind: "prose", bars: ["w-full", "w-11/12", "w-3/5"] },
  { kind: "tool", bars: ["w-1/3"] },
  { kind: "prose", bars: ["w-10/12", "w-2/5"] },
  { kind: "user", bars: ["w-1/3"] },
  { kind: "prose", bars: ["w-full", "w-3/4"] },
];

const OVERVIEW_INSET = "pr-79 sm:pr-83";

function TranscriptSkeletonRows({ rows }: { rows: readonly { kind: "user" | "prose" | "tool"; bars: readonly string[] }[] }) {
  return <div className="flex w-full min-w-0 flex-col gap-5" aria-hidden="true">
    {rows.map((row, index) => row.kind === "user"
      ? <span key={index} data-skeleton-row="user" className="flex justify-end"><span className={cn("max-w-[85%]", row.bars[0])}><Skeleton index={index} className="h-10 w-full rounded-card" /></span></span>
      : row.kind === "tool"
        ? <span key={index} data-skeleton-row="tool" className="flex h-10 items-center gap-2.5 rounded-panel border border-border/70 px-3">
          <Skeleton index={index} className="size-3.5 shrink-0" />
          <span className={row.bars[0]}><Skeleton index={index} className="h-2.5 w-full" /></span>
        </span>
        : <span key={index} data-skeleton-row="prose" className="flex flex-col gap-3 py-1">
          {row.bars.map(width => <span key={width} className={width}><Skeleton index={index} /></span>)}
        </span>)}
  </div>;
}

function ChatHistorySkeleton({ density, besideOverview = false }: { density: "comfortable" | "compact"; besideOverview?: boolean }) {
  return <SkeletonRegion label="Loading conversation" className="absolute inset-0 overflow-hidden">
    <div className={cn("size-full", density === "compact" ? "px-3 pb-6 pt-3" : "px-4 py-5 pb-16 sm:px-8 sm:py-6", besideOverview && OVERVIEW_INSET)}>
    <div className="mx-auto w-full min-w-0 max-w-conversation"><TranscriptSkeletonRows rows={SKELETON_ROWS}/></div>
    </div>
  </SkeletonRegion>;
}

const EARLIER_SKELETON_ROWS = SKELETON_ROWS.slice(0, 4);

function EarlierHistorySkeleton() {
  return <SkeletonRegion label="Loading earlier messages">
    <div className="mask-t-from-50%"><TranscriptSkeletonRows rows={EARLIER_SKELETON_ROWS}/></div>
  </SkeletonRegion>;
}

function Empty({ title, copy, parts, lines }: { title: string; copy?: string; parts?: GreetingPart[]; lines?: GreetingPart[][] }) {
  return <div className="absolute inset-0 flex flex-col items-center justify-center px-4 text-center animate-page-enter sm:px-6">
    <div className="flex w-full max-w-[440px] flex-col items-center">
      <h2 className="text-balance font-display text-xl font-medium leading-tight tracking-tight text-foreground">
        {lines?.length
          ? <StreamingGreeting key={lines[0].map(part => part.text).join("")} lines={lines} projectClassName="font-semibold" />
          : parts && parts.length > 1
          ? parts.map((part, index) => part.kind === "project"
            ? <span key={index} className="font-semibold">{part.text}</span>
            : <span key={index}>{part.text}</span>)
          : title}
      </h2>
      {copy && <p className="mt-2.5 max-w-[380px] text-ui leading-relaxed text-muted-foreground">{copy}</p>}
    </div>
  </div>;
}

const WORKER_STATUS = /^_(Delegating to a worker|Checking on workers|Steering a worker|Stopping a worker)\u2026_$/;

const ChatRunInTerminal = createContext<RunInTerminal | null>(null);

const shellStops = new Map<string, (itemId: string) => Promise<unknown>>();
function stopShellRun(sessionId: string): (itemId: string) => Promise<unknown> {
  let stop = shellStops.get(sessionId);
  if (!stop) {
    stop = itemId => bridgeApi.stopShellCommand(sessionId, itemId);
    shellStops.set(sessionId, stop);
  }
  return stop;
}

function StreamedProse({ text, streaming }: { text: string; streaming: boolean }) {
  const smooth = useSmoothText(text, streaming);
  const run = useContext(ChatRunInTerminal);
  const status = WORKER_STATUS.exec(text.trim())?.[1];
  if (status) return <ThinkingRow label={`${status}…`}/>;
  return <RunInTerminalContext.Provider value={run}><Markdown text={smooth} /></RunInTerminalContext.Provider>;
}

const DELIVERY_CAPTION: Record<DeliveryNote, string> = {
  steered: "Steer · lands after this step",
  queued: "Queued · sent when this step finishes",
};
function DeliveryLabel({ note }: { note: DeliveryNote }) {
  return <p data-delivery-caption={note} className="mb-1 flex items-center justify-end gap-1 text-caption text-muted-foreground">
    {note === "steered" && <CornerDownRight size={12} className="shrink-0" aria-hidden="true"/>}
    {DELIVERY_CAPTION[note]}
  </p>;
}

const MessageRow = memo(function MessageRow({ item, sessionId, delivery, latest, onRemember, onReply, onRevealEntry, onForkSession, onRewind, rewindable, turnEnd, onReviewChanges }: { item: ConversationItem; sessionId?: string; delivery?: DeliveryNote; latest?: boolean; onRemember?: (text: string) => void; onReply?: (item: ConversationItem) => void; onRevealEntry?: (entryId: string) => void; onForkSession?: (sessionId: string, entryId: string) => void; onRewind?: (sessionId: string, entryId: string) => void; rewindable?: boolean; turnEnd?: TurnEnd; onReviewChanges?: () => void }) {
  const settled = item.status !== "streaming" && item.text.trim() !== "";
  const entryId = settled ? item.entryId : undefined;
  const actions = settled ? <>
    <CopyReplyButton text={item.role === "user" ? replyCopyText(item.text) : item.text}/>
    {item.role === "assistant" && onReply && <ReplyAction label="Reply" title="Reply to this response" onClick={() => onReply(item)}><Reply size={14} aria-hidden="true"/></ReplyAction>}
    {item.role === "assistant" && onRemember && <ReplyAction label="Remember this" onClick={() => onRemember(item.text)}><BookmarkPlus size={14} aria-hidden="true"/></ReplyAction>}
    {onForkSession && entryId && <ReplyAction label="Fork from here" title="Fork this conversation at this message" onClick={() => onForkSession(sessionId ?? "", entryId)}><GitFork size={14} aria-hidden="true"/></ReplyAction>}
    {onRewind && entryId && rewindable && <ReplyAction label="Rewind to here" title="Make this message the conversation head (files are not changed)" onClick={() => onRewind(sessionId ?? "", entryId)}><RotateCcw size={14} aria-hidden="true"/></ReplyAction>}
  </> : null;
  if (item.role === "user") {
    const attachments = attachmentUris(item.data);
    return <>
      {delivery && <DeliveryLabel note={delivery}/>}
      <div className={cn(BUBBLE, "group relative")}>
        <UserText text={item.text} onRevealEntry={onRevealEntry}/>
        {actions && <div data-reply-actions className="absolute bottom-0 right-full mr-1 flex items-center gap-0.5 opacity-0 transition-opacity focus-within:opacity-100 group-hover:opacity-100">{actions}</div>}
        {attachments.length > 0 && <div className="flex flex-wrap justify-end gap-1.5 pt-1.5">
          {attachments.map((dataUri, index) => <img key={index} src={dataUri} alt={`Attached image ${index + 1}`} className="max-h-40 rounded-panel"/>)}
        </div>}
      </div>
    </>;
  }
  return <div className="group relative w-full min-w-0 text-body text-body">
    {subagentSource(item) && <div className="mb-1"><SubagentChip item={item}/></div>}
    {isStreamingText(item.status) && !item.text.trim() ? null : <StreamedProse text={item.text} streaming={item.status === "streaming"} />}
    {turnEnd?.changes && <TurnChangesCard changes={turnEnd.changes} onReview={onReviewChanges} className="mt-4"/>}
    {turnEnd?.line ? <div data-turn-footer className="-ml-1.5 mt-1.5 flex min-h-7 min-w-0 items-center gap-0.5">
      {actions && <div
        data-reply-actions={latest ? "latest" : "hover"}
        className={cn("flex items-center gap-0.5", !latest && "opacity-0 transition-opacity focus-within:opacity-100 group-hover:opacity-100")}
      >{actions}</div>}
      <TurnLine line={turnEnd.line} className="ml-1.5 min-w-0 truncate"/>
    </div>
    : actions && <div
      data-reply-actions={latest ? "latest" : "hover"}
      className={cn("-ml-1.5 flex items-center gap-0.5", latest
        ? "mt-1.5"
        : "absolute left-0 top-full z-10 opacity-0 transition-opacity focus-within:opacity-100 group-hover:opacity-100")}
    >{actions}</div>}
  </div>;
}, (previous, next) => previous.latest === next.latest && previous.delivery === next.delivery && previous.onRemember === next.onRemember && previous.onReply === next.onReply && previous.onRevealEntry === next.onRevealEntry && previous.onForkSession === next.onForkSession && previous.onRewind === next.onRewind && previous.rewindable === next.rewindable && previous.turnEnd === next.turnEnd && previous.onReviewChanges === next.onReviewChanges && sameItem(previous.item, next.item));

function UserText({ text, onRevealEntry }: { text: string; onRevealEntry?: (entryId: string) => void }) {
  const reply = parseReplyPrompt(text);
  if (!reply) return <MentionText text={text} clamp/>;
  return <>
    <ReplyQuoteCard target={reply.target} onReveal={onRevealEntry}/>
    {reply.text ? <MentionText text={reply.text} clamp/> : null}
  </>;
}

function ReplyAction({ label, title, onClick, children }: { label: string; title?: string; onClick: () => void; children: ReactNode }) {
  return <Button
    variant="quiet"
    size="icon-xs"
    aria-label={label}
    tooltip={title ?? label}
    onClick={onClick}
  >{children}</Button>;
}

type RetryTurn = (prompt: ConversationItem) => Promise<void> | void;

function CopyReplyButton({ text }: { text: string }) {
  const { copied, copy } = useCopy(text, 1500);
  return <ReplyAction label={copied ? "Copied" : "Copy"} onClick={copy}>
    {copied ? <Check size={14} aria-hidden="true"/> : <Copy size={14} aria-hidden="true"/>}
  </ReplyAction>;
}

const ItemView = memo(function ItemView({ item, sessionId, delivery, latest, readOnly, turnActive, openRun, autoExpandEditActivity, onResolve, onAnswerQuestion, onApproveAutoPlan, onRequestAutoPlanChanges, onRetryAutoPlan, onCancelAutoRun, onOpenSession, onRefreshBase, onRetryWorker, onOpenAgent, onRetryCompaction, onRemember, onReply, onRevealEntry, onForkSession, onRewind, rewindable, errorContext, retryPrompt, onRetryTurn, onEditTurn, turnEnd, onReviewChanges }: { item: ConversationItem; sessionId?: string; delivery?: DeliveryNote; latest?: boolean; readOnly?: boolean; turnActive: boolean; openRun?: boolean; autoExpandEditActivity: boolean; onResolve: ResolvePermission; onAnswerQuestion: ResolveQuestion; onApproveAutoPlan?: (planId: string) => Promise<void> | void; onRequestAutoPlanChanges?: (planId: string, revision: number) => void; onRetryAutoPlan?: (prompt: string) => Promise<void> | void; onCancelAutoRun?: () => Promise<void> | void; onOpenSession?: (sessionId: string) => void; onRefreshBase?: () => Promise<void>; onRetryWorker?: (childSessionId: string) => Promise<void>; onOpenAgent?: (childSessionId: string) => void; onRetryCompaction?: () => Promise<void>; onRemember?: (text: string) => void; onReply?: (item: ConversationItem) => void; onRevealEntry?: (entryId: string) => void; onForkSession?: (sessionId: string, entryId: string) => void; onRewind?: (sessionId: string, entryId: string) => void; rewindable?: boolean; errorContext?: ErrorContext; retryPrompt?: ConversationItem; onRetryTurn?: RetryTurn; onEditTurn?: (prompt: ConversationItem) => void; turnEnd?: TurnEnd; onReviewChanges?: () => void }) {
  if (readOnly) { onResolve = () => undefined; onAnswerQuestion = () => undefined; }
  if (item.type === "message") return <MessageRow item={item} sessionId={sessionId} delivery={delivery} latest={latest} onRemember={onRemember} onReply={onReply} onRevealEntry={onRevealEntry} onForkSession={onForkSession} onRewind={onRewind} rewindable={rewindable} turnEnd={turnEnd} onReviewChanges={onReviewChanges}/>;
  if (item.data.staleBase === true) return <StaleBaseCard item={item} onRefresh={onRefreshBase}/>;
  if (item.type === "reasoning") return <Reasoning item={item}/>;
  if (item.type === "plan") return <PlanCard item={item}/>;
  if (item.type === "auto-plan") return <AutoPlanCard item={item} readOnly={readOnly} onApprove={onApproveAutoPlan} onRequestChanges={onRequestAutoPlanChanges} onRetry={onRetryAutoPlan} onCancel={onCancelAutoRun}/>;
  const interaction = item.type === "approval" ? (item.data.approvalType === "prompt_mutation"
    ? <PromptMutationApprovalCard item={item} onResolve={onResolve}/>
    : <ApprovalCard item={item} onResolve={onResolve}/>)
    : item.type === "permission" ? <PermissionCard item={item} onResolve={onResolve}/>
    : item.type === "question" ? <QuestionCard item={item} onResolve={onAnswerQuestion} resolvedCopy={resolutionCopy(item)}/> : null;
  if (interaction) return readOnly
    ? <fieldset disabled className="m-0 min-w-0 border-0 p-0" aria-label="Historical interaction, read-only">{interaction}</fieldset>
    : interaction;
  if (item.type === "delegation") return <DelegationSlot item={item} onOpenSession={onOpenSession} onOpenAgent={onOpenAgent} onRetryWorker={onRetryWorker}/>;
  if (item.type === "checkpoint" || item.type === "compaction" || item.type === "context-compacted" || item.type === "branch-summary") {
    return item.status === "failed" ? <ForestCard item={item} onRetryCompaction={onRetryCompaction}/> : <ForestLine item={item}/>;
  }
  if (item.type === "model-change") return <ModelChangedRow item={item}/>;
  if (item.type === "raw") return <RawEvent item={item}/>;
  if (item.type === "error" && item.status === "retrying") return <RetryingRow item={item}/>;
  if (item.type === "error") return <ErrorCard item={item} errorContext={errorContext} retryPrompt={retryPrompt} onRetryTurn={onRetryTurn} onEditTurn={onEditTurn}/>;
  if (isHtmlRenderItem(item)) return <HtmlRenderCall item={item} turnActive={turnActive}/>;
  if (isPersonalAppItem(item)) return <PersonalAppDraftCall item={item} sessionId={sessionId} readOnly={readOnly}/>;
  if (isOutgoingItem(item)) return <OutgoingCard item={item} sessionId={sessionId} readOnly={readOnly}/>;
  const sharingApproval = agentSharingApprovalId(item);
  if (sharingApproval) return <AgentSharingCard approvalId={sharingApproval} sessionId={sessionId} readOnly={readOnly}/>;
  if (isShellRunItem(item)) return <ShellRunCard item={item} onStop={sessionId && !readOnly ? stopShellRun(sessionId) : undefined}/>;
  return <ActivityGroup items={[item]} turnActive={turnActive} openRun={openRun} autoExpandEditActivity={autoExpandEditActivity}/>;
});

type RowView = {
  entry: Rendered;
  instant: boolean;
  highlighted: boolean;
  delivery?: DeliveryNote;
  latest: boolean;
  turnActive: boolean;
  openRun: boolean;
  rewindable: boolean;
  errorContext?: ErrorContext;
  retryPrompt?: ConversationItem;
  turnEnd?: TurnEnd;
};
type RowCommon = Omit<React.ComponentProps<typeof ItemView>, "item" | "delivery" | "latest" | "turnActive" | "openRun" | "rewindable" | "errorContext" | "retryPrompt" | "turnEnd">;
const ROW_VIEW_FIELDS = ["entry", "instant", "highlighted", "delivery", "latest", "turnActive", "openRun", "rewindable", "errorContext", "retryPrompt", "turnEnd"] as const;
const sameRowView = (left: RowView, right: RowView) => ROW_VIEW_FIELDS.every(field => left[field] === right[field]);
const rowViewKey = (row: RowView) => row.entry.key;

function useStableRows(rows: Rendered[]): Rendered[] {
  const held = useRef(new Map<string, Rendered>());
  // oxlint-disable-next-line react/refs -- an identity cache, written as the rows are derived
  return useMemo(() => keepStable(held, rows, row => row.key, sameRendered), [rows]);
}

const TranscriptBlockRows = memo(function TranscriptBlockRows({ rows, common, entrance }: { rows: RowView[]; common: RowCommon; entrance: boolean }) {
  return <AnimatePresence initial={entrance}>
    {rows.map(({ entry, retryPrompt, turnEnd, ...row }) => <TranscriptEntry
      key={entry.key}
      {...common}
      {...row}
      entry={entry}
      retryPrompt={retryPrompt}
      onRetryTurn={retryPrompt ? common.onRetryTurn : undefined}
      onEditTurn={retryPrompt ? common.onEditTurn : undefined}
      turnEnd={turnEnd}
      onReviewChanges={turnEnd ? common.onReviewChanges : undefined}
    />)}
  </AnimatePresence>;
}, (previous, next) => previous.rows === next.rows && previous.common === next.common);

function MarkDrawn({ mark }: { mark: () => void }) {
  useEffect(mark);
  return null;
}

const TranscriptEntry = memo(function TranscriptEntry({ entry, instant, highlighted, ...itemProps }: {
  entry: Rendered;
  instant: boolean;
  highlighted: boolean;
} & Omit<React.ComponentProps<typeof ItemView>, "item">) {
  const fanOutView = useContext(FanOutContext);
  const trailingEnd = itemProps.turnEnd && (entry.kind !== "item" || entry.item.type !== "message" || entry.item.role === "user")
    ? <TurnEndBlock end={itemProps.turnEnd} onReview={itemProps.onReviewChanges}/>
    : null;
  if (entry.kind === "item" && fanOutView?.fanOuts.absorbed.has(entry.item.key)) return trailingEnd ? <TranscriptRow instant={instant}>{trailingEnd}</TranscriptRow> : null;
  if (entry.kind === "group") return <TranscriptRow instant={instant}>
    <ActivityGroup items={entry.items} turnActive={itemProps.turnActive} openRun={itemProps.openRun} autoExpandEditActivity={itemProps.autoExpandEditActivity}/>
    {trailingEnd}
  </TranscriptRow>;
  if (entry.kind === "raw-group") return <TranscriptRow instant={instant}><RawEventGroup items={entry.items}/></TranscriptRow>;
  return <TranscriptRow
    instant={instant}
    tone={(entry.item.type === "error" && entry.item.status !== "retrying") || (entry.item.status === "failed" && !isHtmlRenderItem(entry.item) && !isOutgoingItem(entry.item) && !isPersonalAppItem(entry.item) && !isShellRunItem(entry.item)) ? "alert" : "quiet"}
    id={entry.item.entryId ? `forest-entry-${entry.item.entryId}` : undefined}
    entryId={entry.item.entryId}
    className={highlighted ? "rounded-panel bg-accent/60 ring-1 ring-ring/70" : undefined}
  >
    <ItemView {...itemProps} item={entry.item}/>
    {trailingEnd}
  </TranscriptRow>;
});

function ErrorCard({ item, errorContext, retryPrompt, onRetryTurn, onEditTurn }: { item: ConversationItem; errorContext?: ErrorContext; retryPrompt?: ConversationItem; onRetryTurn?: RetryTurn; onEditTurn?: (prompt: ConversationItem) => void }) {
  const harness = item.harness ?? errorContext?.harness;
  const provider = providerLabel(harness) ?? errorContext?.provider;
  const sameRuntime = !item.harness || !errorContext?.harness || item.harness === errorContext.harness;
  const describeOptions = { provider, snapshot: sameRuntime ? errorContext?.snapshot : null };
  const failure = readProviderFailure(item.data);
  const described = failure ? describeFailure(failure, item.text, describeOptions) : describeError(item.text, describeOptions);
  const degraded = item.status === "degraded";
  const tone = degraded ? "fault" : described.tone;
  const transition = useMotionTransition(MOTION_DURATION.tick, MOTION_DURATION.reveal);
  const [retrying, setRetrying] = useState(false);
  const retry = () => {
    if (!retryPrompt || !onRetryTurn || retrying) return;
    setRetrying(true);
    void Promise.resolve(onRetryTurn(retryPrompt)).finally(() => setRetrying(false));
  };
  const offerRetry = !degraded && described.retry;
  return <div role="alert" data-failure-kind={degraded ? undefined : described.kind} className={`my-4 flex min-w-0 select-text gap-2.5 rounded-panel border p-3 ${ERROR_TONE_CLASS[tone]}`}>
    <motion.span
      className="mt-0.5 flex shrink-0"
      initial={{ opacity: 0, scale: 0.6 }}
      animate={{ opacity: 1, scale: 1 }}
      transition={transition}
    >
      <ErrorMark described={described} tone={tone}/>
    </motion.span>
    <div className="min-w-0 flex-1">
      <div className="flex min-w-0 items-start gap-2">
        <b className="min-w-0 flex-1 text-meta">{degraded ? item.title ?? "Unavailable history entry" : described.title}</b>
        {retryPrompt && ((onRetryTurn && offerRetry) || onEditTurn) && <div className="-my-1 -mr-1 flex shrink-0 items-center gap-0.5">
          {onRetryTurn && offerRetry && <Button disabled={retrying} loading={retrying} variant="quiet" size="2xs" aria-label="Retry the same message" tooltip="Send the same message again" onClick={retry}>
            <RotateCcw className="size-2.75" aria-hidden="true"/>
            Retry
          </Button>}
          {onEditTurn && <Button disabled={retrying} variant="quiet" size="2xs" aria-label="Edit in composer" tooltip="Put the message back in the composer to add to it" onClick={() => onEditTurn(retryPrompt)}>
            <PenLine className="size-2.75" aria-hidden="true"/>Edit
          </Button>}
        </div>}
      </div>
      <p className="mt-1 text-meta leading-relaxed break-words text-muted-foreground">{degraded ? friendlyError(item.text, "This history entry could not be read.") : described.message}</p>
      {!degraded && described.explanation && <p className="mt-1.5 border-l-2 border-border pl-2 text-meta leading-relaxed break-words text-muted-foreground">{described.explanation}</p>}
      {!degraded && described.learnMoreUrl && <LearnMoreLink url={described.learnMoreUrl}/>}
      {!degraded && described.kind === "usage-limit" && errorContext?.allowReset && (item.harness ?? errorContext.harness) === "codex" && <LimitResetOffer />}
    </div>
  </div>;
}

const ERROR_TONE_CLASS: Record<DescribedError["tone"], string> = {
  wait: "border-border bg-card text-warning",
  neutral: "border-border bg-card text-foreground",
  fault: "border-destructive/30 bg-destructive/5 text-destructive",
};

function ErrorMark({ described, tone }: { described: DescribedError; tone: DescribedError["tone"] }) {
  if (tone === "wait") return <Gauge size={14} aria-hidden="true" />;
  if (tone === "fault") return <AlertTriangle size={14} aria-hidden="true" />;
  if (described.kind === "safety") return <ShieldAlert size={14} className="text-muted-foreground" aria-hidden="true" />;
  return <Info size={14} className="text-muted-foreground" aria-hidden="true" />;
}

function LearnMoreLink({ url }: { url: string }) {
  return <a
    href={url}
    target="_blank"
    rel="noreferrer noopener"
    className="mt-1.5 inline-flex items-center gap-0.5 text-meta font-medium text-muted-foreground underline-offset-2 hover:text-foreground hover:underline focus-visible:text-foreground"
    onClick={event => { event.preventDefault(); void openExternalUrl(url); }}
  >Learn more<ArrowUpRight className="size-3" aria-hidden="true"/></a>;
}

function RetryingRow({ item }: { item: ConversationItem }) {
  const said = item.text.trim();
  return <div role="status" className="my-1 flex min-w-0 items-center gap-2 text-meta text-muted-foreground">
    <RotateCcw className="size-3 shrink-0" aria-hidden="true"/>
    <span className="min-w-0 truncate">{said && said.length <= 120 ? said : "Reconnecting to the provider"}</span>
  </div>;
}

function LimitResetOffer() {
  const { overviews, refresh } = useProviderUsageOverviews();
  const snapshot = overviews?.providers.find(provider => provider.provider === "codex");
  return snapshot ? <UsageResetRow snapshot={snapshot} onUpdated={refresh} compact /> : null;
}

function ModelChangedRow({ item }: { item: ConversationItem }) {
  const side = (harness: unknown, model: unknown) => [
    harness ? harnessLabel(String(harness)) : undefined,
    model ? modelLabel(String(model)) : undefined,
  ].filter(Boolean).join(" · ");
  const reroute = typeof item.data.fromModel === "string" && item.data.fromModel.trim().length > 0
    && typeof item.data.toModel === "string" && item.data.toModel.trim().length > 0;
  const from = reroute ? side(undefined, item.data.fromModel) : side(item.data.previousHarness, item.data.previousModel);
  const to = reroute ? side(undefined, item.data.toModel) : side(item.data.harness, item.data.model);
  const detail = reroute ? rerouteReason(item.data, from) ?? (item.text || null) : modelChangeDetail(item.data);
  return <div className="my-3 flex items-center gap-2 font-mono text-caption text-muted-foreground font-medium">
    <span className="h-px flex-1 bg-border" aria-hidden="true"/>
    <span className="flex min-w-0 shrink flex-col items-center gap-0.5 normal-case tracking-normal">
      <span className="text-center">{from && to ? `${from} → ${to}` : item.title || "Model changed"}</span>
      {detail && <span className="text-center text-muted-foreground/80">{detail}</span>}
    </span>
    <span className="h-px flex-1 bg-border" aria-hidden="true"/>
  </div>;
}

export function rerouteReason(data: Record<string, unknown>, from: string): string | null {
  if (data.reason === "highRiskCyberActivity") return "rerouted: OpenAI flagged possible high-risk cyber activity";
  if (data.reason === "refusal") {
    const category = typeof data.category === "string" && data.category ? ` (${data.category} safeguards)` : "";
    const subject = data.scope === "local" ? "a subagent's reply" : "the turn";
    return `rerouted: ${from || "the model"} declined ${subject}${category}`;
  }
  return null;
}

function compactWindow(tokens: number): string {
  return tokens >= 1_000_000 ? `${Math.round(tokens / 100_000) / 10}M` : `${Math.round(tokens / 1_000)}k`;
}

export function modelChangeDetail(data: Record<string, unknown>): string | null {
  const parts: string[] = [];
  const before = typeof data.previousWindowTokens === "number" ? data.previousWindowTokens : null;
  const after = typeof data.windowTokens === "number" ? data.windowTokens : null;
  if (!before || !after) return null;
  parts.push(before === after ? `window ${compactWindow(after)}` : `window ${compactWindow(before)} → ${compactWindow(after)}`);
  if (data.freshProviderSession === true) {
    parts.push("fresh thread");
    const carried = data.carriedContext as { summary?: unknown; decisions?: unknown; filesTouched?: unknown; links?: unknown } | undefined;
    if (carried && typeof carried === "object") {
      const pieces = [
        carried.summary ? "summary" : null,
        typeof carried.decisions === "number" && carried.decisions > 0 ? `${carried.decisions} decision${carried.decisions === 1 ? "" : "s"}` : null,
        typeof carried.filesTouched === "number" && carried.filesTouched > 0 ? `${carried.filesTouched} file${carried.filesTouched === 1 ? "" : "s"}` : null,
        typeof carried.links === "number" && carried.links > 0 ? `${carried.links} link${carried.links === 1 ? "" : "s"}` : null,
      ].filter(Boolean);
      if (pieces.length) parts.push(`carried ${pieces.join(" + ")}`);
    }
  } else if (data.returnedToThread === true) {
    const added = typeof data.addedEntries === "number" ? data.addedEntries : 0;
    parts.push(added > 0 ? `earlier thread · ${added} message${added === 1 ? "" : "s"} added` : "earlier thread");
  } else if (data.carriedThread === true) {
    parts.push("same thread · carried to this account");
  } else if (data.freshProviderSession === false) {
    parts.push("same thread");
  }
  return parts.join(" · ");
}

function isSessionStartMarker(item: ConversationItem): boolean {
  return item.type === "branch-summary" && item.text.trim() === "Session started";
}

const FOREST_LINE_FITS = 72;

function ForestLine({ item }: { item: ConversationItem }) {
  const label = item.title || (item.type === "checkpoint" || item.type === "compaction" ? "Checkpoint saved" : item.type === "context-compacted" ? "Context compacted" : "Branch summary");
  const text = item.text.trim();
  const preview = text.split("\n").map(line => line.trim()).find(Boolean);
  const expandable = !!preview && (preview !== text || preview.length > FOREST_LINE_FITS);
  const line = (open: boolean) => <>
    <span className="h-px flex-1 bg-border" aria-hidden="true"/>
    <span className="min-w-0 max-w-[80%] shrink truncate">{label}{preview ? <span className={cn(open && "group-open:hidden")}>{` · ${preview}`}</span> : null}</span>
    <span className="h-px flex-1 bg-border" aria-hidden="true"/>
  </>;
  const row = "flex min-w-0 items-center gap-2 text-caption text-faint";
  if (!expandable) return <div data-forest-line className={cn("my-1", row)}>{line(false)}</div>;
  return <details data-forest-line className="group my-1 min-w-0 [&_summary::-webkit-details-marker]:hidden">
    <summary className={cn(row, "cursor-pointer transition-colors hover:text-muted-foreground")}>{line(true)}</summary>
    <p data-forest-detail className="mx-auto mt-1.5 max-w-[80%] whitespace-pre-wrap break-words text-center text-meta leading-relaxed text-muted-foreground">{text}</p>
  </details>;
}

function ForestCard({ item, onRetryCompaction }: { item: ConversationItem; onRetryCompaction?: () => Promise<void> }) {
  const [retrying, setRetrying] = useState(false);
  const retryingRef = useRef(false);
  const [retryAccepted, setRetryAccepted] = useState(false);
  const [retryError, setRetryError] = useState<string>();
  const label = item.type === "checkpoint" ? "Checkpoint"
    : item.type === "context-compacted" ? "Context"
    : item.type === "compaction" ? "Checkpoint"
    : "Branch";
  const retryable = item.type === "compaction" && item.status === "failed" && item.data.retryable === true && !!onRetryCompaction;
  const recoveryAction = typeof item.data.recoveryAction === "string" ? item.data.recoveryAction : undefined;
  const retry = async () => {
    if (!retryable || retryingRef.current) return;
    retryingRef.current = true;
    setRetrying(true);
    setRetryError(undefined);
    try { await onRetryCompaction(); setRetryAccepted(true); }
    catch (cause) { setRetryError(friendlyError(cause, "Couldn't retry the compaction.")); }
    finally { retryingRef.current = false; setRetrying(false); }
  };
  return <div role={item.status === "failed" ? "alert" : undefined} className={`min-w-0 overflow-hidden rounded-panel border px-3 py-2.5 ${item.status === "failed" ? "border-destructive/30 bg-destructive/5" : "border-border"} ${item.type}`}>
    <header className="flex items-center gap-2 text-ui"><GitFork size={13} className="shrink-0 text-muted-foreground" aria-hidden="true" /><b className="min-w-0 truncate font-medium text-foreground">{item.title || label}</b><small className="ml-auto shrink-0 text-caption text-muted-foreground">{!item.status || item.status === "durable" ? "Saved" : item.status}</small></header>
    {item.text && <p className="mt-1 text-ui text-muted-foreground">{item.status === "failed" ? friendlyError(item.text, "Compaction failed. The original conversation history is intact.") : item.text}</p>}
    {recoveryAction && <p className="mt-1.5 text-muted-foreground text-caption leading-relaxed">{recoveryAction}</p>}
    {retryError && <p className="mt-1.5 text-destructive text-caption leading-relaxed">{retryError}</p>}
    {retryable && <div className="mt-2.5 flex justify-end">
      <Button disabled={retrying || retryAccepted} loading={retrying} variant="outline" size="sm" onClick={() => void retry()}>
        {retryAccepted ? <Check className="size-3" aria-hidden="true"/> : <RotateCcw className="size-3" aria-hidden="true"/>}
        {retryAccepted ? "Retry requested" : "Retry compaction"}
      </Button>
    </div>}
  </div>;
}

function RawEvent({ item }: { item: ConversationItem }) {
  return <details className="my-2 min-w-0 p-2 border border-border rounded-lg bg-card group [&_summary::-webkit-details-marker]:hidden">
    <summary className="flex items-center gap-1.75 cursor-pointer text-caption text-muted-foreground hover:text-foreground transition-colors"><APP_GLYPHS.terminals size={12} className="shrink-0" aria-hidden="true" /><span className="min-w-0 flex-1 truncate">{item.title || "Raw provider event"}</span><small className="shrink-0 text-muted-foreground group-open:hidden">inspect</small></summary>
    <pre className="max-h-[220px] overflow-auto mt-1.5 p-2 rounded-md border border-border bg-code font-mono text-caption whitespace-pre-wrap break-words text-muted-foreground">{JSON.stringify(item.data, null, 2)}</pre>
  </details>;
}

function RawEventGroup({ items }: { items: ConversationItem[] }) {
  return <details className="my-2 min-w-0 p-2 border border-border rounded-lg bg-card group [&_summary::-webkit-details-marker]:hidden">
    <summary className="flex items-center gap-1.75 cursor-pointer text-caption text-muted-foreground hover:text-foreground transition-colors"><APP_GLYPHS.terminals size={12} className="shrink-0" aria-hidden="true" /><span className="min-w-0 flex-1 truncate">{items.length} raw provider event{items.length === 1 ? "" : "s"}</span><small className="shrink-0 text-muted-foreground group-open:hidden">inspect</small></summary>
    <div>{items.map(item => <RawEvent key={item.key} item={item}/>)}</div>
  </details>;
}

const Reasoning = memo(function Reasoning({ item }: { item: ConversationItem }) {
  const showThinking = useContext(ShowThinking);
  const streaming = isStreamingText(item.status);
  const [open, setOpen] = useState(false);
  const text = item.text || stringList(item.data.summary);
  const { containerRef, contentRef } = useStickToBottom({
    enabled: showThinking && streaming && open,
    contentKey: text,
  });
  if (!showThinking) return null;
  const durationMs = typeof item.data.durationMs === "number" ? item.data.durationMs : undefined;
  const lines = text.split("\n").map(line => line.trim()).filter(Boolean);
  const lastLine = lines.at(-1);
  const hasText = lines.length > 0;
  const label = streaming ? "Thinking" : durationMs !== undefined ? `Thought for ${formatThoughtDuration(durationMs)}` : "Thought for a moment";
  return (
    <details
      open={open}
      onToggle={event => {
        const next = event.currentTarget.open;
        if (next !== open) setOpen(next);
      }}
      data-thinking={streaming ? "streaming" : "completed"}
      className="group my-1 min-w-0 [&_summary::-webkit-details-marker]:hidden"
    >
      <summary
        onClick={event => {
          event.preventDefault();
          if (hasText || open) setOpen(previous => !previous);
        }}
        className={cn(
          "flex min-h-8 items-center gap-2.5 text-meta text-muted-foreground transition-colors",
          hasText || open ? "cursor-pointer hover:text-foreground" : "cursor-default",
        )}
      >
        <Brain size={13} className="shrink-0 text-muted-foreground" aria-hidden="true"/>
        <span className="flex min-w-0 flex-1 items-baseline gap-2">
          <span className="shrink-0 font-medium">{label}</span>
          {lastLine && <span className="min-w-0 flex-1 truncate font-normal text-muted-foreground group-open:hidden">{lastLine}</span>}
        </span>
        <SubagentChip item={item}/>
        {(hasText || open) && (
          <ChevronRight size={12} className="ml-auto shrink-0 text-muted-foreground transition-transform group-open:rotate-90" aria-hidden="true"/>
        )}
      </summary>
      {hasText && (
        <div
          ref={containerRef}
          data-thinking-body
          className={cn(
            "max-h-48 overflow-y-auto overscroll-contain pb-2 pl-6 pr-1 data-[scrolled-from-top]:mask-t-from-85%",
            streaming ? "text-faint" : "text-muted-foreground",
          )}
        >
          <div ref={contentRef} className={streaming ? "space-y-1" : undefined}>
            {streaming
              ? lines.map((line, index) => <p key={index} className="whitespace-pre-wrap break-words text-meta leading-relaxed">{line}</p>)
              : <Markdown text={text}/>
            }
          </div>
        </div>
      )}
    </details>
  );
}, (previous, next) => sameItem(previous.item, next.item));

function PlanCard({ item }: { item: ConversationItem }) {
  return <div className="my-[14px] min-w-0 border border-border rounded-lg bg-card overflow-hidden">
    <header className="flex items-center gap-2 px-3.5 py-2.5 border-b border-border text-muted-foreground sm:px-4"><FileText size={13} className="shrink-0" aria-hidden="true" /><b className="text-meta font-medium text-foreground">{item.title || "Plan"}</b></header>
    {planSteps(item.data).map((step, index) => <div className={`min-h-[30px] flex items-center gap-2.25 py-0.5 px-3.5 text-ui sm:px-4 ${step.status === "completed" ? "text-muted-foreground line-through decoration-border" : step.status === "inProgress" ? "text-foreground" : "text-muted-foreground"}`} key={`${step.step}-${index}`}>
      {step.status === "completed" ? <Check size={12} className="flex-none text-muted-foreground" aria-hidden="true" /> : step.status === "inProgress" ? <PulseDot size={8}/> : <Circle size={8} className="flex-none text-muted-foreground" aria-hidden="true" />}
      <span className="min-w-0">{step.step}</span>
    </div>)}
  </div>;
}

type PermissionAction = { decision: ApprovalDecision; optionId?: string; label: string };

function offeredPermissionActions(data: Record<string, unknown>): PermissionAction[] {
  if (!Array.isArray(data.actions)) return [];
  return data.actions.flatMap(value => {
    if (!value || typeof value !== "object") return [];
    const action = value as Record<string, unknown>;
    const decision = action.decision;
    const label = action.label;
    if (!(["accept", "acceptForSession", "decline", "cancel"] as unknown[]).includes(decision) || typeof label !== "string") return [];
    return [{ decision: decision as ApprovalDecision, optionId: typeof action.optionId === "string" ? action.optionId : undefined, label }];
  });
}

function resolutionCopy(item: ConversationItem): string {
  const actor = typeof item.data.resolvedBy === "string" ? item.data.resolvedBy : "";
  const reason = typeof item.data.reason === "string" ? item.data.reason : "";
  const labels: Record<string, string> = {
    settling: "Applying decision",
    allowed_once: "Allowed once",
    allowed_for_session: "Allowed for this session",
    accept: "Allowed once",
    acceptForSession: "Allowed for this session",
    answered: "Answered",
    declined: "Declined",
    decline: "Declined",
    cancelled: "Cancelled",
    cancel: "Cancelled",
    failed: "Could not be delivered",
  };
  const outcome = labels[item.status ?? ""] ?? item.status ?? "Resolved";
  const verdict = [outcome, actor ? `by ${actor}` : ""].filter(Boolean).join(" ");
  const shown = item.status === "failed" ? friendlyError(reason, "") : reason;
  return shown ? `${verdict} · ${shown}` : verdict;
}

function PermissionCard({ item, onResolve }: { item: ConversationItem; onResolve: ResolvePermission }) {
  const actions = offeredPermissionActions(item.data);
  const pending = item.status === "pending";
  const settling = item.status === "settling";
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const act = async (action: PermissionAction) => {
    setBusy(action.optionId ?? action.decision);
    setError(null);
    try { await onResolve(item.eventId, action.decision, action.optionId); }
    catch (cause) { setError(friendlyError(cause, "Couldn't send your answer to the agent.")); }
    finally { setBusy(null); }
  };
  const command = typeof item.data.command === "string" && item.data.command ? item.data.command : undefined;
  const detail = item.text && item.text.trim() !== command?.trim() ? item.text : undefined;
  return <div role={pending ? "alert" : "status"} className={PANEL}>
    <header className="flex flex-wrap items-baseline gap-x-2 gap-y-1 px-3.5 pt-3 sm:px-4">
      <b className="text-ui font-semibold text-foreground">{item.title || "Permission needed"}</b>
      {pending && <small className="text-caption text-warning">waiting for you</small>}
      {settling && <SkeletonDot label="Settling" />}
    </header>
    {detail && <p className="mt-1.5 px-3.5 text-ui leading-relaxed text-muted-foreground sm:px-4">{detail}</p>}
    {command ? <code className={`mx-3.5 mt-2.5 sm:mx-4 ${WELL}`}>{command}</code> : null}
    {pending && actions.length > 0 && <div className="flex flex-wrap justify-end gap-1.75 px-3.5 py-3 sm:px-4">
      {actions.map(action => <Button
        key={`${action.optionId ?? "bridge"}:${action.decision}`}
        disabled={!!busy}
        variant={action.decision === "accept" ? "default" : "outline"} size="sm"
        loading={busy === (action.optionId ?? action.decision)}
        onClick={() => void act(action)}
      >{action.decision === "decline" ? <X className="size-3" aria-hidden="true" /> : action.decision === "accept" ? <Check className="size-3" aria-hidden="true" /> : null}{action.label}</Button>)}
    </div>}
    {pending && actions.length === 0 && <p className="px-3.5 py-3 text-meta text-muted-foreground sm:px-4">The provider offered no supported action.</p>}
    {!pending && <p className={`px-3.5 py-3 text-meta sm:px-4 ${item.status === "failed" ? "text-destructive" : "text-muted-foreground"}`}>{resolutionCopy(item)}</p>}
    {typeof item.data.failure === "string" && <p role="alert" className="px-3.5 pb-3 text-meta text-destructive sm:px-4">{friendlyError(item.data.failure, "Your answer didn't reach the agent.")}</p>}
    {error && <p role="alert" className="px-3.5 pb-3 text-meta text-destructive sm:px-4">{error}</p>}
  </div>;
}

const WRITE_MODE_WORDS: Record<string, string> = { readOnly: "read only", shared: "shared", isolated: "isolated", full: "full" };

function approvalWriteMode(value: unknown): string {
  return typeof value === "string" && value ? WRITE_MODE_WORDS[value] ?? value : "";
}

function ApprovalCard({ item, onResolve }: { item: ConversationItem; onResolve: ResolvePermission }) {
  const transition = useMotionTransition(MOTION_DURATION.tick);
  const [busy, setBusy] = useState<ApprovalDecision | null>(null);
  const [error, setError] = useState<string | null>(null);
  const pending = item.status === "pending";
  const accepted = item.status === "accept" || item.status === "acceptForSession";
  const scope = Array.isArray(item.data.requestedOwnedPaths) ? item.data.requestedOwnedPaths.map(String) : [];
  const unscoped = item.data.approvalType === "delegation_path_scope" && scope.length === 0;
  const writeMode = approvalWriteMode(item.data.writeMode);
  const role = typeof item.data.role === "string" && item.data.role ? item.data.role.replaceAll("_", " ") : "";
  const grantState = pending ? "pending" : accepted ? "accepted" : "closed";
  const grant = grantState === "closed" ? "" : grantState === "pending"
    ? (unscoped ? "Lets workers delegated in this turn write with no path limit" : "Lets workers delegated in this turn write to these paths")
    : (unscoped ? "Allowed workers delegated in this turn to write with no path limit" : "Allowed workers delegated in this turn to write to these paths");
  const requestedBy = [role && `by ${/^[aeiou]/i.test(role) ? "an" : "a"} ${role} worker`, writeMode && (role ? writeMode : `with ${writeMode} write mode`)].filter(Boolean).join(", ");
  const reason = typeof item.data.reason === "string" ? item.data.reason : "";
  const remediation = typeof item.data.remediation === "string" ? item.data.remediation : "";
  const human = reason ? humanizeApprovalReason(reason) : { title: item.title || "Approval needed", detail: undefined };
  const decisionFailed = (cause: unknown) => setError(friendlyError(cause, "Couldn't send your decision to the agent."));
  return <div className={PANEL}>
    <header className="flex flex-wrap items-baseline gap-x-2 gap-y-1 pt-3 px-3.5 sm:px-4"><b className="text-ui font-semibold text-foreground">{human.title}</b>{pending && <small className="text-warning text-caption">waiting for you</small>}</header>
    {human.detail ? <p className="mt-1.5 px-3.5 text-muted-foreground text-ui leading-relaxed sm:px-4">{human.detail}</p> : null}
    {item.data.objective ? <p className="mt-1.5 px-3.5 text-muted-foreground text-ui leading-relaxed sm:px-4">{String(item.data.objective)}</p> : null}
    {(scope.length > 0 || unscoped) && <div className="mt-2 px-3.5 sm:px-4">
      <small className="block text-muted-foreground text-caption font-medium">{grant || "Write scope"}</small>
      <code className={`mt-1 ${WELL}`}>{unscoped ? "No path limit (the worker named none)" : scope.join("\n")}</code>
      {grant && unscoped && <p className="mt-1.5 text-caption text-muted-foreground">Covers workers that name no paths. A worker that names paths gets its own request.</p>}
      {(requestedBy || grant) && <p className={cn("text-caption text-muted-foreground", grant && unscoped ? "mt-0.5" : "mt-1.5")}>{requestedBy && `Requested ${requestedBy}.`}{requestedBy && grant ? " " : ""}{grant && "Applies to any worker in this turn, whatever its role or write mode."}</p>}
    </div>}
    {!remediation && item.text && <p className="mt-1.5 px-3.5 text-ui leading-relaxed text-muted-foreground sm:px-4">{item.text}</p>}
    {item.data.command ? <code className={`mt-2.5 mx-3.5 sm:mx-4 ${WELL}`}>{String(item.data.command)}</code> : null}
    {item.data.cwd ? <small className="block pt-1.5 px-3.5 text-muted-foreground font-mono text-caption break-all sm:px-4">{String(item.data.cwd)}</small> : null}
    <AnimatePresence mode="wait" initial={false}>
      {pending
        ? <motion.div
            key="actions"
            className="flex flex-wrap justify-end gap-1.75 px-3.5 py-3 sm:px-4"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={transition}
          >
            <Button disabled={!!busy} variant="outline" size="sm" onClick={() => { setBusy("decline"); setError(null); void Promise.resolve(onResolve(item.eventId, "decline")).catch(decisionFailed).finally(() => setBusy(null)); }}><X className="size-3" aria-hidden="true" /> Decline</Button>
            {item.data.approvalType !== "delegation_path_scope" && <Button disabled={!!busy} variant="outline" size="sm" onClick={() => { setBusy("acceptForSession"); setError(null); void Promise.resolve(onResolve(item.eventId, "acceptForSession")).catch(decisionFailed).finally(() => setBusy(null)); }}>Allow for session</Button>}
            <Button disabled={!!busy} loading={busy === "accept"} size="sm" onClick={() => { setBusy("accept"); setError(null); void Promise.resolve(onResolve(item.eventId, "accept")).catch(decisionFailed).finally(() => setBusy(null)); }}><Check className="size-3" aria-hidden="true" /> Allow once</Button>
          </motion.div>
        : <motion.div
            key="resolved"
            className="flex items-center gap-1.5 px-3.5 pb-3 pt-2.5 text-muted-foreground text-meta sm:px-4"
            initial={{ opacity: 0, y: 4 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0 }}
            transition={transition}
          >{accepted ? <Check size={12} aria-hidden="true" /> : <X size={12} aria-hidden="true" />} {humanizeResolution(item.status ?? "resolved")}</motion.div>}
    </AnimatePresence>
    {(reason || remediation) && <details className="border-t border-border px-3.5 py-2 text-caption text-muted-foreground sm:px-4">
      <summary className="cursor-pointer">Policy</summary>
      {remediation && <p className="mt-1 leading-relaxed">{remediation}</p>}
      {reason && <p className="mt-2 break-all font-mono">{reason}</p>}
    </details>}
    {error && <p role="alert" className="px-3.5 pb-3 text-meta text-destructive sm:px-4">{error}</p>}
  </div>;
}

function StaleBaseCard({ item, onRefresh }: { item: ConversationItem; onRefresh?: () => Promise<void> }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [refreshed, setRefreshed] = useState(false);
  const divergence = (item.data.divergence ?? {}) as Record<string, unknown>;
  const behind = Number(divergence.behind ?? 0);
  const ahead = Number(divergence.ahead ?? 0);
  const baseRef = String(divergence.baseRef ?? "its base branch");
  const blocker = ahead > 0
    ? `This workspace has ${ahead} commit${ahead === 1 ? "" : "s"} that ${baseRef} does not, so it cannot be fast-forwarded. Rebase or merge onto ${baseRef} yourself, or keep working on the current revision.`
    : divergence.dirty === true
      ? `This workspace has uncommitted changes, so it cannot be fast-forwarded. Commit or stash them first, or keep working on the current revision.`
      : null;
  const refresh = async () => {
    if (!onRefresh) return;
    setBusy(true); setError(null);
    try { await onRefresh(); setRefreshed(true); }
    catch (cause) { setError(friendlyError(cause, `Couldn't refresh the workspace onto ${baseRef}.`)); }
    finally { setBusy(false); }
  };
  return <div role="alert" className={PANEL}>
    <header className="flex items-baseline gap-2.25 px-3.5 pt-3 sm:px-4">
      <b className="text-ui font-semibold text-foreground">{item.title || `Workspace is ${behind} commits behind ${baseRef}`}</b>
    </header>
    {item.text && <details className="mt-1 px-4 text-caption text-muted-foreground">
      <summary className="min-h-8 w-fit cursor-pointer rounded py-1.5">Details</summary>
      <p className="pb-2 leading-relaxed">{item.text}</p>
    </details>}
    {error && <p className="mt-1.5 px-3.5 text-meta leading-relaxed text-destructive sm:px-4">{error}</p>}
    {refreshed
      ? <div className="flex items-center gap-1.5 px-3.5 pb-3 pt-2.5 text-meta text-muted-foreground sm:px-4"><Check size={12} aria-hidden="true" /> Workspace refreshed onto {baseRef}</div>
      : blocker
        ? <div className="px-3.5 pb-3 pt-2.5 text-meta leading-relaxed text-muted-foreground sm:px-4">{blocker}</div>
        : <div className="flex flex-wrap items-center justify-end gap-1.75 px-3.5 py-3 sm:px-4">
            <span className="mr-auto text-meta text-muted-foreground">Or continue on the current revision.</span>
            <Button disabled={busy || !onRefresh} loading={busy} size="sm" onClick={refresh}>Refresh workspace</Button>
          </div>}
  </div>;
}

type FanOutView = {
  fanOuts: FanOuts;
  latestResult: ReadonlyMap<string, string>;
  lookup: WorkerLookup;
  readOnly: boolean;
  onOpenAgents?: () => void;
  onStopWorkers?: (childSessionIds: string[]) => Promise<void>;
};
const FanOutContext = createContext<FanOutView | null>(null);

type DelegationActions = { onOpenSession?: (sessionId: string) => void; onOpenAgent?: (childSessionId: string) => void; onRetryWorker?: (childSessionId: string) => Promise<void> };

function DelegationSlot({ item, ...actions }: { item: ConversationItem } & DelegationActions) {
  const view = useContext(FanOutContext);
  const fanOut = view?.fanOuts.byHead.get(item.key);
  const summary = useMemo(
    () => fanOut && view ? summarizeFanOut(fanOutWorkers(fanOut, view.fanOuts.blocked, view.lookup)) : undefined,
    [fanOut, view],
  );
  if (!fanOut || !summary || !view) return <DelegationRow item={item} {...actions}/>;
  const rows = fanOut.members.filter(isQuietWorkerRow).map(member => <DelegationRow key={member.key} item={member} nested {...actions}/>);
  return <>
    <FanOutCard summary={summary} rows={rows.length ? rows : undefined} readOnly={view.readOnly} onOpenAgents={view.onOpenAgents} onStopWorkers={view.onStopWorkers}/>
    {!isQuietWorkerRow(item) && <DelegationRow item={item} {...actions}/>}
  </>;
}

function DelegationRow({ item, nested = false, onOpenSession, onOpenAgent, onRetryWorker }: { item: ConversationItem; nested?: boolean } & DelegationActions) {
  const [open, setOpen] = useState(false);
  const view = useContext(FanOutContext);
  const facet = delegationFacet(item);
  const childSessionId = delegationChildSessionId(item);
  if (facet === "steered") return <SteerChip item={item} onOpenSession={onOpenSession}/>;
  if (facet === "blocked") {
    const blocked = item.data.childBlocked === true;
    const paths = Array.isArray(item.data.ownedPaths) ? item.data.ownedPaths.map(String) : [];
    if (!blocked) {
      return <div className="my-3 flex min-w-0 items-center gap-2.25 px-2 -ml-2 text-muted-foreground text-ui">
        <Check size={13} className="shrink-0" aria-hidden="true" />
        <span className="min-w-0 truncate">{item.title || "Worker approval resolved"}</span>
      </div>;
    }
    return <div className="my-3 min-w-0 rounded-panel border border-border bg-card px-3 py-2 text-xs text-muted-foreground" role="alert">
      <div className="flex items-center gap-1.5 font-medium text-warning"><AlertTriangle size={13} className="shrink-0" aria-hidden="true" /> <span className="min-w-0">{item.title || "A worker needs your approval"}</span></div>
      {item.data.objective ? <p className="mt-1">{String(item.data.objective)}</p> : null}
      {item.text && <p className="mt-1">{item.text}</p>}
      {item.data.command ? <code className={`mt-1.5 ${WELL}`}>{String(item.data.command)}</code> : null}
      {item.data.cwd ? <small className="mt-1 block font-mono text-caption break-all text-muted-foreground">{String(item.data.cwd)}</small> : null}
      {paths.length > 0 && <small className="mt-1 block font-mono text-caption break-all text-muted-foreground">write scope: {paths.join(", ")}</small>}
      {childSessionId && onOpenSession
        ? <div className="mt-2 flex flex-wrap items-center gap-2">
            <Button onClick={() => onOpenSession(childSessionId)} size="sm"><CornerDownRight className="size-3" aria-hidden="true" /> Open worker to approve</Button>
            <span className="text-muted-foreground">The worker is idle until you do.</span>
          </div>
        : <p className="mt-1 text-muted-foreground">Open the worker&apos;s conversation to allow or decline. The worker is idle until you do.</p>}
    </div>;
  }
  if (facet === "rejected") return <DelegationFailureCard item={item}/>;
  const isResult = facet === "result";
  const model = String(item.data.modelLabel ?? item.data.model ?? "");
  const effort = item.data.effort ? String(item.data.effort) : "";
  const failureCause = typeof item.data.failureCause === "string" ? item.data.failureCause : "";
  const failureClass = typeof item.data.failureClass === "string" ? item.data.failureClass : "";
  const retrySessionId = item.data.canRetry === true && typeof item.data.childSessionId === "string"
    ? item.data.childSessionId
    : undefined;
  if (isResult && failureCause) {
    return <WorkerFailureRow
      title={item.title || "Worker finished without completing"}
      summary={item.text}
      cause={failureCause}
      failureClass={failureClass}
      childSessionId={retrySessionId}
      onOpenSession={onOpenSession}
      onRetryWorker={onRetryWorker}
    />;
  }
  const runtime = isResult ? view?.lookup.runtimes?.find(candidate => candidate.sessionId === childSessionId) : undefined;
  const facts = isResult ? resultRowFacts(item, runtime, view?.latestResult.get(childSessionId ?? "") === item.key) : undefined;
  return <div className={nested ? "min-w-0" : "my-3 min-w-0"}>
    <div className="flex min-w-0 items-center gap-1 -ml-2">
      <RowButton tone="muted" className="@container flex-1" onClick={() => item.text && setOpen(value => !value)}>
        {isResult ? <CornerDownRight size={13} className="shrink-0" aria-hidden="true" /> : <GitFork size={13} className="shrink-0" aria-hidden="true" />}
        <span className={facts ? "min-w-0 shrink truncate" : "min-w-0 flex-1 overflow-hidden whitespace-nowrap text-ellipsis"}>{item.data.harnessSubagent === true ? "Subagent" : isResult ? "Worker finished" : "Delegated"}{titleAddsInfo(item, isResult) && <b className="text-muted-foreground font-medium"> · {rowTitle(item, isResult)}</b>}</span>
        {facts && <Tip label={nodeText(facts)}><span data-worker-result-facts className="min-w-[3ch] flex-1 truncate text-caption text-muted-foreground">{facts}</span></Tip>}
        {model && <em className="hidden flex-none font-mono text-caption text-muted-foreground not-italic border border-border rounded px-1.5 py-0.5 sm:@sm:inline">{model}{effort ? ` · ${effort}` : ""}</em>}
        {item.text && <ChevronRight size={12} className={`shrink-0 transition-transform ${open ? "rotate-90" : ""}`} aria-hidden="true" />}
      </RowButton>
      {childSessionId && onOpenAgent && <Button
        variant="outline"
        size="xs"
        onClick={() => onOpenAgent(childSessionId)}
        tooltip="Show this agent's chat in the Agents pane"
      ><PanelRight className="size-2.75" aria-hidden="true" /> Show in Agents</Button>}
    </div>
    {open && item.text && <div className="my-1 ml-[5px] min-w-0 pl-3.75 border-l border-border text-muted-foreground text-ui leading-relaxed"><Markdown text={item.text}/></div>}
  </div>;
}

export function resultRowFacts(item: ConversationItem, runtime: WorkerRuntimeRecord | undefined, withLists: boolean): ReactNode {
  const reported = withLists ? reportedResult(runtime?.resultStatus, runtime?.lastResult) : undefined;
  const status = typeof item.data.status === "string" && item.data.status ? item.data.status : reported?.status;
  const files = reported?.filesChanged.length ?? 0;
  const tests = reported?.tests ?? [];
  const checks = summarizeChecks(tests);
  const parts: ReactNode[] = [];
  if (status && status !== "completed") parts.push(<span key="status" className={status === "failed" ? "text-destructive" : "text-warning"}>{status.replaceAll("_", " ")}</span>);
  if (files > 0) parts.push(<span key="files">{files} file{files === 1 ? "" : "s"}</span>);
  if (checks) parts.push(<span key="tests" className={checks.tone === "failing" ? "text-destructive" : undefined}>{checks.text}</span>);
  if (parts.length === 0) return undefined;
  return parts.flatMap((part, index) => index === 0 ? [part] : [" · ", part]);
}

function nodeText(node: ReactNode): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(nodeText).join("");
  return isValidElement<{ children?: ReactNode }>(node) ? nodeText(node.props.children) : "";
}

function SteerChip({ item, onOpenSession }: { item: ConversationItem; onOpenSession?: (sessionId: string) => void }) {
  const childSessionId = delegationChildSessionId(item);
  const undelivered = item.data.steerDelivered === false;
  const queued = item.data.landed === "next_turn_boundary";
  const unnotified = item.data.orchestratorNotified === false;
  return <div className="my-3 flex min-w-0 items-center gap-2.25 px-2 -ml-2 text-ui text-muted-foreground">
    <Navigation size={12} className={cn("shrink-0", undelivered && "text-warning")} aria-hidden="true"/>
    <span className="min-w-0 flex-1 truncate">{item.title || "Worker steered"}{item.text && <span className="text-muted-foreground"> — {item.text}</span>}</span>
    {undelivered
      ? <span className="shrink-0 text-caption font-medium text-warning">NOT DELIVERED</span>
      : queued && <span className="shrink-0 text-caption font-medium text-muted-foreground">AT NEXT STEP</span>}
    {!undelivered && unnotified && <span className="shrink-0 text-caption text-muted-foreground">ORCHESTRATOR NOT TOLD</span>}
    {childSessionId && onOpenSession && <Button onClick={() => onOpenSession(childSessionId)} variant="outline" size="2xs">Open</Button>}
  </div>;
}

function DelegationFailureCard({ item }: { item: ConversationItem }) {
  const [showDetails, setShowDetails] = useState(false);
  const detailsId = useId();
  const reason = String(item.data.reason ?? item.text ?? "").trim();
  const { copied, copy } = useCopy(reason);
  const launchFailed = item.data.launchFailed === true;
  const { summary, hint } = humanizeLaunchFailure(reason);
  const step = launchFailed ? launchFailureStep(String(item.data.phase ?? "")) : -1;
  const attempt = !launchFailed && typeof item.data.attempt === "number" ? item.data.attempt : undefined;
  const status: { icon: ReactNode; text: string } = launchFailed
    ? item.data.orchestratorNotified === true
      ? { icon: <Check size={12} aria-hidden="true"/>, text: "Orchestrator notified. It won't wait for this worker." }
      : { icon: <AlertTriangle size={12} className="text-warning" aria-hidden="true"/>, text: "The orchestrator couldn't be told. Retry once the cause is fixed." }
    : item.data.willRetry === true
      ? { icon: <RotateCcw size={12} aria-hidden="true"/>, text: "Asked the orchestrator to fix and resend it." }
      : { icon: <X size={12} aria-hidden="true"/>, text: "Correction limit reached. The orchestrator won't retry on its own." };
  return <div role="alert" className={`${PANEL} my-3`}>
    <div className="flex gap-3 px-3.5 pt-3 sm:px-4">
      <span className="grid size-6 shrink-0 place-items-center rounded-full bg-warning/10 text-warning"><AlertTriangle size={13} aria-hidden="true"/></span>
      <div className="min-w-0 flex-1">
        <div className="flex min-h-6 flex-wrap items-center gap-x-2 gap-y-0.5">
          <b className="text-ui font-semibold text-foreground">{launchFailed ? "Worker didn't start" : "Delegation request rejected"}</b>
          {attempt !== undefined && <span className="text-caption text-muted-foreground">Attempt {attempt}</span>}
        </div>
        {summary && <p className="mt-0.5 text-ui leading-relaxed break-words text-foreground"><WithInlineCode text={summary}/></p>}
        {hint && <p className="mt-1 text-meta leading-relaxed break-words text-muted-foreground"><WithInlineCode text={hint}/></p>}
        {step >= 0 && <LaunchTrack failed={step}/>}
      </div>
    </div>
    <div className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-1 border-t border-border px-3.5 py-1.5 sm:px-4">
      <span className="inline-flex min-w-0 items-center gap-1.5 py-1 text-meta text-muted-foreground">{status.icon}<span className="min-w-0">{status.text}</span></span>
      {reason && <Button
        variant="quiet" size="xs"
        aria-expanded={showDetails}
        aria-controls={detailsId}
        onClick={() => setShowDetails(open => !open)}
        className="ml-auto"
      ><ChevronRight className={cn("size-3 transition-transform", showDetails && "rotate-90")} aria-hidden="true"/> Details</Button>}
    </div>
    {reason && showDetails && <div id={detailsId} className="px-3.5 pb-3 sm:px-4">
      <div className="relative">
        <code className={`${WELL} pr-20`}>{reason}</code>
        <Button
          onClick={copy}
          aria-label={copied ? "Copied" : "Copy error"}
          variant="outline" size="2xs" className="absolute right-1.5 top-1.5"
        >{copied ? <Check className="size-2.75" aria-hidden="true"/> : <Copy className="size-2.75" aria-hidden="true"/>}{copied ? "Copied" : "Copy"}</Button>
      </div>
    </div>}
  </div>;
}

function WithInlineCode({ text }: { text: string }) {
  return <>{text.split(/(`[^`]+`)/).map((part, index) => part.length > 2 && part.startsWith("`") && part.endsWith("`")
    ? <code key={index} className="rounded border border-border bg-code px-1 py-px font-mono text-caption">{part.slice(1, -1)}</code>
    : part)}</>;
}

function LaunchTrack({ failed }: { failed: number }) {
  return <ol aria-label="Launch progress" className="mt-2.5 flex min-w-0 items-center gap-1.5">
    {LAUNCH_STEPS.map((step, index) => {
      const state = index < failed ? "passed" : index === failed ? "stopped" : "not reached";
      return <li key={step} aria-current={state === "stopped" ? "step" : undefined} className="flex min-w-0 items-center gap-1.5">
        <span className={cn(
          "grid size-4 shrink-0 place-items-center rounded-full border",
          state === "passed" && "border-border bg-muted text-muted-foreground",
          state === "stopped" && "border-warning bg-warning/10 text-warning",
          state === "not reached" && "border-dashed border-border",
        )}>{state === "passed" ? <Check size={9} strokeWidth={3} aria-hidden="true"/> : state === "stopped" ? <X size={9} strokeWidth={3} aria-hidden="true"/> : null}</span>
        <span className={cn(
          "truncate text-caption",
          state === "stopped" ? "font-medium text-warning" : "text-muted-foreground",
          state === "not reached" && "opacity-60",
        )}>{step}<span className="sr-only">: {state}</span></span>
        {index < LAUNCH_STEPS.length - 1 && <span aria-hidden="true" className={cn("h-px w-3 shrink-0 sm:w-6", index < failed ? "bg-muted-foreground" : "bg-border")}/>}
      </li>;
    })}
  </ol>;
}

function WorkerFailureRow({ title, summary, cause, failureClass, childSessionId, onOpenSession, onRetryWorker }: {
  title: string;
  summary: string;
  cause: string;
  failureClass: string;
  childSessionId?: string;
  onOpenSession?: (sessionId: string) => void;
  onRetryWorker?: (childSessionId: string) => Promise<void>;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const transport = failureClass === "protocol_invalid";
  const providerLimit = failureClass === "provider_limit";
  return <div className="my-3 min-w-0 rounded-panel border border-border bg-card px-3 py-2 text-xs text-muted-foreground" role="alert">
    <div className="flex items-center gap-1.5 font-medium text-warning"><AlertTriangle size={13} className="shrink-0" aria-hidden="true" /> <span className="min-w-0">{title}</span></div>
    <p className="mt-1 text-foreground">{cause}</p>
    {transport && <p className="mt-1 text-muted-foreground">Bridge could not read this worker&apos;s result, so nothing below has been verified. Retrying would not change that on its own.</p>}
    {providerLimit && <p className="mt-1 text-muted-foreground">This provider reached its usage or rate limit rather than failing the task. Bridge routes around exhausted harnesses when an eligible alternate is available.</p>}
    {summary && <p className="mt-1.5 whitespace-pre-wrap break-words">{summary}</p>}
    <div className="mt-2 flex flex-wrap items-center gap-2">
      {childSessionId && onRetryWorker && <Button
        disabled={busy}
        loading={busy}
        onClick={() => { setBusy(true); setError(undefined); void onRetryWorker(childSessionId).catch((cause: unknown) => setError(friendlyError(cause, "Couldn't retry the task."))).finally(() => setBusy(false)); }}
        size="sm"
      ><RotateCcw className="size-3" aria-hidden="true" /> Retry this task</Button>}
      {childSessionId && onOpenSession && <Button onClick={() => onOpenSession(childSessionId)} variant="outline" size="xs"><CornerDownRight className="size-3" aria-hidden="true" /> Open the worker</Button>}
    </div>
    {error && <p className="mt-1.5 text-destructive">{error}</p>}
  </div>;
}

function titleAddsInfo(item: ConversationItem, isResult: boolean): boolean {
  const title = rowTitle(item, isResult);
  if (!title) return false;
  return isResult ? !/^worker result$/i.test(title) : true;
}

function rowTitle(item: ConversationItem, isResult: boolean): string {
  const title = (item.title ?? "").trim();
  return isResult ? title : title.replace(/^delegated to\s+/i, "");
}

function stringList(value: unknown) { return Array.isArray(value) ? value.join("\n") : ""; }
function planSteps(data: Record<string, unknown>): Array<{ step: string; status: string }> {
  return Array.isArray(data.plan) ? data.plan.filter((v): v is { step: string; status: string } => !!v && typeof v === "object" && "step" in v && "status" in v) : [];
}
