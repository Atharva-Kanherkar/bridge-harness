import { normalizeAgentEvent, normalizeSessionEntry } from "./transcript/codec";
import { reduceTranscript } from "./transcript/reducer";
import type { TranscriptEvent } from "./transcript/events";
import { readToolCall, type ToolCallDisplay, type ToolCallSource } from "./transcript/toolCall";
import { itemIdentity, subagentSource, type ConversationItem } from "./transcript/item";
import type { AgentEvent, SessionEntry } from "./types";

export { itemIdentity, itemSignature, sameItem, sameItems, subagentLabel, subagentSource, type ConversationItem, type ConversationItemType, type SubagentSource } from "./transcript/item";
export { alignTurns, groupItems, isToolItem, type Rendered } from "./transcript/grouping";
export { compactionInFlight, compactionReasonLabel, reasoningDisplayText } from "./transcript/codec";
export { isInternalCompactionEnvelope, stripWorkerResultBlocks } from "./transcript/reducer";
export {
  type ToolCallDisplay,
  type ToolGlyph,
  type ToolStatus,
  type ToolVerb,
} from "./transcript/toolCall";

export function projectActiveProcesses(entries: SessionEntry[] | undefined, events: AgentEvent[]): ConversationItem[] {
  const snapshots = entries?.flatMap<TranscriptEvent>(entry => {
    const event = normalizeSessionEntry(entry);
    if (!event) return [];
    if (event.type === "tool.started" || event.type === "tool.completed") {
      const output = event.envelope.providerData.aggregatedOutput;
      return [{ ...event, text: typeof output === "string" ? output : event.text,
        envelope: { ...event.envelope, providerData: { ...event.envelope.providerData, aggregatedOutput: undefined } } }];
    }
    return [event];
  }) ?? [];
  const byProcess = new Map(snapshots.map(event => [event.envelope.itemId, event.envelope]));
  const updates = events.filter(event => {
    const snapshot = byProcess.get(event.itemId ?? undefined);
    if (!snapshot || snapshot.sessionId !== event.sessionId) return false;
    return event.sequence > snapshot.sequence
      || (event.sequence === 0 && (event.causalAnchor ?? snapshot.sequence) >= snapshot.sequence);
  }).map(normalizeAgentEvent);
  return reduceTranscript([...snapshots, ...updates]);
}

export function selectActiveBranch(entries: SessionEntry[], activeLeafId: string | null): SessionEntry[] {
  if (!activeLeafId) return [];
  const leaf = entries.find((entry) => entry.id === activeLeafId);
  if (!leaf) return [];
  const byId = new Map(
    entries
      .filter((entry) => entry.sessionId === leaf.sessionId)
      .map((entry) => [entry.id, entry] as const),
  );
  const branch: SessionEntry[] = [];
  const visited = new Set<string>();
  let current: SessionEntry | undefined = byId.get(activeLeafId);
  while (current && !visited.has(current.id)) {
    branch.push(current);
    visited.add(current.id);
    current = current.parentEntryId ? byId.get(current.parentEntryId) : undefined;
  }
  return branch.reverse();
}

export function reduceConversation(events: AgentEvent[]): ConversationItem[] {
  return reduceTranscript(events.map(normalizeAgentEvent));
}

export function projectSessionConversation(entries: SessionEntry[], activeLeafId: string | null): ConversationItem[] {
  const branch = selectActiveBranch(entries, activeLeafId);
  const events: TranscriptEvent[] = [];
  for (const entry of branch) {
    const event = normalizeSessionEntry(entry);
    if (event) events.push(event);
  }
  return reduceTranscript(events);
}

export interface PendingSend {
  text: string;
  after?: number;
}

export interface PendingMessage extends PendingSend {
  delivery?: DeliveryNote;
  attachments?: readonly string[];
}

function stampOf(item: ConversationItem): number {
  return Date.parse(item.createdAt ?? "");
}

function isUserTurn(item: ConversationItem): boolean {
  return item.type === "message" && item.role === "user";
}

export function userTurnWatermark(text: string, ...projections: readonly (readonly ConversationItem[])[]): number | undefined {
  const wanted = text.trim();
  let newest: number | undefined;
  for (const rows of projections) {
    for (const item of rows) {
      if (!isUserTurn(item) || item.text.trim() !== wanted) continue;
      const at = stampOf(item);
      if (!Number.isNaN(at) && (newest === undefined || at > newest)) newest = at;
    }
  }
  return newest;
}

export function answeredPending(pending: readonly PendingSend[], rows: readonly ConversationItem[]): Set<number> {
  const answered = new Set<number>();
  if (!pending.length) return answered;
  const turns = rows.filter(isUserTurn);
  const claimed = new Set<ConversationItem>();
  pending.forEach((send, index) => {
    const text = send.text.trim();
    const row = turns.find(item => {
      if (claimed.has(item) || item.text.trim() !== text) return false;
      if (send.after === undefined) return true;
      const at = stampOf(item);
      return Number.isNaN(at) || at > send.after;
    });
    if (!row) return;
    claimed.add(row);
    answered.add(index);
  });
  return answered;
}

export type DeliveryNote = "steered" | "queued";

export function deliveryNotes(items: readonly ConversationItem[], waitingFollowUps: number, turnActive: boolean): Map<string, DeliveryNote> {
  const notes = new Map<string, DeliveryNote>();
  const queued = items.filter(item => isUserTurn(item) && item.data.delivery === "queued");
  for (const item of queued.slice(Math.max(0, queued.length - waitingFollowUps))) notes.set(item.key, "queued");
  if (!turnActive) return notes;
  let answeredAfter = false;
  for (let index = items.length - 1; index >= 0; index--) {
    const item = items[index];
    if (item.type === "message" && item.role === "assistant" && item.status !== "streaming") answeredAfter = true;
    else if (!answeredAfter && isUserTurn(item) && item.data.delivery === "steered") notes.set(item.key, "steered");
  }
  return notes;
}

export function undeliveredPending<T extends PendingSend & { sessionId: string }>(
  pending: readonly T[],
  liveEvents: AgentEvent[],
  selected: { sessionId?: string; durableRows: readonly ConversationItem[] },
): T[] {
  if (!pending.length) return pending as T[];
  const bySession = new Map<string, T[]>();
  for (const item of pending) {
    const sends = bySession.get(item.sessionId);
    if (sends) sends.push(item);
    else bySession.set(item.sessionId, [item]);
  }
  const delivered = new Set<T>();
  for (const [sessionId, sends] of bySession) {
    const live = reduceConversation(liveEvents.filter(event => event.sessionId === sessionId));
    for (const index of answeredPending(sends, live)) delivered.add(sends[index]);
    if (sessionId !== selected.sessionId) continue;
    for (const index of answeredPending(sends, selected.durableRows)) delivered.add(sends[index]);
  }
  return delivered.size ? pending.filter(item => !delivered.has(item)) : (pending as T[]);
}

function shadowRowText(item: ConversationItem): string | undefined {
  if (item.type === "reasoning") return item.text.trim() || undefined;
  if (item.type !== "message" || item.role === "user") return undefined;
  return item.text.trim() || undefined;
}

const STREAMED_PREFIX_FLOOR = 24;

interface Shadow {
  sequence: number;
  identity: string;
}

function shadowOf(item: ConversationItem): Shadow {
  return { sequence: item.sequence, identity: item.identity ?? itemIdentity(item) };
}

function adopt(item: ConversationItem, shadow: Shadow): ConversationItem {
  if (item.identity === shadow.identity) return item;
  return { ...item, identity: shadow.identity };
}

export function mergeConversationProjections(durableItems: ConversationItem[], liveItems: ConversationItem[]): ConversationItem[] {
  const durableIds = new Set(durableItems.map(item => item.identity ?? itemIdentity(item)));
  const liveAnchors = new Map(liveItems.map(item => [item.identity ?? itemIdentity(item), item.sequence]));
  const liveShadows = new Map<string, Shadow>();
  const durableTexts = new Set<string>();
  for (const live of liveItems) {
    if (live.status !== "streaming" && live.itemId) continue;
    const text = shadowRowText(live);
    if (text !== undefined && !liveShadows.has(text)) liveShadows.set(text, shadowOf(live));
  }
  for (const item of durableItems) {
    const text = shadowRowText(item);
    if (text !== undefined) durableTexts.add(text);
  }

  let newestStoredThought: ConversationItem | undefined;
  for (const item of durableItems) if (item.type === "reasoning") newestStoredThought = item;
  const streamingInto = newestStoredThought && newestStoredThought.text.trim();
  let arriving: Shadow | undefined;
  for (const live of liveItems) {
    if (durableIds.has(live.identity ?? itemIdentity(live))) continue;
    if (live.status !== "streaming") continue;
    const text = shadowRowText(live);
    if (text === undefined || text.length < STREAMED_PREFIX_FLOOR) continue;
    if (streamingInto?.startsWith(text)) arriving = shadowOf(live);
  }

  const items = durableItems.map(item => {
    const identity = item.identity ?? itemIdentity(item);
    const text = shadowRowText(item);
    const byIdentity = liveAnchors.get(identity);
    const shadow = byIdentity !== undefined ? undefined
      : item === newestStoredThought
        ? (arriving ?? (text === undefined ? undefined : liveShadows.get(text)))
        : (text === undefined ? undefined : liveShadows.get(text));
    const anchor = byIdentity ?? shadow?.sequence;
    const anchored = anchor !== undefined && anchor < item.sequence ? { ...item, sequence: anchor } : item;
    return shadow === undefined ? anchored : adopt(anchored, shadow);
  });
  for (const live of liveItems) {
    const identity = live.identity ?? itemIdentity(live);
    if (durableIds.has(identity)) continue;
    const text = shadowRowText(live);
    if ((live.status === "streaming" || !live.itemId) && text !== undefined && durableTexts.has(text)) continue;
    if (arriving !== undefined && shadowOf(live).identity === arriving.identity) continue;
    items.push(live);
  }
  items.sort((a, b) => a.sequence - b.sequence);
  return items;
}

export function workerResultSummary(text: string): string | undefined {
  const prefix = "[worker result]";
  if (!text.startsWith(prefix)) return undefined;
  const rest = text.slice(prefix.length).trim();
  return rest || undefined;
}

export function toolCallDisplay(item: ConversationItem): ToolCallDisplay {
  if (item.tool) return item.tool;
  const source: ToolCallSource = {
    title: item.title,
    text: item.text,
    status: item.status,
    surface: item.type === "diff" ? "diff" : "activity",
    data: item.data,
  };
  return readToolCall(source);
}

export type DelegationFacet = "spawn" | "result" | "blocked" | "rejected" | "steered";

export function delegationFacet(item: ConversationItem): DelegationFacet {
  if ("childBlocked" in item.data) return "blocked";
  if ("willRetry" in item.data) return "rejected";
  if ("steeredBy" in item.data) return "steered";
  if ("delivered" in item.data) return "result";
  return "spawn";
}

export function delegationChildSessionId(item: ConversationItem): string | undefined {
  return typeof item.data.childSessionId === "string" ? item.data.childSessionId : undefined;
}

export function foldHarnessSubagents(items: ConversationItem[]): ConversationItem[] {
  const ids = new Set(items.filter(item => item.data.harnessSubagent === true).map(item => subagentSource(item)?.sessionId).filter((id): id is string => Boolean(id)));
  return items.filter(item => {
    if (item.type !== "activity" || !item.tool?.subagent) return true;
    if (item.itemId && ids.has(item.itemId)) return false;
    const linked = item.tool.subagent.providerSessionIds;
    return !linked?.length || !linked.every(id => ids.has(id));
  });
}

export function foldWorkerDelegations(items: ConversationItem[]): ConversationItem[] {
  const panelByChild = new Map<string, ConversationItem>();
  const folded: ConversationItem[] = [];
  for (const item of items) {
    if (item.type !== "delegation") { folded.push(item); continue; }
    const childSessionId = delegationChildSessionId(item);
    const facet = delegationFacet(item);
    if (!childSessionId) { folded.push(item); continue; }
    if (facet === "spawn") {
      const panel = { ...item, data: { ...item.data } };
      panelByChild.set(childSessionId, panel);
      folded.push(panel);
      continue;
    }
    const panel = facet === "result" ? panelByChild.get(childSessionId) : undefined;
    if (!panel) { folded.push(item); continue; }
    panel.data = { ...panel.data, ...item.data };
    panel.status = item.status ?? panel.status;
    panel.title = item.title ?? panel.title;
    if (item.text && !panel.text && !workerResultSummary(item.text)) panel.text = item.text;
  }
  return folded;
}

export function attachmentUris(data: Record<string, unknown>): string[] {
  const nested = data.data && typeof data.data === "object" ? (data.data as Record<string, unknown>).attachments : undefined;
  const attachments = data.attachments ?? nested;
  if (!Array.isArray(attachments)) return [];
  return attachments.flatMap((attachment) => {
    const dataUri = (attachment as { dataUri?: unknown } | null)?.dataUri;
    return typeof dataUri === "string" && dataUri.startsWith("data:image/") ? [dataUri] : [];
  });
}
