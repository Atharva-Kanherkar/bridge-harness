/**
 * The one place the wire is read.
 *
 * Two doors in, one union out: `normalizeAgentEvent` for the live stream and
 * `normalizeSessionEntry` for a durable forest entry. Everything a provider did
 * differently — where Claude hangs a tool name, where Codex hangs an item type,
 * where OpenCode nests a `state`, where the forest wraps a payload in an
 * envelope — is decided here, once, at ingestion. Nothing above this module
 * reads a wire kind, and nothing above it knows a harness exists.
 *
 * The kind vocabulary is owned by the Rust normalizers
 * (`bridge-core/src/agent.rs`, `acp_events.rs`) and the durable writer
 * (`store::session_event_in_transaction`, which rewrites `message.completed`
 * into `user.message`/`assistant.message` and refuses to persist deltas,
 * `*.progress`, `turn.*`, `usage.updated`, `plan.updated` and
 * `question.settled`). Families are matched by prefix, so a new member of a
 * family the Rust side owns lands on the right card instead of falling through.
 * A kind outside every family is reported, never guessed at.
 */

import type { AgentEvent, SessionEntry } from "../types";
import { readWireKind } from "./wire";
import { readToolCall, type ToolCallDisplay } from "./toolCall";
import { harnessLabel } from "../utils";
import type {
  AutoRunBlocked,
  AutoRunOutcomeStatus,
  AutoRunStage,
  MessageRole,
  ToolSurface,
  TranscriptEnvelope,
  TranscriptEvent,
} from "./events";

/* ── Small readers ─────────────────────────────────────────────────────── */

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
      ...(data.runsIn === "closedSandbox" ? { sandbox: { uncommittedFiles: nonNegativeInt(objectValue(data.sandbox).uncommittedFiles) ?? 0 } } : {}),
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
  if (kind === "auto.run_stage") {
    const runId = nonEmptyString(data.runId) ?? nonEmptyString(envelope.itemId?.replace(/^auto-run:/, ""));
    if (!runId) return null;
    const stage = stringValue(data.stage);
    return {
      type: "auto.run_stage",
      envelope,
      runId,
      planId: nonEmptyString(data.planId),
      stage: AUTO_RUN_STAGES.find(known => known === stage),
    };
  }
  if (kind === "auto.run_completed") {
    // Two producers write this kind: the host turn path and sandbox runs. Only
    // the status is shared, so every other field is optional here.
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
      deliveryError: nonEmptyString(data.deliveryError),
      blocked: readBlocked(data.closedNetwork),
    };
  }
  return null;
}

const AUTO_RUN_STAGES: readonly AutoRunStage[] = ["waitingForMemory", "creating", "installing", "closing", "working", "saving"];

function readBlocked(value: unknown): AutoRunBlocked | undefined {
  const report = objectValue(value);
  const failedInstalls = (Array.isArray(report.failedInstalls) ? report.failedInstalls : []).flatMap(entry => {
    const install = objectValue(entry);
    const command = nonEmptyString(install.command);
    return command ? [{ command, exitCode: nonNegativeInt(install.exitCode) }] : [];
  });
  const sites = (Array.isArray(report.blocked) ? report.blocked : []).flatMap(entry => nonEmptyString(objectValue(entry).host) ?? []);
  return failedInstalls.length || sites.length ? { failedInstalls, sites: [...new Set(sites)] } : undefined;
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

function nonNegativeInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : undefined;
}

const AUTO_RUN_OUTCOMES: ReadonlySet<string> = new Set(["completed", "failed", "timed_out", "cancelled"]);

/** A run that left `running` with a status this build does not know did not
 *  provably succeed, so it reads as failed rather than vanishing. */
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

/** Resolved reasoning text: the streamed `text`, or Codex's summary-only payload. */
export function reasoningDisplayText(text?: string | null, data: Record<string, unknown> = {}): string {
  if (text) return text;
  const summary = data.summary;
  if (typeof summary === "string") return summary;
  return stringList(summary);
}

function humanizeKind(kind: string): string {
  return kind.replace(/[._-]+/g, " ").replace(/^\w/, (letter) => letter.toUpperCase());
}

/** Pull a human-readable error string from an error payload, tolerant of provider shapes. */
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

/* ── The vocabulary ────────────────────────────────────────────────────── */

/**
 * The kind every harness's own compaction boundary arrives as.
 *
 * Mirrors `NATIVE_COMPACTION_KIND` in `bridge-core/src/agent.rs`. This is the
 * only kind the "Context compacted" card is drawn from: a Bridge checkpoint on
 * a hot session frees no provider tokens, so it says "Summary saved"
 * instead. See `docs/compaction-and-resume.md`.
 */
const NATIVE_COMPACTION_KIND = "context.compacted";

/**
 * The same compaction while it is still running.
 *
 * Mirrors `NATIVE_COMPACTING_KIND` in `bridge-core/src/agent.rs`. Live only:
 * the store keeps no row for it.
 */
export const NATIVE_COMPACTING_KIND = "context.compacting";

/** Mirrors `APP_EVENT_KIND` in `bridge-core/src/apps/events.rs`. */
const APP_EVENT_KIND = "app.event";

/** Families the Rust side owns. A new member of one of these is not unknown. */
const KNOWN_PREFIXES = [
  "message.", "reasoning.", "tool.", "command.", "file_change.", "diff.",
  "subagent.", "plan.", "approval.", "permission.", "question.", "delegation.", "artifact.",
  "compaction.", "turn.", "session.", "worker.", "workspace.", "provider.",
  "raw.", "model.", "mode.", "config.", "commands.", "todo.", "extension.",
  "usage.", "branch.", "handoff.", "runtime.", "effort.", "checkpoint.",
  "context.",
  // Codex's fallback family: `normalize_item` in `bridge-core/src/agent.rs`
  // (around line 757) maps any Codex item type outside its named set — a
  // `readFile`, for instance — to `item.started`/`item.completed`. Live, not
  // legacy: it is how an unrecognized Codex item still lands on a tool card.
  "item.",
] as const;

/** Standalone kinds with no dot to match on. */
const KNOWN_EXACT: ReadonlySet<string> = new Set([
  "error", "entry.invalid", "checkpoint", "compaction", "reasoning",
  "user.message", "assistant.message",
]);

function isKnownKind(kind: string): boolean {
  return KNOWN_EXACT.has(kind) || KNOWN_PREFIXES.some(prefix => kind.startsWith(prefix));
}

/**
 * ACP bookkeeping `acp_events.rs` and `acp_session.rs` publish: the agent took
 * an answer, its slash commands changed, its mode or config options changed.
 * None of it is work the reader asked about, and no other harness draws its
 * equivalent, so it has no row. The kinds stay known: an unfamiliar one is
 * still reported, and these still reach every consumer of the raw window.
 */
const RUNTIME_STATE_KINDS: ReadonlySet<string> = new Set([
  "approval.settled", "commands.updated", "mode.updated", "config.updated",
]);

const TOOL_PREFIXES = ["tool.", "command.", "file_change.", "diff.", "item."] as const;

function isToolKind(kind: string): boolean {
  return TOOL_PREFIXES.some(prefix => kind.startsWith(prefix));
}

/**
 * Which surface a tool-shaped kind draws on.
 *
 * Codex, Claude and OpenCode all get their edits normalized to `file_change.*`
 * upstream, so the kind alone says "diff". ACP does not: Cursor sends every
 * call as `tool.*` and names the category on the payload, which is why an ACP
 * patch used to render as a plain tool row with the diff hidden inside it.
 */
function surfaceFor(kind: string, data: Record<string, unknown>): ToolSurface {
  if (kind.startsWith("file_change.") || kind.startsWith("diff.")) return "diff";
  return data.kind === "edit" ? "diff" : "activity";
}

/**
 * A kind nothing here has a name for.
 *
 * Reported in development rather than swallowed: a provider that starts sending
 * a new frame should show up as a loud line in the console and a visible,
 * inspectable card in the transcript, not as one more anonymous wrench row.
 */
function inDevelopment(): boolean {
  // Narrowed locally rather than by pulling in `vite/client`: this is the only
  // module that asks, and it asks for exactly one boolean.
  return (import.meta as ImportMeta & { env?: { DEV?: boolean } }).env?.DEV === true;
}

/**
 * Kinds already reported this process, keyed `${origin}:${kind}`.
 *
 * `reduceConversation` re-normalizes the whole live window on every flush, so
 * without this an unknown kind would log on every one of those instead of
 * once when it first shows up.
 */
const reportedUnknownKinds = new Set<string>();

function reportUnknown(kind: string, origin: string): void {
  if (!inDevelopment()) return;
  const key = `${origin}:${kind}`;
  if (reportedUnknownKinds.has(key)) return;
  reportedUnknownKinds.add(key);
  // eslint-disable-next-line no-console
  console.error(`[transcript] unmapped ${origin} event kind: ${kind}`);
}

/* ── Live events ───────────────────────────────────────────────────────── */

/**
 * One live provider frame, normalized.
 *
 * Total by construction: every kind lands on a variant, and anything outside
 * the vocabulary lands on `unknown`.
 */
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
    // `store::forest_identity` stamps every durable event, live or replayed,
    // with the entry it was stored as, so a row with no item id still pairs
    // with its stored copy. Event ids and wording cannot pair them: the ids
    // differ per projection, and two failures can say the same thing.
    entryId: stringValue(objectValue(raw.providerMeta).bridgeEntryId),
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
  // A persisted message reaches the live channel under its forest kind. It is
  // still prose: read as a notice it became a tool row, and every mid-turn
  // update hid inside the Working group until the forest poll caught up.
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
  const note = handoffNoteEvent(kind, envelope, data);
  if (note) return note;
  if (kind === "checkpoint") {
    return { type: "checkpoint", envelope, title: SUMMARY_SAVED, text: text || stringValue(data.summary) || "", status };
  }
  if (kind === NATIVE_COMPACTION_KIND) {
    return contextCompactedEvent(envelope, data, status);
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
      envelope,
      title, text: text || errorText({ text, data }), status: status ?? "failed",
    };
  }
  if (kind === "turn.started") return { type: "turn.started", envelope };
  if (kind.startsWith("turn.")) return { type: "turn.completed", envelope, status };
  if (kind === "usage.updated") return { type: "usage", envelope };
  if (RUNTIME_STATE_KINDS.has(kind)) return { type: "runtime.state", envelope };
  if (kind === "session.model_changed" || kind === "model.rerouted") {
    // The switch milestone is its own row, live and replayed alike: the
    // backend publishes this event on the bus at commit time, so the divider
    // appears immediately rather than only after a reload. A provider's own
    // reroute (a safety system moving the turn to another model) is the same
    // milestone, and its reason must not hide behind a tools disclosure.
    return { type: "model.change", envelope, title, text, status };
  }
  if (kind.startsWith("session.")) {
    return { type: "session.lifecycle", envelope, settles: kind === "session.idle" };
  }
  if (kind.startsWith("provider.") || kind.startsWith("raw.")) {
    // Live raw frames have no stable identity to reconcile against the durable
    // twin the forest already holds, so they are carried but not drawn. Replay
    // is where a reviewer inspects them.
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
    // A family Bridge owns with no card of its own: a stale-base warning, a
    // handoff brief, a todo update.
    return { type: "notice", envelope, title, text, status, role: raw.role ? messageRole(raw.role) : undefined };
  }
  reportUnknown(kind, "live");
  return { type: "unknown", envelope, wireKind: kind, raw: { ...data } };
}

/** A compaction in progress, as far as the live window can tell. */
export interface CompactionInFlight {
  /** When the first announcement of it arrived, in epoch milliseconds. */
  since: number;
  harness?: string;
}

/**
 * Whether this chat's context is being compacted right now, read from the live
 * window.
 *
 * It is in flight from the first frame that announces it after the last frame
 * that closes it: the boundary it ends in, its failure, or the end of the turn.
 * A forwarded `/compact` is announced twice, once by Bridge when it forwards
 * the command and once by the harness when it begins, so the earliest unsettled
 * frame is the one that says when it started. A turn marker that opens a turn
 * closes nothing: Claude and Codex both open a turn around a compaction they
 * were asked for, and Bridge asks for its own summary in one.
 *
 * A model switch's note is not one: it runs on the previous model, and the chat
 * does not wait for it.
 *
 * A window loaded after the fact may hold no announcement and reads as not
 * compacting. That is the honest answer from a window that no longer holds the
 * evidence.
 */
export function compactionInFlight(events: readonly AgentEvent[]): CompactionInFlight | null {
  let opened: AgentEvent | undefined;
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    const kind = readWireKind(event.kind);
    if (kind === NATIVE_COMPACTING_KIND || (kind === "compaction.requested" && event.data.reason !== SWITCH_REASON)) {
      opened = event;
      continue;
    }
    const closes = kind === NATIVE_COMPACTION_KIND
      || kind === "compaction"
      || (kind === "compaction.failed" && event.data.trigger !== SWITCH_REASON)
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

/**
 * The row a live frame belongs to.
 *
 * An approval, a permission and a question are keyed by their own event id
 * rather than by the item id they carry: providers name the interaction after
 * the call it is about — Claude sends `permission.requested` under the tool's
 * own id — and keying on that would merge the question into the command,
 * leaving the reader a tool row with buttons on it and no way to answer.
 *
 * Everything else prefers the provider's item id, so a lifecycle's two halves
 * meet. The synthetic fallback keeps the wire kind, so two halves that carry no
 * item id stay two rows, exactly as they always have.
 */
function liveKey(kind: string, itemId: string | undefined, eventId: number): string | undefined {
  if (kind === "approval.requested" || kind === "approval.resolved") return `approval:${eventId}`;
  const interaction = interactionKind(kind);
  if (interaction) return `${interaction}:${eventId}`;
  if (itemId) return itemId;
  if (kind.startsWith("plan.")) return "current-plan";
  // Reasoning and prose without an item id borrow the turn's key, which only
  // the reducer knows.
  if (kind.startsWith("reasoning.") || kind === "reasoning" || kind.startsWith("message.")) return undefined;
  return `${kind}:${eventId}`;
}

/**
 * The tool call a question is, when the call does nothing but ask.
 *
 * Claude's `AskUserQuestion`, OpenCode's `question` and Codex's
 * `item/tool/requestUserInput` each arrive twice under one id: as the tool
 * call and as the question. Codex's MCP elicitation is the exception: its id
 * names an MCP call that does real work and is only pausing for input, so that
 * call keeps its row.
 */
function askingCall(interaction: "permission" | "question", itemId: string | undefined, data: Record<string, unknown>): string | undefined {
  if (interaction !== "question" || !itemId) return undefined;
  return data.requestMethod === "mcpServer/elicitation/request" ? undefined : itemId;
}

function interactionKind(kind: string): "permission" | "question" | undefined {
  if (kind.startsWith("permission.")) return "permission";
  if (kind.startsWith("question.")) return "question";
  return undefined;
}

/**
 * The harness's own compaction boundary.
 *
 * The card names a token figure only when the provider sent one. Codex and
 * OpenCode report a boundary with no numbers at all, and inventing a zero
 * would read as "the context shrank to nothing".
 */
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

/** A token count at the precision a reader can hold in their head. */
function tokens(value: number): string {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M tokens`;
  if (value >= 1_000) return `${Math.round(value / 1_000)}k tokens`;
  return `${value} tokens`;
}

/** A Bridge summary, said without claiming the running context shrank. */
const SUMMARY_SAVED = "Summary saved";

/** The reason every note asked for by a model switch is stored under. */
export const SWITCH_REASON = "before_downgrade";

/**
 * What came of the note a model switch asked the previous model for.
 *
 * A checkpoint is one when it names its switch or, in older chats, when a
 * switch is the reason it was written.
 */
function handoffNoteEvent(kind: string, envelope: TranscriptEnvelope, payload: Record<string, unknown>): TranscriptEvent | null {
  const switchItemId = stringValue(payload.switchItemId);
  if (kind === "handoff.note_failed") {
    return { type: "handoff.note", envelope, outcome: "failed", switchItemId, text: stringValue(payload.reason) ?? "" };
  }
  if (kind !== "checkpoint" || (switchItemId === undefined && payload.reason !== SWITCH_REASON)) return null;
  return { type: "handoff.note", envelope, outcome: "saved", switchItemId, text: stringValue(payload.summary) ?? "" };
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
      text: "",
      status: "requested",
      ...(payload.background === true ? { background: true } : {}),
    };
  }
  if (kind === "compaction.failed") {
    return {
      type: "compaction",
      envelope,
      phase: "failed",
      title: "Compaction failed",
      // New entries carry safe, classified copy. The raw reason stays only as a
      // compatibility fallback for transcripts written by older builds.
      text: stringValue(payload.message) ?? stringValue(payload.reason) ?? "",
      status: "failed",
    };
  }
  // A committed Bridge boundary. It is not "Context compacted": committing a
  // checkpoint writes forest entries and moves the session head without
  // touching the adapter, so on a hot session the provider's context is
  // exactly as full as it was. What it did do is save a summary the next cold
  // start or model handoff will read. The harness's own boundary is a
  // different entry with a different card.
  return {
    type: "compaction",
    envelope,
    phase: "completed",
    title: SUMMARY_SAVED,
    text: stringValue(payload.summary) ?? text,
    status,
  };
}

/* ── Durable entries ───────────────────────────────────────────────────── */

/**
 * One immutable forest entry, re-encoded into the same union.
 *
 * Returns `null` for an entry that is not conversation at all — the session
 * lifecycle plumbing that used to replay as collapsed "used tools" groups
 * before and around the user's messages, but only after a reload, which is
 * exactly what made it read as a glitch.
 */
export function normalizeSessionEntry(entry: SessionEntry): TranscriptEvent | null {
  if (entry.semanticSchemaVersion < 1 || entry.semanticSchemaVersion > 2) {
    throw new Error(`Unsupported semantic event schema version ${entry.semanticSchemaVersion} on entry ${entry.id}`);
  }
  const kind = entry.kind;
  // What an app recorded for memory (`bridge-core/src/apps/events.rs`). It
  // is not conversation and has no row.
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
    // `store::session_event_in_transaction` writes the live event's
    // `providerMeta` into the stored payload, so replay knows the runtime too.
    adapter: stringValue(objectValue(payload.providerMeta).adapter),
    // The stored wrapper is flattened here so a replayed row renders like the
    // live one it is a twin of. Card-shaped entries keep their envelope below.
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
  const note = handoffNoteEvent(kind, carded, payload);
  if (note) return note;
  if (kind === "checkpoint") {
    return { type: "checkpoint", envelope: carded, title: SUMMARY_SAVED, text: stringValue(payload.summary) ?? "", status };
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

  // Everything below reads the flattened wrapper: the inner event data (tool
  // input, command, output…) wins, so a replayed row renders like a live one.
  const title = stringValue(payload.title) ?? humanizeKind(kind);
  // Sparse tool updates must preserve the start title when the reducer joins them.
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
    // Canonical results also exist after restart, without a live delivery
    // event. Give them the same result facet so they settle the spawn panel.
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
  // Replayed, it is not conversation at all: see `RUNTIME_STATE_KINDS`.
  if (RUNTIME_STATE_KINDS.has(kind)) return null;
  if (kind === "session.model_changed" || kind === "model.rerouted") {
    // The switch milestone is its own row: grouping and rendering key off the
    // normalized type, never off a payload field.
    return { type: "model.change", envelope, title, text: body, status };
  }
  // A message's lifecycle halves carry no prose: the text lands whole on
  // `assistant.message`. Replayed as a notice, each one drew a "Used 1 tool"
  // row ahead of the reply it opened.
  if (kind.startsWith("message.")) return null;
  if (kind.startsWith("session.") && kind !== "session.model_changed") {
    // Deliberately narrower than the live filter: every other `session.*`
    // frame is lifecycle plumbing with no row of its own.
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
