import type { AgentEvent, SessionEntry } from "../types";
import { readWireKind } from "./wire";
import { readToolCall, type ToolCallDisplay } from "./toolCall";
import { harnessLabel } from "../utils";
import type {
  AutoRunOutcomeStatus,
  MessageRole,
  ToolSurface,
  TranscriptEnvelope,
  TranscriptEvent,
} from "./events";

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function objectValue(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function stringListValue(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0);
}

function decodeAutoPlanEvent(
  kind: string,
  envelope: TranscriptEnvelope,
  data: Record<string, unknown>,
  title: string | undefined,
  text: string,
  status: string | undefined,
): TranscriptEvent | null {
  if (kind === "auto.plan_planning") {
    const planId = stringValue(data.planId) ?? envelope.itemId?.replace(/^auto-plan:/, "") ?? `plan-${envelope.sequence || envelope.eventId}`;
    const revision = numberValue(data.revision) ?? 1;
    const executionMode = data.executionMode === "direct" ? "direct" : "orchestrator";
    return {
      type: "auto.plan_planning",
      envelope,
      planId,
      previousPlanId: stringValue(data.previousPlanId),
      title: title ?? (revision > 1 ? `Revising plan (v${revision})` : "Drafting plan"),
      text: text || (revision > 1 ? "Revising plan from your feedback (read-only)" : "Reading repository files to write a tailored plan (read-only)"),
      goal: stringValue(data.goal),
      feedback: stringValue(data.feedback),
      revision,
      executionMode,
    };
  }
  if (kind === "auto.plan_proposed") {
    const planId = stringValue(data.planId) ?? envelope.itemId?.replace(/^auto-plan:/, "") ?? `plan-${envelope.sequence || envelope.eventId}`;
    const revision = numberValue(data.revision) ?? 1;
    const summary = stringValue(data.summary) ?? text;
    const executionMode = data.executionMode === "direct" ? "direct" : "orchestrator";
    const goalSpec = data.goalSpec && typeof data.goalSpec === "object"
      ? (data.goalSpec as import("../types").AutoGoalSpec)
      : undefined;
    return {
      type: "auto.plan_proposed",
      envelope,
      planId,
      previousPlanId: stringValue(data.previousPlanId),
      title: title ?? `Plan & checklist (v${revision})`,
      summary,
      steps: stringListValue(data.steps),
      goalSpec,
      verificationChecklist: stringListValue(data.verificationChecklist),
      revision,
      executionMode,
      feedback: stringValue(data.feedback),
      status: status ?? "pending",
    };
  }
  if (kind === "auto.plan_failed") {
    const planId = stringValue(data.planId) ?? envelope.itemId?.replace(/^auto-plan:/, "") ?? `plan-${envelope.sequence || envelope.eventId}`;
    const revision = numberValue(data.revision) ?? 1;
    const executionMode = data.executionMode === "direct" ? "direct" : "orchestrator";
    const error = stringValue(data.error) ?? (text || "Planning did not produce a valid plan.");
    return {
      type: "auto.plan_failed",
      envelope,
      planId,
      previousPlanId: stringValue(data.previousPlanId),
      title: title ?? "Plan failed",
      text: text || error,
      error,
      goal: stringValue(data.goal),
      feedback: stringValue(data.feedback),
      revision,
      executionMode,
    };
  }
  if (kind === "auto.plan_approved") {
    const planId = stringValue(data.planId) ?? envelope.itemId?.replace(/^auto-plan:/, "") ?? "";
    if (!planId) return null;
    const revision = numberValue(data.revision);
    const executionMode = data.executionMode === "direct"
      ? "direct"
      : data.executionMode === "orchestrator"
        ? "orchestrator"
        : undefined;
    return {
      type: "auto.plan_approved",
      envelope,
      planId,
      revision,
      executionMode,
      nonInteractive: data.nonInteractive !== false,
      title: title ?? (revision ? `Plan v${revision} approved` : "Plan approved"),
      text: text || "Approved by human. Running end-to-end with no further prompts.",
    };
  }
  if (kind === "auto.run_cancelled") {
    return {
      type: "auto.run_cancelled",
      envelope,
      planId: stringValue(data.planId) ?? envelope.itemId?.replace(/^auto-plan:/, ""),
      title: title ?? "Auto run cancelled",
      text: text || "Auto run was cancelled.",
    };
  }
  if (kind === "auto.run_completed") {
    const outcome = autoRunOutcomeStatus(status ?? stringValue(data.status));
    const error = nonEmptyString(data.error);
    const branch = nonEmptyString(data.branch);
    const runId = nonEmptyString(data.runId) ?? nonEmptyString(envelope.itemId?.replace(/^auto-run:/, ""));
    return {
      type: "auto.run_completed",
      envelope,
      status: outcome,
      runId,
      planId: nonEmptyString(data.planId),
      title: title ?? AUTO_RUN_OUTCOME_TITLE[outcome],
      text: text || error || AUTO_RUN_OUTCOME_TEXT[outcome],
      error,
      branch,
      prNumber: nonNegativeInt(data.prNumber),
      prUrl: nonEmptyString(data.prUrl),
      commitsAhead: nonNegativeInt(data.commitsAhead),
      commandsPassed: nonNegativeInt(data.commandsPassed),
      commandsFailed: nonNegativeInt(data.commandsFailed),
    };
  }
  return null;
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

function nonNegativeInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : undefined;
}

const AUTO_RUN_OUTCOMES: ReadonlySet<string> = new Set(["completed", "failed", "timed_out", "cancelled"]);

function autoRunOutcomeStatus(value: string | undefined): AutoRunOutcomeStatus {
  return value && AUTO_RUN_OUTCOMES.has(value) ? value as AutoRunOutcomeStatus : "failed";
}

const AUTO_RUN_OUTCOME_TITLE: Record<AutoRunOutcomeStatus, string> = {
  completed: "Auto run completed",
  failed: "Auto run failed",
  timed_out: "Auto run timed out",
  cancelled: "Auto run cancelled",
};

const AUTO_RUN_OUTCOME_TEXT: Record<AutoRunOutcomeStatus, string> = {
  completed: "The approved plan ran to the end.",
  failed: "The Auto run stopped before it finished.",
  timed_out: "The Auto run ran out of time.",
  cancelled: "The Auto run was cancelled.",
};

function numberValue(value: unknown): number | undefined {
  if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
  if (typeof value === "string" && value.trim()) {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

const ROLES: ReadonlySet<string> = new Set(["user", "assistant", "system", "tool"]);

function messageRole(value: unknown, fallback: MessageRole = "assistant"): MessageRole {
  const role = stringValue(value);
  return role && ROLES.has(role) ? role as MessageRole : fallback;
}

function stringList(value: unknown): string {
  return Array.isArray(value) ? value.join("\n") : "";
}

export function reasoningDisplayText(text?: string | null, data: Record<string, unknown> = {}): string {
  if (text) return text;
  const summary = data.summary;
  if (typeof summary === "string") return summary;
  return stringList(summary);
}

const COMPACTION_REASONS: Record<string, string> = {
  context_pressure: "Context was nearly full",
  response_reserve: "Reserving room for the reply",
  phase_boundary: "At a phase boundary",
  before_suspend: "Before suspending this session",
  before_downgrade: "Before switching models",
  before_shutdown: "Before shutting this session down",
  manual: "Asked for by hand",
};

export function compactionReasonLabel(reason?: string): string {
  if (!reason) return "";
  return COMPACTION_REASONS[reason] ?? reason;
}

function humanizeKind(kind: string): string {
  return kind.replace(/[._-]+/g, " ").replace(/^\w/, (letter) => letter.toUpperCase());
}

function errorText(payload: Record<string, unknown>): string {
  const direct = stringValue(payload.text);
  if (direct) return direct;
  const data = objectValue(payload.data);
  const error = objectValue(data.error);
  return stringValue(error.message) ?? stringValue(data.message) ?? stringValue(data.reason) ?? ""; // raw-error: decoded as is; the error card classifies it and shows it through describeError
}

function invalidEntryEvent(envelope: TranscriptEnvelope, payload: Record<string, unknown>): TranscriptEvent {
  return {
    type: "error",
    envelope: { ...envelope, entryId: stringValue(payload.entryId) ?? envelope.entryId },
    title: stringValue(payload.title) ?? "Unavailable history entry",
    text: stringValue(payload.text) || stringValue(payload.reason) || "This history entry could not be read.",
    status: "degraded",
  };
}

const NATIVE_COMPACTION_KIND = "context.compacted";

export const NATIVE_COMPACTING_KIND = "context.compacting";

const APP_EVENT_KIND = "app.event";

const KNOWN_PREFIXES = [
  "message.", "reasoning.", "tool.", "command.", "file_change.", "diff.",
  "subagent.", "plan.", "approval.", "permission.", "question.", "delegation.", "artifact.",
  "compaction.", "turn.", "session.", "worker.", "workspace.", "provider.",
  "raw.", "model.", "mode.", "config.", "commands.", "todo.", "extension.",
  "usage.", "branch.", "handoff.", "runtime.", "effort.", "checkpoint.",
  "context.",
  "item.",
] as const;

const KNOWN_EXACT: ReadonlySet<string> = new Set([
  "error", "entry.invalid", "checkpoint", "compaction", "reasoning",
  "user.message", "assistant.message",
]);

function isKnownKind(kind: string): boolean {
  return KNOWN_EXACT.has(kind) || KNOWN_PREFIXES.some(prefix => kind.startsWith(prefix));
}

const RUNTIME_STATE_KINDS: ReadonlySet<string> = new Set([
  "approval.settled", "commands.updated", "mode.updated", "config.updated",
]);

const TOOL_PREFIXES = ["tool.", "command.", "file_change.", "diff.", "item."] as const;

function isToolKind(kind: string): boolean {
  return TOOL_PREFIXES.some(prefix => kind.startsWith(prefix));
}

function surfaceFor(kind: string, data: Record<string, unknown>): ToolSurface {
  if (kind.startsWith("file_change.") || kind.startsWith("diff.")) return "diff";
  return data.kind === "edit" ? "diff" : "activity";
}

function inDevelopment(): boolean {
  return (import.meta as ImportMeta & { env?: { DEV?: boolean } }).env?.DEV === true;
}

const reportedUnknownKinds = new Set<string>();

function reportUnknown(kind: string, origin: string): void {
  if (!inDevelopment()) return;
  const key = `${origin}:${kind}`;
  if (reportedUnknownKinds.has(key)) return;
  reportedUnknownKinds.add(key);
  // eslint-disable-next-line no-console
  console.error(`[transcript] unmapped ${origin} event kind: ${kind}`);
}

function localSessionData(sessionId: string, data: Record<string, unknown>): Record<string, unknown> {
  if (data.childSessionId !== sessionId) return data;
  const { subagent: _source, ...local } = data;
  return local;
}

function subagentPointer(kind: string, envelope: TranscriptEnvelope, data: Record<string, unknown>, status?: string): TranscriptEvent {
  const child = stringValue(data.childSessionId);
  if (child === envelope.sessionId) {
    if (data.turnStarted === true) return { type: "turn.started", envelope };
    if (data.turnCompleted === true || kind === "subagent.completed") return { type: "turn.completed", envelope, status };
    return { type: "session.lifecycle", envelope, settles: false };
  }
  if (!child || !["subagent.started", "subagent.completed"].includes(kind)) return { type: "session.lifecycle", envelope, settles: false };
  const source = objectValue(data.subagent);
  return {
    type: "delegation.updated",
    envelope: { ...envelope, providerData: { ...data, harnessSubagent: true, ...(kind === "subagent.completed" ? { delivered: true } : {}) } },
    title: stringValue(source.title) ?? "Subagent",
    text: "",
    status: kind === "subagent.started" ? "running" : status ?? "completed",
  };
}

function withForestEntry(envelope: TranscriptEnvelope, raw: AgentEvent): TranscriptEnvelope {
  return { ...envelope, entryId: stringValue(objectValue(raw.providerMeta).bridgeEntryId) };
}

export function normalizeAgentEvent(raw: AgentEvent): TranscriptEvent {
  const kind = readWireKind(raw.kind);
  const data = localSessionData(raw.sessionId, raw.data);
  const itemId = raw.itemId ?? undefined;
  const text = raw.text ?? "";
  const title = raw.title ?? undefined;
  const status = raw.status ?? undefined;
  const envelope: TranscriptEnvelope = {
    sessionId: raw.sessionId,
    sequence: raw.sequence,
    eventId: raw.id,
    itemId,
    createdAt: raw.createdAt,
    origin: "live",
    key: liveKey(kind, itemId, raw.id),
    causalAnchor: raw.causalAnchor,
    adapter: stringValue(objectValue(raw.providerMeta).adapter),
    providerData: data,
  };
  if (kind.startsWith("subagent.")) return subagentPointer(kind, envelope, data, status);
  const tool = (surface: ToolSurface): ToolCallDisplay =>
    readToolCall({ title, text, status, surface, data });

  if (kind === "message.delta") {
    return { type: "message.delta", envelope, role: raw.role ? messageRole(raw.role) : undefined, text };
  }
  if (kind === "reasoning.delta") {
    return { type: "thinking.delta", envelope, text };
  }
  if (kind === "reasoning.started") {
    return { type: "thinking.started", envelope, text, summary: reasoningDisplayText(null, data), status: status ?? "streaming" };
  }
  if (kind === "reasoning" || kind.startsWith("reasoning.")) {
    return { type: "thinking.completed", envelope, text, summary: reasoningDisplayText(null, data), title, status: status ?? "completed" };
  }
  if (kind === "message.completed" || kind.startsWith("message.")) {
    return { type: "message.completed", envelope, role: raw.role ? messageRole(raw.role) : undefined, text, title, status };
  }
  if (kind === "user.message" || kind === "assistant.message") {
    return {
      type: "message.completed",
      envelope: { ...envelope, key: itemId ?? `message:${raw.id}` },
      role: kind === "user.message" ? "user" : messageRole(raw.role),
      text, title, status,
    };
  }
  if (kind === "tool.progress" || kind.endsWith(".output_delta") || kind === "diff.delta") {
    const surface = surfaceFor(kind, data);
    return { type: "tool.progress", envelope, surface, title, outputDelta: text, status, tool: tool(surface) };
  }
  const autoPlan = decodeAutoPlanEvent(kind, envelope, data, title, text, status);
  if (autoPlan) return autoPlan;
  if (kind.startsWith("plan.")) {
    return { type: "plan.updated", envelope, title: title ?? "Plan", text, status };
  }
  if (kind.startsWith("delegation.") || kind === "worker.result") {
    return { type: "delegation.updated", envelope, title, text, status };
  }
  if (kind === "approval.requested") {
    return { type: "approval.requested", envelope, title: title ?? "Approval required", text, status: "pending" };
  }
  if (kind === "approval.resolved") {
    return {
      type: "approval.resolved",
      envelope,
      requestEventId: numberValue(data.requestEventId),
      decision: stringValue(data.decision),
      status,
      resolution: { ...raw } as unknown as Record<string, unknown>,
    };
  }
  const interaction = interactionKind(kind);
  if (interaction) {
    if (kind.endsWith(".requested")) {
      return {
        type: "interaction.requested",
        envelope,
        interaction,
        title: title ?? (interaction === "permission" ? "Permission required" : "Question"),
        text,
        status: status ?? "pending",
        askingCall: askingCall(interaction, itemId, data),
      };
    }
    return {
      type: "interaction.settled",
      envelope,
      interaction,
      requestEventId: numberValue(data.requestEventId),
      decision: stringValue(data.decision),
      status,
      resolution: { ...raw } as unknown as Record<string, unknown>,
    };
  }
  if (kind.startsWith("artifact.")) {
    return { type: "artifact.ready", envelope, title, text, status };
  }
  if (kind === "checkpoint") {
    return { type: "checkpoint", envelope, title: "Checkpoint", text: text || stringValue(data.summary) || "", status };
  }
  if (kind === NATIVE_COMPACTION_KIND) {
    return contextCompactedEvent(withForestEntry(envelope, raw), data, status);
  }
  if (kind === NATIVE_COMPACTING_KIND) {
    return { type: "context.compacting", envelope, harness: stringValue(data.harness) };
  }
  if (kind === "compaction" || kind.startsWith("compaction.")) {
    return compactionEvent(kind, envelope, { ...data, text, status }, text, status);
  }
  if (kind === "branch.summary") {
    return { type: "branch.summary", envelope, title: "Branch summary", text: text || stringValue(data.summary) || "", status };
  }
  if (kind === "entry.invalid") {
    return invalidEntryEvent(envelope, { ...data, title, text });
  }
  if (kind === "error" || kind === "runtime.failed") {
    return {
      type: "error",
      envelope: withForestEntry(envelope, raw),
      title, text: text || errorText({ text, data }), status: status ?? "failed",
    };
  }
  if (kind === "turn.started") return { type: "turn.started", envelope };
  if (kind.startsWith("turn.")) return { type: "turn.completed", envelope, status };
  if (kind === "usage.updated") return { type: "usage", envelope };
  if (RUNTIME_STATE_KINDS.has(kind)) return { type: "runtime.state", envelope };
  if (kind === "session.model_changed" || kind === "model.rerouted") {
    return { type: "model.change", envelope, title, text, status };
  }
  if (kind.startsWith("session.")) {
    return { type: "session.lifecycle", envelope, settles: kind === "session.idle" };
  }
  if (kind.startsWith("provider.") || kind.startsWith("raw.")) {
    return { type: "raw", envelope, title: title ?? "Raw provider event", text, inspectable: false };
  }
  if (isToolKind(kind)) {
    const surface = surfaceFor(kind, data);
    const started = kind.endsWith(".started");
    return started
      ? { type: "tool.started", envelope, surface, title, text, status, role: raw.role ? messageRole(raw.role) : undefined, tool: tool(surface) }
      : { type: "tool.completed", envelope, surface, title, text, status, role: raw.role ? messageRole(raw.role) : undefined, tool: tool(surface) };
  }
  if (isKnownKind(kind)) {
    return { type: "notice", envelope, title, text, status, role: raw.role ? messageRole(raw.role) : undefined };
  }
  reportUnknown(kind, "live");
  return { type: "unknown", envelope, wireKind: kind, raw: { ...data } };
}

export interface CompactionInFlight {
  since: number;
  harness?: string;
}

export function compactionInFlight(events: readonly AgentEvent[]): CompactionInFlight | null {
  let opened: AgentEvent | undefined;
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const kind = readWireKind(events[index].kind);
    if (kind === NATIVE_COMPACTING_KIND) {
      opened = events[index];
      continue;
    }
    const closes = kind === NATIVE_COMPACTION_KIND
      || kind === "session.idle"
      || (kind.startsWith("turn.") && kind !== "turn.started");
    if (closes) break;
  }
  if (!opened) return null;
  const since = Date.parse(opened.createdAt);
  return {
    since: Number.isNaN(since) ? Date.now() : since,
    harness: stringValue(opened.data.harness),
  };
}

function liveKey(kind: string, itemId: string | undefined, eventId: number): string | undefined {
  if (kind === "approval.requested" || kind === "approval.resolved") return `approval:${eventId}`;
  const interaction = interactionKind(kind);
  if (interaction) return `${interaction}:${eventId}`;
  if (itemId) return itemId;
  if (kind.startsWith("plan.")) return "current-plan";
  if (kind.startsWith("reasoning.") || kind === "reasoning" || kind.startsWith("message.")) return undefined;
  return `${kind}:${eventId}`;
}

function askingCall(interaction: "permission" | "question", itemId: string | undefined, data: Record<string, unknown>): string | undefined {
  if (interaction !== "question" || !itemId) return undefined;
  return data.requestMethod === "mcpServer/elicitation/request" ? undefined : itemId;
}

function interactionKind(kind: string): "permission" | "question" | undefined {
  if (kind.startsWith("permission.")) return "permission";
  if (kind.startsWith("question.")) return "question";
  return undefined;
}

function contextCompactedEvent(
  envelope: TranscriptEnvelope,
  data: Record<string, unknown>,
  status: string | undefined,
): TranscriptEvent {
  const harness = stringValue(data.harness);
  const preTokens = numberValue(data.preTokens);
  const postTokens = numberValue(data.postTokens);
  return {
    type: "context.compacted",
    envelope,
    harness,
    trigger: stringValue(data.trigger),
    preTokens,
    postTokens,
    title: "Context compacted",
    text: contextCompactedText(harness, preTokens, postTokens),
    status: status ?? "completed",
  };
}

function contextCompactedText(
  harness: string | undefined,
  preTokens: number | undefined,
  postTokens: number | undefined,
): string {
  const who = harness ? harnessLabel(harness) : "The harness";
  if (preTokens !== undefined && postTokens !== undefined) {
    return `${who} summarised its context, ${tokens(preTokens)} down to ${tokens(postTokens)}.`;
  }
  if (preTokens !== undefined) {
    return `${who} summarised its context at ${tokens(preTokens)}.`;
  }
  return `${who} summarised its own context.`;
}

function tokens(value: number): string {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M tokens`;
  if (value >= 1_000) return `${Math.round(value / 1_000)}k tokens`;
  return `${value} tokens`;
}

function compactionEvent(
  kind: string,
  envelope: TranscriptEnvelope,
  payload: Record<string, unknown>,
  text: string,
  status: string | undefined,
): TranscriptEvent {
  if (kind === "compaction.requested") {
    return {
      type: "compaction",
      envelope,
      phase: "requested",
      title: "Compaction requested",
      text: compactionReasonLabel(stringValue(payload.reason)),
      status,
      ...(payload.background === true ? { background: true } : {}),
    };
  }
  if (kind === "compaction.failed") {
    return {
      type: "compaction",
      envelope,
      phase: "failed",
      title: "Compaction failed",
      text: stringValue(payload.message) ?? stringValue(payload.reason) ?? "",
      status: "failed",
    };
  }
  return {
    type: "compaction",
    envelope,
    phase: "completed",
    title: "Checkpoint saved",
    text: stringValue(payload.summary) ?? text,
    status,
  };
}

export function normalizeSessionEntry(entry: SessionEntry): TranscriptEvent | null {
  if (entry.semanticSchemaVersion < 1 || entry.semanticSchemaVersion > 2) {
    throw new Error(`Unsupported semantic event schema version ${entry.semanticSchemaVersion} on entry ${entry.id}`);
  }
  const kind = entry.kind;
  if (kind === APP_EVENT_KIND) return null;
  const payload = entry.payload;
  const nested = objectValue(payload.data);
  const itemId = stringValue(payload.itemId);
  const status = stringValue(payload.status);
  const flat = localSessionData(entry.sessionId, { ...payload, ...nested });
  const envelope: TranscriptEnvelope = {
    sessionId: entry.sessionId,
    sequence: entry.sequence,
    eventId: entry.sequence,
    itemId,
    entryId: entry.id,
    createdAt: entry.createdAt,
    origin: "durable",
    key: `entry:${entry.id}`,
    adapter: stringValue(objectValue(payload.providerMeta).adapter),
    providerData: flat,
  };
  if (kind.startsWith("subagent.")) return subagentPointer(kind, envelope, flat, status);
  const raw = entry.kind.startsWith("provider.")
    || entry.kind.startsWith("raw.")
    || entry.contextVisibility.toLowerCase().includes("raw");
  if (raw) {
    return {
      type: "raw",
      envelope: { ...envelope, providerData: payload },
      title: stringValue(payload.title) ?? "Raw provider event",
      text: stringValue(payload.text) ?? "",
      inspectable: true,
    };
  }
  const carded = { ...envelope, providerData: nested.childSessionId === entry.sessionId ? { ...payload, data: localSessionData(entry.sessionId, nested) } : payload };
  const text = stringValue(payload.text) ?? "";

  if (kind === "user.message" || kind === "assistant.message") {
    return {
      type: "message.completed",
      envelope: carded,
      role: kind === "user.message" ? "user" : messageRole(payload.role),
      text,
      status,
    };
  }
  if (kind === "checkpoint") {
    return { type: "checkpoint", envelope: carded, title: "Checkpoint", text: stringValue(payload.summary) ?? "", status };
  }
  if (kind === NATIVE_COMPACTION_KIND) {
    return contextCompactedEvent(carded, nested, status);
  }
  if (kind === "compaction" || kind.startsWith("compaction.")) {
    return compactionEvent(kind, carded, payload, text, status);
  }
  if (kind === "branch.summary") {
    return { type: "branch.summary", envelope: carded, title: "Branch summary", text: stringValue(payload.summary) ?? "", status };
  }
  if (kind === "entry.invalid") {
    return invalidEntryEvent(carded, flat);
  }
  if (kind === "error" || kind === "runtime.failed") {
    return {
      type: "error",
      envelope: carded,
      title: stringValue(payload.title) ?? "Agent error",
      text: errorText(payload),
      status: status ?? "failed",
    };
  }
  if (kind === "reasoning" || kind.startsWith("reasoning.")) {
    if (kind === "reasoning.delta") {
      return { type: "thinking.delta", envelope: carded, text };
    }
    if (kind === "reasoning.started") {
      return { type: "thinking.started", envelope: carded, text, summary: reasoningDisplayText(null, payload), status: status ?? "streaming" };
    }
    return {
      type: "thinking.completed",
      envelope: carded,
      text,
      summary: reasoningDisplayText(null, payload),
      title: stringValue(payload.title) ?? "Thought for a moment",
      status: status ?? "completed",
    };
  }

  const title = stringValue(payload.title) ?? humanizeKind(kind);
  const toolTitle = stringValue(payload.title);
  const body = stringValue(payload.text) ?? stringValue(payload.summary) ?? stringValue(payload.reason) ?? "";
  const role = payload.role ? messageRole(payload.role) : undefined;
  const tool = (surface: ToolSurface): ToolCallDisplay =>
    readToolCall({ title: toolTitle, text: body, status, surface, data: flat });

  if (kind === "approval.requested") {
    return { type: "approval.requested", envelope, title, text: body, status: status ?? "pending" };
  }
  if (kind === "approval.resolved") {
    return {
      type: "approval.resolved",
      envelope,
      requestEventId: numberValue(payload.requestEventId ?? nested.requestEventId),
      decision: stringValue(payload.decision) ?? stringValue(nested.decision),
      status: stringValue(payload.status),
      resolution: payload,
    };
  }
  const interaction = interactionKind(kind);
  if (interaction) {
    if (kind.endsWith(".requested")) {
      return { type: "interaction.requested", envelope, interaction, title, text: body, status: status ?? "pending", askingCall: askingCall(interaction, itemId, flat) };
    }
    return {
      type: "interaction.settled",
      envelope,
      interaction,
      requestEventId: numberValue(payload.requestEventId ?? nested.requestEventId),
      decision: stringValue(nested.decision),
      status: stringValue(payload.status) ?? stringValue(nested.status),
      resolution: payload,
    };
  }
  if (kind === "worker.result") {
    return {
      type: "delegation.updated",
      envelope: { ...envelope, providerData: { ...flat, delivered: false } },
      title: "Worker result",
      text: stringValue(payload.summary) ?? body,
      status,
    };
  }
  if (kind.startsWith("delegation.")) {
    return { type: "delegation.updated", envelope, title, text: body, status };
  }
  if (kind.startsWith("artifact.")) {
    return { type: "artifact.ready", envelope, title, text: body, status };
  }
  const autoPlan = decodeAutoPlanEvent(kind, envelope, flat, title, body, status);
  if (autoPlan) return autoPlan;
  if (kind === "plan.updated" || kind.startsWith("plan.")) {
    return { type: "plan.updated", envelope, title, text: body, status };
  }
  if (kind === "turn.started") return { type: "turn.started", envelope };
  if (kind.startsWith("turn.")) return { type: "turn.completed", envelope, status };
  if (kind === "usage.updated") return { type: "usage", envelope };
  if (RUNTIME_STATE_KINDS.has(kind)) return null;
  if (kind === "session.model_changed" || kind === "model.rerouted") {
    return { type: "model.change", envelope, title, text: body, status };
  }
  if (kind.startsWith("message.")) return null;
  if (kind.startsWith("session.") && kind !== "session.model_changed") {
    return null;
  }
  if (isToolKind(kind)) {
    const surface = surfaceFor(kind, flat);
    const started = kind.endsWith(".started");
    return started
      ? { type: "tool.started", envelope, surface, title: toolTitle, text: body, status, role, tool: tool(surface) }
      : { type: "tool.completed", envelope, surface, title: toolTitle, text: body, status, role, tool: tool(surface) };
  }
  if (isKnownKind(kind)) {
    return { type: "notice", envelope, title, text: body, status, role };
  }
  reportUnknown(kind, "durable");
  return { type: "unknown", envelope, wireKind: kind, raw: flat };
}
