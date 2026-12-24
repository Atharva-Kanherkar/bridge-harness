import { recordStreamCommit, recordStreamPaintProxy } from "../streamTiming";
import { Component, createContext, isValidElement, memo, useCallback, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { flushSync } from "react-dom";
import { AnimatePresence, motion, useReducedMotion } from "framer-motion";
import { AlertTriangle, AppWindow, ArrowDown, ArrowUpRight, BookmarkPlus, Brain, Check, ChevronDown, ChevronRight, Circle, Copy, CornerDownRight, FileText, Gauge, GitFork, Info, Navigation, PanelRight, PenLine, Reply, RotateCcw, ShieldAlert, X } from "lucide-react";
import { APP_GLYPHS } from "../apps/registry";
import { alignTurns, answeredPending, attachedWindowLabels, attachmentUris, compactionInFlight, delegationChildSessionId, deliveryNotes, delegationFacet, foldWorkerDelegations, foldHarnessSubagents, isToolItem, mergeConversationProjections, projectActiveProcesses, projectSessionConversation, sameItem, sameItems, subagentLabel, subagentSource, toolCallDisplay, type ConversationItem, type DeliveryNote, type PendingMessage, type Rendered, type ToolVerb } from "../conversation";
import { isToolLive } from "../transcript/toolCall";
import { LAUNCH_STEPS, humanizeApprovalReason, humanizeCheckKind, humanizeCheckStatus, humanizeLaunchFailure, humanizeResolution, launchFailureStep } from "../humanize";
import { projectGreetingLines, welcomeHeadline, type GreetingPart } from "../greetings";
import { StreamingGreeting } from "./StreamingGreeting";
import { InterruptedMarker, isInterrupted, type CutOffReview } from "./InterruptedMarker";
import type { AutoSandboxSetup, AgentEvent, ApprovalDecision, CompletionSummary, ContinuationFidelity, Session, SessionEntry, SessionStartupPhase, WorkerRepositoryBinding } from "../types";
import { latestUsageSnapshot, type UsageSnapshot } from "../usage";
import { describeError, describeFailure, friendlyError, type DescribedError } from "../errors";
import { failedTurn } from "../failedTurn";
import { foldRepeatedFailures, readProviderFailure } from "../providerFailure";
import { looksLikeDiff } from "./highlight";
import { useTranscriptWindow } from "./transcriptWindow";
import { DEFAULT_ROW_GAP, blockExtents, initialWindow, lastTranscriptViewport, noteTranscriptLayout, planWindow, rowHeights, transcriptLayoutSeen, windowParts, type WindowRange } from "./transcriptVirtual";
import { PatchView } from "./DiffView";
import { CopyButton, FileLinkContext, Markdown, MentionText, parseFileRef, useCopy, type FileLinks } from "./Markdown";
import { ReplyQuoteCard } from "./ReplyContext";
import { parseReplyPrompt, replyCopyText, type ReplyTarget } from "../replyTo";
import { HtmlRenderCall } from "./HtmlRenderCall";
import { FrameActionsContext } from "../mcp-apps/frameActions";
import { RunInTerminalContext, type RunInTerminal } from "./RunInTerminal";
import { PersonalAppDraftCall } from "./PersonalAppDraftCall";
import { ThemeDraftCall } from "./ThemeDraftCall";
import { isPersonalAppItem } from "../transcript/personalApp";
import { isThemeDraftItem } from "../transcript/themeDraft";
import { trials } from "../themes/trying";
import { isHtmlRenderItem } from "../transcript/htmlRender";
import { OutgoingCard } from "./OutgoingCard";
import { isOutgoingItem } from "../transcript/outgoing";
import { agentSharingApprovalId } from "../transcript/agentArtifactChange";
import { AgentSharingCard } from "./AgentSharingCard";
import { OrgChangeCard } from "./OrgChangeCard";
import { orgChangeApprovalId } from "../transcript/orgChange";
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
import { MOTION_DURATION, useEntrance, useMotionStagger, useMotionTransition } from "../motion";
import { bridgeApi } from "../api";
import { SelectionActions } from "./SelectionActions";
import { computeTurnLiveState, openTurnStartedAt, REPLY_PAUSED_AFTER_MS, turnWentQuiet, type TurnLiveInput, type TurnLiveView } from "../startupNarration";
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
import type { LoadSandbox } from "./AutoSandboxChoice";
import { PromptMutationApprovalCard } from "./PromptMutationApprovalCard";
import { QuestionCard, type ResolveQuestion } from "./QuestionCard";
import { useProviderUsageOverviews } from "./UsageDot";
import { UsageResetRow } from "./UsageResetRow";
import { MarkedReview, TurnChangesCard, TurnEndBlock, TurnLine } from "./TurnChangesCard";
import { describeTurnEnds, keepStable as keepStableTurnEnds, type TurnEnd } from "../turnChanges";
import { keepStable, keepStableBlocks, sameRendered, transcriptBlocks, type TranscriptBlock } from "../transcript/blocks";
import type { InteractionResolutionResult, SessionEntryWindowSummary } from "../protocol/generated/protocol";
import type { EarlierHistory } from "../earlierHistory";
import { createLiveReducer } from "../transcript/incremental";
import { createGrouper } from "../transcript/grouping";
import { useNow } from "../useNow";
import { useLatest } from "../useLatest";
import { useResetOnChange } from "../useResetOnChange";
import { READING_FROM, chatViewState } from "../chatViewState";
import { fitHeight, imageSize } from "../imageSize";

/** What the transcript needs to page in history past the snapshot window. */
export type EarlierHistoryControl = Pick<EarlierHistory, "available" | "loading" | "failed" | "load">;

type ResolvePermission = (eventId: number, decision: ApprovalDecision, optionId?: string) => Promise<InteractionResolutionResult | void> | void;

// React warns when a layout effect is reached by `react-dom/server`. The effect
// is still layout-only on the client, where the transcript actually lives.
const useIsomorphicLayoutEffect = typeof window === "undefined" ? useEffect : useLayoutEffect;

function providerLabel(harness?: string | null): string | undefined {
  return harness ? harnessLabel(harness) : undefined;
}

/**
 * What the pane knows about the session an error row sits in: its current
 * runtime and that runtime's usage meter. Both are fallbacks — see `ErrorCard`
 * for why a row's own runtime wins.
 */
interface ErrorContext {
  harness?: string;
  provider?: string;
  snapshot: UsageSnapshot | null;
  allowReset?: boolean;
}

// A conversation of prose messages, live tool-call cards, clickable thinking,
// and a turn's tool work folded into one activity group that expands into
// per-action rows. The folding rules themselves are pure data and live in
// `transcript/grouping.ts`; this file only draws what they decide.

/* ── Shared surfaces ─────────────────────────────────────────────────────
   Chrome is achromatic and elevation is a lightness ladder, so an alert is a
   plain card wearing a colored tick rather than a tinted panel. A full wash is
   held back for genuine failures. */

/// The user's turn is the only bubble in the transcript; the agent answers
/// straight onto the canvas. That asymmetry is what carries the hierarchy.
///
/// The entrance used to live here as `chat-message-enter`. It now belongs to the
/// `TranscriptRow` wrapper: a CSS animation replays on every remount and cannot
/// be told "only the row that just arrived", which is exactly what a transcript
/// needs.
const BUBBLE = "ml-auto w-fit max-w-[85%] select-text whitespace-pre-wrap break-words rounded-bubble border border-border bg-bubble px-4 py-2.5 text-message text-foreground";
/// Transcript-level notice: a quiet card that reads as a margin note.
const NOTICE = "mb-4 rounded-panel border border-border bg-card px-3 py-2 text-xs text-muted-foreground";
/// A decision the user has to make — approvals, adoptions, stale bases.
const PANEL = "min-w-0 overflow-hidden wrap-anywhere rounded-panel border border-border bg-card";
/// The same card when the news is a failure: a red outline and wash instead of
/// the neutral border. Separate rather than layered on PANEL, because two
/// border colours on one element leave the winner to stylesheet order.
const PANEL_FAILED = "min-w-0 overflow-hidden wrap-anywhere rounded-panel border border-destructive/30 bg-destructive/5";
/// Verbatim text — paths, commands, diffstats — sits in an inset code well.
const WELL = "block select-text rounded-md border border-border bg-code px-2.5 py-2 font-mono text-meta leading-relaxed whitespace-pre-wrap break-words overflow-x-auto text-foreground";

/* ── Transcript motion ───────────────────────────────────────────────────
   Three moves, and only three: a row arriving rises 6px into place, a
   disclosure body animates its own height rather than snapping, and a status
   glyph is swapped rather than replaced. Everything is duration-collapsed under
   reduced motion by `useMotionTransition`. */

/// One row of the transcript. Lives under an `AnimatePresence initial={false}`,
/// so a row present on the first render appears without animating and only the
/// rows that actually arrive later rise in — switching sessions must not replay
/// the whole history.
function TranscriptRow({ tone = "quiet", className, id, entryId, anchorEntryId, rowKey, instant = false, isMessage = false, children }: {
  tone?: "quiet" | "alert";
  className?: string;
  id?: string;
  entryId?: string;
  /** The entry a reader on this row is reading, for a row that is not one
   *  entry (a group): history retention keeps from it. Not an owner, so
   *  selection actions never attribute the row's text to it. */
  anchorEntryId?: string;
  /** The row's transcript key: what a remembered reading position points at. */
  rowKey?: string;
  /** Mount in place without an entrance animation: the row was already part of
   *  the conversation, it just arrived from a hydration slice. */
  instant?: boolean;
  /** Words, and not a card. A theme's CSS styles these only: what asks for
   *  something always looks like Bridge (src/themes/css.ts). */
  isMessage?: boolean;
  children: ReactNode;
}) {
  // An error has further to travel than an ordinary row: the extra 6px and the
  // slightly longer settle are what make it read as an interruption without
  // resorting to a shake, which this design system would wear badly.
  const alert = tone === "alert";
  const enter = useEntrance();
  const transition = useMotionTransition(alert ? MOTION_DURATION.reveal * 1.5 : MOTION_DURATION.reveal);
  return (
    <motion.div
      id={id}
      data-entry-id={entryId}
      data-anchor-entry={anchorEntryId}
      data-row-key={rowKey}
      data-own-look={isMessage ? undefined : ""}
      className={className}
      initial={instant ? false : enter({ opacity: 0, y: alert ? 12 : 6 })}
      animate={{ opacity: 1, y: 0 }}
      exit={{ opacity: 0, y: -4 }}
      transition={transition}
    >
      {children}
    </motion.div>
  );
}

/// A disclosure body that animates its own height open and closed.
///
/// The one thing CSS genuinely cannot do here: `height: auto` is not an
/// animatable value, so tool output and activity groups used to snap.
function Disclosure({ open, className, children }: { open: boolean; className?: string; children: ReactNode }) {
  const enter = useEntrance();
  const transition = useMotionTransition();
  return (
    <AnimatePresence initial={false}>
      {open && (
        <motion.div
          className={cn("overflow-hidden", className)}
          initial={enter({ height: 0, opacity: 0 })}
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

/// The one glyph that says what a tool call is doing right now.
///
/// Swapped through `AnimatePresence mode="wait"` so a run finishing reads as the
/// spinner giving way to the tick, rather than one glyph being overwritten by
/// another between two frames.
function StatusGlyph({ live, failed, succeeded }: { live: boolean; failed: boolean; succeeded: boolean }) {
  const enter = useEntrance();
  const transition = useMotionTransition(MOTION_DURATION.tick);
  const state = live ? "live" : failed ? "failed" : succeeded ? "ok" : "idle";
  return (
    <AnimatePresence mode="wait" initial={false}>
      {state !== "idle" && (
        <motion.span
          key={state}
          className="flex shrink-0 items-center"
          initial={enter({ opacity: 0, scale: 0.7 })}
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

/* ── Tool-call presentation ─────────────────────────────────────────────── */

/// What a collapsed run says it did, in the order the work reads: commands
/// first, then the files it looked at, then the files it changed. This is the
/// only description of a hundred steps most readers will ever want, so it
/// names them by verb and count rather than by a step total alone.
function summarize(items: ConversationItem[], live: boolean): string {
  const counts: Record<ToolVerb, number> = { edit: 0, read: 0, run: 0, search: 0, tool: 0 };
  // A web search and a code search share a verb but not a sentence: `rg` in
  // the repo is not "searching the web".
  let web = 0;
  const counted = new Set<string>();
  // "Edited 4 files" names files, not calls: a file edited twice is one file,
  // the way the turn's changes card counts it. A call without a path still
  // counts on its own.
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

/// A harness-spawned nested subagent's detail: which agent was named, what it
/// was asked, and what it returned. The row label already says
/// Delegating/Delegated <description>; this is the inspectable half — the
/// prompt the parent sent in, then the result — so a minutes-long subagent is
/// not one pulse with nothing under it. Keyed off the normalized subagent
/// facet, never off which harness produced the call.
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

/// One band of the subagent card: a labelled, copyable block. Prompts are
/// rendered as Markdown because they are instructions; results are kept
/// preformatted so tool output, JSON and logs stay exact.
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

/// One tool call in three layers: a glanceable summary row, the body it opens
/// into, and — for a patch — the remaining hunks one more click away.
///
/// An edit opens itself. The transcript used to make a diff something you had to
/// go looking for twice — expand the group, then expand the row — and even then
/// the patch was sliced to its last 8,000 characters, which cut hunks in half
/// and left the gutter lying about line numbers. What the model wrote is the
/// most important thing on the screen, so it is what the row shows by default.
/// Marks a row as a subagent's work. Achromatic, like the rest of the chrome:
/// the point is attribution, not emphasis. The full task title travels in the
/// tooltip so the label can stay one word.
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

/// Where a check run stands. Failed is any of the three ways a run can say so:
/// its status, a nonzero exit, or output that reports failures under a zero exit.
///
/// A check cannot still be `running` after its turn ended. The item keeps the
/// status the provider left it with, and that is a true fact about the wire,
/// but the row must not keep claiming live work the model is no longer doing:
/// it reads as `pending`, the state that claims nothing.
function checkState(call: ReturnType<typeof toolCallDisplay>, turnActive: boolean, runtimeActive: boolean): CheckState {
  if (call.status === "running") return isToolLive(call, turnActive, runtimeActive) ? "running" : "pending";
  if (call.status === "failed" || (call.exitCode !== undefined && call.exitCode !== 0) || call.check?.failures) return "failed";
  return call.status === "completed" ? "passed" : "pending";
}

/// The same vocabulary the Verifying card uses for its checks: a tick, an X,
/// a spinner in the waiting tone, or an open circle, and a word to match.
const CHECK_STATE: Record<CheckState, { word: string; tone: string }> = {
  running: { word: "Running", tone: "text-warning" },
  passed: { word: "Passed", tone: "text-success" },
  failed: { word: "Failed", tone: "text-destructive" },
  pending: { word: "Pending", tone: "text-muted-foreground" },
};

function CheckGlyph({ state }: { state: CheckState }) {
  const enter = useEntrance();
  const transition = useMotionTransition(MOTION_DURATION.tick);
  return <AnimatePresence mode="wait" initial={false}>
    <motion.span key={state} className="flex size-3 shrink-0 items-center justify-center" initial={enter({ opacity: 0, scale: 0.7 })} animate={{ opacity: 1, scale: 1 }} exit={{ opacity: 0, scale: 0.7 }} transition={transition} aria-hidden="true">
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
  // A call can report itself running forever: the provider may never send its
  // completion, or the turn may be stopped mid-call. Once the turn is over the
  // row stops claiming to run, without rewriting what the wire said.
  const live = isToolLive(call, turnActive, runtimeActive);
  // A call the turn ended without an answer for did neither thing its verb says.
  const unsettled = call.status === "running" && !live;
  const failed = failedCall(item);
  // The patch of a failed edit is what was tried; its output says why not.
  const refusal = failed && call.patch && call.output && !looksLikeDiff(call.output) ? call.output : undefined;
  const body = call.patch ? "patch" : call.subagent ? "subagent" : call.command ? "command" : call.verb === "run" && call.output ? "terminal" : call.output ? "output" : null;
  // `null` is "nobody has decided yet", which is not the same as closed: a patch
  // arriving mid-stream should still open the row, while a reader who collapsed
  // one keeps it collapsed.
  const [toggled, setToggled] = useRemembered<boolean | null>(`row:${item.key}`, null);
  const open = (toggled ?? !!call.patch) && !!body;
  const check = call.check && call.command ? { ...call.check, state: checkState(call, turnActive, runtimeActive) } : undefined;
  // What the call was for, in the harness's own words when it gave any; else
  // what Bridge read off the call. A check is named by the command it ran.
  const label = check ? call.command! : call.statusLabel ? `${call.statusLabel}: ${call.target ?? item.title ?? "task"}` : call.intent ?? (unsettled ? `Did not finish: ${call.target ?? (item.title || "tool call")}` : `${live ? call.doing : call.done}${call.target ? ` ${call.target}` : ""}`);
  // The command itself trails the title, muted, unless the title already is it.
  const suffix = !check && call.command && !label.includes(call.command) ? call.command : undefined;
  // A shell row names its path inside the command; a second label would repeat it.
  const path = call.path && call.path !== call.target && !suffix ? call.path : undefined;
  // The filename is already in the action label. Only its parent earns a
  // second label; the link and tooltip retain the complete path.
  const directory = path ? path.slice(0, Math.max(0, path.lastIndexOf("/"))) || "Workspace" : undefined;
  // A path the workspace recognises is a link into the Code pane. It has to be
  // a sibling of the expand control, not a child — buttons do not nest.
  const links = useContext(FileLinkContext);
  const fileRef = path && (call.verb === "edit" || call.verb === "read") ? parseFileRef(path, links) : undefined;
  return (
    // No `initial`/`animate` of its own: the row inherits both from the group
    // that reveals it, which is what produces the stagger.
    <motion.div className="min-w-0" variants={ROW_VARIANTS}>
      <div data-tool-row className="min-w-0 overflow-hidden">
        <div
          className={cn(
            "group/row flex min-h-7 w-full min-w-0 items-center gap-2 rounded-md px-1.5 text-meta text-muted-foreground transition-colors",
            body && "hover:bg-accent/50",
          )}
        >
          {/* A row with nothing to unfold stays a button, out of the tab
              order, rather than a faded disabled one. */}
          <Tip label={suffix ? `${label}\n${suffix}` : label}><RowButton
            size="bare"
            tone="plain"
            className={suffix ? "min-h-8 flex-1" : "min-h-8 w-auto"}
            tabIndex={body ? undefined : -1}
            aria-expanded={body ? open : undefined}
            onClick={() => body && setToggled(!open)}
          ><span className="flex min-w-0 flex-1 items-center gap-2 text-meta">
            {check ? <>
              {/* A check reads like a Verifying row: state, the command as typed,
                  what kind of check it is, and what the output said. */}
              <CheckGlyph state={check.state}/>
              <span data-check={check.kind} className="truncate font-mono text-meta text-foreground">{label}</span>
              <span className="shrink-0 text-muted-foreground">{CHECK_LABEL[check.kind]}</span>
              {check.summary && <span className="hidden truncate font-mono text-caption leading-5 text-faint sm:inline">{check.summary}</span>}
            </> : <>
              <span className="shrink-0 text-muted-foreground" aria-hidden="true">{toolIcon(call)}</span>
              <span data-tool-title className={cn("truncate", (live || open) && "text-foreground")}>{label}</span>
              {call.effect && <EffectChip effect={call.effect} className="hidden sm:inline-flex"/>}
              {/* Zero basis, so the command gives up room before the title does. */}
              {suffix && <span data-tool-command className="hidden min-w-0 flex-1 truncate font-mono text-caption text-faint sm:block">{suffix}</span>}
            </>}
            <SubagentChip item={item}/>
          </span></RowButton></Tip>
          {/* flex-1 from a zero basis, so the path gives up room before the label does. */}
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
            aria-expanded={body ? open : undefined}
            onClick={() => body && setToggled(!open)}
          >
            {call.verb === "edit" && call.additions !== undefined && (
              <span><b className="font-medium text-success">+{call.additions}</b> <b className="font-medium text-destructive">−{call.deletions ?? 0}</b></span>
            )}
            {call.durationMs !== undefined && <span className="text-muted-foreground">{formatThoughtDuration(call.durationMs)}</span>}
            {check && <span className={cn("text-caption", CHECK_STATE[check.state].tone)}>{call.statusLabel ?? CHECK_STATE[check.state].word}</span>}
            {/* Only what needs a look earns a glyph: running, or failed. A tick
                on every settled row was noise the eye had to skip. */}
            {!check && (live || failed) && <StatusGlyph live={live} failed={failed} succeeded={false}/>}
            {body && <ChevronRight size={12} className={cn("text-muted-foreground transition-transform", open && "rotate-90")} aria-hidden="true"/>}
          </Button>
        </div>
        <Disclosure open={open} className="my-1 ml-6 rounded-lg border border-border/60">
          {refusal && <CappedOutput text={refusal} className="max-h-40 overflow-auto whitespace-pre-wrap break-words bg-code px-3.5 py-2.5 font-mono text-meta leading-relaxed text-destructive"/>}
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

/// A run short enough to take in at a glance opens itself when it carries a
/// patch when the reader enables automatic edit expansion. Past this the run
/// is a flood, and a flood that opens itself is the defect this bound exists
/// to prevent.
const SELF_OPENING_STEPS = 3;

/// A turn's tool work as one row: what it did, how many steps it took, and —
/// only if the reader asks — every call in order.
///
/// Collapsed by default, and it stays that way when the run finishes. The old
/// behaviour latched a group open the moment it was ever live, which is
/// pleasant for a three-step turn and unusable for a hundred-step one: the
/// reader came back to a wall of a hundred open cards and no turn. Live, the
/// group names the step running right now, which is the one thing worth
/// watching; finished, it is a single line. A click is what opens it, and that
/// click sticks — through the rest of the run and past the moment it ends.
///
/// A settled run that failed opens on its failures: the reader clicking
/// "needs the agent" wants the broken step, not the ninety-nine that were
/// fine. "Show all" reveals the whole timeline from there.
function currentCallTitle(call: ReturnType<typeof toolCallDisplay>): string {
  return call.passive ? `Watching${call.target ? ` ${call.target}` : ""}` : call.intent ?? `${call.doing}${call.target ? ` ${call.target}` : ""}`;
}

const NOW_CARD_DELAY_MS = 350;

const ActivityGroup = memo(function ActivityGroup({ items, turnActive, openRun = false, autoExpandEditActivity }: { items: ConversationItem[]; turnActive: boolean; openRun?: boolean; autoExpandEditActivity: boolean }) {
  const runtimeActive = useContext(RuntimeActive);
  const tools = useMemo(() => items.filter(isToolItem), [items]);
  // Live is a claim about the *work*, not about the transcript. A thought left
  // streaming by a provider that never settles it must not keep a finished run
  // spinning forever, and neither must a tool call whose completion never
  // arrived: the turn is the outer bound of both.
  const live = tools.some(item => isToolLive(toolCallDisplay(item), turnActive, runtimeActive));
  // Keep an open trailing run in Working mode across mid-turn thinking gaps so
  // it does not flip to "Worked for 1s" and back between tool bursts.
  const active = live || openRun;
  const watching = live && tools.filter(item => isToolLive(toolCallDisplay(item), turnActive, runtimeActive)).every(item => toolCallDisplay(item).passive);
  // A failed call is the agent's work, not the reader's. The marker names who
  // has to act instead of raising a human-attention alarm over a failure the
  // orchestrator exists to absorb.
  const needsAgent = tools.some(failedCall);
  // The checks this run made, shown even while the group is folded: the latest
  // run of each distinct command, newest last, at most four. A model that runs
  // the suite ten times has one result worth reading, the last one.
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
  // `null` is "nobody has decided yet", which is not the same as closed. Kept
  // per chat, so a return finds the groups the reader opened still open.
  const groupKey = items[0]?.key ?? "";
  const [toggled, setToggled] = useRemembered<boolean | null>(`group:${groupKey}`, null);
  // What the reader asked to see when they opened a failed run: the failures
  // alone, until "Show all" says otherwise.
  const [failuresOnly, setFailuresOnly] = useRemembered(`failures:${groupKey}`, false);
  const expanded = toggled ?? (autoExpandEditActivity && glance);
  const failedItems = useMemo(() => items.filter(item => isToolItem(item) && failedCall(item)), [items]);
  // A live run is never failure-only: the reader opened it to watch the work.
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
  const enter = useEntrance();
  // Rows revealed together arrive one after another at the same 40ms cadence the
  // CSS entrance used, so an expanding group unfolds instead of appearing whole.
  const stagger = useMotionStagger();
  // One collapsed line for the whole run: the summary, then a mono step count on
  // the right. The count is the number of tool calls folded away, faint because
  // it is a measure of the work rather than the work itself.
  const stepCount = new Set(tools.map(item => toolCallDisplay(item).sourceCallId ?? item.identity ?? item.key)).size;
  // What the run is doing right now, for a reader watching it work. One line,
  // not the whole timeline: the point of collapsing is that the tail is where
  // the news is.
  const currentItem = [...tools].reverse().find(item => isToolLive(toolCallDisplay(item), turnActive, runtimeActive));
  const current = currentItem ? toolCallDisplay(currentItem) : undefined;
  const progress = current?.progress ?? [...tools].reverse().map(toolCallDisplay).find(call => call.progress)?.progress;
  // Delay NowCard expansion for silent sub-second tool calls (like 250ms file
  // reads) so they do not flash an 80px card in and out; calls that already
  // have output, progress, or a plan show immediately.
  const currentKey = currentItem?.key;
  const immediateNowCard = !!current && (Boolean(current.output?.trim()) || Boolean(current.progress) || latestPlan(items).length > 0);
  const [delayedNowKey, setDelayedNowKey] = useState<string | null>(null);
  useEffect(() => {
    if (!currentKey || immediateNowCard) return;
    const id = window.setTimeout(() => setDelayedNowKey(currentKey), NOW_CARD_DELAY_MS);
    return () => window.clearTimeout(id);
  }, [currentKey, immediateNowCard]);
  const showNowCard = !!currentItem && !!current && !current.check && !expanded && (immediateNowCard || delayedNowKey === currentKey);
  // Wall-clock the run occupied, not the sum of call durations: overlapping
  // tool calls would otherwise be counted twice. Each item contributes the
  // window [start, start+duration]; the trailer reports the union's span, which
  // also folds in the reasoning gaps between calls. Falls back to nothing when
  // the projection carries no timestamps, rather than showing a wrong number.
  const spans = tools
    .map(item => {
      const start = item.createdAt ? Date.parse(item.createdAt) : NaN;
      return { start, end: start + (toolCallDisplay(item).durationMs ?? 0) };
    })
    .filter(span => Number.isFinite(span.start));
  const workedMs = spans.length ? Math.max(...spans.map(s => s.end)) - Math.min(...spans.map(s => s.start)) : 0;
  const summary = summarize(items, live);
  // While NowCard waits out the 350ms burst delay for a silent tool call,
  // show the active call's title beside the summary on the single header line
  // (zero extra height, immediate visibility of what is running).
  const inlineCallTitle = current && !current.check && !expanded && !showNowCard ? currentCallTitle(current) : undefined;
  // One faint line, Codex-style: how long the run took, then what it did. With
  // no timestamps the summary is the headline rather than a wrong duration.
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
        <span className={headline === summary ? "min-w-0 truncate" : "shrink-0"}>{headline}</span>
        {!active && needsAgent && <span className="shrink-0 text-destructive">· needs the agent</span>}
        {headline !== summary && <span className="min-w-0 truncate text-meta text-faint">{summary}</span>}
        {inlineCallTitle && inlineCallTitle !== summary && <span className="min-w-0 truncate text-meta text-faint">· {inlineCallTitle}</span>}
        <span className="sr-only">{stepCount} step{stepCount === 1 ? "" : "s"}</span>
        <ChevronDown size={13} className={cn("shrink-0 text-faint transition-transform", expanded && "rotate-180")} aria-hidden="true"/>
      </RowButton></Tip>
      {/* Collapsed and still working: the step running right now, and nothing
          else. A reader watching a run wants the head of it, not its history. */}
      {checks.length > 0 && !expanded && <div data-check-list className="grid min-w-0 gap-px">
        {checks.map(item => <ActionRow key={item.key} item={item} turnActive={turnActive}/>)}
      </div>}
      {showNowCard && <NowCard item={currentItem} items={items}/>}
      {!expanded && progress && <p role="status" className="truncate px-1.5 pb-1 text-meta text-muted-foreground">{progress}</p>}
      <Disclosure open={expanded}>
        <motion.div
          className="grid min-w-0 gap-px pb-1"
          initial={enter("hidden")}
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
  // The reducer rebuilds every item on every fold, so reference equality would
  // never hold and a live turn would re-render all hundred rows on every 50ms
  // flush. The signature says which rows a frame actually touched.
}, (previous, next) => previous.turnActive === next.turnActive && previous.openRun === next.openRun && previous.autoExpandEditActivity === next.autoExpandEditActivity && sameItems(previous.items, next.items));

type NowStep = { step: string; state: "done" | "active" | "pending" };

function stepState(status: unknown): NowStep["state"] {
  const word = String(status ?? "").toLowerCase().replace(/[_\s-]/g, "");
  if (word === "completed" || word === "complete" || word === "done") return "done";
  if (word === "inprogress" || word === "active" || word === "running") return "active";
  return "pending";
}

/// The plan a live run is working through: the newest plan update in it, or
/// the newest TodoWrite a Claude or OpenCode turn kept its tasks in.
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

/// The newest few lines a running command has printed, blank lines dropped.
function outputTail(output: string | undefined, lines = 3): string[] {
  if (!output) return [];
  return output.slice(-4000).split("\n").map(line => line.trimEnd()).filter(Boolean).slice(-lines);
}

/// Seconds since a call started, ticking once a second while it is on screen.
function Elapsed({ since, className }: { since: number; className?: string }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, []);
  return <span className={className}>{formatThoughtDuration(Math.max(0, now - since))}</span>;
}

const SHOWN_PLAN_STEPS = 6;

/// What a live run is doing right now, and where it is in its plan. The
/// folded group's one-line current step, grown into the card a reader
/// watching the work actually wants: the call in the harness's words, how long
/// it has been running, the newest output, and the plan around it.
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

/// Variants an `ActionRow` inherits from the group that reveals it. Declared
/// once so the stagger and the row agree on what "hidden" means.
const ROW_VARIANTS = {
  hidden: { opacity: 0, y: 4 },
  shown: { opacity: 1, y: 0 },
};

/* ── Cold-start narration ─────────────────────────────────────────────────
   A self-contained status row: it subscribes to `session-startup` for its own
   session id and drives its own elapsed clock, so it needs nothing from
   `App.tsx` beyond the props this component already takes. */

/// What the transcript knows about the open turn without reading a clock.
type TurnSignals = Pick<TurnLiveInput, "hasPendingWork" | "stopping" | "switchingToLabel" | "compactingSince" | "waitingForUser" | "streamingThought" | "runningTool" | "streamingReply" | "hiddenWork">;

/// Ties the pure turn-live state machine in `startupNarration.ts` to the live
/// `session-startup` subscription and a tick clock.
function useTurnLiveState({ sessionId, signals, replyPaused, turnStartedAt, now }: {
  sessionId?: string;
  signals: TurnSignals;
  replyPaused: boolean;
  turnStartedAt: number | null;
  now: number;
}): TurnLiveView {
  const reducedMotion = useReducedMotion() ?? false;
  const [phase, setPhase] = useState<SessionStartupPhase | null>(null);
  const [seenAt, setSeenAt] = useState<number | null>(null);
  // Work already under way when the chat opened began before this view saw it.
  const [joined, setJoined] = useState(signals.hasPendingWork);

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

  // A model switch runs with no pending message, so it starts the clock too.
  const timing = signals.hasPendingWork || !!signals.switchingToLabel;
  useResetOnChange([timing], () => {
    if (timing) return;
    setSeenAt(null);
    setPhase(null);
    setJoined(false);
  });
  // Stamping when work began reads the wall clock, which render must not.
  useEffect(() => {
    // oxlint-disable-next-line react/set-state-in-effect -- records the moment work began; the clock is read after commit
    if (timing) setSeenAt(value => value ?? Date.now());
  }, [timing]);

  const startedAt = joined && turnStartedAt !== null ? Math.min(turnStartedAt, seenAt ?? turnStartedAt) : seenAt;
  return computeTurnLiveState({ ...signals, replyPaused, latestPhase: phase, startedAt, now, reducedMotion });
}

/// Whether the streaming reply has stood still for a moment. `growth` changes
/// with every character that lands, and is null while no reply is streaming.
function useReplyPaused(growth: string | null): boolean {
  const [paused, setPaused] = useState(false);
  useResetOnChange([growth], () => setPaused(false));
  useEffect(() => {
    if (growth === null) return;
    const timer = setTimeout(() => setPaused(true), REPLY_PAUSED_AFTER_MS);
    return () => clearTimeout(timer);
  }, [growth]);
  return paused;
}

/// When the open turn last fell silent, or null while it is not silent. A chat
/// opened mid-silence counts from the opening.
function useSilentSince(silent: boolean): number | null {
  const [since, setSince] = useState<number | null>(null);
  useResetOnChange([silent], () => setSince(null));
  // Stamping the moment reads the wall clock, which render must not.
  useEffect(() => {
    // oxlint-disable-next-line react/set-state-in-effect -- records the moment the turn fell silent; the clock is read after commit
    if (silent) setSince(Date.now());
  }, [silent]);
  return since;
}

/// The last answer as of when the chat was last at rest, held through a run.
/// Undefined for a chat opened mid-run: nothing in it was seen to settle.
function useSettledAnswer(items: readonly ConversationItem[], turnActive: boolean): string | undefined {
  const latest = useMemo(() => lastAnswer(items), [items]);
  const [settled, setSettled] = useState(turnActive ? undefined : latest);
  if (turnActive) return settled;
  if (settled !== latest) setSettled(latest);
  return latest;
}

/// The harness the transcript belongs to, for rows that draw its mark but are
/// handed only an item. An item stamped with its own harness still wins.
const TranscriptHarness = createContext<string | null | undefined>(undefined);

/// Whether the reader wants the model's reasoning text drawn. Provided once at
/// the conversation root, beside the harness, so every thinking row reads the
/// same preference from the same subscription.
const ShowThinking = createContext(true);
const RuntimeActive = createContext(true);
/** The chat whose rows are drawn, for choices remembered per chat. */
const ViewStateChat = createContext<string | undefined>(undefined);

/** A row's own open or closed choice, remembered for its chat so a switch
 * away and back restores it. Outside a chat it is plain component state. */
function useRemembered<T>(key: string, initial: T): [T, (value: T) => void] {
  const chat = useContext(ViewStateChat);
  const [value, setValue] = useState<T>(() => {
    const kept = chat ? chatViewState.get<T>(chat, key) : undefined;
    return kept === undefined ? initial : kept;
  });
  const set = useCallback((next: T) => {
    setValue(next);
    if (chat) chatViewState.set(chat, key, next);
  }, [chat, key]);
  return [value, set];
}

/// The one "the agent is thinking" row: the harness mark and a pulsing word.
/// The cold-start wait, a reply whose first token has not landed, and a
/// streaming thought all draw this, so one statement has one look. No model
/// name: the mark already says who.
function ThinkingRow({ harness, label = "Thinking", elapsedMs, collapsed, inline, preview, previewClassName, children }: {
  harness?: string | null;
  label?: string;
  elapsedMs?: number;
  /** Mark only: the handoff to streaming keeps it mounted so it does not restart. */
  collapsed?: boolean;
  /** Render inline inside `<summary>` so a collapsible thought shares one row. */
  inline?: boolean;
  /** Latest single-line preview shown beside the label. */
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

/// The single persistent tail indicator for an active turn. Mounted once for
/// the turn's duration and updated in place across phases so the live mark
/// never duplicates, disappears in gaps, or triggers mount/unmount jitter.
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
    <div data-own-look="" role="status" className={NOTICE}>
      <p>This turn has gone quiet. Stop it, or keep waiting.</p>
      <div className="mt-2 flex flex-wrap gap-2">
        <Button variant="outline" size="sm" onClick={() => onStop?.()}>Stop</Button>
        <Button variant="outline" size="sm" onClick={() => setKeepWaiting(true)}>Keep waiting</Button>
      </div>
    </div>
  );
}

/// The end of a live transcript: the stall notice and the status row. It owns
/// the clock, so a tick redraws these two rows and never the transcript. Keyed
/// by chat, so a switch carries nothing over.
function LiveTail({ sessionId, signals, working, replyGrowth, turnStartedAt, lastEventAt, now, harness, onStop }: {
  sessionId?: string;
  signals: TurnSignals;
  working: boolean;
  replyGrowth: string | null;
  turnStartedAt: number | null;
  lastEventAt: number;
  now?: number;
  harness?: string | null;
  onStop?: () => void;
}) {
  const { hasPendingWork, stopping, switchingToLabel, compactingSince, waitingForUser, streamingThought, runningTool, streamingReply } = signals;
  const liveNow = useNow(hasPendingWork || !!switchingToLabel || compactingSince !== null ? 250 : null);
  const replyPaused = useReplyPaused(replyGrowth);
  const view = useTurnLiveState({ sessionId, signals, replyPaused, turnStartedAt, now: liveNow });
  const busy = streamingThought || runningTool || (streamingReply && !replyPaused);
  // A turn waiting on the reader, compacting or switching models is not silent:
  // its card or its status row already says what it is doing.
  const silentSince = useSilentSince(working && !stopping && !busy && !waitingForUser && !switchingToLabel && compactingSince === null);
  const stalled = turnWentQuiet({ silentSince, lastEventAt, now: now ?? liveNow });
  return <>
    <AnimatePresence initial={false}>
      {stalled && <TranscriptRow key="stalled"><StallNotice onStop={onStop}/></TranscriptRow>}
    </AnimatePresence>
    <TurnStatusRow view={view} harness={harness}/>
  </>;
}

/// The statuses in which a session still has a turn in flight. A transcript
/// asks "is the turn over?" to settle rows a provider never settled, and the
/// session's own status is the fallback for surfaces that do not pass
/// `working`; both answer the same question.
const ACTIVE_SESSION_STATUSES = new Set(["starting", "working", "waiting", "checkpointing", "resuming", "warm"]);

// Stable defaults. A literal default array or function is a new identity on
// every internal render, and each row's memo comparison would see a changed
// prop even when nothing about the row changed. Hydration re-renders the
// transcript once per slice, so an unstable default turns a 48-row slice into a
// whole-transcript render.
const NO_EVENTS: AgentEvent[] = [];
const NO_PENDING_MESSAGES: readonly PendingMessage[] = [];
const NO_PENDING_ADOPTIONS: WorkerRepositoryBinding[] = [];
const NO_ANSWER: ResolveQuestion = async () => undefined;

/* ── Conversation ───────────────────────────────────────────────────────── */

export const AgentConversation = memo(function AgentConversation({ session, events = NO_EVENTS, forestEntries, activeProcessEntries, activeLeafId, repositoryDivergence, completion, continuationFidelity, now, onResolve, onAnswerQuestion = NO_ANSWER, onApproveAutoPlan, onLoadAutoSandbox, onRequestAutoPlanChanges, onRetryAutoPlan, onCancelAutoRun, onOpenSession, onWaiveCompletion, onRefreshBase, onRetryWorker, onOpenAgent, workerSessions, workerRuntimes, onStopWorker, onOpenAgents, onRetryCompaction, pendingAdoptions = NO_PENDING_ADOPTIONS, onResolveAdoption, preview, readOnly = false, working, pendingMessages = NO_PENDING_MESSAGES, queuedFollowUps = 0, highlightEntryId, onRemember, workspaceFiles, onOpenFile, onRunInTerminal, projectName, modelSwitch, onInterrupt, stopping, onAskAside, onCite, onFollowUp, onContinue, onReply, onRevealEntry, onBackgroundWork, entryWindow, olderPending = false, earlier, historyError, onForkSession, onRewindEntry, onRetryTurn, onEditTurn, onReviewChanges, cutOffReview, onFirstReview, leafEntryIds, density = "comfortable", besideOverview = false, leading, trailing, empty }: { session?: Session; projectName?: string; events?: AgentEvent[]; forestEntries?: SessionEntry[]; activeProcessEntries?: SessionEntry[]; activeLeafId?: string | null; repositoryDivergence?: string; completion?: CompletionSummary | null; continuationFidelity?: ContinuationFidelity; now?: number; onResolve: ResolvePermission; onAnswerQuestion?: ResolveQuestion; onApproveAutoPlan?: (planId: string, sandbox?: AutoSandboxSetup) => Promise<void> | void; onLoadAutoSandbox?: LoadSandbox; onRequestAutoPlanChanges?: (planId: string, revision: number) => void; onRetryAutoPlan?: (prompt: string) => Promise<void> | void; onCancelAutoRun?: () => Promise<void> | void; onOpenSession?: (sessionId: string) => void; onWaiveCompletion?: (attemptId: string, checkIds: string[], reason: string) => Promise<void>; onRefreshBase?: () => Promise<void>; onRetryWorker?: (childSessionId: string) => Promise<void>; /** Show a delegated agent in the dock's Agents pane. */ onOpenAgent?: (childSessionId: string) => void; /** Where a fan-out card reads each worker's live state; without them it reads the transcript alone. */ workerSessions?: readonly Session[]; workerRuntimes?: readonly WorkerRuntimeRecord[]; /** Stop one worker, the way every other surface stops one. */ onStopWorker?: (childSessionId: string) => Promise<void>; /** Open the dock's Agents pane on the lineage. */ onOpenAgents?: () => void; onRetryCompaction?: () => Promise<void>; pendingAdoptions?: WorkerRepositoryBinding[]; onResolveAdoption?: (childSessionId: string, decision: "adopt" | "discard") => Promise<void>; preview?: boolean; readOnly?: boolean; working?: boolean; pendingMessages?: readonly PendingMessage[]; /** Follow-ups the session still holds in its queue, oldest delivered first. */ queuedFollowUps?: number; highlightEntryId?: string | null; onRemember?: (text: string) => void; onForkSession?: (sessionId: string, entryId: string) => void; onRewindEntry?: (sessionId: string, entryId: string) => void; /** Send a failed turn's message again, as it was. */ onRetryTurn?: RetryTurn; /** Put a failed turn's message back in the composer. */ onEditTurn?: (prompt: ConversationItem) => void; /** Open the Changes pane from a turn's changes card; without it the card has no Review button. */ onReviewChanges?: () => void; /** The count the Changes action shows, offered beside a cut-off chat's warning. */ cutOffReview?: CutOffReview; /** Mark the Review action of the first turn that changed files, for the first-run guide; pressing it calls this as well. */ onFirstReview?: () => void; leafEntryIds?: string[]; workspaceFiles?: readonly string[]; onOpenFile?: (path: string, line?: number) => void; /** Run a shell block in the chat's own terminal; without it, shell blocks offer Copy alone. */ onRunInTerminal?: RunInTerminal; modelSwitch?: { harness: string; label: string } | null; onInterrupt?: () => void; stopping?: boolean; /** Open a side chat about text selected here. */ onAskAside?: (quoted: string) => void; /** Cite text selected here: the composer answers that passage next. Never sends. */ onCite?: (target: ReplyTarget) => void; /** A follow-up a visual proposes: fills the composer, never sends. */ onFollowUp?: (text: string) => void; /** Continue a chat Bridge closed mid-turn: puts a note in the composer, never sends. */ onContinue?: () => void; /** Reply on a settled agent message: the composer answers it next. Never sends. */ onReply?: (item: ConversationItem) => void; /** Scroll to an entry and highlight it: a sent reply's card jumps back to what it answered. */ onRevealEntry?: (entryId: string) => void; /** Where the chat reports work its agent left running; the composer shelf and the Work pane read it. The main chat passes the global store, a Mission Control tile its own. */ onBackgroundWork?: (work: BackgroundWork) => void; entryWindow?: SessionEntryWindowSummary; /** The chat opened on its newest page and the rest of its history is still being fetched. */ olderPending?: boolean; /** History past the snapshot window, paged in as the reader nears the top. Without it a windowed chat says how much it is not showing. */ earlier?: EarlierHistoryControl; /** The chat's history could not be read and nothing is on screen: shown instead of the loading skeleton, with a way to try again. */ historyError?: { message: string; retry: () => void }; density?: "comfortable" | "compact"; /** The scroll area runs under the floating overview card to the window edge: keep the rows clear of the card. */ besideOverview?: boolean; /** Drawn before the first row, inside the scroll: scrolls away with the head of the chat. */ leading?: ReactNode; /** Drawn after the last row, inside the scroll: a surface's own closing card. */ trailing?: ReactNode; /** Drawn instead of the new-chat greeting when there is nothing to show yet. */ empty?: ReactNode }) {
  const paintFrames = useRef<{ first?: number; second?: number; ids: string[] }>({ ids: [] });
  const chatId = session?.id;
  useEffect(() => () => { if (chatId) trials.leave(chatId); }, [chatId]);
  useIsomorphicLayoutEffect(() => {
    const pending = paintFrames.current;
    pending.ids.push(...recordStreamCommit(events));
    pending.ids = pending.ids.slice(-512);
    if (!pending.ids.length || pending.first !== undefined) return;
    // Keep the paint opportunity alive across sustained renders. Cancelling it
    // on every delta would prevent any sample in a continuously updating turn.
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
  // The live window folded a batch at a time: a delta streaming into a long
  // turn folds just what it added, not the whole turn again.
  // One per mounted transcript, kept for its life; a chat switch hands it a
  // different window, which it folds from the start.
  const [reducer] = useState(createLiveReducer);
  const visibleItems = useMemo(() => {
    const nextLiveItems = reducer.reduce(events);
    const items = mergeConversationProjections(durableItems, nextLiveItems);
    // Folded after the merge, not inside either projection: mid-run the spawn is
    // already durable while the result is still only live.
    // An unnamed tool start is still retained by both projections. Wait for
    // its action or output before giving it a row, so an early empty frame
    // cannot flash a generic tool group. Terminal results always remain.
    // One provider failure is one card: Codex reports it twice and older
    // Claude rows kept its synthesized "API Error" message as a reply.
    const folded = foldWorkerDelegations(foldRepeatedFailures(foldHarnessSubagents(items)).filter(item => item.type !== "raw"
      && !(item.type === "activity" && item.tool?.pendingIdentity)
      && !isSessionStartMarker(item)));
    // Re-stamped last, on one list: the two projections each counted turns from
    // their own start, so mid-turn a run carries two indices and the grouping
    // walk cuts it at the seam. See `alignTurns`.
    return alignTurns(folded);
  }, [durableItems, events, reducer]);
  // The reader's thinking preference, read ahead of every derived list so one
  // subscription feeds every thought row through `ShowThinking`.
  const [showThinking] = useShowThinking();
  const [autoExpandEditActivity] = useAutoExpandEditActivity();
  const turnActive = working ?? ACTIVE_SESSION_STATUSES.has(session?.status ?? "");
  const latestTurn = visibleItems.at(-1)?.turn ?? 0;
  // How much of the agent's work this chat draws. Only the rows come from
  // `drawnItems`; everything else keeps reading the whole list, so hiding a
  // call never hides the process it left running or the files it changed.
  const [toolCallsInChat] = useToolCallsInChat();
  const settledAnswer = useSettledAnswer(visibleItems, turnActive);
  const drawn = useMemo(
    () => drawnItems(visibleItems, toolCallsInChat, { liveTurn: turnActive ? latestTurn : null, settledAnswer, keepEntryId: highlightEntryId }),
    [visibleItems, toolCallsInChat, turnActive, latestTurn, settledAnswer, highlightEntryId],
  );
  // Settled turns keep their grouped rows; only the open turn is walked again.
  const [grouper] = useState(createGrouper);
  const renderedItems = useMemo(() => grouper.group(drawn), [drawn, grouper]);
  // One card per delegation, drawn at its first worker row; the rows it holds
  // skip their own slot. Read through context so a later worker's row moving
  // re-draws the card even when the row it is anchored at did not change.
  // Every row reads it through context, so a new object on every live frame
  // re-rendered every row: the last one stands while nothing in it moved.
  const heldFanOuts = useRef<FanOuts | null>(null);
  const fanOuts = useMemo(() => {
    const next = groupFanOuts(drawn);
    // A hidden worker row stays absorbed. The setting can hide it while it is
    // on screen inside a card, and a row that came back to life on its way out
    // would never finish leaving.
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
  // The newest result row of each worker: the only one the worker's latest
  // reported result belongs to.
  // Keyed by a string of the pairs, so a streamed token that changes no pair
  // keeps the same map and the rows do not re-render.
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
  // When the reader hides thinking, reasoning rows leave no wrapper or gap at
  // all: the persistent TurnStatusRow owns the live "Thinking" indicator.
  const shownItems = useStableRows(showThinking
    ? renderedItems
    : renderedItems.filter(entry => entry.kind !== "item" || entry.item.type !== "reasoning"));
  // Selecting a chat swaps `session` a commit before its forest snapshot
  // follows, so this is also the guard `ScrollFollow` places against: it keys
  // its remembered offset by the same id, and the row window resets with it.
  const historySessionId = forestEntries?.[0]?.sessionId ?? (readOnly ? events[0]?.sessionId : undefined);
  const transcriptKey = session?.id ?? historySessionId ?? "preview";
  const transcriptIsForThisSession = !session || !historySessionId || historySessionId === session.id;
  // A search/recall jump must land on a row that exists, and a chat reopening
  // at a remembered offset needs its full height to restore it. Every other
  // open mounts the newest rows and hydrates the rest above them.
  //
  // The remembered answer is captured once per chat: re-reading it every
  // render would turn a reader scrolling up mid-stream into a full mount of
  // the whole history, which is the stall this window exists to avoid.
  const rememberedAway = useMemo(() => readPositions.get(transcriptKey)?.pinned === false, [transcriptKey]);
  // With real layout only the blocks near the reader mount (`TranscriptBlocks`),
  // so the whole held history can be the scroll height from the first commit:
  // nothing hydrates in idle slices, and nothing far away is ever drawn.
  const [virtualized, setVirtualized] = useState(transcriptLayoutSeen);
  const markVirtualized = useCallback(() => setVirtualized(true), []);
  const fullTranscript = !!highlightEntryId || rememberedAway || virtualized;
  const { start: windowStart, instantBefore } = useTranscriptWindow(
    shownItems.length,
    transcriptKey,
    fullTranscript,
    transcriptIsForThisSession,
    // Older history can arrive above the rows on screen: a long chat opens on
    // its newest page and the full window follows. The window follows its
    // rows by key so they stay mounted instead of the start landing deep in
    // the older ones.
    index => shownItems[index]?.key,
  );

  // Every file name in the transcript resolves against this one set; without
  // an opener the transcript renders exactly as before.
  // What a frame in this transcript may do. A read-only history can open a
  // link but cannot propose a follow-up into a composer it does not have.
  const frameActions = useMemo(() => ({
    ask: readOnly ? undefined : onFollowUp,
    open: (url: string) => void openExternalUrl(url),
  }), [readOnly, onFollowUp]);
  const fileLinks = useMemo<FileLinks | null>(() => {
    if (!onOpenFile || !workspaceFiles?.length) return null;
    const paths = new Set(workspaceFiles);
    return { has: path => paths.has(path), open: onOpenFile };
  }, [workspaceFiles, onOpenFile]);

  // Only while the session still has a turn: a window that kept the
  // announcement of a compaction the turn never closed must not claim one.
  const compaction = useMemo(() => turnActive ? compactionInFlight(events) : null, [turnActive, events]);
  // Mid-turn sends keep saying how they were taken after the real row replaces
  // the optimistic one: queued until the queue lets them go, steering until
  // the running step answers. A read-only history has nothing still in flight.
  const delivery = useMemo(() => readOnly ? new Map<string, DeliveryNote>() : deliveryNotes(visibleItems, queuedFollowUps, turnActive), [readOnly, visibleItems, queuedFollowUps, turnActive]);
  // The fallback runtime for an error row. Memoized so an idle hydration slice,
  // which changes none of its inputs, does not hand every mounted row a new
  // object and defeat its memo comparison.
  const errorContext: ErrorContext = useMemo(() => ({
    harness: session?.harness ?? undefined,
    provider: providerLabel(session?.harness),
    snapshot: latestUsageSnapshot(events),
    allowReset: session?.kind === "chat" && !readOnly && !preview,
  }), [session?.harness, session?.kind, events, readOnly, preview]);
  const runtimeActive = !readOnly && !["stopped", "failed", "completed", "cancelled"].includes(session?.status ?? "");
  // Background processes and abandoned calls from earlier turns must not
  // drive the current turn's live status.
  const latestTurnItems = useMemo(
    () => turnActive ? visibleItems.filter(item => item.turn === latestTurn) : [],
    [turnActive, visibleItems, latestTurn],
  );
  const waitingForUser = latestTurnItems.some(item => (item.type === "approval" || item.type === "permission" || item.type === "question") && item.status === "pending");
  const streamingThought = latestTurnItems.some(item => item.type === "reasoning" && isStreamingText(item.status));
  const runningTool = latestTurnItems.some(item => isToolItem(item) && isToolLive(toolCallDisplay(item), turnActive, runtimeActive));
  const streamingReply = latestTurnItems.some(item => item.type === "message" && item.role === "assistant" && isStreamingText(item.status) && item.text.trim().length > 0);
  const replyGrowth = streamingReply
    ? latestTurnItems.filter(item => item.type === "message" && item.role === "assistant" && isStreamingText(item.status)).map(item => `${item.key}:${item.text.length}`).join("|")
    : null;
  const hidesWork = toolCallsInChat !== "showAll";
  // What closes each settled turn: its changes card and its caption, keyed by
  // the row they follow. The running turn has neither until it settles.
  // Unchanged ends keep the object the last render held, so a live flush
  // never redraws a settled turn's card.
  // An identity cache, so it is read and written in render on purpose; state
  // would render the whole transcript twice for every live flush.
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
  // Identity caches for the rows and blocks drawn last render: see `src/transcript/blocks.ts`.
  const heldRows = useRef(new Map<string, RowView>());
  const heldBlocks = useRef(new Map<string, TranscriptBlock<RowView>>());
  const heldPlacement = useRef(new Map<string, string>());
  // Optimistic sends already shown on screen for this session and the durable
  // user rows that replaced them: handing off without an exit ghost or second
  // entrance keeps the prompt pinned cleanly above the composer.
  const optimisticHandoff = useRef<{ session: string; shownTexts: Map<string, number>; instantKeys: Set<string> }>({
    session: "",
    shownTexts: new Map(),
    instantKeys: new Set(),
  });
  const presenceKey = session?.id ?? "preview";
  // The session whose rows have been on screen: a block mounting on the
  // transcript's first draw keeps its rows still.
  const drawnRef = useRef<string | null>(null);
  const markDrawn = useCallback(() => { drawnRef.current = presenceKey; }, [presenceKey]);
  // oxlint-disable-next-line react/refs -- read to pick a block's entrance, which only its first render uses
  const entrance = drawnRef.current === presenceKey;
  const rowCommonProps = useMemo<RowCommon>(() => ({
    // An archived transcript has events but no session; rows that load
    // their own records (a drafted message) still need to know the chat.
    sessionId: session?.id ?? historySessionId,
    readOnly,
    autoExpandEditActivity,
    onResolve,
    onAnswerQuestion,
    onApproveAutoPlan: readOnly ? undefined : onApproveAutoPlan,
    onLoadAutoSandbox: readOnly ? undefined : onLoadAutoSandbox,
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
  }), [session?.id, historySessionId, readOnly, preview, autoExpandEditActivity, onResolve, onAnswerQuestion, onApproveAutoPlan, onLoadAutoSandbox, onRequestAutoPlanChanges, onRetryAutoPlan, onCancelAutoRun, onOpenSession, onRefreshBase, onRetryWorker, onOpenAgent, onRetryCompaction, onRemember, onReply, onRevealEntry, onForkSession, onRewindEntry, onRetryTurn, onEditTurn, onReviewChanges]);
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
    // The turn's own calls already draw in the transcript; only work that
    // outlives its turn belongs in the activity card.
    if (!call.background) return false;
    // An authoritative snapshot can remove an old live-window start. Newer
    // live starts remain visible while the next forest poll is in flight.
    if (activeProcessEntries !== undefined && !processIds.has(item.identity) && item.sequence <= snapshotSequence) return false;
    return isToolLive(call, turnActive && item.turn === latestTurn, runtimeActive);
  }).map(item => [backgroundTaskKey(item), item])).values()];
  const activitySignature = activeProcesses.map(item => `${item.identity}:${item.eventId}:${item.text.length}`).join(":");
  // Background work leaves the transcript: it is reported, every render, to
  // whoever draws it, and the store wakes them only when this signature moves.
  // A heartbeat changes a task's progress line without new output, so the
  // signature reads the fields the shelf and the pane draw, not just the text.
  // A launcher shares its task's key but reports no outcome of its own
  // ("Started in background"), so the first definite answer is the task's.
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
  // Leaving the chat takes its tasks with it, quietly: no outcome, no notice.
  useEffect(() => {
    if (!backgroundScope) return;
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- the newest reporter is the one to tell; useLatest keeps it current
    return () => reportBackgroundWork.current?.({ scope: backgroundScope, items: [], signature: "", outcomeOf: () => undefined });
  }, [backgroundScope, reportBackgroundWork]);
  const hasPendingWork = !!working || pendingMessages.length > 0 || streamingThought;
  const signals: TurnSignals = {
    hasPendingWork,
    stopping: !!stopping,
    switchingToLabel: modelSwitch?.label ?? null,
    compactingSince: compaction?.since ?? null,
    waitingForUser,
    streamingThought,
    runningTool,
    streamingReply,
    hiddenWork: hidesWork && turnActive && hasWorkSince(visibleItems, settledAnswer),
  };
  const turnStartedAt = hasPendingWork ? openTurnStartedAt(events, forestEntries) : null;
  if (!session && !preview && !readOnly) return <Empty title="No chat yet" copy="Start a chat from the sidebar, or open a workspace agent."/>;
  if (readOnly && !visibleItems.length) return <Empty title={events.length ? "No displayable transcript content" : "No recorded messages"} copy="This history segment has no renderable conversation events." />;
  // Selecting a chat commits `session` a commit before its forest snapshot
  // follows. `forestEntries === undefined` is still loading (show the
  // skeleton); `[]` loaded empty (a new chat, show the greeting). Live turns
  // render through the normal path below so a turn that starts mid-fetch is
  // never hidden behind the skeleton.
  const historyPending = !!session && !preview && forestEntries === undefined;
  if (historyPending && !visibleItems.length && !activeProcesses.length && !working && !modelSwitch && !pendingMessages.length && !completion && !pendingAdoptions.length && repositoryDivergence !== "diverged" && continuationFidelity !== "projected_mid_turn") {
    return historyError
      ? <ChatHistoryError message={historyError.message} onRetry={historyError.retry} />
      : <ChatHistorySkeleton density={density} besideOverview={besideOverview} />;
  }
  // A chat Bridge closed mid-turn says so even when it has no rows to show:
  // the greeting would read as a fresh chat.
  const cutOff = isInterrupted(session) && !working;
  if (!visibleItems.length && !activeProcesses.length && !working && !modelSwitch && !pendingMessages.length && !completion && !pendingAdoptions.length && repositoryDivergence !== "diverged" && continuationFidelity !== "projected_mid_turn" && !cutOff) return empty ?? <GreetingEmpty projectName={projectName} />;
  // A send is answered only by a user turn newer than the newest identical one
  // the chat already had when it was sent, so repeating "yes" or "continue"
  // still shows its bubble at once. A send with no words, images or windows has
  // nothing to draw.
  const answered = answeredPending(pendingMessages, visibleItems);
  const optimistic = pendingMessages.filter((message, index) => !answered.has(index) && (message.text.trim().length > 0 || (message.attachments?.length ?? 0) > 0 || (message.windows?.length ?? 0) > 0));
  // Content-addressed, occurrence-counted keys for the optimistic bubbles: when
  // an earlier pending message lands as a real message, the bubbles after it
  // keep their identity — one ghost fades, and no survivor flips its text.
  // Text and images of one send share a single bubble, matching the persisted
  // user row. Image-only sends still get that same bubble with no prose.
  const seenPending = new Map<string, number>();
  const optimisticBubbles = optimistic.map(message => {
    const text = message.text.trim() ? message.text : "";
    const occurrence = seenPending.get(text) ?? 0;
    seenPending.set(text, occurrence + 1);
    return {
      key: text ? `pending-${text}:${occurrence}` : `pending-attachment-${occurrence}`,
      text,
      attachments: message.attachments ?? [],
      windows: message.windows ?? [],
      delivery: message.delivery,
    };
  });
  // The failed turn the reader can send again: once it has settled, and not
  // while a resend of it is already on its way.
  const retryable = !readOnly && !preview && !turnActive && !optimistic.length && (onRetryTurn || onEditTurn) ? failedTurn(visibleItems) : null;
  const lastEventAt = events.length ? new Date(events[events.length - 1]?.createdAt ?? 0).getTime() : 0;
  // Only its phase is read here; the elapsed time belongs to `LiveTail`.
  const turnLive = computeTurnLiveState({ ...signals, latestPhase: null, startedAt: null, now: 0, reducedMotion: false });
  const tailLength = visibleItems.length ? visibleItems[visibleItems.length - 1].text.length : 0;
  // Hydration is a layout change above the reader: when they are pinned to the
  // bottom it must re-place them there, and when they scrolled up it must not.
  const scrollSignature = `${visibleItems.length}:${tailLength}:${optimistic.length}:${working ? 1 : 0}:${turnLive.mounted ? turnLive.phase : "idle"}:${shownItems.length - windowStart}:${activitySignature}`;
  const populated = transcriptIsForThisSession && (visibleItems.length > 0 || optimisticBubbles.length > 0);
  // The reply whose action bar stays visible: the last settled assistant message.
  let latestReplyKey: string | undefined;
  for (let index = drawn.length - 1; index >= 0 && latestReplyKey === undefined; index -= 1) {
    const item = drawn[index];
    if (item.type === "message" && item.role === "assistant") latestReplyKey = item.key;
  }
  // The first page of a chat with heavy tool output can start partway through
  // a turn whose beginning is already drawn from the live stream. The rest is
  // still paged in, but nothing is missing above the first row.
  const startShown = events.some(event => event.sequence === 1 && event.sessionId === session?.id);
  const olderHidden = entryWindow ? Math.max(0, entryWindow.total - entryWindow.returned) : 0;
  // Ask for the next earlier page only once every row already held is
  // mounted: while rows still hydrate above the reader there is something to
  // scroll into, and a page landing mid-hydration would chain another.
  const nearTop = earlier?.available && !earlier.loading && !earlier.failed && windowStart === 0 ? earlier.load : undefined;
  const retryFor = (entry: Rendered) => retryable && entry.kind === "item" && entry.item.key === retryable.errorKey ? retryable : null;
  // What one row needs beyond the props every row shares. A row whose view
  // did not move keeps last render's object, and a block whose rows did not
  // move keeps last render's array, so a live frame redraws only the block
  // that holds the turn it touched.
  /* oxlint-disable react/refs -- identity caches, read and written in render on purpose */
  if (optimisticHandoff.current.session !== transcriptKey) {
    optimisticHandoff.current = { session: transcriptKey, shownTexts: new Map(), instantKeys: new Set() };
  }
  const handoff = optimisticHandoff.current;
  // The trailing open activity run in an active turn stays in Working mode
  // across mid-turn thinking gaps until prose, an error, a user gate, or
  // turn completion closes it.
  let openActivityKey: string | undefined;
  if (working && !stopping && !waitingForUser) {
    for (let index = shownItems.length - 1; index >= 0; index -= 1) {
      const entry = shownItems[index];
      const entryTurn = entry.kind === "group" ? entry.items.at(-1)?.turn : entry.kind === "item" ? entry.item.turn : undefined;
      if (entryTurn !== latestTurn) break;
      if (entry.kind === "group") { openActivityKey = entry.key; break; }
      if (entry.kind === "item") {
        if (entry.item.type === "reasoning" || entry.item.type === "plan") continue;
        if (isToolItem(entry.item) && !isHtmlRenderItem(entry.item) && !isPersonalAppItem(entry.item) && !isThemeDraftItem(entry.item) && !isOutgoingItem(entry.item) && !agentSharingApprovalId(entry.item) && !orgChangeApprovalId(entry.item) && !isShellRunItem(entry.item)) {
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
      // Only an error row reads it, and it moves with every usage frame.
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
  return <MarkedReview.Provider value={markedReview}><FanOutContext.Provider value={fanOutView}><TranscriptHarness.Provider value={session?.harness}><ShowThinking.Provider value={showThinking}><RuntimeActive.Provider value={runtimeActive}><ViewStateChat.Provider value={session?.id}><FileLinkContext.Provider value={fileLinks}><ChatRunInTerminal.Provider value={onRunInTerminal ?? null}><FrameActionsContext.Provider value={frameActions}><ScrollFollow sessionKey={transcriptKey} populated={populated} signature={scrollSignature} live={turnActive} sending={optimisticBubbles.length} windowStart={windowStart} total={shownItems.length} headKey={shownItems[0]?.key} compensate={!fullTranscript} onNearTop={nearTop} className={cn("absolute inset-0 overflow-x-hidden overflow-y-auto overscroll-y-none scroll-smooth [overflow-anchor:none]",
    // a tile is narrow at any viewport width, so compact padding cannot key off `sm:`.
    density === "compact" ? "px-3 pb-6 pt-3" : "px-4 py-5 pb-16 sm:px-8 sm:py-6", besideOverview && OVERVIEW_INSET)}>
    {/* `data-rows` and `data-head-key` say what the transcript holds whether or
        not every row is mounted: the chat-switch bench reads them. */}
    <div data-conversation-content data-rows={rows.length} data-head-key={shownItems[0]?.key} className="mx-auto flex w-full min-w-0 max-w-conversation flex-col gap-5">
      {olderHidden > 0 && !earlier && <div data-own-look="" role="status" className={NOTICE}>
        Showing the most recent {entryWindow!.returned.toLocaleString()} of {entryWindow!.total.toLocaleString()} events in this chat. {olderHidden.toLocaleString()} earlier {olderHidden === 1 ? "event is" : "events are"} kept in history but not rendered here.
      </div>}
      {pendingAdoptions.map(binding => <AdoptionCard key={binding.sessionId} binding={binding} onResolve={readOnly ? undefined : onResolveAdoption}/>)}
      {completion && <VerificationCard summary={completion} onWaive={readOnly ? undefined : onWaiveCompletion}/>}
      {repositoryDivergence === "diverged" && <div data-own-look="" role="alert" className={NOTICE}>This branch&apos;s context predates the current file state.</div>}
      {continuationFidelity === "projected_mid_turn" && <div data-own-look="" role="alert" className={NOTICE}>Continuation fidelity degraded: context was projected mid-turn and provider reasoning state was lost.</div>}
      {/* Older history still on its way, from the daemon or from an idle
          slice: draw its placeholder where it will land. The head of the chat
          (`leading`) waits for the head to be mounted; drawn early, it read as
          the start of the chat while the rest was still loading. */}
      {olderPending || windowStart > 0 || (earlier?.available && !earlier.failed && !startShown)
        ? <EarlierHistorySkeleton/>
        : earlier?.failed
        ? <div data-own-look="" role="alert" className={cn(NOTICE, "flex items-center gap-3")}>
          <span className="min-w-0 flex-1">Couldn&apos;t load earlier messages.</span>
          <Button variant="outline" size="sm" className="shrink-0" onClick={earlier.load}>Try again</Button>
        </div>
        : leading}
      {preview && <div className="w-fit mx-auto mb-[22px] px-2.5 py-1 border border-dashed border-border rounded-full text-muted-foreground text-caption">Design preview — sample conversation</div>}
      {/* The rows, a block of turns at a time, each block its own presence
          group. One group over every row handed each row a fresh presence
          context on every render, so a live frame in a long chat re-rendered
          and re-measured every row it had ever drawn.
          `entrance` is false on the transcript's first render: the rows
          already on screen when a session opens must not replay their
          entrance. Only what arrives afterwards rises into place. Hydrated
          rows mount in place either way (`instant`): they were always part of
          the conversation, they just arrived from an idle slice.
          Keyed by session: a switch replaces the whole tree in one commit.
          Unkeyed, every old row's exit played at once — the scroll height
          doubled against `ScrollFollow` and hundreds of rows animated
          simultaneously on a long transcript. Within one session, genuine
          removals (a resolved optimistic bubble, the working shimmer) still
          get their exit. */}
      {/* oxlint-disable-next-line react/refs -- `blocks` and `entrance` come from identity caches kept in refs on purpose */}
      <TranscriptBlocks chatKey={transcriptKey} presenceKey={presenceKey} density={density} blocks={blocks} common={rowCommonProps} entrance={entrance} highlightEntryId={highlightEntryId} onLayout={markVirtualized}/>
      <MarkDrawn mark={markDrawn}/>
      {/* Optimistic sends live outside AnimatePresence so the moment the durable
          user row arrives they hand off in one commit with no fading ghost below
          the prompt pushing the transcript upward. */}
      {optimisticBubbles.map(bubble => <TranscriptRow isMessage key={`${presenceKey}:${bubble.key}`}>
        {bubble.delivery && <DeliveryLabel note={bubble.delivery}/>}
        <div className={BUBBLE}>
          {bubble.text ? <UserText text={bubble.text} onRevealEntry={onRevealEntry}/> : null}
          <AttachedWindows labels={bubble.windows}/>
          {bubble.attachments.length > 0 && <div className="flex flex-wrap justify-end gap-1.5 pt-1.5">
            {bubble.attachments.map((dataUri, index) => <AttachedImage key={index} src={dataUri} alt={`Image you attached, still sending ${index + 1}`}/>)}
          </div>}
        </div>
      </TranscriptRow>)}
      <LiveTail
        key={presenceKey}
        sessionId={session?.id}
        signals={signals}
        working={!!working}
        replyGrowth={replyGrowth}
        turnStartedAt={turnStartedAt}
        lastEventAt={lastEventAt}
        now={now}
        harness={modelSwitch?.harness ?? compaction?.harness ?? session?.harness}
        onStop={onInterrupt}
      />
      {cutOff && <InterruptedMarker
        onContinue={readOnly || preview ? undefined : onContinue}
        review={cutOffReview}
        onReview={readOnly || preview ? undefined : onReviewChanges}
      />}
      {trailing}
      </div>
      {!readOnly && (onCite || onAskAside) && <SelectionActions key={session?.id} onCite={onCite} onAskAside={onAskAside}/>}
  </ScrollFollow></FrameActionsContext.Provider></ChatRunInTerminal.Provider></FileLinkContext.Provider></ViewStateChat.Provider></RuntimeActive.Provider></ShowThinking.Provider></TranscriptHarness.Provider></FanOutContext.Provider></MarkedReview.Provider>;
});

/// Changes that exist only in a worker's own worktree. The parent session cannot
/// finish while this is unresolved, so the choice has to be reachable here.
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
  return <div data-own-look="" role="alert" className={PANEL}>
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
  // A neutral card; the verdict's colour lives in its title and icons. Only a
  // real failure earns a red outline and wash.
  const shell = failedVerdict ? PANEL_FAILED : PANEL;
  const title = summary.verdict === "verified" ? "Verified" : summary.verdict === "waived" ? "Verified with waiver" : summary.verdict === "changes_requested" ? "Changes requested" : summary.verdict === "superseded" ? "Evidence superseded" : summary.verdict === "failed" ? "Verification failed" : "Verifying";
  const statusIcon = (status: string) => status === "passed" ? <Check size={12} className="mt-0.5 shrink-0 text-success" aria-hidden="true"/> : status === "failed" ? <X size={12} className="mt-0.5 shrink-0 text-destructive" aria-hidden="true"/> : status === "skipped" || status === "blocked" || status === "stale" ? <AlertTriangle size={12} className="mt-0.5 shrink-0 text-warning" aria-hidden="true"/> : <Circle size={10} className="mt-1 shrink-0 text-muted-foreground" aria-hidden="true"/>;
  return <section data-own-look="" aria-label="Completion verification" className={shell}>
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

/// Where each chat was last read, so reopening one returns you to it rather
/// than to the top. Module scope, not component state: `ScrollFollow` unmounts
/// whenever a chat falls back to its greeting, and the record has to outlive
/// that. `pinned` records "was at the bottom", which reopens at the bottom of
/// whatever has arrived since rather than at a stale offset. `anchor` is the
/// row the reader was on and how far its top sat from the viewport's: rows
/// that arrive above it while the chat is away (a turn finishing, an earlier
/// page) move every pixel offset, but not that row. `next` is the row under it,
/// for when that one is gone: an earlier page can complete the group of tool
/// calls at the top of the chat, which then goes by its new first call.
interface RowPlace { key: string; offset: number }
interface ReadPosition { top: number; pinned: boolean; anchor?: RowPlace & { entryId?: string; next?: RowPlace } }
const readPositions = new Map<string, ReadPosition>();
const READ_POSITION_LIMIT = 64;

/** The row on screen to hold, and the scroll offset it was read at. */
type ViewAnchor = { anchor: NonNullable<ReadPosition["anchor"]>; top: number };

function readView(el: HTMLElement): ViewAnchor | null {
  const anchor = readingAnchor(el);
  return anchor ? { anchor, top: el.scrollTop } : null;
}

/// The first row whose bottom is below the viewport's top: what the reader is
/// reading. Rows are in document order, so a binary search reads a handful of
/// rectangles however long the transcript is.
function readingAnchor(el: HTMLElement): ReadPosition["anchor"] {
  const rows = el.querySelectorAll<HTMLElement>("[data-row-key]");
  const box = el.getBoundingClientRect();
  // No layout to read (a hidden pane, a test DOM): the pixel offset stands.
  if (!rows.length || !box.height) return undefined;
  const top = box.top;
  let low = 0;
  let high = rows.length - 1;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (rows[middle]!.getBoundingClientRect().bottom <= top) low = middle + 1;
    else high = middle;
  }
  const row = rows[low]!;
  // Only a row on screen: over a spacer, the nearest mounted row can be
  // screens away, and holding it would hold nothing the reader sees.
  const rect = row.getBoundingClientRect();
  if (rect.bottom <= top || rect.top >= box.bottom) return undefined;
  const key = row.dataset.rowKey;
  // The entry the row starts with, so history retention keeps it.
  // A row with none (a live row) names the next entry below it on the page.
  const named = (item: HTMLElement) => item.dataset.entryId ?? item.dataset.anchorEntry;
  let entryId = named(row) ?? row.querySelector<HTMLElement>("[data-entry-id]")?.dataset.entryId;
  for (let next = low + 1; !entryId && next < rows.length; next += 1) entryId = named(rows[next]!);
  if (!key) return undefined;
  const under = rows[low + 1];
  const next = under?.dataset.rowKey ? { key: under.dataset.rowKey, offset: under.getBoundingClientRect().top - top } : undefined;
  return { key, offset: rect.top - top, entryId, next };
}

/// Where a remembered anchor row now sits, as a scroll offset; undefined when
/// neither it nor the row under it is drawn (an unloaded page, another branch).
function anchorTop(el: HTMLElement, anchor: NonNullable<ReadPosition["anchor"]>): number | undefined {
  let under: HTMLElement | undefined;
  for (const row of el.querySelectorAll<HTMLElement>("[data-row-key]")) {
    if (anchor.next && row.dataset.rowKey === anchor.next.key) under = row;
    if (row.dataset.rowKey === anchor.key) return offsetHolding(el, row, anchor.offset);
  }
  return anchor.next && under ? offsetHolding(el, under, anchor.next.offset) : undefined;
}

/// The scroll offset that puts `row` at `offset` below the top of the viewport.
function offsetHolding(el: HTMLElement, row: HTMLElement, offset: number): number | undefined {
  const rect = row.getBoundingClientRect();
  return rect.height ? el.scrollTop + rect.top - el.getBoundingClientRect().top - offset : undefined;
}

function rememberReadPosition(key: string, position: ReadPosition) {
  readPositions.delete(key);
  readPositions.set(key, position);
  if (readPositions.size > READ_POSITION_LIMIT) {
    const oldest = readPositions.keys().next();
    if (!oldest.done) readPositions.delete(oldest.value);
  }
}

/// How close to the bottom a jump to a row still lands on the newest message.
const PIN_SLACK = 80;
/// How close to the bottom a reader scrolling down starts following again. A
/// line or two, for a reply that grows as they come down; more would pull back
/// someone who is only lining up what they read.
const FOLLOW_SLACK = 32;
/// How long after a click a row that grows is one the reader opened, and how
/// long rows trimmed above the reader may take to leave.
const SETTLE_MS = 1200;
/// How many screens above the reader the next earlier page is asked for. Far
/// enough that it usually lands before they reach the top.
const NEAR_TOP_SCREENS = 3;

/// One instant move, clamped, returning the offset it actually asked for. The
/// container is `scroll-smooth`, so a plain `scrollTop` assignment would
/// animate: the landing would glide down from the top and, while in flight,
/// look exactly like a reader scrolling away from the bottom.
function scrollInstantly(el: HTMLElement, top: number): number {
  const target = Math.max(0, Math.min(top, Math.max(0, el.scrollHeight - el.clientHeight)));
  if (typeof el.scrollTo === "function") el.scrollTo({ top: target, behavior: "instant" });
  else el.scrollTop = target;
  return target;
}

/// Whether the reader has scrolled since the viewport was at `top`. A viewport
/// resting on the end of a transcript too short for `top` has not been
/// scrolled: the browser cut its offset when the transcript got shorter.
function readerLeft(el: HTMLElement, top: number): boolean {
  if (Math.abs(el.scrollTop - top) <= 1) return false;
  const end = el.scrollHeight - el.clientHeight;
  return top <= end + 1 || el.scrollTop < end - 1;
}

/// Whether a wheel turned up over `target` scrolls something inside the
/// transcript (a tool's output, a long code block) and not the transcript. At
/// its top, a block that contains its scrolling still keeps the wheel.
function scrollsInside(target: EventTarget | null, el: HTMLElement): boolean {
  for (let node = target instanceof Element ? target : null; node && node !== el; node = node.parentElement) {
    const { overflowY, overscrollBehaviorY } = getComputedStyle(node);
    if (!/auto|scroll/.test(overflowY)) continue;
    if (node.scrollTop > 0) return true;
    if (node.scrollHeight > node.clientHeight && /contain|none/.test(overscrollBehaviorY)) return true;
  }
  return false;
}

/// What the transcript's scroller lets the rows inside it do: the window of
/// mounted blocks reads the scroller, holds the reader's row when it changes
/// what is mounted above them, and brings a jumped-to entry on screen.
interface ScrollerHandle {
  /** The scroller, once it is attached. */
  element(): HTMLDivElement | null;
  /** Read the offset before a commit that swaps rows touches the page. React
   *  removes the rows that leave before it puts the new ones in, and a layout
   *  read in between (a leaving row's cleanup) makes WebKit cut the offset to
   *  what is left at that moment. */
  beforeSwap(): void;
  /** Put that offset back, unless the commit placed the viewport itself. */
  afterSwap(): void;
  /** Put the first row on screen back where it was before the layout above it
   *  moved, or the newest message while the reader follows it. False when there
   *  is nothing to hold (no layout, nothing drawn). */
  holdView(): boolean;
  /** How far the first row on screen has moved down since it was read, in
   *  pixels; undefined when there is no row to hold or the reader is following
   *  the newest message. */
  drift(): number | undefined;
  /** Stop holding the row read last: the reader asked for somewhere else. */
  release(): void;
  /** Bring a row to the middle of the viewport at once. */
  reveal(row: HTMLElement): void;
  /** Called after every scroll the transcript makes itself. */
  subscribe(listener: () => void): () => void;
}
const ScrollerContext = createContext<ScrollerHandle | null>(null);

function ScrollFollow({ sessionKey, populated, signature, live = false, sending = 0, windowStart, total, headKey, compensate, onNearTop, className, children }: { sessionKey: string; populated: boolean; signature: string; /** A turn is running: rows grow by themselves. */ live?: boolean; /** The reader's own messages still on their way: one more, and they follow it. */ sending?: number; windowStart: number; total: number; /** The first row's key, mounted or not: when it changes while rows only grew, history arrived above. */ headKey?: string; compensate: boolean; /** The reader is within a few screens of the top: fetch what is above. */ onNearTop?: () => void; className?: string; children: React.ReactNode }) {
  const ref = useRef<HTMLDivElement | null>(null);
  const pinned = useRef(true);
  // The first row on screen and where its top sat, read at the last scroll,
  // ours or the reader's. WebKit has no scroll anchoring: whenever the layout
  // above it moves (a block mounting at its real height, an image decoding, a
  // resize), this row is put back before the frame paints.
  const viewAnchor = useRef<ViewAnchor | null>(null);
  const placedListeners = useRef(new Set<() => void>());
  // The chat this instance's state describes, and whether that chat has had its
  // opening placement yet. A switch invalidates both: nothing the previous chat
  // taught this container applies to the next one.
  const trackedFor = useRef<string | null>(null);
  const landed = useRef(false);
  // The offset the last programmatic scroll asked for. The `scroll` event it
  // produces is the app moving the viewport, not the reader leaving the bottom.
  const placedTop = useRef<number | null>(null);
  // The offset last placed or scrolled to: which way the next scroll goes.
  const lastTop = useRef(0);
  // The size of the scroller and of what it holds at that moment.
  const lastBox = useRef({ width: 0, height: 0, content: 0 });
  // The offset before the commit in progress, until something is placed.
  const beforeCommit = useRef<number | undefined>(undefined);
  // The row the reader last clicked in, and its height then. Growing right
  // after the click means they opened something there.
  const clicked = useRef<{ row: HTMLElement; height: number; until: number } | null>(null);
  // The previous commit's head window and height. Hydration adds rows above
  // the reader; scroll anchoring is off (WebKit does not implement it), so the
  // height that arrived is added to `scrollTop` before paint.
  const previousFrame = useRef<{ key: string; windowStart: number; total: number; headKey?: string; height: number } | null>(null);
  // Rows trimmed from the top of a long chat leave on their exit animation, a
  // moment after the commit that trimmed them. Until the settle window ends,
  // or the reader scrolls, the row they are on is put back in place whenever
  // the transcript's height moves.
  const heldAnchor = useRef<{ anchor: NonNullable<ReadPosition["anchor"]>; until: number } | null>(null);
  // `pinned`, following the newest message, mirrored into state so the jump
  // button can render. The ref stays the source of truth: placement reads it
  // synchronously, mid-commit.
  const [away, setAway] = useState(false);
  const enter = useEntrance();
  const jumpTransition = useMotionTransition(MOTION_DURATION.tick);

  // Read at scroll time without re-binding the handler on every change.
  const nearTop = useRef(onNearTop);
  useEffect(() => { nearTop.current = onNearTop; });
  const askAbove = useCallback((el: HTMLDivElement) => {
    if (!landed.current || trackedFor.current !== sessionKey) return;
    if (el.scrollTop <= el.clientHeight * NEAR_TOP_SCREENS) nearTop.current?.();
  }, [sessionKey]);

  const place = useCallback((el: HTMLDivElement, top: number, pin: boolean) => {
    pinned.current = pin;
    setAway(!pin);
    const target = scrollInstantly(el, top);
    placedTop.current = target;
    lastTop.current = target;
    lastBox.current = { width: el.clientWidth, height: el.clientHeight, content: el.scrollHeight };
    beforeCommit.current = undefined;
    // Following the newest message again: no row up the chat needs keeping.
    if (pin && chatViewState.get(sessionKey, READING_FROM) !== undefined) chatViewState.set(sessionKey, READING_FROM, undefined);
    viewAnchor.current = readView(el);
    for (const listener of placedListeners.current) listener();
    return target;
  }, [sessionKey]);

  /// The row on screen read again, after rows mounted under the viewport. A
  /// scroll that landed over a spacer remembered no row; the one that mounted
  /// there is what the reader reads now, so it is what history retention keeps.
  const reread = useCallback((el: HTMLDivElement) => {
    const view = readView(el);
    viewAnchor.current = view;
    if (!view || pinned.current) return;
    rememberReadPosition(sessionKey, { top: el.scrollTop, pinned: false, anchor: view.anchor });
    chatViewState.set(sessionKey, READING_FROM, view.anchor.entryId);
  }, [sessionKey]);

  const drift = useCallback((): number | undefined => {
    const el = ref.current;
    const view = viewAnchor.current;
    if (!el || !view || pinned.current || trackedFor.current !== sessionKey) return undefined;
    // Moved since it was read: the reader's scroll, nothing to put back.
    if (readerLeft(el, view.top)) return undefined;
    const top = anchorTop(el, view.anchor);
    return top === undefined ? undefined : top - el.scrollTop;
  }, [sessionKey]);

  const release = useCallback(() => { viewAnchor.current = null; }, []);

  const beforeSwap = useCallback(() => { beforeCommit.current = ref.current?.scrollTop; }, []);
  const afterSwap = useCallback(() => {
    const el = ref.current;
    const top = beforeCommit.current;
    beforeCommit.current = undefined;
    if (!el || top === undefined || Math.abs(el.scrollTop - top) <= 1) return;
    const target = scrollInstantly(el, top);
    // Back where it was last read: nothing the reader did. Otherwise their
    // scroll is still to be reported, and its event says so.
    if (Math.abs(top - lastTop.current) <= 1) placedTop.current = target;
  }, []);

  /// Follow the newest message from its real end: the height floor a scroll
  /// leaves behind can be taller than the rows.
  const toNewest = useCallback((el: HTMLDivElement) => {
    if (el.firstElementChild instanceof HTMLElement) el.firstElementChild.style.minHeight = "";
    return place(el, el.scrollHeight, true);
  }, [place]);

  /// Stop following the newest message: the view stays on what is on screen.
  const stay = useCallback((el: HTMLDivElement) => {
    pinned.current = false;
    setAway(true);
    reread(el);
  }, [reread]);

  /// Keep the newest message on screen, unless the reader just opened something
  /// that pushed it off: then what they opened stays where they clicked it.
  const follow = useCallback((el: HTMLDivElement) => {
    const at = clicked.current;
    if (at && (Date.now() > at.until || !at.row.isConnected)) clicked.current = null;
    else if (at && at.row.getBoundingClientRect().height - at.height > 1 && el.scrollHeight - el.scrollTop - el.clientHeight > 1) {
      clicked.current = null;
      stay(el);
      return;
    }
    toNewest(el);
  }, [toNewest, stay]);

  /// The view held across a layout change above it. Our own scroll, like any
  /// placement, so the `scroll` event it raises does not read as the reader's.
  const holdView = useCallback((): boolean => {
    const el = ref.current;
    if (!el || trackedFor.current !== sessionKey) return false;
    if (pinned.current) {
      if (!landed.current || readerLeft(el, lastTop.current)) return false;
      const floor = el.firstElementChild instanceof HTMLElement && el.firstElementChild.style.minHeight;
      if (floor || el.scrollHeight - el.scrollTop - el.clientHeight > 1) follow(el);
      return true;
    }
    const view = viewAnchor.current;
    // Nothing was on screen to hold (the viewport was over a spacer), or the
    // viewport moved since the row was read: a scroll whose event has not
    // arrived yet (WebKit delivers a programmatic scroll's event late). That
    // move is the reader's; hold whatever is on screen now from here on.
    if (!view || readerLeft(el, view.top)) {
      reread(el);
      return false;
    }
    const top = anchorTop(el, view.anchor);
    if (top === undefined) {
      reread(el);
      return false;
    }
    if (Math.abs(top - el.scrollTop) <= 1) return true;
    const target = scrollInstantly(el, top);
    placedTop.current = target;
    lastTop.current = target;
    // Clamped at an end: the row could not go back all the way, so the view
    // is held from where it now is.
    viewAnchor.current = Math.abs(target - top) > 1 ? readView(el) : { anchor: view.anchor, top: target };
    return true;
  }, [sessionKey, reread, follow]);

  /// The opening placement: the last-read position when this chat has one, the
  /// latest message otherwise.
  const land = useCallback((el: HTMLDivElement) => {
    const scrollable = Math.max(0, el.scrollHeight - el.clientHeight);
    const remembered = readPositions.get(sessionKey);
    if (remembered && !remembered.pinned && scrollable > 0) {
      landed.current = true;
      // The row the reader was on, where it is now; the pixel offset only
      // when that row is not drawn.
      const top = remembered.anchor ? anchorTop(el, remembered.anchor) ?? remembered.top : remembered.top;
      place(el, Math.min(Math.max(0, top), scrollable), false);
      return;
    }
    // No remembered position, a remembered position that was pinned, or
    // nothing to scroll through yet: land pinned. When there is nothing to
    // scroll through, the top and the bottom are the same offset, so landing
    // pinned here also arms live follow right away, instead of leaving
    // `landed.current` false and stalling the follow effect forever waiting
    // for a commit that already happened. This is a programmatic placement,
    // so it never touches `readPositions` — the remembered offset survives,
    // and a later reopen can still restore it once the chat has grown.
    landed.current = true;
    place(el, scrollable, true);
  }, [place, sessionKey]);

  // Placement runs from the ref callback, not an effect: React attaches refs in
  // the commit phase, after the transcript's DOM exists and before the browser
  // paints, so the first frame a reader sees is already the latest message. (A
  // layout effect has the same timing but warns whenever this component is
  // rendered by `react-dom/server`.) Re-keying it on `populated` is what makes
  // history that lands seconds after the first commit still place: a chat
  // opened cold renders its shimmer first and its transcript later.
  const attach = useCallback((el: HTMLDivElement | null) => {
    ref.current = el;
    if (!el) return;
    if (trackedFor.current !== sessionKey) {
      trackedFor.current = sessionKey;
      landed.current = false;
      pinned.current = true;
      placedTop.current = null;
      previousFrame.current = null;
      viewAnchor.current = null;
      beforeCommit.current = undefined;
      clicked.current = null;
      setAway(false);
    }
    if (populated && !landed.current) land(el);
  }, [land, sessionKey, populated]);

  // Hydration prepends rows. Keep the reader's text where it was by adding the
  // height that arrived above them, before the frame paints. Chromium can do
  // this with scroll anchoring, but WKWebView and WebKitGTK do not implement
  // it, so the scroller disables anchoring and this runs on every engine.
  useIsomorphicLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const height = el.scrollHeight;
    const previous = previousFrame.current;
    previousFrame.current = { key: sessionKey, windowStart, total, headKey, height };
    if (!previous || previous.key !== sessionKey || pinned.current) return;
    // The first row changed: history arrived above the reader, or a long
    // chat's oldest turns were trimmed. Either way the row they are on holds
    // its place, when it is drawn and there is layout to read.
    const anchor = headKey !== previous.headKey ? readPositions.get(sessionKey)?.anchor : undefined;
    const anchored = anchor ? anchorTop(el, anchor) : undefined;
    if (anchored !== undefined) {
      if (Math.abs(anchored - el.scrollTop) > 1) rememberReadPosition(sessionKey, { top: place(el, anchored, false), pinned: false, anchor });
      if (anchor) heldAnchor.current = { anchor, until: Date.now() + SETTLE_MS };
      return;
    }
    // With layout to read, the row on screen is held wherever the rows above
    // it went, whatever moved them. The height sums below are for when there
    // is no row to hold.
    if (holdView()) return;
    // A shrink changes the branch; it is not history arriving above a reader.
    // A full mount is a jump to a row, not hydration.
    const hydrated = compensate && total >= previous.total && windowStart < previous.windowStart;
    // An earlier page landing above a fully mounted transcript (a chat that
    // reopened at a remembered offset mounts everything): every row it brings
    // mounts in this commit, above the reader.
    const prepended = windowStart === 0 && previous.windowStart === 0 && total > previous.total && headKey !== previous.headKey;
    if (!hydrated && !prepended) return;
    // Usually positive. The last slice also removes the earlier-history
    // placeholder, which can be taller than the rows it hands over to; the
    // reader's text moves up by that much and the offset follows it.
    const delta = height - previous.height;
    if (delta === 0) return;
    const target = place(el, el.scrollTop + delta, false);
    // The reader did not leave their text; the transcript moved under them.
    // Remember the offset that still points at that text; the row they are
    // on, and its place on screen, did not change.
    rememberReadPosition(sessionKey, { top: target, pinned: false, anchor: readPositions.get(sessionKey)?.anchor });
  });

  // The opening placement's second chance, and live follow after it: while the
  // reader is at the bottom, every new item and every streamed character pins
  // before the browser paints so new lines do not flash un-scrolled for a frame.
  // Sending a message follows it from wherever they were reading.
  const sent = useRef({ key: sessionKey, sending });
  useIsomorphicLayoutEffect(() => {
    const el = ref.current;
    if (!el || trackedFor.current !== sessionKey) return;
    const more = sent.current.key === sessionKey && sending > sent.current.sending;
    sent.current = { key: sessionKey, sending };
    if (!landed.current) { if (populated) land(el); return; }
    if (more) {
      clicked.current = null;
      heldAnchor.current = null;
      rememberReadPosition(sessionKey, { top: toNewest(el), pinned: true });
    } else if (pinned.current) follow(el);
  }, [land, toNewest, follow, sessionKey, populated, signature, sending]);

  // The layout can change with no commit here: an image decodes, a diagram
  // draws, a tool card expands, the window or the message box takes another
  // size. A reader at the bottom stays there; anyone else keeps their row.
  useEffect(() => {
    const el = ref.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      // Until it has landed, the rows here are still the chat being left.
      if (trackedFor.current !== sessionKey || !landed.current) return;
      if (pinned.current) {
        if (!readerLeft(el, lastTop.current)) follow(el);
        return;
      }
      // Rows above the reader finished leaving: hold their row again.
      const held = heldAnchor.current;
      if (held && Date.now() <= held.until) {
        const top = anchorTop(el, held.anchor);
        if (top !== undefined && Math.abs(top - el.scrollTop) > 1) place(el, top, false);
        return;
      }
      holdView();
    });
    observer.observe(el.firstElementChild ?? el);
    observer.observe(el);
    return () => observer.disconnect();
  }, [place, follow, holdView, sessionKey]);

  // A wheel turned up stops following at once, before the scroll it makes
  // reaches the page: a line streaming in between would undo it. And a click
  // is where the reader opens things, by mouse or keyboard. While a turn runs
  // only a control that opens something counts, because rows grow by
  // themselves then.
  const liveRef = useRef(live);
  useEffect(() => { liveRef.current = live; }, [live]);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const onWheel = (event: WheelEvent) => {
      if (!pinned.current || event.defaultPrevented || event.ctrlKey || event.deltaY > -1 || Math.abs(event.deltaX) > -event.deltaY) return;
      if (el.scrollTop > 0 && !scrollsInside(event.target, el)) stay(el);
    };
    const onClick = (event: MouseEvent) => {
      const target = event.target instanceof Element ? event.target : null;
      const row = target && [...el.firstElementChild?.children ?? []].find(child => child.contains(target));
      const opens = liveRef.current ? target?.closest("[aria-expanded], [data-show-all-steps], summary") : target;
      clicked.current = opens && row instanceof HTMLElement ? { row, height: row.getBoundingClientRect().height, until: Date.now() + SETTLE_MS } : null;
    };
    el.addEventListener("wheel", onWheel, { passive: true });
    el.addEventListener("click", onClick, true);
    return () => {
      el.removeEventListener("wheel", onWheel);
      el.removeEventListener("click", onClick, true);
    };
  }, [stay]);

  // The reader may already be up there when the next page becomes askable:
  // parked on the placeholder while rows hydrated, or in a chat too short to
  // scroll at all.
  useEffect(() => {
    const el = ref.current;
    if (el && onNearTop) askAbove(el);
  }, [askAbove, onNearTop, windowStart, total]);

  // Back to the latest message, instantly and pinned, so live follow resumes
  // from the same placement the opening landing uses.
  const jump = useCallback(() => {
    const el = ref.current;
    if (!el) return;
    clicked.current = null;
    const top = toNewest(el);
    // Our own move never reaches the scroll handler, so forget the row the
    // reader left here: a return lands on the newest message, and history
    // retention no longer keeps that row.
    heldAnchor.current = null;
    rememberReadPosition(sessionKey, { top, pinned: true });
    chatViewState.set(sessionKey, READING_FROM, undefined);
  }, [toNewest, sessionKey]);

  // A jump to an entry (search, a reply card) whose row was not mounted: it is
  // centred at once, so the smooth scroll the caller asks for next has nowhere
  // to go and never crosses rows that are still blank.
  const reveal = useCallback((row: HTMLElement) => {
    const el = ref.current;
    if (!el) return;
    const rect = row.getBoundingClientRect();
    const top = el.scrollTop + rect.top - el.getBoundingClientRect().top - Math.max(0, (el.clientHeight - rect.height) / 2);
    const pin = top >= el.scrollHeight - el.clientHeight - PIN_SLACK;
    heldAnchor.current = null;
    clicked.current = null;
    const target = place(el, top, pin);
    const anchor = pin ? undefined : viewAnchor.current?.anchor;
    rememberReadPosition(sessionKey, { top: target, pinned: pin, anchor });
    chatViewState.set(sessionKey, READING_FROM, anchor?.entryId);
  }, [place, sessionKey]);

  const subscribe = useCallback((listener: () => void) => {
    placedListeners.current.add(listener);
    return () => { placedListeners.current.delete(listener); };
  }, []);
  const handle = useMemo<ScrollerHandle>(() => ({ element: () => ref.current, beforeSwap, afterSwap, holdView, drift, release, reveal, subscribe }), [beforeSwap, afterSwap, holdView, drift, release, reveal, subscribe]);

  return <><div ref={attach} className={className} onScroll={event => {
    const el = event.currentTarget;
    const placed = placedTop.current;
    placedTop.current = null;
    // Our own move, arriving back as an event. Leave `pinned` alone: this is
    // what used to disarm live follow halfway through its own animation.
    if (placed !== null && Math.abs(el.scrollTop - placed) <= 1) return;
    const last = lastBox.current;
    lastBox.current = { width: el.clientWidth, height: el.clientHeight, content: el.scrollHeight };
    const laidOutAgain = el.clientWidth !== last.width || el.clientHeight !== last.height || el.scrollHeight !== last.content;
    if (landed.current && el.scrollTop < lastTop.current) {
      // The pane or the rows took another size since, and the offset was cut
      // on the way (a visual that shrinks and grows again between two frames):
      // the newest message is still what is read. A wheel turned up has
      // stopped following before it gets here.
      if (pinned.current && laidOutAgain) { follow(el); return; }
      // The transcript got shorter under a reader further up: their row goes
      // back in place, and they are not at the bottom because of it.
      if (!pinned.current && !readerLeft(el, lastTop.current) && holdView() && el.scrollHeight - el.scrollTop - el.clientHeight > 1) return;
    }
    heldAnchor.current = null;
    clicked.current = null;
    // Any move up stops following, unless it is the browser keeping a chat that
    // got shorter at its bottom. That never starts it, except with the whole
    // chat on screen. Coming back down to the bottom does.
    const moved = el.scrollTop - lastTop.current;
    const below = el.scrollHeight - el.scrollTop - el.clientHeight;
    lastTop.current = el.scrollTop;
    const fits = el.scrollHeight - el.clientHeight <= 1;
    if (moved < 0) pinned.current = fits || (pinned.current && below <= 1);
    else if (moved > 0) pinned.current ||= below < FOLLOW_SLACK;
    setAway(!pinned.current);
    const reading = readingAnchor(el);
    viewAnchor.current = reading ? { anchor: reading, top: el.scrollTop } : null;
    const anchor = pinned.current ? undefined : reading;
    rememberReadPosition(sessionKey, { top: el.scrollTop, pinned: pinned.current, anchor });
    chatViewState.set(sessionKey, READING_FROM, anchor?.entryId);
    askAbove(el);
  }}><ScrollerContext.Provider value={handle}>{children}</ScrollerContext.Provider></div>
  {/* A sibling of the scroller, not a child: it holds still while the
      transcript moves, and clears the host's 2rem bottom fade. */}
  <AnimatePresence>
    {away && <motion.button
      key="jump"
      type="button"
      aria-label="Jump to latest message"
      title="Jump to latest"
      initial={enter({ opacity: 0, y: 6 })}
      animate={{ opacity: 1, y: 0 }}
      exit={{ opacity: 0, y: 6 }}
      transition={jumpTransition}
      onClick={jump}
      className="u-glass-popover absolute bottom-10 left-1/2 z-10 -ml-4 inline-flex size-8 items-center justify-center rounded-full text-muted-foreground shadow-sm transition-colors hover:bg-accent hover:text-foreground"
    ><ArrowDown className="size-4" aria-hidden="true"/></motion.button>}
  </AnimatePresence></>;
}

/// *This item is in progress.* A running tool call, a plan step being executed,
/// a worker still going. Deliberately not the thinking row: thinking is about
/// text still arriving, this is about an operation still running, and
/// `docs/transcript-behavior-contract.md` keeps the two apart.
function PulseDot({ size = 8 }: { size?: number }) {
  return <span className="inline-block flex-none rounded-full bg-muted-foreground/60 animate-thinking-pulse" style={{ width: size, height: size }} aria-hidden="true" />;
}

/// Whether an item's text is still arriving. Both spellings are recognized for
/// the same reason the reducer recognizes both: the codec defaults a started
/// thought to `streaming`, and an older durable entry may still say
/// `inProgress`.
function isStreamingText(status?: string): boolean {
  return status === "streaming" || status === "inProgress";
}

function GreetingEmpty({ projectName }: { projectName?: string }) {
  // The same plain question the new-chat screen asks, naming the project.
  const greeting = welcomeHeadline(projectName);
  const lines = useMemo(() => projectGreetingLines(projectName), [projectName]);
  return <Empty title={greeting.headline} parts={greeting.parts} lines={lines} />;
}

/// Placeholder rows shaped like a transcript while an existing chat's history
/// loads. `forestEntries === undefined` means "not yet fetched"; `[]` means
/// "fetched and empty" (a genuinely new chat) and keeps the greeting. It sits
/// in the transcript's own column and padding, so the real rows replace it in
/// place. No copy: shimmer bars plus a screen-reader label.
const SKELETON_ROWS: readonly { kind: "user" | "prose" | "tool"; bars: readonly string[] }[] = [
  { kind: "user", bars: ["w-2/5"] },
  { kind: "prose", bars: ["w-full", "w-11/12", "w-3/5"] },
  { kind: "tool", bars: ["w-1/3"] },
  { kind: "prose", bars: ["w-10/12", "w-2/5"] },
  { kind: "user", bars: ["w-1/3"] },
  { kind: "prose", bars: ["w-full", "w-3/4"] },
];

/// The overview card's column (SessionDock: w-72 and its pr-3) plus the
/// scroll's own side padding: the rows stay where they sat beside the card.
const OVERVIEW_INSET = "pr-79 sm:pr-83";

/// Transcript-shaped placeholder rows. Decorative: the region around them names the wait.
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

/** A chat whose history could not be read, in place of the skeleton that
 * would otherwise stay up for good. */
function ChatHistoryError({ message, onRetry }: { message: string; onRetry: () => void }) {
  return <div role="alert" className="absolute inset-0 flex flex-col items-center justify-center px-4 text-center sm:px-6">
    <div className="flex w-full max-w-[440px] flex-col items-center">
      <h2 className="text-balance font-display text-xl font-medium leading-tight tracking-tight text-foreground">Couldn&apos;t load this conversation</h2>
      <p className="mt-2.5 max-w-[380px] text-ui leading-relaxed text-muted-foreground">{message}</p>
      <Button variant="outline" size="sm" className="mt-4" onClick={onRetry}>Try again</Button>
    </div>
  </div>;
}

/// The rows above the oldest one on screen, while they load. Same shapes as the
/// opening skeleton, so a reader who scrolls to the top sees more conversation
/// coming rather than what looks like the start of the chat. Fades out toward
/// the top: it stands for history that continues past it.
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

/// The host writes these as italic stand-ins when a turn is only a worker
/// directive. They are status, not prose, so they go through ThinkingRow.
const WORKER_STATUS = /^_(Delegating to a worker|Checking on workers|Steering a worker|Stopping a worker)\u2026_$/;

/** The chat's terminal, held back from every Markdown surface but the
 *  agent's own reply: a shell line in a tool result, a thought or a draft for
 *  someone else is text, not a command offered to the person. */
const ChatRunInTerminal = createContext<RunInTerminal | null>(null);

/** Stop for a chat's `!` runs, one function per chat, so a settled run's
 *  memoized card never redraws for a fresh callback. */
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

/// Prose, from either side of the conversation.
///
/// Memoized on the row's own signature rather than on object identity: a live
/// turn hands the transcript a freshly folded copy of every item twenty times a
/// second, and a settled message that re-renders on each of them is most of
/// what made a hundred-step turn stop responding. Streaming prose still
/// re-renders on every chunk, because its text length moves.
/// What the backend did with a message sent mid-turn: it either joined the
/// running step or waits for it to finish. Said right above the message,
/// aligned with it, since that is what the reader is looking at.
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
    const windows = attachedWindowLabels(item.data);
    // The actions sit beside the bubble, out of flow: a hidden bar must not
    // leave an empty line of padding under every message the user sent.
    return <>
      {delivery && <DeliveryLabel note={delivery}/>}
      <div data-message-role="user" className={cn(BUBBLE, "group relative")}>
        {item.text.trim() ? <UserText text={item.text} onRevealEntry={onRevealEntry}/> : null}
        {actions && <div data-reply-actions className="absolute bottom-0 right-full mr-1 flex items-center gap-0.5 opacity-0 transition-opacity focus-within:opacity-100 group-hover:opacity-100">{actions}</div>}
        <AttachedWindows labels={windows}/>
        {attachments.length > 0 && <div className="flex flex-wrap justify-end gap-1.5 pt-1.5">
          {attachments.map((dataUri, index) => <AttachedImage key={index} src={dataUri} alt={`Attached image ${index + 1}`}/>)}
        </div>}
      </div>
    </>;
  }
  // No bubble, no card: the agent writes straight onto the canvas, in body
  // ink a step under `foreground` so prose reads as text rather than chrome.
  return <div data-message-role="assistant" className="group relative w-full min-w-0 text-body text-body">
    {subagentSource(item) && <div className="mb-1"><SubagentChip item={item}/></div>}
    {/* An empty streaming reply is covered by the persistent TurnStatusRow
        below, so it does not draw a second ThinkingRow. */}
    {isStreamingText(item.status) && !item.text.trim() ? null : <StreamedProse text={item.text} streaming={item.status === "streaming"} />}
    {turnEnd?.changes && <TurnChangesCard changes={turnEnd.changes} onReview={onReviewChanges} className="mt-4"/>}
    {/* A reply that closes its turn carries the turn's caption, always shown,
        with the actions in flow before it: shown on the latest reply, and on
        an older one revealed on hover in the space they keep. */}
    {turnEnd?.line ? <div data-turn-footer className="-ml-1.5 mt-1.5 flex min-h-7 min-w-0 items-center gap-0.5">
      {actions && <div
        data-reply-actions={latest ? "latest" : "hover"}
        className={cn("flex items-center gap-0.5", !latest && "opacity-0 transition-opacity focus-within:opacity-100 group-hover:opacity-100")}
      >{actions}</div>}
      <TurnLine line={turnEnd.line} className="ml-1.5 min-w-0 truncate"/>
    </div>
    /* The latest reply keeps its bar in flow and visible. Older replies float
       theirs into the gap below on hover, so a hidden bar costs no height. */
    : actions && <div
      data-reply-actions={latest ? "latest" : "hover"}
      className={cn("-ml-1.5 flex items-center gap-0.5", latest
        ? "mt-1.5"
        : "absolute left-0 top-full z-10 opacity-0 transition-opacity focus-within:opacity-100 group-hover:opacity-100")}
    >{actions}</div>}
  </div>;
}, (previous, next) => previous.latest === next.latest && previous.delivery === next.delivery && previous.onRemember === next.onRemember && previous.onReply === next.onReply && previous.onRevealEntry === next.onRevealEntry && previous.onForkSession === next.onForkSession && previous.onRewind === next.onRewind && previous.rewindable === next.rewindable && previous.turnEnd === next.turnEnd && previous.onReviewChanges === next.onReviewChanges && sameItem(previous.item, next.item));

/** The tallest an attached picture is drawn, in pixels. */
const ATTACHED_IMAGE_HEIGHT = 160;

/// A picture on a message, at its final size before it has decoded, so it
/// never pushes the text under it down. One whose header does not give a size
/// is only held to the same height.
function AttachedImage({ src, alt }: { src: string; alt: string }) {
  const box = useMemo(() => {
    const size = imageSize(src);
    return size && fitHeight(size, ATTACHED_IMAGE_HEIGHT);
  }, [src]);
  return box
    ? <img src={src} alt={alt} width={box.width} height={box.height} className="h-auto max-w-full self-start rounded-panel"/>
    : <img src={src} alt={alt} className="max-h-40 self-start rounded-panel"/>;
}

/// The windows sent with a message (Appshots), by name: their text went to the
/// agent only.
function AttachedWindows({ labels }: { labels: readonly string[] }) {
  return <>{labels.map((label, index) => <p key={index} data-attached-window="" className="flex min-w-0 items-center gap-1.5 text-meta text-muted-foreground">
    <AppWindow size={12} className="shrink-0" aria-hidden="true"/>
    <span className="min-w-0 truncate">{label}</span>
  </p>)}</>;
}

/// What the user wrote. A reply draws the message it answers as a card on
/// top, not the raw quote the agent received; anything else is the text as is.
/// Only the user's own words fold when they are long: the card is already cut
/// to two lines, and folding it away would hide what the words answer.
function UserText({ text, onRevealEntry }: { text: string; onRevealEntry?: (entryId: string) => void }) {
  const reply = parseReplyPrompt(text);
  if (!reply) return <MentionText text={text} clamp/>;
  return <>
    <ReplyQuoteCard target={reply.target} onReveal={onRevealEntry}/>
    {reply.text ? <MentionText text={reply.text} clamp/> : null}
  </>;
}

/// One icon in a message's action bar: 28px, with the name in a tooltip.
function ReplyAction({ label, title, onClick, children }: { label: string; title?: string; onClick: () => void; children: ReactNode }) {
  return <Button
    variant="quiet"
    size="icon-xs"
    aria-label={label}
    tooltip={title ?? label}
    onClick={onClick}
  >{children}</Button>;
}

/// Resends a failed turn's message; settles when the send has.
type RetryTurn = (prompt: ConversationItem) => Promise<void> | void;

/// Copies the message as the Markdown it was written in, then ticks.
function CopyReplyButton({ text }: { text: string }) {
  const { copied, copy } = useCopy(text, 1500);
  return <ReplyAction label={copied ? "Copied" : "Copy"} onClick={copy}>
    {copied ? <Check size={14} aria-hidden="true"/> : <Copy size={14} aria-hidden="true"/>}
  </ReplyAction>;
}

const ItemView = memo(function ItemView({ item, sessionId, delivery, latest, readOnly, turnActive, openRun, autoExpandEditActivity, onResolve, onAnswerQuestion, onApproveAutoPlan, onLoadAutoSandbox, onRequestAutoPlanChanges, onRetryAutoPlan, onCancelAutoRun, onOpenSession, onRefreshBase, onRetryWorker, onOpenAgent, onRetryCompaction, onRemember, onReply, onRevealEntry, onForkSession, onRewind, rewindable, errorContext, retryPrompt, onRetryTurn, onEditTurn, turnEnd, onReviewChanges }: { item: ConversationItem; sessionId?: string; delivery?: DeliveryNote; latest?: boolean; readOnly?: boolean; turnActive: boolean; openRun?: boolean; autoExpandEditActivity: boolean; onResolve: ResolvePermission; onAnswerQuestion: ResolveQuestion; onApproveAutoPlan?: (planId: string, sandbox?: AutoSandboxSetup) => Promise<void> | void; onLoadAutoSandbox?: LoadSandbox; onRequestAutoPlanChanges?: (planId: string, revision: number) => void; onRetryAutoPlan?: (prompt: string) => Promise<void> | void; onCancelAutoRun?: () => Promise<void> | void; onOpenSession?: (sessionId: string) => void; onRefreshBase?: () => Promise<void>; onRetryWorker?: (childSessionId: string) => Promise<void>; onOpenAgent?: (childSessionId: string) => void; onRetryCompaction?: () => Promise<void>; onRemember?: (text: string) => void; onReply?: (item: ConversationItem) => void; onRevealEntry?: (entryId: string) => void; onForkSession?: (sessionId: string, entryId: string) => void; onRewind?: (sessionId: string, entryId: string) => void; rewindable?: boolean; errorContext?: ErrorContext; retryPrompt?: ConversationItem; onRetryTurn?: RetryTurn; onEditTurn?: (prompt: ConversationItem) => void; /** What closes the turn when this row is its last; a reply draws it, `TranscriptEntry` draws it after anything else. */ turnEnd?: TurnEnd; onReviewChanges?: () => void }) {
  if (readOnly) { onResolve = () => undefined; onAnswerQuestion = () => undefined; }
  if (item.type === "message") return <MessageRow item={item} sessionId={sessionId} delivery={delivery} latest={latest} onRemember={onRemember} onReply={onReply} onRevealEntry={onRevealEntry} onForkSession={onForkSession} onRewind={onRewind} rewindable={rewindable} turnEnd={turnEnd} onReviewChanges={onReviewChanges}/>;
  if (item.data.staleBase === true) return <StaleBaseCard item={item} onRefresh={onRefreshBase}/>;
  if (item.type === "reasoning") return <Reasoning item={item}/>;
  if (item.type === "plan") return <PlanCard item={item}/>;
  if (item.type === "auto-plan") return <AutoPlanCard item={item} readOnly={readOnly} onApprove={onApproveAutoPlan} onLoadSandbox={onLoadAutoSandbox} onRequestChanges={onRequestAutoPlanChanges} onRetry={onRetryAutoPlan} onCancel={onCancelAutoRun}/>;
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
    // Bookkeeping reads past as a faint line. Only a failure the reader can act
    // on keeps the card, because it carries the retry.
    return item.status === "failed" ? <ForestCard item={item} onRetryCompaction={onRetryCompaction}/> : <ForestLine item={item}/>;
  }
  if (item.type === "model-change") return <ModelChangedRow item={item}/>;
  if (item.type === "raw") return <RawEvent item={item}/>;
  if (item.type === "error" && item.status === "retrying") return <RetryingRow item={item}/>;
  if (item.type === "error") return <ErrorCard item={item} errorContext={errorContext} retryPrompt={retryPrompt} onRetryTurn={onRetryTurn} onEditTurn={onEditTurn}/>;
  if (isHtmlRenderItem(item)) return <HtmlRenderCall item={item} turnActive={turnActive}/>;
  if (isPersonalAppItem(item)) return <PersonalAppDraftCall item={item} sessionId={sessionId} readOnly={readOnly}/>;
  if (isThemeDraftItem(item)) return <ThemeDraftCall item={item} sessionId={sessionId} readOnly={readOnly}/>;
  if (isOutgoingItem(item)) return <OutgoingCard item={item} sessionId={sessionId} readOnly={readOnly}/>;
  const sharingApproval = agentSharingApprovalId(item);
  if (sharingApproval) return <AgentSharingCard approvalId={sharingApproval} sessionId={sessionId} readOnly={readOnly}/>;
  const orgApproval = orgChangeApprovalId(item);
  if (orgApproval) return <OrgChangeCard approvalId={orgApproval} sessionId={sessionId} readOnly={readOnly}/>;
  if (isShellRunItem(item)) return <ShellRunCard item={item} onStop={sessionId && !readOnly ? stopShellRun(sessionId) : undefined}/>;
  return <ActivityGroup items={[item]} turnActive={turnActive} openRun={openRun} autoExpandEditActivity={autoExpandEditActivity}/>;
});

/** What one row draws beyond the props every row shares (`RowCommon`). */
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

/**
 * The row objects drawn last render wherever a row says the same thing.
 * `groupItems` wraps every row afresh on each live frame, and a fresh wrapper
 * is a new prop: every row of a long chat re-rendered for every token.
 */
function useStableRows(rows: Rendered[]): Rendered[] {
  const held = useRef(new Map<string, Rendered>());
  // oxlint-disable-next-line react/refs -- an identity cache, written as the rows are derived
  return useMemo(() => keepStable(held, rows, row => row.key, sameRendered), [rows]);
}

/**
 * A run of turns with its own presence group. Only the block a frame touched
 * renders; the rest skip, rows and motion wrappers included.
 * `entrance` is read once, when the block mounts (AnimatePresence's `initial`).
 */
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

/** The blocks the window mounts, by key, and whether it runs to the newest block. */
type MountedWindow = { chat: string; keys: readonly string[]; toEnd: boolean };
/** The rows the reader is using: focus, and the two ends of a selection. */
type InUse = { focus?: string; selection?: readonly [string, string] };

function sameInUse(left: InUse, right: InUse): boolean {
  return left.focus === right.focus && left.selection?.[0] === right.selection?.[0] && left.selection?.[1] === right.selection?.[1];
}

/** The first of the transcript's own children: the spacer on top, or the first row. */
const TRANSCRIPT_LEAD = ":scope > [data-transcript-spacer], :scope > [data-row-key]";
/** How long after the last scroll event the reader counts as at rest. */
const SCROLL_IDLE_MS = 150;
/** How long after a scroll the transcript's height may not drop. */
const FLOOR_MS = 600;

/** Whether a row draws, or holds, the entry with this id. */
function rowHoldsEntry(entry: Rendered, entryId: string): boolean {
  return entry.kind === "item" ? entry.item.entryId === entryId : entry.items.some(item => item.entryId === entryId);
}

/**
 * The transcript's blocks, with only those near the reader mounted.
 *
 * Without real layout (jsdom, a pane hidden from the start) every block
 * mounts, exactly as before. Once a row has measured, the blocks that meet the
 * viewport and an overscan around it mount, and each run of the others is a
 * spacer as tall as its rows were (or, never seen, the chat's average row).
 * A block that leaves unmounts whole, so its rows go at once with no exit
 * animation, and one the window mounts (back, or for the first time) mounts
 * without an entrance: only a block that arrives in the chat rises in.
 *
 * What the reader is using never unmounts: the block with keyboard focus, the
 * blocks a selection spans, and the entry a jump is going to. Every change to
 * what is mounted above the reader is followed, before paint, by the scroller
 * putting the row on screen back where it was.
 */
const TranscriptBlocks = memo(function TranscriptBlocks({ chatKey, presenceKey, density, blocks, common, entrance, highlightEntryId, onLayout }: {
  /** The chat the rows belong to: the key the scroller remembers it by. */
  chatKey: string;
  /** The prefix of every block's React key. */
  presenceKey: string;
  density: "comfortable" | "compact";
  blocks: TranscriptBlock<RowView>[];
  common: RowCommon;
  entrance: boolean;
  highlightEntryId?: string | null;
  /** The transcript has real layout: the whole held history can be the scroll height. */
  onLayout?: () => void;
}) {
  const scroller = useContext(ScrollerContext);
  const [virtual, setVirtual] = useState(transcriptLayoutSeen);
  const heights = useMemo(() => rowHeights(`${chatKey}:${density}`), [chatKey, density]);
  const [mountedWindow, setMountedWindow] = useState<MountedWindow | null>(null);
  const [inUse, setInUse] = useState<InUse>({});
  const [gap, setGap] = useState(DEFAULT_ROW_GAP);

  const extents = blockExtents(blocks, block => block.rows.map(row => row.entry.key), heights);
  const blockAt = useMemo(() => new Map(blocks.map((block, index) => [block.key, index])), [blocks]);
  const rowBlock = useMemo(() => {
    const map = new Map<string, number>();
    blocks.forEach((block, index) => { for (const row of block.rows) map.set(row.entry.key, index); });
    return map;
  }, [blocks]);
  const target = useMemo(() => {
    if (!highlightEntryId) return -1;
    return blocks.findIndex(block => block.rows.some(row => rowHoldsEntry(row.entry, highlightEntryId)));
  }, [blocks, highlightEntryId]);

  // The window this render draws: the one the last scroll chose, followed to
  // wherever its blocks are now; the opening one before any scroll has.
  let range: WindowRange;
  if (!virtual) range = { first: 0, last: blocks.length - 1 };
  else {
    let first = -1;
    let last = -1;
    if (mountedWindow?.chat === chatKey) {
      for (const key of mountedWindow.keys) {
        const index = blockAt.get(key);
        if (index === undefined) continue;
        if (first < 0 || index < first) first = index;
        if (index > last) last = index;
      }
      if (first >= 0 && mountedWindow.toEnd) last = blocks.length - 1;
    }
    if (first >= 0) range = { first, last };
    else {
      const remembered = readPositions.get(chatKey);
      const around = remembered && !remembered.pinned && remembered.anchor ? rowBlock.get(remembered.anchor.key) ?? rowBlock.get(remembered.anchor.next?.key ?? "") : undefined;
      range = initialWindow(extents, lastTranscriptViewport(), around);
    }
  }
  const kept = new Set<number>();
  if (target >= 0) kept.add(target);
  const focused = inUse.focus === undefined ? undefined : rowBlock.get(inUse.focus);
  // The blocks either side of focus too: Tab and Shift+Tab move into a
  // neighbour, which must be mounted before the key moves focus.
  if (focused !== undefined) for (const index of [focused - 1, focused, focused + 1]) if (index >= 0 && index < blocks.length) kept.add(index);
  let selected: WindowRange | null = null;
  if (inUse.selection) {
    const from = rowBlock.get(inUse.selection[0]);
    const to = rowBlock.get(inUse.selection[1]);
    if (from !== undefined || to !== undefined) selected = { first: Math.min(from ?? to!, to ?? from!), last: Math.max(from ?? to!, to ?? from!) };
  }
  const mounted = (index: number) => (index >= range.first && index <= range.last) || kept.has(index) || (!!selected && index >= selected.first && index <= selected.last);
  const parts = windowParts(blocks.length, mounted, extents, gap);
  // The spacer on top, at its rows' heights.
  const topSpacer = parts[0]?.kind === "spacer" ? parts[0].height : 0;

  // How much taller (or, negative, shorter) the spacer on top is drawn than its
  // rows add up to: what it absorbed while the reader scrolled. Zero at rest.
  const topAdjust = useRef({ chat: chatKey, value: 0 });
  const lastScroll = useRef(-Infinity);

  // What the callbacks below read: the latest render, not the one that made them.
  const latest = useRef({ blocks, extents, range, virtual, chatKey, heights, gap, topSpacer });
  useIsomorphicLayoutEffect(() => { latest.current = { blocks, extents, range, virtual, chatKey, heights, gap, topSpacer }; });

  // Cut a new window when the viewport has moved past the current one. In a
  // frame callback, so a fling does it at most once a frame; drawn before that
  // frame paints, so the reader never sees a spacer where rows belong.
  const refresh = useCallback((sync: boolean) => {
    const now = latest.current;
    const el = scroller?.element();
    const content = el?.firstElementChild;
    if (!now.virtual || !el || !content || !el.clientHeight || !now.blocks.length) return;
    noteTranscriptLayout(el.clientHeight);
    const lead = content.querySelector<HTMLElement>(TRANSCRIPT_LEAD);
    const box = el.getBoundingClientRect();
    const origin = lead ? lead.getBoundingClientRect().top - box.top + el.scrollTop : 0;
    // Where the viewport is in the heights the window plans with. A spacer on
    // top that absorbed a move is drawn at another height than its rows add
    // up to: inside it, scale; below it, shift.
    const drawn = lead?.hasAttribute("data-transcript-spacer") ? lead.getBoundingClientRect().height : 0;
    const planned = lead?.hasAttribute("data-transcript-spacer") ? now.topSpacer : 0;
    const offset = el.scrollTop - origin;
    const at = Math.abs(drawn - planned) <= 1 ? offset : offset < drawn && drawn > 0 ? offset * planned / drawn : offset + planned - drawn;
    let next = planWindow(now.extents, 0, at, el.clientHeight, now.range);
    // While the spacer on top holds a move it absorbed, its first block stays
    // in it: mounting that block would hand the move to the scroll offset in
    // the middle of a scroll. It mounts once the scrolling stops.
    if (next.first === 0 && next.last > 0 && topAdjust.current.value && performance.now() - lastScroll.current < SCROLL_IDLE_MS) next = { first: 1, last: next.last };
    if (next.first === now.range.first && next.last === now.range.last) return;
    // The page may not get shorter while the window swaps. React removes the
    // blocks that leave before it inserts the ones that arrive, and a layout
    // read in between (an unmounting row's cleanup) sees only the spacer on
    // top: WebKit clamps the scroll offset to that height at once, and a
    // reader who had just jumped down lands back up the chat. Chromium defers
    // the clamp to the next frame. Settling the commit lifts the floor.
    if (content instanceof HTMLElement) content.style.minHeight = `${content.getBoundingClientRect().height}px`;
    const update = () => setMountedWindow({
      chat: now.chatKey,
      keys: now.blocks.slice(next.first, next.last + 1).map(block => block.key),
      toEnd: next.last >= now.blocks.length - 1,
    });
    if (sync) flushSync(update);
    else update();
  }, [scroller]);
  const frame = useRef(0);
  const schedule = useCallback(() => {
    if (frame.current || typeof requestAnimationFrame === "undefined") return;
    frame.current = requestAnimationFrame(() => {
      frame.current = 0;
      refresh(true);
    });
  }, [refresh]);
  useEffect(() => () => { if (frame.current) cancelAnimationFrame(frame.current); }, []);

  // Rows measured once per block object: an unchanged block keeps its object
  // (`keepStableBlocks`), and later growth arrives through the observer.
  const measured = useRef(new WeakSet<TranscriptBlock<RowView>>());
  const observer = useRef<ResizeObserver | null>(null);
  const observed = useRef(new Set<Element>());
  const seen = useRef<{ chat: string; keys: Set<string> }>({ chat: chatKey, keys: new Set() });
  const contiguous = useRef<WindowRange | null>(null);
  const revealed = useRef<string | null>(null);
  const readOffset = useCallback(() => scroller?.beforeSwap(), [scroller]);

  /** The mounted rows by key, and every row of a newly drawn block measured. */
  const measure = (el: HTMLElement, content: HTMLElement): Map<string, HTMLElement> => {
    const rows = new Map<string, HTMLElement>();
    for (const child of content.children) {
      const key = (child as HTMLElement).dataset?.rowKey;
      if (key) rows.set(key, child as HTMLElement);
    }
    const rowGap = Number.parseFloat(getComputedStyle(content).rowGap);
    const step = Number.isFinite(rowGap) ? rowGap : gap;
    if (step !== gap) setGap(step);
    for (const part of parts) {
      if (part.kind !== "block") continue;
      const block = blocks[part.index]!;
      if (measured.current.has(block)) continue;
      measured.current.add(block);
      for (const row of block.rows) {
        const element = rows.get(row.entry.key);
        heights.set(row.entry.key, element ? element.getBoundingClientRect().height + step : 0);
      }
    }
    noteTranscriptLayout(el.clientHeight);
    return rows;
  };

  // The first real layout: rows that measure, in a scroller that has a height.
  // In the frame after a commit, so the scroller is attached and the opening
  // frame has painted; until then every row stays mounted, which is all jsdom
  // ever sees. A later commit retires the frame this one asked for.
  useEffect(() => {
    if (virtual || typeof ResizeObserver === "undefined" || typeof requestAnimationFrame === "undefined") return;
    let live = true;
    const handle = requestAnimationFrame(() => {
      const el = scroller?.element();
      const content = el?.firstElementChild;
      if (!live || !el || !el.clientHeight || !(content instanceof HTMLElement)) return;
      const sample = content.querySelector<HTMLElement>(":scope > [data-row-key]");
      if (!sample?.getBoundingClientRect().height) return;
      measure(el, content);
      setVirtual(true);
    });
    return () => {
      live = false;
      cancelAnimationFrame(handle);
    };
  });

  /** After a commit: measure and observe what mounted, hold the reader's row,
   *  centre a jump, and look again at the window. False before the scroller is
   *  attached (a transcript's first commit attaches it after this runs). */
  const settle = (): boolean => {
    const el = scroller?.element();
    const content = el?.firstElementChild;
    if (!el || !(content instanceof HTMLElement)) return false;
    content.style.minHeight = "";
    scroller?.afterSwap();
    const rows = measure(el, content);
    if (!observer.current) {
      observer.current = new ResizeObserver(entries => {
        const now = latest.current;
        let moved = false;
        for (const entry of entries) {
          const element = entry.target as HTMLElement;
          const key = element.dataset.rowKey;
          if (!key || !element.isConnected) continue;
          const height = (entry.borderBoxSize?.[0]?.blockSize ?? element.getBoundingClientRect().height) + now.gap;
          if (now.heights.get(key) === height) continue;
          now.heights.set(key, height);
          moved = true;
        }
        if (!moved) return;
        // A row above the reader changed height while the transcript's total
        // did not (another row made up for it, or the height floor held it):
        // the scroller's own observer sees nothing, so hold the row here.
        scroller?.holdView();
        schedule();
      });
    }
    for (const element of observed.current) {
      if (element.isConnected) continue;
      observer.current.unobserve(element);
      observed.current.delete(element);
    }
    for (const element of rows.values()) {
      if (observed.current.has(element)) continue;
      observer.current.observe(element);
      observed.current.add(element);
    }
    // What mounted or unmounted above the reader moved their row: put it back.
    // While they scroll, by resizing the spacer on top, which leaves the scroll
    // offset alone: writing it would stop a smooth scroll in flight (the Home
    // key, a page key, a jump). At rest, by moving the offset; the spacer goes
    // back to its rows' heights once the scrolling stops.
    const lead = content.querySelector<HTMLElement>(TRANSCRIPT_LEAD);
    const spacerOnTop = !!lead?.hasAttribute("data-transcript-spacer");
    if (!spacerOnTop || topAdjust.current.chat !== chatKey) topAdjust.current = { chat: chatKey, value: 0 };
    const moved = scroller?.drift();
    if (lead && spacerOnTop && moved !== undefined && Math.abs(moved) > 1 && performance.now() - lastScroll.current < SCROLL_IDLE_MS) {
      const height = lead.getBoundingClientRect().height;
      const next = Math.max(0, height - moved);
      lead.style.height = `${next}px`;
      topAdjust.current = { chat: chatKey, value: topAdjust.current.value + next - height };
    }
    scroller?.holdView();
    // A jump to an entry the window did not hold: centre it now.
    if (!highlightEntryId) revealed.current = null;
    else if (revealed.current !== highlightEntryId) {
      revealed.current = highlightEntryId;
      const before = contiguous.current;
      const outside = !before || target < before.first || target > before.last;
      const row = target >= 0 && outside ? document.getElementById(`forest-entry-${highlightEntryId}`) : null;
      if (row && content.contains(row)) scroller?.reveal(row);
    }
    contiguous.current = range;
    schedule();
    return true;
  };

  const unsettled = useRef(false);
  useIsomorphicLayoutEffect(() => {
    if (seen.current.chat !== chatKey) seen.current = { chat: chatKey, keys: new Set() };
    // Every block in the chat, mounted or not: a block the window mounts as
    // the reader scrolls was already there, so it mounts without an entrance:
    // history the reader scrolls to does not rise in as if it just arrived.
    for (const block of blocks) seen.current.keys.add(block.key);
    if (virtual) unsettled.current = !settle();
  });
  // The commit that attached the scroller: settle once it is there.
  useEffect(() => {
    if (!unsettled.current) return;
    unsettled.current = !settle();
  });
  useEffect(() => () => observer.current?.disconnect(), []);

  // Once the page has real layout, the chat can hold its whole history as
  // scroll height; after the first paint, so the opening frame stays small.
  useEffect(() => { if (virtual) onLayout?.(); }, [virtual, onLayout]);

  useEffect(() => {
    const el = scroller?.element();
    if (!virtual || !el || !scroller) return;
    let idle = 0;
    let lift = 0;
    // At rest: the spacer on top back to its rows' heights, and the reader's
    // row held by the offset instead.
    // At the top edge the reader asked for the top: they get the chat's first
    // rows, not the row they passed on the way.
    const rest = () => {
      const adjust = topAdjust.current;
      if (!adjust.value) return;
      topAdjust.current = { chat: adjust.chat, value: 0 };
      const lead = el.firstElementChild?.querySelector<HTMLElement>(TRANSCRIPT_LEAD);
      if (lead?.hasAttribute("data-transcript-spacer")) lead.style.height = `${latest.current.topSpacer}px`;
      if (el.scrollTop <= 1) scroller.release();
      else scroller.holdView();
      refresh(true);
    };
    const onMove = () => {
      lastScroll.current = performance.now();
      schedule();
      window.clearTimeout(idle);
      idle = window.setTimeout(rest, SCROLL_IDLE_MS);
    };
    const onScroll = () => {
      // The floor `refresh` sets, from the scroll on: what a scroll sets off
      // in the chat (history retention trimming rows above a reader who came
      // down to the newest message) commits through the same swap.
      const content = el.firstElementChild;
      if (content instanceof HTMLElement && !content.style.minHeight) content.style.minHeight = `${content.getBoundingClientRect().height}px`;
      // Lifted a while after the scrolling stops, when no commit has: a group
      // that closes must not leave blank space under the last row.
      window.clearTimeout(lift);
      lift = window.setTimeout(() => { if (content instanceof HTMLElement) content.style.minHeight = ""; }, FLOOR_MS);
      onMove();
    };
    // The opening placement may have scrolled before this listened.
    schedule();
    el.addEventListener("scroll", onScroll, { passive: true });
    window.addEventListener("resize", onMove);
    const unsubscribe = scroller.subscribe(() => refresh(false));
    const rowOf = (node: Node | null | undefined): string | undefined => {
      const element = node instanceof Element ? node : node?.parentElement;
      const row = element?.closest<HTMLElement>("[data-row-key]");
      return row && el.contains(row) ? row.dataset.rowKey : undefined;
    };
    const onFocusIn = (event: FocusEvent) => setInUse(previous => {
      const next = { ...previous, focus: rowOf(event.target as Node) };
      return sameInUse(previous, next) ? previous : next;
    });
    const onFocusOut = (event: FocusEvent) => setInUse(previous => {
      const next = { ...previous, focus: rowOf(event.relatedTarget as Node | null) };
      return sameInUse(previous, next) ? previous : next;
    });
    const onSelection = () => {
      const selection = document.getSelection();
      if (!selection || selection.isCollapsed) { setInUse(previous => previous.selection ? { ...previous, selection: undefined } : previous); return; }
      const from = rowOf(selection.anchorNode);
      const to = rowOf(selection.focusNode);
      setInUse(previous => {
        const next = { ...previous, selection: from || to ? [from ?? to!, to ?? from!] as const : undefined };
        return sameInUse(previous, next) ? previous : next;
      });
    };
    el.addEventListener("focusin", onFocusIn);
    el.addEventListener("focusout", onFocusOut);
    document.addEventListener("selectionchange", onSelection);
    return () => {
      el.removeEventListener("scroll", onScroll);
      window.removeEventListener("resize", onMove);
      el.removeEventListener("focusin", onFocusIn);
      el.removeEventListener("focusout", onFocusOut);
      document.removeEventListener("selectionchange", onSelection);
      window.clearTimeout(idle);
      window.clearTimeout(lift);
      unsubscribe();
    };
  }, [virtual, scroller, schedule, refresh]);

  /* oxlint-disable react/refs -- `seen` only decides a block's entrance, which its first render alone reads; `topAdjust` mirrors a height settle already drew */
  return <><BeforeCommit read={readOffset}/>{parts.map(part => part.kind === "spacer"
    ? <div key={`spacer:${blocks[part.from]!.key}`} aria-hidden="true" data-transcript-spacer="" className="shrink-0" style={{ height: Math.max(0, part.height + (part.from === 0 && topAdjust.current.chat === chatKey ? topAdjust.current.value : 0)) }}/>
    : <TranscriptBlockRows
      key={`${presenceKey}:${blocks[part.index]!.key}`}
      rows={blocks[part.index]!.rows}
      common={common}
      entrance={entrance && !seen.current.keys.has(blocks[part.index]!.key)}
    />)}</>;
  /* oxlint-enable react/refs */
});

/** Calls `read` before each commit that draws the rows changes the page. */
class BeforeCommit extends Component<{ read: () => void }> {
  getSnapshotBeforeUpdate() {
    this.props.read();
    return null;
  }
  componentDidUpdate() {}
  render() { return null; }
}

/** Calls `mark` after each commit that drew the rows. */
function MarkDrawn({ mark }: { mark: () => void }) {
  useEffect(mark);
  return null;
}

/// One row of the transcript. Memoized as a whole: an idle slice mounts a few
/// older rows, and every row already on screen must not be re-rendered just
/// because the parent mapped over a longer window. The entry object and every
/// prop below are stable across that slice; the new rows are the only work.
const TranscriptEntry = memo(function TranscriptEntry({ entry, instant, highlighted, ...itemProps }: {
  entry: Rendered;
  instant: boolean;
  highlighted: boolean;
} & Omit<React.ComponentProps<typeof ItemView>, "item">) {
  // A worker row its fan-out card draws has no slot of its own: an empty
  // row would still take the column's gap.
  const fanOutView = useContext(FanOutContext);
  // A reply draws its turn's end beside its own actions; any other last row
  // gets it underneath, the person's message included when the turn's own rows
  // are all hidden.
  const trailingEnd = itemProps.turnEnd && (entry.kind !== "item" || entry.item.type !== "message" || entry.item.role === "user")
    ? <TurnEndBlock end={itemProps.turnEnd} onReview={itemProps.onReviewChanges}/>
    : null;
  // An absorbed worker row can still be its turn's last row; the turn's end
  // (changes card and turn line) keeps its place instead of vanishing with it.
  if (entry.kind === "item" && fanOutView?.fanOuts.absorbed.has(entry.item.key)) return trailingEnd ? <TranscriptRow instant={instant} rowKey={entry.key} anchorEntryId={entry.item.entryId}>{trailingEnd}</TranscriptRow> : null;
  // A group names its first entry for retention: a collapsed group draws
  // none of its own.
  if (entry.kind === "group") return <TranscriptRow instant={instant} rowKey={entry.key} anchorEntryId={entry.items.find(item => item.entryId)?.entryId}>
    <ActivityGroup items={entry.items} turnActive={itemProps.turnActive} openRun={itemProps.openRun} autoExpandEditActivity={itemProps.autoExpandEditActivity}/>
    {trailingEnd}
  </TranscriptRow>;
  if (entry.kind === "raw-group") return <TranscriptRow instant={instant} rowKey={entry.key} anchorEntryId={entry.items.find(item => item.entryId)?.entryId}><RawEventGroup items={entry.items}/></TranscriptRow>;
  return <TranscriptRow
    instant={instant}
    isMessage={entry.item.type === "message"}
    rowKey={entry.key}
    tone={(entry.item.type === "error" && entry.item.status !== "retrying") || (entry.item.status === "failed" && !isHtmlRenderItem(entry.item) && !isOutgoingItem(entry.item) && !isPersonalAppItem(entry.item) && !isThemeDraftItem(entry.item) && !isShellRunItem(entry.item)) ? "alert" : "quiet"}
    id={entry.item.entryId ? `forest-entry-${entry.item.entryId}` : undefined}
    entryId={entry.item.entryId}
    className={highlighted ? "rounded-panel bg-accent/60 ring-1 ring-ring/70" : undefined}
  >
    <ItemView {...itemProps} item={entry.item}/>
    {trailingEnd}
  </TranscriptRow>;
});

/// A failure, stated plainly.
///
/// The row it sits in already rises further than an ordinary one (see
/// `TranscriptRow`'s alert tone). The only motion added here is the tick: it
/// arrives a beat after the card, so the eye is drawn to the mark that says
/// *what kind* of interruption this is. No shake — a graphite-and-paper
/// transcript should not flinch.
function ErrorCard({ item, errorContext, retryPrompt, onRetryTurn, onEditTurn }: { item: ConversationItem; errorContext?: ErrorContext; retryPrompt?: ConversationItem; onRetryTurn?: RetryTurn; onEditTurn?: (prompt: ConversationItem) => void }) {
  // The runtime that raised this failure, which is not necessarily the one the
  // chat is set to now: switching a chat from Codex to OpenCode used to relabel
  // every Codex failure above the switch as an OpenCode one, and hand it
  // OpenCode's meter to quote a reset from. A row that came in with its own
  // adapter stamp keeps it, and the session's meter only travels with it when
  // the two agree.
  const harness = item.harness ?? errorContext?.harness;
  const provider = providerLabel(harness) ?? errorContext?.provider;
  const sameRuntime = !item.harness || !errorContext?.harness || item.harness === errorContext.harness;
  const describeOptions = { provider, snapshot: sameRuntime ? errorContext?.snapshot : null };
  // Core's class when the row has one; the wording for rows written before.
  const failure = readProviderFailure(item.data);
  const described = failure ? describeFailure(failure, item.text, describeOptions) : describeError(item.text, describeOptions);
  const degraded = item.status === "degraded";
  const tone = degraded ? "fault" : described.tone;
  const enter = useEntrance();
  const transition = useMotionTransition(MOTION_DURATION.tick, MOTION_DURATION.reveal);
  // A resend can wait on a shortcut lookup before its bubble lands; a second
  // click in that gap must not send the message twice.
  const [retrying, setRetrying] = useState(false);
  const retry = () => {
    if (!retryPrompt || !onRetryTurn || retrying) return;
    setRetrying(true);
    void Promise.resolve(onRetryTurn(retryPrompt)).finally(() => setRetrying(false));
  };
  // A rate limit is a wait, not a failure: it gets the tick. A provider's
  // own decision (a safety block, a model this account cannot use) is
  // neither, and reads in the quiet card. A real error is the one place a
  // full wash is warranted.
  const offerRetry = !degraded && described.retry;
  return <div role="alert" data-failure-kind={degraded ? undefined : described.kind} className={`my-4 flex min-w-0 select-text gap-2.5 rounded-panel border p-3 ${ERROR_TONE_CLASS[tone]}`}>
    <motion.span
      className="mt-0.5 flex shrink-0"
      initial={enter({ opacity: 0, scale: 0.6 })}
      animate={{ opacity: 1, scale: 1 }}
      transition={transition}
    >
      <ErrorMark described={described} tone={tone}/>
    </motion.span>
    <div className="min-w-0 flex-1">
      {/* The way back sits on the title line, quiet until pointed at: the
          failure is the message, the actions are a footnote to it. */}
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

/// The tick that says what kind of interruption this is: a gauge for a wait,
/// a shield for a provider's safety decision, an info mark for the other
/// decisions that are nobody's fault, a warning for a fault.
function ErrorMark({ described, tone }: { described: DescribedError; tone: DescribedError["tone"] }) {
  if (tone === "wait") return <Gauge size={14} aria-hidden="true" />;
  if (tone === "fault") return <AlertTriangle size={14} aria-hidden="true" />;
  if (described.kind === "safety") return <ShieldAlert size={14} className="text-muted-foreground" aria-hidden="true" />;
  return <Info size={14} className="text-muted-foreground" aria-hidden="true" />;
}

/// The provider's own page about a block: its program for verified work, its
/// policy. Only a vendor host reaches here (`vendorUrl`).
function LearnMoreLink({ url }: { url: string }) {
  return <a
    href={url}
    target="_blank"
    rel="noreferrer noopener"
    className="mt-1.5 inline-flex items-center gap-0.5 text-meta font-medium text-muted-foreground underline-offset-2 hover:text-foreground hover:underline focus-visible:text-foreground"
    onClick={event => { event.preventDefault(); void openExternalUrl(url); }}
  >Learn more<ArrowUpRight className="size-3" aria-hidden="true"/></a>;
}

/// A provider retrying on its own ("Reconnecting... 2/5") is progress, not a
/// failure: one quiet line, no card.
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

/// A model switch, as a milestone the transcript reads past: one hairline
/// with the transition inline, in the same register as a group label. The
/// carried-context sentence lives in `title`-adjacent text and the payload;
/// the row keeps only the fact of the change.
function ModelChangedRow({ item }: { item: ConversationItem }) {
  const side = (harness: unknown, model: unknown) => [
    harness ? harnessLabel(String(harness)) : undefined,
    model ? modelLabel(String(model)) : undefined,
  ].filter(Boolean).join(" · ");
  // A provider's reroute names its two models as `fromModel`/`toModel`.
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

/// Why a provider moved the turn to another model, in a few words.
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

/// The second line of a model change: how much room the incoming model has
/// and what it inherited. Built only from fields the entry carries, so an
/// older entry renders exactly as it always did.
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
    // Back on the thread this chat ran earlier on that app, not the one it
    // was just on, so "same thread" would be wrong.
    const added = typeof data.addedEntries === "number" ? data.addedEntries : 0;
    parts.push(added > 0 ? `earlier thread · ${added} message${added === 1 ? "" : "s"} added` : "earlier thread");
  } else if (data.carriedThread === true) {
    // The same thread, copied into the new account's folder.
    parts.push("same thread · carried to this account");
  } else if (data.freshProviderSession === false) {
    parts.push("same thread");
  }
  return parts.join(" · ");
}

/// A root branch summary that only says the session began. The chat opening is
/// already that statement; a card saying so is noise before the first message.
function isSessionStartMarker(item: ConversationItem): boolean {
  return item.type === "branch-summary" && item.text.trim() === "Session started";
}

/// A checkpoint, compaction or branch summary as one faint centred line in the
/// same register as a model change. The detail is a click away, not a card.
/// A one-line summary is shown whole only while it fits in the line; past this
/// it is truncated there, so the line opens to show it in full.
const FOREST_LINE_FITS = 72;

function ForestLine({ item }: { item: ConversationItem }) {
  const label = item.title || (item.type === "checkpoint" || item.type === "compaction" ? "Checkpoint saved" : item.type === "context-compacted" ? "Context compacted" : "Branch summary");
  const text = item.text.trim();
  const preview = text.split("\n").map(line => line.trim()).find(Boolean);
  // Opens whenever the line cannot hold the whole summary: more than one line,
  // or a first line long enough to truncate. Opening shows all of it, first
  // paragraph included, so saved context is never only reachable in part.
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
    {/* The former raw reason block only repeated the primary copy and exposed
        protocol diagnostics. Failure details now remain in the inspector data
        while the card renders the backend's classified message. */}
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

/// The transcript's one thinking presentation, in its two states.
///
/// Driven by `item.status` and nothing else: never by which agent produced the
/// turn, never by a wire kind. Both states share one collapsible `<details>`
/// shell that starts collapsed to a single borderless line with the latest
/// non-empty line as a preview: `ThinkingRow` while streaming, `Thought for …`
/// once completed. Expanding keeps the title bar fixed above a capped-height
/// scrollable body that follows the tail while streaming until the reader
/// scrolls up, and re-pins when they return to the bottom. Expanded state is
/// kept per item so settling never collapses a thought the reader opened. When
/// the reader has turned thinking off (Appearance), streaming keeps the pulsing
/// row and drops the text, and completed draws nothing at all: the preference
/// hides a transcript, it does not change what a thought is.
///
/// `docs/transcript-behavior-contract.md` is the statement of this; every other
/// row that means "still going" either draws `ThinkingRow` or is `PulseDot`,
/// which means something else.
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
  return <div className="my-[14px] min-w-0 wrap-anywhere border border-border rounded-lg bg-card overflow-hidden">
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
  // A delivery that failed carries the error as its reason: shown plain, or not at all.
  const shown = item.status === "failed" ? friendlyError(reason, "") : reason;
  return shown ? `${verdict} · ${shown}` : verdict;
}

/// An agent names its own options at any length. Past this a label can be cut
/// in a narrow chat, so its button says the whole of it in a tooltip.
const LONG_ACTION_LABEL = 32;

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
  // Claude sends the command as the request's text too; the well already shows it.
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
        className="max-w-full"
        tooltip={action.label.length > LONG_ACTION_LABEL ? action.label : undefined}
        loading={busy === (action.optionId ?? action.decision)}
        onClick={() => void act(action)}
      >{action.decision === "decline" ? <X className="size-3" aria-hidden="true" /> : action.decision === "accept" ? <Check className="size-3" aria-hidden="true" /> : null}<span className="min-w-0 truncate">{action.label}</span></Button>)}
    </div>}
    {pending && actions.length === 0 && <p className="px-3.5 py-3 text-meta text-muted-foreground sm:px-4">The provider offered no supported action.</p>}
    {!pending && <p className={`px-3.5 py-3 text-meta sm:px-4 ${item.status === "failed" ? "text-destructive" : "text-muted-foreground"}`}>{resolutionCopy(item)}</p>}
    {typeof item.data.failure === "string" && <p role="alert" className="px-3.5 pb-3 text-meta text-destructive sm:px-4">{friendlyError(item.data.failure, "Your answer didn't reach the agent.")}</p>}
    {error && <p role="alert" className="px-3.5 pb-3 text-meta text-destructive sm:px-4">{error}</p>}
  </div>;
}

const WRITE_MODE_WORDS: Record<string, string> = { readOnly: "read only", shared: "shared", isolated: "isolated", full: "full" };

/// The write mode as a person reads it. A mode Bridge does not name is shown as
/// it came rather than hidden.
function approvalWriteMode(value: unknown): string {
  return typeof value === "string" && value ? WRITE_MODE_WORDS[value] ?? value : "";
}

function ApprovalCard({ item, onResolve }: { item: ConversationItem; onResolve: ResolvePermission }) {
  const enter = useEntrance();
  const transition = useMotionTransition(MOTION_DURATION.tick);
  const [busy, setBusy] = useState<ApprovalDecision | null>(null);
  const [error, setError] = useState<string | null>(null);
  const pending = item.status === "pending";
  const accepted = item.status === "accept" || item.status === "acceptForSession";
  const scope = Array.isArray(item.data.requestedOwnedPaths) ? item.data.requestedOwnedPaths.map(String) : [];
  // A worker that named no paths is unscoped, not scoped to nothing.
  const unscoped = item.data.approvalType === "delegation_path_scope" && scope.length === 0;
  const writeMode = approvalWriteMode(item.data.writeMode);
  const role = typeof item.data.role === "string" && item.data.role ? item.data.role.replaceAll("_", " ") : "";
  // What accepting grants is a fact about the turn, so the sentence follows the
  // card's state: offered while pending, reported once accepted, and silent on a
  // declined or cancelled card, which grants nothing.
  const grantState = pending ? "pending" : accepted ? "accepted" : "closed";
  const grant = grantState === "closed" ? "" : grantState === "pending"
    ? (unscoped ? "Lets workers delegated in this turn write with no path limit" : "Lets workers delegated in this turn write to these paths")
    : (unscoped ? "Allowed workers delegated in this turn to write with no path limit" : "Allowed workers delegated in this turn to write to these paths");
  const requestedBy = [role && `by ${/^[aeiou]/i.test(role) ? "an" : "a"} ${role} worker`, writeMode && (role ? writeMode : `with ${writeMode} write mode`)].filter(Boolean).join(", ");
  // The machine-readable routing reason and its remediation are persisted on the
  // approval entry. Showing them is what turns "allow this?" into a decision the
  // user can actually make.
  const reason = typeof item.data.reason === "string" ? item.data.reason : "";
  const remediation = typeof item.data.remediation === "string" ? item.data.remediation : "";
  const human = reason ? humanizeApprovalReason(reason) : { title: item.title || "Approval needed", detail: undefined };
  const decisionFailed = (cause: unknown) => setError(friendlyError(cause, "Couldn't send your decision to the agent."));
  return <div className={PANEL}>
    <header className="flex flex-wrap items-baseline gap-x-2 gap-y-1 pt-3 px-3.5 sm:px-4"><b className="text-ui font-semibold text-foreground">{human.title}</b>{pending && <small className="text-warning text-caption">waiting for you</small>}</header>
    {human.detail ? <p className="mt-1.5 px-3.5 text-muted-foreground text-ui leading-relaxed sm:px-4">{human.detail}</p> : null}
    {item.data.objective ? <p className="mt-1.5 px-3.5 text-muted-foreground text-ui leading-relaxed sm:px-4">{String(item.data.objective)}</p> : null}
    {(scope.length > 0 || unscoped) && <div className="mt-2 px-3.5 sm:px-4">
      {/* The grant is the well's label, not a second headline under the card's
          title: it says what the paths below are for. */}
      <small className="block text-muted-foreground text-caption font-medium">{grant || "Write scope"}</small>
      <code className={`mt-1 ${WELL}`}>{unscoped ? "No path limit (the worker named none)" : scope.join("\n")}</code>
      {grant && unscoped && <p className="mt-1.5 text-caption text-muted-foreground">Covers workers that name no paths. A worker that names paths gets its own request.</p>}
      {(requestedBy || grant) && <p className={cn("text-caption text-muted-foreground", grant && unscoped ? "mt-0.5" : "mt-1.5")}>{requestedBy && `Requested ${requestedBy}.`}{requestedBy && grant ? " " : ""}{grant && "Applies to any worker in this turn, whatever its role or write mode."}</p>}
    </div>}
    {!remediation && item.text && <p className="mt-1.5 px-3.5 text-ui leading-relaxed text-muted-foreground sm:px-4">{item.text}</p>}
    {item.data.command ? <code className={`mt-2.5 mx-3.5 sm:mx-4 ${WELL}`}>{String(item.data.command)}</code> : null}
    {item.data.cwd ? <small className="block pt-1.5 px-3.5 text-muted-foreground font-mono text-caption break-all sm:px-4">{String(item.data.cwd)}</small> : null}
    {/* Resolving an approval swaps the actions for the outcome. `mode="wait"`
        lets the buttons leave before the verdict arrives, so the card reads as
        settling rather than as one row being overwritten by another. */}
    <AnimatePresence mode="wait" initial={false}>
      {pending
        ? <motion.div
            key="actions"
            className="flex flex-wrap justify-end gap-1.75 px-3.5 py-3 sm:px-4"
            initial={enter({ opacity: 0 })}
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
            initial={enter({ opacity: 0, y: 4 })}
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

/// A workspace far behind its base branch: any change lands on stale code and
/// completion evidence gets stamped against it. The refresh action is a strict
/// fast-forward, so declining it by doing nothing is always safe.
function StaleBaseCard({ item, onRefresh }: { item: ConversationItem; onRefresh?: () => Promise<void> }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [refreshed, setRefreshed] = useState(false);
  const divergence = (item.data.divergence ?? {}) as Record<string, unknown>;
  const behind = Number(divergence.behind ?? 0);
  const ahead = Number(divergence.ahead ?? 0);
  const baseRef = String(divergence.baseRef ?? "its base branch");
  // Why a fast-forward is impossible, or null when it is possible. These are
  // `fast_forward_to_base`'s own refusals, asked before the call rather than
  // reported after it: a local commit or a dirty tree can only be resolved by
  // the user, so the button would fail every time it was pressed.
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
    {/* The title already says how far behind; the counts are not repeated. */}
    {item.text && <details className="mt-1 px-4 text-caption text-muted-foreground">
      <summary className="min-h-8 w-fit cursor-pointer rounded py-1.5">Details</summary>
      <p className="pb-2 leading-relaxed">{item.text}</p>
    </details>}
    {error && <p className="mt-1.5 px-3.5 text-meta leading-relaxed text-destructive sm:px-4">{error}</p>}
    {refreshed
      ? <div className="flex items-center gap-1.5 px-3.5 pb-3 pt-2.5 text-meta text-muted-foreground sm:px-4"><Check size={12} aria-hidden="true" /> Workspace refreshed onto {baseRef}</div>
      : blocker
        // Refresh is a strict fast-forward, and this card already has the
        // fields that decide whether one is possible. Offering the button
        // anyway meant the common case — a worktree with one commit on it —
        // presented an action whose only outcome was an error dialog.
        ? <div className="px-3.5 pb-3 pt-2.5 text-meta leading-relaxed text-muted-foreground sm:px-4">{blocker}</div>
        : <div className="flex flex-wrap items-center justify-end gap-1.75 px-3.5 py-3 sm:px-4">
            <span className="mr-auto text-meta text-muted-foreground">Or continue on the current revision.</span>
            <Button disabled={busy || !onRefresh} loading={busy} size="sm" onClick={refresh}>Refresh workspace</Button>
          </div>}
  </div>;
}

/// The fan-outs of one transcript and what their cards need from the host.
type FanOutView = {
  fanOuts: FanOuts;
  /** Worker session id to the key of its newest result row. */
  latestResult: ReadonlyMap<string, string>;
  lookup: WorkerLookup;
  readOnly: boolean;
  onOpenAgents?: () => void;
  onStopWorkers?: (childSessionIds: string[]) => Promise<void>;
};
const FanOutContext = createContext<FanOutView | null>(null);

type DelegationActions = { onOpenSession?: (sessionId: string) => void; onOpenAgent?: (childSessionId: string) => void; onRetryWorker?: (childSessionId: string) => Promise<void> };

/// A delegation row, or, at the first worker row of a delegation, the fan-out
/// card holding that delegation's quiet worker rows. A worker that failed keeps
/// its own alert row where it was, with its Retry; the card only counts it.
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

function DelegationRow({ item, nested = false, onOpenSession, onOpenAgent, onRetryWorker }: { item: ConversationItem; /** Drawn inside a fan-out card rather than on the canvas. */ nested?: boolean } & DelegationActions) {
  // Every hook before the first early return: an item's facet changes under it
  // (a spawn becomes a result when the envelope lands), so the hook count must
  // not depend on which branch renders.
  const [open, setOpen] = useState(false);
  const view = useContext(FanOutContext);
  const facet = delegationFacet(item);
  const childSessionId = delegationChildSessionId(item);
  if (facet === "steered") return <SteerChip item={item} onOpenSession={onOpenSession}/>;
  // A background worker's own approval card renders on the worker's conversation,
  // which is normally not the selected one. This mirrored row is what makes the
  // block visible where the user is actually working.
  if (facet === "blocked") {
    const blocked = item.data.childBlocked === true;
    const paths = Array.isArray(item.data.ownedPaths) ? item.data.ownedPaths.map(String) : [];
    // The child session id travels on the event, so the mirror can hand the user
    // straight to the worker's conversation where the real approval lives —
    // otherwise the block is a dead end and the card is effectively lost.
    if (!blocked) {
      return <div className="my-3 flex min-w-0 items-center gap-2.25 px-2 -ml-2 text-muted-foreground text-ui">
        <Check size={13} className="shrink-0" aria-hidden="true" />
        <span className="min-w-0 truncate">{item.title || "Worker approval resolved"}</span>
      </div>;
    }
    return <div className="my-3 min-w-0 wrap-anywhere rounded-panel border border-border bg-card px-3 py-2 text-xs text-muted-foreground" role="alert">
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
  // Bridge no longer spends a hidden turn retrying a cause it cannot show has
  // changed, so a terminal failure has to arrive with its real reason and the
  // action the user would otherwise have had no way to take.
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
  // The worker itself lives in the dock's Agents pane, which opens on its own
  // when one starts. The transcript keeps one quiet line per worker and a way
  // back to that agent; its delegation's fan-out card is what counts them.
  return <div className={nested ? "min-w-0" : "my-3 min-w-0"}>
    <div className="flex min-w-0 items-center gap-1 -ml-2">
      <RowButton tone="muted" className="@container flex-1" aria-expanded={item.text ? open : undefined} onClick={() => item.text && setOpen(value => !value)}>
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

/// The typed facts of a finished worker, on its transcript row: the status the
/// result reported when it is not `completed`, how many files it changed and how its checks went. The
/// status is on the row itself. The lists come from the worker's latest
/// reported result, so they are attached only to the newest result row of that
/// worker (`withLists`); an older row must not show another run's numbers.
export function resultRowFacts(item: ConversationItem, runtime: WorkerRuntimeRecord | undefined, withLists: boolean): ReactNode {
  const reported = withLists ? reportedResult(runtime?.resultStatus, runtime?.lastResult) : undefined;
  const status = typeof item.data.status === "string" && item.data.status ? item.data.status : reported?.status;
  const files = reported?.filesChanged.length ?? 0;
  const tests = reported?.tests ?? [];
  const checks = summarizeChecks(tests);
  const parts: ReactNode[] = [];
  // "Worker finished" already says completed; the word only took the room the
  // files and checks need. Any other status is news and leads.
  if (status && status !== "completed") parts.push(<span key="status" className={status === "failed" ? "text-destructive" : "text-warning"}>{status.replaceAll("_", " ")}</span>);
  if (files > 0) parts.push(<span key="files">{files} file{files === 1 ? "" : "s"}</span>);
  if (checks) parts.push(<span key="tests" className={checks.tone === "failing" ? "text-destructive" : undefined}>{checks.text}</span>);
  if (parts.length === 0) return undefined;
  return parts.flatMap((part, index) => index === 0 ? [part] : [" · ", part]);
}

/// The plain text of a node, for the tooltip that carries what truncation hides.
function nodeText(node: ReactNode): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(nodeText).join("");
  return isValidElement<{ children?: ReactNode }>(node) ? nodeText(node.props.children) : "";
}

/// Someone redirected a running worker. A quiet line, because the intervention
/// matters but is not a decision the reader has to make — and because the user
/// who typed it already knows; this is here so the *other* surfaces agree.
function SteerChip({ item, onOpenSession }: { item: ConversationItem; onOpenSession?: (sessionId: string) => void }) {
  const childSessionId = delegationChildSessionId(item);
  // Two separate facts. Whether the guidance reached the worker is the one the
  // person who typed it cares about; whether the orchestrator was told is a
  // quieter footnote. Reading one flag for both made a landed steer read as
  // failed whenever the parent's runtime happened to be down.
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

/// A worker that ended without completing, said plainly.
///
/// The old card collapsed every outcome into "Subagent finished" and let the
/// orchestrator silently retry. Naming the classified cause is what lets the
/// person reading decide whether another attempt is worth anything.
/// A delegation that never became a worker: the launch failed at some step, or
/// policy rejected the request itself. It leads with the cause in plain words,
/// shows how far the launch got, and says what the orchestrator now knows. The
/// raw reason, which is what anyone debugging needs, waits behind Details.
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

/// Prose with its backticked wire values set in mono, as the agent must write them.
function WithInlineCode({ text }: { text: string }) {
  return <>{text.split(/(`[^`]+`)/).map((part, index) => part.length > 2 && part.startsWith("`") && part.endsWith("`")
    ? <code key={index} className="rounded border border-border bg-code px-1 py-px font-mono text-caption">{part.slice(1, -1)}</code>
    : part)}</>;
}

/// How far a worker launch got: the steps it passed, the one it stopped at,
/// and the ones it never reached.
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
  return <div className="my-3 min-w-0 wrap-anywhere rounded-panel border border-border bg-card px-3 py-2 text-xs text-muted-foreground" role="alert">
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

/// A spawn's title after the row's own "Delegated" verb: "Delegated to
/// Implementation · strong" would read "Delegated · Delegated to …".
function rowTitle(item: ConversationItem, isResult: boolean): string {
  const title = (item.title ?? "").trim();
  return isResult ? title : title.replace(/^delegated to\s+/i, "");
}

function stringList(value: unknown) { return Array.isArray(value) ? value.join("\n") : ""; }
function planSteps(data: Record<string, unknown>): Array<{ step: string; status: string }> {
  return Array.isArray(data.plan) ? data.plan.filter((v): v is { step: string; status: string } => !!v && typeof v === "object" && "step" in v && "status" in v) : [];
}
