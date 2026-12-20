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

const TURN_SCOPED_TYPES: ReadonlySet<ConversationItem["type"]> = new Set(["message", "reasoning"]);

function collectTurnBoundaries(
  durableItems: readonly ConversationItem[],
  liveItems: readonly ConversationItem[],
): number[] {
  const boundaries: number[] = [];
  const durableUserIds = new Set<string>();
  let maxDurableSequence = -Infinity;
  for (const item of durableItems) {
    if (item.sequence > maxDurableSequence) maxDurableSequence = item.sequence;
    if (item.type === "message" && item.role === "user") {
      boundaries.push(item.sequence);
      durableUserIds.add(item.identity ?? itemIdentity(item));
    }
  }
  for (const item of liveItems) {
    if (item.type !== "message" || item.role !== "user") continue;
    const identity = item.identity ?? itemIdentity(item);
    if (durableUserIds.has(identity)) continue;
    if (item.sequence > maxDurableSequence) boundaries.push(item.sequence);
  }
  if (boundaries.length <= 1) return boundaries;
  boundaries.sort((left, right) => left - right);
  const unique: number[] = [boundaries[0]];
  for (let i = 1; i < boundaries.length; i += 1) {
    if (boundaries[i] !== boundaries[i - 1]) unique.push(boundaries[i]);
  }
  return unique;
}

function turnBucketFor(sequence: number, boundaries: readonly number[]): number {
  let low = 0;
  let high = boundaries.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (boundaries[mid] <= sequence) low = mid + 1;
    else high = mid;
  }
  return low;
}

function projectionMatchKey(item: ConversationItem, boundaries: readonly number[]): string {
  const identity = item.identity ?? itemIdentity(item);
  const roleGroup = item.type === "message" ? (item.role === "user" ? "user" : "other") : "";
  const scope = TURN_SCOPED_TYPES.has(item.type) ? String(turnBucketFor(item.sequence, boundaries)) : "*";
  return `${scope}\0${item.type}\0${roleGroup}\0${identity}`;
}

function shadowTextKey(item: ConversationItem, text: string, boundaries: readonly number[]): string {
  return `${turnBucketFor(item.sequence, boundaries)}\0${item.type}\0${text}`;
}

export function mergeConversationProjections(durableItems: ConversationItem[], liveItems: ConversationItem[]): ConversationItem[] {
  const boundaries = collectTurnBoundaries(durableItems, liveItems);
  const durableByKey = new Map<string, number[]>();
  const liveByKey = new Map<string, number[]>();
  for (let i = 0; i < durableItems.length; i += 1) {
    const key = projectionMatchKey(durableItems[i], boundaries);
    const list = durableByKey.get(key);
    if (list) list.push(i);
    else durableByKey.set(key, [i]);
  }
  for (let i = 0; i < liveItems.length; i += 1) {
    const key = projectionMatchKey(liveItems[i], boundaries);
    const list = liveByKey.get(key);
    if (list) list.push(i);
    else liveByKey.set(key, [i]);
  }

  const pairedLiveForDurable = new Map<number, number>();
  const matchedLiveIndices = new Set<number>();
  for (const [key, liveIndices] of liveByKey) {
    const durableIndices = durableByKey.get(key);
    if (!durableIndices) continue;
    if (durableIndices.length === 1 && liveIndices.length === 1) {
      pairedLiveForDurable.set(durableIndices[0], liveIndices[0]);
      matchedLiveIndices.add(liveIndices[0]);
      continue;
    }
    const available = new Set(durableIndices);
    for (const liveIdx of liveIndices) {
      const liveItem = liveItems[liveIdx];
      let chosen: number | undefined;
      if (TURN_SCOPED_TYPES.has(liveItem.type)) {
        const liveText = liveItem.text.trim();
        if (liveText) {
          for (const durableIdx of available) {
            const durableText = durableItems[durableIdx].text.trim();
            if (durableText === liveText || (liveItem.status === "streaming" && durableText.startsWith(liveText))) {
              chosen = durableIdx;
              break;
            }
          }
        }
      }
      if (chosen === undefined) {
        let bestAfter: number | undefined;
        let bestNearest: number | undefined;
        let bestDistance = Infinity;
        for (const durableIdx of available) {
          const dSeq = durableItems[durableIdx].sequence;
          if (dSeq >= liveItem.sequence && bestAfter === undefined) bestAfter = durableIdx;
          const dist = Math.abs(dSeq - liveItem.sequence);
          if (dist < bestDistance) {
            bestDistance = dist;
            bestNearest = durableIdx;
          }
        }
        chosen = bestAfter ?? bestNearest;
      }
      if (chosen !== undefined) {
        available.delete(chosen);
        pairedLiveForDurable.set(chosen, liveIdx);
        matchedLiveIndices.add(liveIdx);
      }
    }
  }

  const liveShadows = new Map<string, Shadow>();
  const durableTexts = new Set<string>();
  for (let i = 0; i < liveItems.length; i += 1) {
    if (matchedLiveIndices.has(i)) continue;
    const live = liveItems[i];
    if (live.status !== "streaming" && live.itemId) continue;
    const text = shadowRowText(live);
    if (text !== undefined) {
      const key = shadowTextKey(live, text, boundaries);
      if (!liveShadows.has(key)) liveShadows.set(key, shadowOf(live));
    }
  }
  for (const item of durableItems) {
    const text = shadowRowText(item);
    if (text !== undefined) durableTexts.add(shadowTextKey(item, text, boundaries));
  }

  let newestStoredThought: ConversationItem | undefined;
  for (const item of durableItems) if (item.type === "reasoning") newestStoredThought = item;
  const newestThoughtBucket = newestStoredThought ? turnBucketFor(newestStoredThought.sequence, boundaries) : undefined;
  const streamingInto = newestStoredThought && newestStoredThought.text.trim();
  let arriving: Shadow | undefined;
  for (let i = 0; i < liveItems.length; i += 1) {
    if (matchedLiveIndices.has(i)) continue;
    const live = liveItems[i];
    if (live.type !== "reasoning" || live.status !== "streaming") continue;
    if (newestThoughtBucket !== undefined && turnBucketFor(live.sequence, boundaries) !== newestThoughtBucket) continue;
    const text = shadowRowText(live);
    if (text === undefined || text.length < STREAMED_PREFIX_FLOOR) continue;
    if (streamingInto?.startsWith(text)) arriving = shadowOf(live);
  }

  const items = durableItems.map((item, durableIdx) => {
    const pairedLiveIdx = pairedLiveForDurable.get(durableIdx);
    const byIdentity = pairedLiveIdx !== undefined ? liveItems[pairedLiveIdx].sequence : undefined;
    const text = shadowRowText(item);
    const textKey = text === undefined ? undefined : shadowTextKey(item, text, boundaries);
    const shadow = byIdentity !== undefined ? undefined
      : item === newestStoredThought
        ? (arriving ?? (textKey === undefined ? undefined : liveShadows.get(textKey)))
        : (textKey === undefined ? undefined : liveShadows.get(textKey));
    const anchor = byIdentity ?? shadow?.sequence;
    const anchored = anchor !== undefined && anchor < item.sequence ? { ...item, sequence: anchor } : item;
    return shadow === undefined ? anchored : adopt(anchored, shadow);
  });
  for (let i = 0; i < liveItems.length; i += 1) {
    if (matchedLiveIndices.has(i)) continue;
    const live = liveItems[i];
    const text = shadowRowText(live);
    if ((live.status === "streaming" || !live.itemId) && text !== undefined && durableTexts.has(shadowTextKey(live, text, boundaries))) continue;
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
