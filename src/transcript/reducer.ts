/**
 * The one conversation reducer: typed events in, conversation items out.
 *
 * There used to be two of these — a live one branching on kind prefixes and a
 * durable one branching on entry kinds — and they disagreed, quietly, about
 * what a replayed patch was, whether a worker result was a delegation, and
 * which reasoning card a summary belonged to. A reader watching a turn stream
 * and the same reader after a reload were looking at two different programs.
 *
 * This is pure: state in, state out, no clock, no I/O, no provider names, no
 * wire kinds. Both projections run it, so a divergence between live and replay
 * has to be a divergence in the codec, where it is one table to read.
 */

import { stripBridgeFences } from "../humanize";
import { hasAttached } from "./attachments";
import { orderTranscript, type TranscriptEvent } from "./events";
import { itemIdentity, withThoughtDuration, type ConversationItem, type ConversationItemType } from "./item";
import { readToolCall } from "./toolCall";

/**
 * Defense in depth for a backend-tagged maintenance frame. Content shape is
 * deliberately irrelevant: a user may legitimately ask for the checkpoint
 * schema, while a malformed maintenance reply or refusal is still internal.
 */
export function isInternalCompactionEnvelope(
  _text: string,
  data: Record<string, unknown> = {},
): boolean {
  return data.bridgeInternalOrigin === "compaction";
}

export function stripWorkerResultBlocks(text: string): string {
  const lines = text.split("\n");
  const kept: string[] = [];
  let index = 0;
  while (index < lines.length) {
    const trimmed = lines[index].trimStart();
    const tag = trimmed.startsWith("```") ? trimmed.replace(/^`+/, "").trim().toLowerCase() : "";
    if (tag.includes("bridge") && tag.includes("worker") && tag.includes("result")) {
      const closing = lines.findIndex((line, candidate) => candidate > index && line.trimStart().startsWith("```"));
      if (closing >= 0) {
        index = closing + 1;
        continue;
      }
    }
    kept.push(lines[index]);
    index += 1;
  }
  return kept.join("\n").trim();
}

/** Strip closed ```auto-plan / ```auto_plan fenced blocks whose content is
 *  rendered by `AutoPlanCard`. Unclosed fences stay visible so streaming or
 *  malformed output is never silently swallowed. */
export function stripAutoPlanBlocks(text: string): string {
  const lines = text.split("\n");
  const kept: string[] = [];
  let index = 0;
  while (index < lines.length) {
    const trimmed = lines[index].trimStart();
    const fence = trimmed.match(/^(`{3,})\s*(.*)$/);
    const tag = fence ? fence[2].trim().toLowerCase() : "";
    if (fence && (tag === "auto-plan" || tag === "auto_plan")) {
      const closeLen = fence[1].length;
      const closing = lines.findIndex((line, candidate) => {
        if (candidate <= index) return false;
        const closeMatch = line.trimStart().match(/^(`{3,})\s*$/);
        return closeMatch !== null && closeMatch[1].length >= closeLen;
      });
      if (closing >= 0) {
        index = closing + 1;
        continue;
      }
    }
    kept.push(lines[index]);
    index += 1;
  }
  return kept.join("\n").trim();
}

class StreamingCandidates {
  private nodes = new Map<ConversationItem, { previous?: ConversationItem; next?: ConversationItem }>();
  private tail?: ConversationItem;
  private order = new WeakMap<ConversationItem, number>();
  private nextOrder = 0;

  /// Only the thinking set keeps `inProgress`. The codec spells a
  /// `thinking.started` frame "streaming", but a provider or an older durable
  /// entry may label it "inProgress", and `settleThinking` below has to find it
  /// when the turn ends without walking the whole fold. Assistant candidates
  /// answer a different question ("what is still arriving?") and must not grow
  /// with rows whose only remaining claim is their label.
  constructor(private readonly retainInProgress = false) {}

  register(item: ConversationItem): void { this.order.set(item, this.nextOrder++); }

  update(item: ConversationItem): void {
    if (item.status !== "streaming" && !(this.retainInProgress && item.status === "inProgress")) { this.delete(item); return; }
    if (this.nodes.has(item)) return;
    if (!this.order.has(item)) this.register(item);
    let previous = this.tail;
    let next: ConversationItem | undefined;
    while (previous && this.order.get(previous)! > this.order.get(item)!) {
      next = previous;
      previous = this.nodes.get(previous)?.previous;
    }
    this.nodes.set(item, { previous, next });
    if (previous) this.nodes.get(previous)!.next = item;
    if (next) this.nodes.get(next)!.previous = item;
    else this.tail = item;
  }

  delete(item: ConversationItem): void {
    const node = this.nodes.get(item);
    if (!node) return;
    if (node.previous) this.nodes.get(node.previous)!.next = node.next;
    if (node.next) this.nodes.get(node.next)!.previous = node.previous;
    if (this.tail === item) this.tail = node.previous;
    this.nodes.delete(item);
  }

  *reverse(): Generator<ConversationItem> {
    let item = this.tail;
    while (item) { yield item; item = this.nodes.get(item)?.previous; }
  }
}

/** Working state. One object so every step is visibly a fold over it. */
export interface Fold {
  items: Map<string, ConversationItem>;
  assistantCandidates: StreamingCandidates;
  thinkingCandidates: StreamingCandidates;
  /** Requests an answer can name, keyed `<scope>:<requestEventId>`. */
  requests: Map<string, ConversationItem>;
  /** Rows a later lifecycle half can join, keyed by provider item id. */
  byItemId: Map<string, ConversationItem>;
  /** Reasoning rows a later lifecycle half in the same turn can join, keyed `${turn}:${itemId}`. */
  byReasoningItemId: Map<string, ConversationItem>;
  /** Tool calls that are a question a card already shows. */
  askedBy: Set<string>;
  /** Assistant prose emitted inside a compaction maintenance window. */
  internal: Set<ConversationItem>;
  compacting: boolean;
  /** The turn every row created from here on belongs to. */
  turn: number;
  /** Whether the current turn was opened by a user message. */
  userOpenedTurn: boolean;
  /** Whether any row has been created since the current turn opened. */
  turnHasContent: boolean;
  /**
   * The row each event created, when the caller asks for it (`incremental.ts`
   * does, to tell a row a grown delta opened from one it only extended).
   */
  creations?: Map<TranscriptEvent, ConversationItem>;
  /** The event being applied, for `creations`. */
  applying?: TranscriptEvent;
}

/**
 * Reduce a transcript, stamping every row with the turn that produced it.
 *
 * Turn boundaries are derived from what both projections can see. The live
 * window is told when a turn starts; the forest is not — a turn marker is
 * transient, carries sequence zero, and the durable writer refuses to store
 * it. Counting those alone would give a replayed session a different set of
 * turns than the one the reader just watched. So a completed **user** message
 * opens a turn, and a turn marker opens one only when no user message has
 * already opened it, which is what keeps a live boundary from being counted
 * twice.
 *
 * The two frames arrive in either order — one runtime announces the turn and
 * then echoes the prompt inside the turn it just opened, another sends the
 * prompt first — so the pairing is decided by whether the open turn has
 * produced anything yet, not by which frame came first. A user message that lands in a
 * turn no row has been created in yet joins that turn instead of opening
 * another, and `turn.completed` releases the pairing so the next marker counts.
 *
 * The one case the two cannot agree on is a turn nothing durable records — an
 * auto-continuation with no user message of its own. The replay keeps the
 * previous index there rather than inventing a boundary the forest never saw.
 */
export function reduceTranscript(events: TranscriptEvent[]): ConversationItem[] {
  const fold = createFold();
  for (const event of orderTranscript(events)) applyEvent(fold, event);
  return finishFold(fold);
}

/** An empty fold, before the first event. */
export function createFold(): Fold {
  return {
    items: new Map(),
    assistantCandidates: new StreamingCandidates(),
    thinkingCandidates: new StreamingCandidates(true),
    requests: new Map(),
    byItemId: new Map(),
    byReasoningItemId: new Map(),
    askedBy: new Set(),
    internal: new Set(),
    compacting: false,
    turn: 0,
    userOpenedTurn: false,
    turnHasContent: false,
  };
}

/**
 * The rows a fold stands for. Reads the fold and leaves it as it was, so more
 * events can still be applied to it: `incremental.ts` keeps one fold across
 * live batches.
 */
export function finishFold(fold: Fold): ConversationItem[] {
  const answeredByCard = questionCalls(fold);
  const reduced = [...fold.items.values()]
    .filter(item => !answeredByCard.has(item))
    .filter(item => item.type !== "message" || !fold.internal.has(item))
    .map(item => item.type === "message"
      ? { ...item, text: stripBridgeFences(stripAutoPlanBlocks(stripWorkerResultBlocks(item.text))) }
      : item)
    .filter(item => item.type !== "reasoning" || item.text.trim().length > 0)
    .filter(item => item.type !== "message" || item.text.trim().length > 0 || (item.role === "user" && hasAttached(item.data)));
  // Stable, so items that share a sequence keep the order they were folded in.
  reduced.sort((left, right) => left.sequence - right.sequence);
  return reduced.map(withIdentity);
}

export function applyEvent(fold: Fold, event: TranscriptEvent): void {
  const envelope = event.envelope;
  fold.applying = event;

  // Ahead of everything else, including this event's own key: the user's
  // message belongs to the turn it opens, not to the one it ended.
  if (event.type === "message.completed" && event.role === "user") {
    // Unless a turn marker has already opened a turn nothing has landed in:
    // that turn is this message's, and counting it again would number one real
    // turn twice wherever the marker precedes the echoed prompt.
    if (fold.turn === 0 || fold.turnHasContent || fold.userOpenedTurn) openTurn(fold);
    fold.userOpenedTurn = true;
  }

  // The compaction maintenance window. A foreground checkpoint round trip is
  // Bridge talking to the model on the user's behalf; its prose is not
  // conversation. A background model-switch request runs on a detached outgoing
  // runtime, so it never opens a window on this stream. Both a settled
  // compaction (`compaction` / `compaction.failed`) and a standalone
  // `checkpoint` close the window, matching `CompactionController::pending` on
  // the backend. A note that names its switch answers no request here.
  if (event.type === "compaction" && event.phase === "requested" && !event.background) {
    fold.compacting = true;
  }
  const internalProse = (event.type === "message.delta" || event.type === "message.completed")
    && (fold.compacting || isInternalCompactionEnvelope("", envelope.providerData));
  if ((event.type === "compaction" && event.phase !== "requested") || event.type === "checkpoint"
    || (event.type === "handoff.note" && event.switchItemId === undefined)) {
    fold.compacting = false;
  }

  switch (event.type) {
    case "usage":
    case "runtime.state":
      return;
    // Evidence for the status row, not a row: `compactionInFlight` reads it
    // from the live window, and the boundary that ends it is what is kept.
    case "context.compacting":
      return;
    case "session.lifecycle":
      if (event.settles) settleThinking(fold);
      return;
    case "turn.started":
      // Only when the user's message has not already opened this turn —
      // otherwise the live window counts one boundary twice and stops
      // agreeing with the replay.
      if (!fold.userOpenedTurn) openTurn(fold);
      fold.userOpenedTurn = false;
      return;
    case "turn.completed":
      // The pairing above is spent: whatever opened this turn, the next marker
      // opens a turn of its own.
      fold.userOpenedTurn = false;
      settleThinking(fold);
      return;

    case "message.delta": {
      if (!event.text) return;
      const key = messageKey(fold, envelope, event.role);
      const item = fold.items.get(key) ?? place(fold, {
        key, type: "message", eventId: envelope.eventId, role: event.role,
        status: "streaming", text: "", data: {}, sequence: envelope.sequence,
        entryId: envelope.entryId, createdAt: envelope.createdAt,
      });
      item.text += event.text;
      item.status = "streaming";
      item.eventId = envelope.eventId;
      if (envelope.itemId) item.itemId = envelope.itemId;
      if (item.role !== "user") fold.assistantCandidates.update(item);
      if (internalProse) fold.internal.add(item);
      return;
    }

    case "message.completed": {
      const key = messageKey(fold, envelope, event.role);
      const held = fold.items.get(key);
      // A provider that only names a message when it finishes leaves the
      // streamed chunks under a turn-scoped key. Adopting them keeps one bubble
      // instead of a ghost above the real reply.
      const adopted = held ? undefined : adoptStreamingAssistant(fold, event.role, event.text);
      const target = held ?? adopted;
      if (!event.text && !target && !(event.role === "user" && hasAttached(envelope.providerData))) return;
      const item = target ?? place(fold, {
        key, type: "message", eventId: envelope.eventId, role: event.role,
        status: event.status, title: event.title, text: "", data: {},
        sequence: envelope.sequence, entryId: envelope.entryId,
        // When the row was written: a repeated message ("yes") is told apart
        // from the identical turn before it by this stamp alone.
        createdAt: envelope.createdAt,
      });
      item.eventId = envelope.eventId;
      item.status = event.status ?? item.status;
      item.title = event.title ?? item.title;
      item.role = event.role ?? item.role;
      if (event.text) item.text = event.text;
      item.data = { ...item.data, ...envelope.providerData };
      if (adopted && envelope.itemId && item.key !== key) rekey(fold, item, key);
      if (envelope.itemId) item.itemId = envelope.itemId;
      if (internalProse) fold.internal.add(item);
      if (item.role !== "user") fold.assistantCandidates.update(item);
      else fold.assistantCandidates.delete(item);
      return;
    }

    case "thinking.delta": {
      if (!event.text) return;
      const key = thinkingKey(fold, envelope);
      const item = fold.items.get(key) ?? joinedReasoning(fold, envelope.itemId) ?? place(fold, {
        key, type: "reasoning", eventId: envelope.eventId, status: "streaming",
        text: "", data: {}, sequence: envelope.sequence, entryId: envelope.entryId,
        createdAt: envelope.createdAt,
      });
      item.text += event.text;
      item.status = "streaming";
      item.eventId = envelope.eventId;
      if (envelope.itemId) indexReasoning(fold, item, envelope.itemId);
      fold.thinkingCandidates.update(item);
      return;
    }

    case "thinking.started":
    case "thinking.completed": {
      const key = thinkingKey(fold, envelope);
      const held = fold.items.get(key) ?? joinedReasoning(fold, envelope.itemId);
      const adopted = held ? undefined : lastStreamingThinking(fold);
      const target = held ?? adopted;
      if (target) {
        target.status = event.status;
        fold.thinkingCandidates.update(target);
        if (event.text) target.text = event.text;
        else if (!target.text && event.summary) target.text = event.summary;
        if (event.type === "thinking.completed" && event.title) target.title = event.title;
        target.data = { ...target.data, ...envelope.providerData };
        if (event.type === "thinking.completed") target.data = withThoughtDuration(target, target.createdAt, envelope.createdAt);
        target.eventId = envelope.eventId;
        if (adopted && envelope.itemId && target.key !== key) rekey(fold, target, key);
        if (envelope.itemId) indexReasoning(fold, target, envelope.itemId);
        return;
      }
      const text = event.text || event.summary;
      if (!text) return;
      const item = place(fold, {
        key, type: "reasoning", eventId: envelope.eventId, status: event.status,
        title: event.type === "thinking.completed" ? event.title : undefined,
        text, data: { ...envelope.providerData }, sequence: envelope.sequence,
        entryId: envelope.entryId, createdAt: envelope.createdAt,
      });
      if (envelope.itemId) indexReasoning(fold, item, envelope.itemId);
      return;
    }

    case "tool.started":
    case "tool.completed": {
      const type: ConversationItemType = event.surface === "diff" ? "diff" : "activity";
      const item = upsert(fold, event, type, {}, true);
      item.status = event.status ?? item.status;
      item.title = event.title ?? item.title;
      item.role = event.role ?? item.role;
      if (event.text) item.text = event.text;
      item.data = mergeToolData(item.data, envelope.providerData);
      restat(item);
      return;
    }

    case "tool.progress": {
      const type: ConversationItemType = event.surface === "diff" ? "diff" : "activity";
      const item = upsert(fold, event, type, { status: event.status ?? "inProgress", title: event.title }, true);
      item.text += event.outputDelta;
      item.status = event.status ?? item.status;
      if (event.title?.trim()) item.title = event.title;
      item.data = mergeToolData(item.data, envelope.providerData);
      restat(item);
      return;
    }

    case "plan.updated": {
      const key = envelope.key ?? "current-plan";
      const held = fold.items.get(key);
      const item = held ?? place(fold, {
        key, type: "plan", eventId: envelope.eventId, text: "", data: {},
        sequence: envelope.sequence, entryId: envelope.entryId,
      });
      item.eventId = envelope.eventId;
      item.status = event.status;
      item.title = event.title;
      item.text = event.text;
      // A plan is a snapshot, not an accumulation: the newest one is the plan.
      item.data = envelope.providerData;
      return;
    }

    case "auto.plan_planning": {
      if (event.previousPlanId) {
        const previous = fold.items.get(`auto-plan:${event.previousPlanId}`);
        if (previous && previous.status === "pending") {
          previous.status = "superseded";
        }
      }
      const key = `auto-plan:${event.planId}`;
      for (const [candidateKey, candidate] of fold.items) {
        if (candidateKey !== key && candidate.type === "auto-plan" && candidate.status === "planning") {
          fold.items.delete(candidateKey);
        }
      }
      const held = fold.items.get(key);
      if (held && held.status !== "planning") return;
      const item = held ?? place(fold, {
        key,
        itemId: key,
        type: "auto-plan",
        eventId: envelope.eventId,
        text: event.text,
        status: "planning",
        data: {},
        sequence: envelope.sequence,
        entryId: envelope.entryId,
        identity: key,
      });
      item.itemId = key;
      item.eventId = envelope.eventId;
      item.title = event.title;
      item.text = event.text;
      item.status = "planning";
      item.data = {
        ...item.data,
        planId: event.planId,
        previousPlanId: event.previousPlanId,
        summary: event.text,
        goal: event.goal,
        feedback: event.feedback,
        steps: [],
        verificationChecklist: [],
        revision: event.revision,
        executionMode: event.executionMode,
      };
      return;
    }

    case "auto.plan_proposed": {
      if (event.previousPlanId) {
        const previous = fold.items.get(`auto-plan:${event.previousPlanId}`);
        if (previous && previous.status === "pending") {
          previous.status = "superseded";
        }
      }
      const key = `auto-plan:${event.planId}`;
      for (const [candidateKey, candidate] of fold.items) {
        if (candidateKey !== key && candidate.type === "auto-plan" && candidate.status === "planning") {
          fold.items.delete(candidateKey);
        }
      }
      const held = fold.items.get(key);
      const wasPlanning = held?.status === "planning";
      const item = held ?? place(fold, {
        key,
        itemId: key,
        type: "auto-plan",
        eventId: envelope.eventId,
        text: event.summary,
        data: {},
        sequence: envelope.sequence,
        entryId: envelope.entryId,
        identity: key,
      });
      item.itemId = key;
      item.eventId = envelope.eventId;
      item.title = event.title;
      item.text = event.summary;
      if (wasPlanning) {
        item.sequence = envelope.sequence;
        item.entryId = envelope.entryId;
      }
      // Preserve a terminal status if a later settlement already ran on this plan.
      if (!held || wasPlanning || item.status === "pending") item.status = event.status;
      item.data = {
        ...item.data,
        planId: event.planId,
        previousPlanId: event.previousPlanId,
        summary: event.summary,
        steps: event.steps,
        goalSpec: event.goalSpec,
        verificationChecklist: event.verificationChecklist,
        revision: event.revision,
        executionMode: event.executionMode,
        feedback: event.feedback,
        error: undefined,
      };
      return;
    }

    case "auto.plan_failed": {
      const key = `auto-plan:${event.planId}`;
      for (const [candidateKey, candidate] of fold.items) {
        if (candidateKey !== key && candidate.type === "auto-plan" && candidate.status === "planning") {
          fold.items.delete(candidateKey);
        }
      }
      const held = fold.items.get(key);
      if (held && held.status !== "planning" && held.status !== "failed") return;
      const item = held ?? place(fold, {
        key,
        itemId: key,
        type: "auto-plan",
        eventId: envelope.eventId,
        text: event.text,
        status: "failed",
        data: {},
        sequence: envelope.sequence,
        entryId: envelope.entryId,
        identity: key,
      });
      item.itemId = key;
      item.eventId = envelope.eventId;
      item.title = event.title;
      item.text = event.text;
      item.sequence = envelope.sequence;
      item.entryId = envelope.entryId;
      item.status = "failed";
      item.data = {
        ...item.data,
        planId: event.planId,
        previousPlanId: event.previousPlanId,
        summary: event.text,
        error: event.error,
        goal: event.goal,
        feedback: event.feedback,
        steps: [],
        verificationChecklist: [],
        revision: event.revision,
        executionMode: event.executionMode,
      };
      return;
    }

    case "auto.plan_approved": {
      const key = `auto-plan:${event.planId}`;
      const existing = fold.items.get(key);
      if (existing) {
        existing.itemId = key;
        existing.eventId = envelope.eventId;
        existing.status = "approved";
        existing.data = { ...existing.data, nonInteractive: event.nonInteractive, ...(event.sandbox ? { sandbox: event.sandbox } : {}) };
        return;
      }
      const item = place(fold, {
        key,
        itemId: key,
        type: "auto-plan",
        eventId: envelope.eventId,
        title: event.title,
        text: event.text,
        status: "approved",
        data: {
          ...envelope.providerData,
          planId: event.planId,
          revision: event.revision ?? 1,
          executionMode: event.executionMode ?? "orchestrator",
          nonInteractive: event.nonInteractive,
          ...(event.sandbox ? { sandbox: event.sandbox } : {}),
        },
        sequence: envelope.sequence,
        entryId: envelope.entryId,
        identity: key,
      });
      item.status = "approved";
      return;
    }

    case "auto.run_stage": {
      const runKey = `auto-run:${event.runId}`;
      const plan = event.planId ? fold.items.get(`auto-plan:${event.planId}`) : undefined;
      // The first run of a plan shows on the plan. A reply starts another
      // run, which gets a card of its own where the chat is now.
      const onPlan = plan && (plan.data.runId === undefined || plan.data.runId === event.runId) ? plan : undefined;
      const target = fold.items.get(runKey) ?? onPlan;
      if (target) {
        target.eventId = envelope.eventId;
        target.data = { ...target.data, runId: event.runId, stage: event.stage ?? "working" };
        return;
      }
      place(fold, {
        key: runKey,
        itemId: runKey,
        type: "auto-plan",
        eventId: envelope.eventId,
        title: "Auto run",
        text: "",
        status: "approved",
        data: {
          planId: event.planId ?? "",
          runId: event.runId,
          summary: "",
          steps: [],
          verificationChecklist: [],
          revision: 0,
          executionMode: "direct",
          sandbox: { uncommittedFiles: 0 },
          stage: event.stage ?? "working",
        },
        sequence: envelope.sequence,
        entryId: envelope.entryId,
        identity: runKey,
      });
      return;
    }

    case "auto.run_cancelled": {
      const cards = [...fold.items.values()].filter(item => item.type === "auto-plan");
      const running = cards.filter(item => item.data.stage !== undefined && item.data.outcome === undefined).at(-1);
      if (running) {
        running.eventId = envelope.eventId;
        running.data = { ...running.data, outcome: { status: "cancelled", text: event.text, runId: running.data.runId } };
        return;
      }
      // The same cancel arrives live and again from history.
      const latest = cards.at(-1);
      if (latest?.data.stage !== undefined && (latest.data.outcome as { status?: string } | undefined)?.status === "cancelled") return;
      const target = event.planId ? fold.items.get(`auto-plan:${event.planId}`) : undefined;
      if (target && (target.status === "pending" || target.status === "planning")) {
        target.eventId = envelope.eventId;
        target.status = "cancelled";
        return;
      }
      let settled = false;
      for (const candidate of fold.items.values()) {
        if (candidate.type === "auto-plan" && (candidate.status === "pending" || candidate.status === "planning")) {
          candidate.eventId = envelope.eventId;
          candidate.status = "cancelled";
          settled = true;
        }
      }
      if (!settled) {
        const key = `auto-cancelled:${envelope.sequence || envelope.eventId}`;
        place(fold, {
          key,
          itemId: key,
          type: "auto-plan",
          eventId: envelope.eventId,
          title: event.title,
          text: event.text,
          status: "cancelled",
          data: {
            planId: event.planId ?? "",
            summary: event.text,
            steps: [],
            verificationChecklist: [],
            revision: 0,
            executionMode: "direct",
          },
          sequence: envelope.sequence,
          entryId: envelope.entryId,
          identity: key,
        });
      }
      return;
    }

    case "auto.run_completed": {
      const nextOutcome = {
        status: event.status,
        text: event.text,
        ...(event.error ? { error: event.error } : {}),
        ...(event.branch ? { branch: event.branch } : {}),
        ...(event.runId ? { runId: event.runId } : {}),
        ...(event.prNumber !== undefined ? { prNumber: event.prNumber } : {}),
        ...(event.prUrl ? { prUrl: event.prUrl } : {}),
        ...(event.commitsAhead !== undefined ? { commitsAhead: event.commitsAhead } : {}),
        ...(event.commandsPassed !== undefined ? { commandsPassed: event.commandsPassed } : {}),
        ...(event.commandsFailed !== undefined ? { commandsFailed: event.commandsFailed } : {}),
        ...(event.deliveryError ? { deliveryError: event.deliveryError } : {}),
        ...(event.blocked ? { blocked: event.blocked } : {}),
      };
      const runKey = event.runId ? `auto-run:${event.runId}` : undefined;
      // Match an existing standalone card for the same runId (e.g. async draft
      // PR delivery update), else the run's named plan, else the latest
      // approved plan (never overwriting an unrelated standalone run card).
      let target = (runKey ? fold.items.get(runKey) : undefined)
        ?? (event.planId ? fold.items.get(`auto-plan:${event.planId}`) : undefined);
      if (!target) {
        for (const candidate of fold.items.values()) {
          const isPlanCard = typeof candidate.data.revision === "number" && candidate.data.revision > 0;
          if (candidate.type === "auto-plan" && candidate.status === "approved" && isPlanCard) {
            target = candidate;
          }
        }
      }
      if (target) {
        const previous = target.data.outcome as Record<string, unknown> | undefined;
        const sameRunAndStatus = Boolean(
          previous
          && event.runId
          && previous.runId === event.runId
          && previous.status === event.status,
        );
        const mergedOutcome = sameRunAndStatus
          ? { ...previous, ...nextOutcome }
          : nextOutcome;
        target.eventId = envelope.eventId;
        target.title = target.data.revision === 0 ? event.title : target.title;
        target.text = target.data.revision === 0 ? event.text : target.text;
        target.data = {
          ...target.data,
          ...(event.runId ? { runId: event.runId } : {}),
          outcome: mergedOutcome,
        };
        return;
      }
      // No plan on this branch: a compact run marker keyed by runId when available.
      const key = runKey ?? `auto-run:${envelope.sequence || envelope.eventId}`;
      place(fold, {
        key,
        itemId: key,
        type: "auto-plan",
        eventId: envelope.eventId,
        title: event.title,
        text: event.text,
        status: "approved",
        data: {
          planId: event.planId ?? "",
          ...(event.runId ? { runId: event.runId } : {}),
          summary: "",
          steps: [],
          verificationChecklist: [],
          revision: 0,
          executionMode: "direct",
          outcome: nextOutcome,
        },
        sequence: envelope.sequence,
        entryId: envelope.entryId,
        identity: key,
      });
      return;
    }

    case "approval.requested": {
      const item = upsert(fold, event, "approval", { status: event.status, title: event.title });
      item.status = event.status;
      item.title = event.title;
      item.text = event.text;
      item.data = { ...item.data, ...envelope.providerData };
      if (envelope.itemId) item.callId = envelope.itemId;
      fold.requests.set(`approval:${envelope.eventId}`, item);
      return;
    }

    case "approval.resolved": {
      const target = event.requestEventId === undefined
        ? undefined
        : fold.requests.get(`approval:${event.requestEventId}`);
      // An answer whose request is not on this branch, or has already scrolled
      // out of the live window, has nothing to say on its own.
      if (!target) return;
      target.status = event.decision ?? event.status ?? "resolved";
      target.data = { ...target.data, resolution: event.resolution };
      return;
    }

    case "interaction.requested": {
      const item = upsert(fold, event, event.interaction, { status: event.status, title: event.title });
      item.status = event.status;
      item.title = event.title;
      item.text = event.text;
      item.data = { ...item.data, ...envelope.providerData };
      if (envelope.itemId) item.callId = envelope.itemId;
      fold.requests.set(`${event.interaction}:${envelope.eventId}`, item);
      if (event.askingCall) fold.askedBy.add(event.askingCall);
      return;
    }

    case "interaction.settled": {
      const target = event.requestEventId === undefined
        ? undefined
        : fold.requests.get(`${event.interaction}:${event.requestEventId}`);
      if (!target) return;
      target.status = event.status ?? event.decision ?? "resolved";
      target.data = { ...target.data, ...envelope.providerData, resolution: event.resolution };
      return;
    }

    case "delegation.updated": {
      const item = upsert(fold, event, "delegation", { role: "system", title: event.title, status: event.status }, true);
      item.role = "system";
      item.status = event.status ?? item.status;
      item.title = event.title ?? item.title;
      if (event.text) item.text = event.text;
      item.data = { ...item.data, ...envelope.providerData };
      return;
    }

    case "artifact.ready": {
      const item = upsert(fold, event, "artifact", { title: event.title, status: event.status });
      item.status = event.status ?? item.status;
      item.title = event.title ?? item.title;
      if (event.text) item.text = event.text;
      item.data = { ...item.data, ...envelope.providerData };
      return;
    }

    case "checkpoint":
    case "compaction":
    case "context.compacted":
    case "branch.summary":
    case "error":
    case "notice": {
      const type: ConversationItemType = event.type === "checkpoint" ? "checkpoint"
        : event.type === "compaction" ? "compaction"
        : event.type === "context.compacted" ? "context-compacted"
        : event.type === "branch.summary" ? "branch-summary"
        : event.type === "error" ? "error"
        : "activity";
      const item = upsert(fold, event, type, { title: event.title, status: event.status });
      item.status = event.status ?? item.status;
      item.title = event.title || item.title;
      item.role = event.type === "notice" ? event.role ?? item.role : item.role;
      if (event.text) item.text = event.text;
      item.data = { ...item.data, ...envelope.providerData };
      return;
    }

    case "handoff.note": {
      const item = upsert(fold, event, "handoff-note", { status: event.outcome });
      item.status = event.outcome;
      item.text = event.text;
      item.data = { ...item.data, ...envelope.providerData };
      return;
    }

    case "model.change": {
      // The switch milestone: its own item type, so grouping and rendering
      // never branch on a payload field to find it.
      const item = upsert(fold, event, "model-change", { title: event.title, status: event.status });
      item.status = event.status ?? item.status;
      item.title = event.title || item.title;
      if (event.text) item.text = event.text;
      item.data = { ...item.data, ...envelope.providerData };
      return;
    }

    case "raw": {
      if (!event.inspectable) return;
      const item = upsert(fold, event, "raw", { title: event.title });
      item.title = event.title;
      item.text = event.text;
      item.data = { ...envelope.providerData, collapsed: true, inspectable: true };
      return;
    }

    case "unknown": {
      // Loud rather than lost. A kind nothing here has a name for used to fold
      // into a generic wrench row, which made a new provider frame look like an
      // anonymous tool call. It gets the raw surface instead: collapsed, but
      // present and inspectable.
      const item = upsert(fold, event, "raw", { title: `Unrecognized event: ${event.wireKind}` });
      item.title = `Unrecognized event: ${event.wireKind}`;
      item.data = { ...event.raw, wireKind: event.wireKind, collapsed: true, inspectable: true };
      return;
    }
  }
}


/**
 * The tool rows a question card already stands for (`askingCall`). Read after
 * the fold because the two halves arrive in either order: the question can
 * land before the call it is when the model thinks first.
 */
function questionCalls(fold: Fold): Set<ConversationItem> {
  const rows = new Set<ConversationItem>();
  for (const callId of fold.askedBy) {
    const row = fold.byItemId.get(callId);
    if (row?.type === "activity") rows.add(row);
  }
  return rows;
}

/**
 * The one place a row comes into existence — and therefore the one place the
 * turn is stamped. Every row the reducer returns passed through here, so no
 * variant can quietly grow an item with no turn on it.
 */
function place(fold: Fold, seed: Omit<ConversationItem, "turn">): ConversationItem {
  const item: ConversationItem = { ...seed, turn: fold.turn };
  fold.items.set(item.key, item);
  if (fold.creations && fold.applying) fold.creations.set(fold.applying, item);
  if (item.type === "reasoning") {
    fold.thinkingCandidates.register(item);
    fold.thinkingCandidates.update(item);
  }
  if (item.type === "message") {
    fold.assistantCandidates.register(item);
    if (item.role !== "user") fold.assistantCandidates.update(item);
  }
  // What tells a turn marker's empty turn apart from a turn that has run.
  fold.turnHasContent = true;
  return item;
}

/** Advance to the next turn. The content flag is per turn, so it resets here. */
function openTurn(fold: Fold): void {
  fold.turn += 1;
  fold.turnHasContent = false;
}

/**
 * Register a row under its provider item id, so a later lifecycle half finds
 * it, and stamp the id when the row is keyed by it.
 *
 * The stamp is conditional because an approval, a permission and a question
 * carry the item id of the call they are about, not an identity of their own:
 * stamping it would give the permission row the same identity as the command
 * it guards, and the live/durable merge would then treat one as a duplicate of
 * the other.
 */
function index(fold: Fold, item: ConversationItem, itemId: string, ownsId: boolean): void {
  if (ownsId) item.itemId = itemId;
  fold.byItemId.set(itemId, item);
}

function messageKey(fold: Fold, envelope: TranscriptEvent["envelope"], role: string | undefined): string {
  if (envelope.origin === "durable" && envelope.key) return envelope.key;
  if (role === "user") {
    const candidate = envelope.key ?? `user:live:${fold.turn}`;
    const existing = fold.items.get(candidate);
    return existing && (existing.type !== "message" || existing.turn !== fold.turn)
      ? `user:${fold.turn}:${candidate}`
      : candidate;
  }
  return envelope.itemId ? `message:${fold.turn}:${envelope.itemId}` : `message:live:${fold.turn}`;
}

function thinkingKey(fold: Fold, envelope: TranscriptEvent["envelope"]): string {
  if (envelope.origin === "durable" && envelope.key) return envelope.key;
  return envelope.itemId ? `reasoning:${fold.turn}:${envelope.itemId}` : `reasoning:live:${fold.turn}`;
}

function indexReasoning(fold: Fold, item: ConversationItem, itemId: string): void {
  item.itemId = itemId;
  fold.byReasoningItemId.set(`${fold.turn}:${itemId}`, item);
}

function joinedReasoning(fold: Fold, itemId: string | undefined): ConversationItem | undefined {
  return itemId ? fold.byReasoningItemId.get(`${fold.turn}:${itemId}`) : undefined;
}

function joined(fold: Fold, itemId: string | undefined): ConversationItem | undefined {
  return itemId ? fold.byItemId.get(itemId) : undefined;
}

function rekey(fold: Fold, item: ConversationItem, key: string): void {
  fold.items.delete(item.key);
  item.key = key;
  fold.items.set(key, item);
  const candidates = item.type === "reasoning" ? fold.thinkingCandidates : fold.assistantCandidates;
  candidates.delete(item);
  candidates.register(item);
  candidates.update(item);
}

/**
 * The row this frame belongs to: the one under its own key, the one an earlier
 * lifecycle half registered under the same provider item id, or a new one.
 *
 * The two lookups are what makes a replayed `tool.started`/`tool.completed`
 * pair one row: they are separate forest entries with separate entry keys, and
 * only the item id says they are the same call.
 */
function upsert(
  fold: Fold,
  event: TranscriptEvent,
  type: ConversationItemType,
  seed: Partial<ConversationItem> = {},
  join = false,
): ConversationItem {
  const envelope = event.envelope;
  const key = envelope.key ?? `${type}:${envelope.eventId}`;
  const held = fold.items.get(key) ?? (join ? joined(fold, envelope.itemId) : undefined);
  const item = held ?? place(fold, {
    key, type, eventId: envelope.eventId, text: "", data: {},
    sequence: envelope.sequence, entryId: envelope.entryId,
    createdAt: envelope.createdAt, ...seed,
  });
  item.eventId = envelope.eventId;
  // First writer wins: a row is attributed to the runtime that opened it, not
  // to whichever one happened to send its last update.
  if (!item.harness && envelope.adapter) item.harness = envelope.adapter;
  // A row keyed by its own item id owns that id; a row that merely mentions one
  // (an approval about a tool call) does not.
  if (envelope.itemId && envelope.key === envelope.itemId) item.itemId = envelope.itemId;
  if (envelope.itemId && join) index(fold, item, envelope.itemId, envelope.key === envelope.itemId);
  return item;
}

/**
 * Re-read the tool facet from the row as it now stands, not from one frame.
 *
 * A single frame is not enough: a command's arguments arrive on the start and
 * its exit code on the completion, and ACP does not repeat the tool category on
 * the update at all. The surface is the row's own, for the same reason.
 */
function restat(item: ConversationItem): void {
  item.tool = readToolCall({
    title: item.title,
    text: item.text,
    status: item.status,
    surface: item.type === "diff" ? "diff" : "activity",
    data: item.data,
  });
}

function settleThinking(fold: Fold): void {
  // Both spellings are recognized defensively: the codec defaults a
  // `thinking.started` frame to "streaming", but a provider or an older
  // durable entry may still label it "inProgress".
  //
  // Walk the candidates, never `items`: a long turn-heavy replay ends a turn
  // hundreds of times, and scanning every row each time made the fold
  // quadratic. Candidates are drained into an array first because deleting
  // during `reverse()` would break the linked list it is walking.
  const settled: ConversationItem[] = [];
  for (const candidate of fold.thinkingCandidates.reverse()) {
    if (candidate.type === "reasoning" && (candidate.status === "streaming" || candidate.status === "inProgress")) {
      settled.push(candidate);
    }
  }
  for (const item of settled) {
    item.status = "completed";
    fold.thinkingCandidates.delete(item);
  }
}

function lastStreamingThinking(fold: Fold): ConversationItem | undefined {
  for (const candidate of fold.thinkingCandidates.reverse()) {
    if (candidate.type === "reasoning" && candidate.status === "streaming" && candidate.turn === fold.turn) return candidate;
  }
  return undefined;
}

function adoptStreamingAssistant(
  fold: Fold,
  role: string | undefined,
  text: string,
): ConversationItem | undefined {
  if (role === "user") return undefined;
  const completed = text.trim();
  if (!completed) return undefined;
  for (const candidate of fold.assistantCandidates.reverse()) {
    if (candidate.type !== "message" || candidate.role === "user" || candidate.status !== "streaming" || candidate.turn !== fold.turn) continue;
    const streamed = candidate.text.trim();
    if (streamed && (completed === streamed || completed.startsWith(streamed))) return candidate;
  }
  return undefined;
}

/** Rows that ask the reader something about a call rather than being one. */
const INTERACTION_TYPES = new Set<ConversationItemType>(["approval", "permission", "question"]);

/**
 * The identity an interaction row shares with its twin on the other projection.
 *
 * Not the call's item id: that is the tool row's identity, and the stored
 * payload flattens it into `data` while the live frame keeps it on the
 * envelope, so reading it off `data` gave the stored card the tool's identity
 * and the live card its request id, and the merge drew both. Not the request id
 * alone either, which restarts at 1 with every sidecar. The pair is what both
 * projections carry and what no other row has.
 */
function interactionIdentity(item: ConversationItem): string | undefined {
  const request = ["requestId", "approvalId", "questionId"]
    .map(key => item.data[key])
    .find((value): value is string => typeof value === "string" && value !== "");
  if (!request && !item.callId) return undefined;
  return `${item.type}:${item.callId ?? ""}:${request ?? ""}`;
}

function plainRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

/** Merge tool event payloads while preserving canonical `bridgeMcp.arguments` across partial updates. */
function mergeToolData(previous: Record<string, unknown>, next: Record<string, unknown>): Record<string, unknown> {
  const merged = { ...previous, ...next };
  const prevMcp = plainRecord(previous.bridgeMcp);
  const nextMcp = plainRecord(next.bridgeMcp);
  if (prevMcp && nextMcp) {
    const prevArgs = plainRecord(prevMcp.arguments);
    const nextArgs = plainRecord(nextMcp.arguments);
    const args = nextArgs && Object.keys(nextArgs).length > 0 ? nextArgs : (prevArgs ?? nextArgs);
    merged.bridgeMcp = { ...prevMcp, ...nextMcp, ...(args ? { arguments: args } : {}) };
  }
  return merged;
}

function withIdentity(item: ConversationItem): ConversationItem {
  if (INTERACTION_TYPES.has(item.type)) {
    const identity = interactionIdentity(item);
    return { ...item, identity: identity ?? itemIdentity(item) };
  }
  const itemId = item.itemId ?? (typeof item.data.itemId === "string" ? item.data.itemId : undefined);
  const next = itemId && item.itemId !== itemId ? { ...item, itemId } : item;
  return { ...next, identity: itemIdentity(next) };
}
