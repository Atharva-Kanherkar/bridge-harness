import type { ToolCallDisplay } from "./toolCall";

export type TranscriptOrigin = "live" | "durable";

export type ToolSurface = "activity" | "diff";

export type MessageRole = "user" | "assistant" | "system" | "tool";

export type InteractionKind = "permission" | "question";

export type CompactionPhase = "requested" | "completed" | "failed";

export interface TranscriptEnvelope {
  sessionId: string;
  sequence: number;
  eventId: number;
  itemId?: string;
  entryId?: string;
  createdAt?: string;
  origin: TranscriptOrigin;
  key?: string;
  causalAnchor?: number;
  adapter?: string;
  providerData: Record<string, unknown>;
}

interface Framed {
  envelope: TranscriptEnvelope;
}

export interface MessageDelta extends Framed {
  type: "message.delta";
  role?: MessageRole;
  text: string;
}

export interface MessageCompleted extends Framed {
  type: "message.completed";
  role?: MessageRole;
  text: string;
  title?: string;
  status?: string;
}

export interface ThinkingStarted extends Framed {
  type: "thinking.started";
  text: string;
  summary: string;
  status: string;
}

export interface ThinkingDelta extends Framed {
  type: "thinking.delta";
  text: string;
}

export interface ThinkingCompleted extends Framed {
  type: "thinking.completed";
  text: string;
  summary: string;
  title?: string;
  status: string;
}

export interface ToolCallStarted extends Framed {
  type: "tool.started";
  surface: ToolSurface;
  title?: string;
  text: string;
  status?: string;
  role?: MessageRole;
  tool: ToolCallDisplay;
}

export interface ToolCallProgress extends Framed {
  type: "tool.progress";
  surface: ToolSurface;
  title?: string;
  outputDelta: string;
  status?: string;
  tool: ToolCallDisplay;
}

export interface ToolCallCompleted extends Framed {
  type: "tool.completed";
  surface: ToolSurface;
  title?: string;
  text: string;
  status?: string;
  role?: MessageRole;
  tool: ToolCallDisplay;
}

export interface PlanUpdated extends Framed {
  type: "plan.updated";
  title: string;
  text: string;
  status?: string;
}

export interface AutoPlanPlanning extends Framed {
  type: "auto.plan_planning";
  planId: string;
  previousPlanId?: string;
  title: string;
  text: string;
  goal?: string;
  feedback?: string;
  revision: number;
  executionMode: "direct" | "orchestrator";
}

export interface AutoPlanProposed extends Framed {
  type: "auto.plan_proposed";
  planId: string;
  previousPlanId?: string;
  title: string;
  summary: string;
  steps: string[];
  goalSpec?: import("../types").AutoGoalSpec;
  verificationChecklist: string[];
  revision: number;
  executionMode: "direct" | "orchestrator";
  feedback?: string;
  status: string;
}

export interface AutoPlanFailed extends Framed {
  type: "auto.plan_failed";
  planId: string;
  previousPlanId?: string;
  title: string;
  text: string;
  error: string;
  goal?: string;
  feedback?: string;
  revision: number;
  executionMode: "direct" | "orchestrator";
}

export interface AutoPlanApproved extends Framed {
  type: "auto.plan_approved";
  planId: string;
  revision?: number;
  executionMode?: "direct" | "orchestrator";
  nonInteractive: boolean;
  title: string;
  text: string;
}

export interface AutoRunCancelled extends Framed {
  type: "auto.run_cancelled";
  planId?: string;
  title: string;
  text: string;
}

export type AutoRunOutcomeStatus = "completed" | "failed" | "timed_out" | "cancelled";

export interface AutoRunCompleted extends Framed {
  type: "auto.run_completed";
  status: AutoRunOutcomeStatus;
  runId?: string;
  planId?: string;
  title: string;
  text: string;
  error?: string;
  branch?: string;
  prNumber?: number;
  prUrl?: string;
  commitsAhead?: number;
  commandsPassed?: number;
  commandsFailed?: number;
}

export interface ApprovalRequested extends Framed {
  type: "approval.requested";
  title: string;
  text: string;
  status: string;
}

export interface ApprovalResolved extends Framed {
  type: "approval.resolved";
  requestEventId?: number;
  decision?: string;
  status?: string;
  resolution: Record<string, unknown>;
}

export interface InteractionRequested extends Framed {
  type: "interaction.requested";
  interaction: InteractionKind;
  title: string;
  text: string;
  status: string;
  askingCall?: string;
}

export interface InteractionSettled extends Framed {
  type: "interaction.settled";
  interaction: InteractionKind;
  requestEventId?: number;
  decision?: string;
  status?: string;
  resolution: Record<string, unknown>;
}

export interface DelegationUpdated extends Framed {
  type: "delegation.updated";
  title?: string;
  text: string;
  status?: string;
}

export interface ArtifactReady extends Framed {
  type: "artifact.ready";
  title?: string;
  text: string;
  status?: string;
}

export interface CheckpointRecorded extends Framed {
  type: "checkpoint";
  title: string;
  text: string;
  status?: string;
}

export interface CompactionReported extends Framed {
  type: "compaction";
  phase: CompactionPhase;
  title: string;
  text: string;
  status?: string;
  background?: boolean;
}

export interface ContextCompacted extends Framed {
  type: "context.compacted";
  harness?: string;
  trigger?: string;
  preTokens?: number;
  postTokens?: number;
  title: string;
  text: string;
  status?: string;
}

export interface ContextCompacting extends Framed {
  type: "context.compacting";
  harness?: string;
}

export interface BranchSummary extends Framed {
  type: "branch.summary";
  title: string;
  text: string;
  status?: string;
}

export interface TranscriptError extends Framed {
  type: "error";
  title?: string;
  text: string;
  status: string;
}

export interface TranscriptNotice extends Framed {
  type: "notice";
  title?: string;
  text: string;
  status?: string;
  role?: MessageRole;
}

export interface ModelChanged extends Framed {
  type: "model.change";
  title?: string;
  text: string;
  status?: string;
}

export interface TurnStarted extends Framed {
  type: "turn.started";
}

export interface TurnCompleted extends Framed {
  type: "turn.completed";
  status?: string;
}

export interface SessionLifecycle extends Framed {
  type: "session.lifecycle";
  settles: boolean;
}

export interface UsageReported extends Framed {
  type: "usage";
}

export interface RuntimeState extends Framed {
  type: "runtime.state";
}

export interface RawProviderFrame extends Framed {
  type: "raw";
  title: string;
  text: string;
  inspectable: boolean;
}

export interface UnknownEvent extends Framed {
  type: "unknown";
  wireKind: string;
  raw: Record<string, unknown>;
}

export type TranscriptEvent =
  | MessageDelta
  | MessageCompleted
  | ThinkingStarted
  | ThinkingDelta
  | ThinkingCompleted
  | ToolCallStarted
  | ToolCallProgress
  | ToolCallCompleted
  | PlanUpdated
  | AutoPlanPlanning
  | AutoPlanProposed
  | AutoPlanFailed
  | AutoPlanApproved
  | AutoRunCancelled
  | AutoRunCompleted
  | ApprovalRequested
  | ApprovalResolved
  | InteractionRequested
  | InteractionSettled
  | DelegationUpdated
  | ArtifactReady
  | CheckpointRecorded
  | CompactionReported
  | ContextCompacted
  | ContextCompacting
  | BranchSummary
  | TranscriptError
  | TranscriptNotice
  | ModelChanged
  | TurnStarted
  | TurnCompleted
  | SessionLifecycle
  | UsageReported
  | RuntimeState
  | RawProviderFrame
  | UnknownEvent;

export type TranscriptEventType = TranscriptEvent["type"];

export function orderTranscript(events: TranscriptEvent[]): TranscriptEvent[] {
  const firstDurable = events.find(event => event.envelope.sequence > 0)?.envelope.sequence;
  let lastDurable = (firstDurable ?? Number.MAX_SAFE_INTEGER) - 1;
  return events
    .map(event => {
      const { envelope } = event;
      if (envelope.sequence > 0) {
        lastDurable = envelope.sequence;
        return event;
      }
      const anchor = envelope.causalAnchor ?? lastDurable;
      return { ...event, envelope: { ...envelope, sequence: anchor + 0.5 } } as TranscriptEvent;
    })
    .sort((left, right) => left.envelope.sequence - right.envelope.sequence);
}
