import { stripBridgeFences } from "../humanize";
import { orderTranscript, type TranscriptEvent } from "./events";
import { itemIdentity, type ConversationItem, type ConversationItemType } from "./item";
import { readToolCall } from "./toolCall";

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

interface Fold {
  items: Map<string, ConversationItem>;
  assistantCandidates: StreamingCandidates;
  thinkingCandidates: StreamingCandidates;
  requests: Map<string, ConversationItem>;
  byItemId: Map<string, ConversationItem>;
  byReasoningItemId: Map<string, ConversationItem>;
  askedBy: Set<string>;
  internal: Set<ConversationItem>;
  compacting: boolean;
  turn: number;
  userOpenedTurn: boolean;
  turnHasContent: boolean;
}

export function reduceTranscript(events: TranscriptEvent[]): ConversationItem[] {
  const fold: Fold = {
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

  for (const event of orderTranscript(events)) {
    applyEvent(fold, event);
  }

  const answeredByCard = questionCalls(fold);
  const reduced = [...fold.items.values()]
    .filter(item => !answeredByCard.has(item))
    .filter(item => item.type !== "message" || !fold.internal.has(item))
    .map(item => item.type === "message"
      ? { ...item, text: stripBridgeFences(stripAutoPlanBlocks(stripWorkerResultBlocks(item.text))) }
      : item)
    .filter(item => item.type !== "reasoning" || item.text.trim().length > 0)
    .filter(item => item.type !== "message" || item.text.trim().length > 0);
  reduced.sort((left, right) => left.sequence - right.sequence);
  return reduced.map(withIdentity);
}

function applyEvent(fold: Fold, event: TranscriptEvent): void {
  const envelope = event.envelope;

  if (event.type === "message.completed" && event.role === "user") {
    if (fold.turn === 0 || fold.turnHasContent || fold.userOpenedTurn) openTurn(fold);
    fold.userOpenedTurn = true;
  }

  if (event.type === "compaction" && event.phase === "requested" && !event.background) {
    fold.compacting = true;
  }
  const internalProse = (event.type === "message.delta" || event.type === "message.completed")
    && (fold.compacting || isInternalCompactionEnvelope("", envelope.providerData));
  if ((event.type === "compaction" && event.phase !== "requested") || event.type === "checkpoint") {
    fold.compacting = false;
  }

  switch (event.type) {
    case "usage":
    case "runtime.state":
      return;
    case "context.compacting":
      return;
    case "session.lifecycle":
      if (event.settles) settleThinking(fold);
      return;
    case "turn.started":
      if (!fold.userOpenedTurn) openTurn(fold);
      fold.userOpenedTurn = false;
      return;
    case "turn.completed":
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
      const adopted = held ? undefined : adoptStreamingAssistant(fold, event.role, event.text);
      const target = held ?? adopted;
      if (!event.text && !target) return;
      const item = target ?? place(fold, {
        key, type: "message", eventId: envelope.eventId, role: event.role,
        status: event.status, title: event.title, text: "", data: {},
        sequence: envelope.sequence, entryId: envelope.entryId,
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
        entryId: envelope.entryId,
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
      item.data = { ...item.data, ...envelope.providerData };
      restat(item);
      return;
    }

    case "tool.progress": {
      const type: ConversationItemType = event.surface === "diff" ? "diff" : "activity";
      const item = upsert(fold, event, type, { status: event.status ?? "inProgress", title: event.title }, true);
      item.text += event.outputDelta;
      item.status = event.status ?? item.status;
      if (event.title?.trim()) item.title = event.title;
      item.data = { ...item.data, ...envelope.providerData };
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
        existing.data = { ...existing.data, nonInteractive: event.nonInteractive };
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
        },
        sequence: envelope.sequence,
        entryId: envelope.entryId,
        identity: key,
      });
      item.status = "approved";
      return;
    }

    case "auto.run_cancelled": {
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
      };
      const runKey = event.runId ? `auto-run:${event.runId}` : undefined;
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

    case "model.change": {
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
      const item = upsert(fold, event, "raw", { title: `Unrecognized event: ${event.wireKind}` });
      item.title = `Unrecognized event: ${event.wireKind}`;
      item.data = { ...event.raw, wireKind: event.wireKind, collapsed: true, inspectable: true };
      return;
    }
  }
}

function questionCalls(fold: Fold): Set<ConversationItem> {
  const rows = new Set<ConversationItem>();
  for (const callId of fold.askedBy) {
    const row = fold.byItemId.get(callId);
    if (row?.type === "activity") rows.add(row);
  }
  return rows;
}

function place(fold: Fold, seed: Omit<ConversationItem, "turn">): ConversationItem {
  const item: ConversationItem = { ...seed, turn: fold.turn };
  fold.items.set(item.key, item);
  if (item.type === "reasoning") {
    fold.thinkingCandidates.register(item);
    fold.thinkingCandidates.update(item);
  }
  if (item.type === "message") {
    fold.assistantCandidates.register(item);
    if (item.role !== "user") fold.assistantCandidates.update(item);
  }
  fold.turnHasContent = true;
  return item;
}

function openTurn(fold: Fold): void {
  fold.turn += 1;
  fold.turnHasContent = false;
}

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
  if (!item.harness && envelope.adapter) item.harness = envelope.adapter;
  if (envelope.itemId && envelope.key === envelope.itemId) item.itemId = envelope.itemId;
  if (envelope.itemId && join) index(fold, item, envelope.itemId, envelope.key === envelope.itemId);
  return item;
}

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

const INTERACTION_TYPES = new Set<ConversationItemType>(["approval", "permission", "question"]);

function interactionIdentity(item: ConversationItem): string | undefined {
  const request = ["requestId", "approvalId", "questionId"]
    .map(key => item.data[key])
    .find((value): value is string => typeof value === "string" && value !== "");
  if (!request && !item.callId) return undefined;
  return `${item.type}:${item.callId ?? ""}:${request ?? ""}`;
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
