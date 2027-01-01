/**
 * The conversation projections, as the app has always called them.
 *
 * Both are now the same two steps — normalize, then reduce — over the typed
 * union in `src/transcript/`. This module is the seam that keeps `App.tsx` and
 * `AgentConversation.tsx` call sites unchanged, plus the item-level folds
 * (worker delegation panels, live/durable merge) that operate on reduced items
 * rather than on events.
 */

import { normalizeAgentEvent, normalizeSessionEntry } from "./transcript/codec";
import { reduceTranscript } from "./transcript/reducer";
import type { TranscriptEvent } from "./transcript/events";
import { readToolCall, type ToolCallDisplay, type ToolCallSource } from "./transcript/toolCall";
import { itemIdentity, subagentSource, withThoughtDuration, type ConversationItem } from "./transcript/item";
import type { FollowUpQueue } from "./sessionInput";
import type { AgentEvent, SessionEntry } from "./types";

export { itemIdentity, itemSignature, sameItem, sameItems, subagentLabel, subagentSource, type ConversationItem, type ConversationItemType, type SubagentSource } from "./transcript/item";
export { alignTurns, groupItems, isToolItem, type Rendered } from "./transcript/grouping";
export { attachedWindowLabels, attachmentUris } from "./transcript/attachments";
export { compactionInFlight, compactionReasonLabel, reasoningDisplayText } from "./transcript/codec";
export { isInternalCompactionEnvelope, stripWorkerResultBlocks } from "./transcript/reducer";
export {
  type ToolCallDisplay,
  type ToolGlyph,
  type ToolStatus,
  type ToolVerb,
} from "./transcript/toolCall";

/**
 * Reduce the runtime's active-process snapshot together with the live events
 * that arrived after it, so a running process keeps its output and heartbeats.
 */
export function projectActiveProcesses(entries: SessionEntry[] | undefined, events: AgentEvent[]): ConversationItem[] {
  const snapshots = entries?.flatMap<TranscriptEvent>(entry => {
    const event = normalizeSessionEntry(entry);
    if (!event) return [];
    if (event.type === "tool.started" || event.type === "tool.completed") {
      // Seed the reducer's output buffer so transient deltas append to the
      // preview instead of being hidden by its older aggregatedOutput field.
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
    // Durable updates have an exact ordering. Live-only output/heartbeats
    // belong after their causal anchor and must also reach the current card.
    return event.sequence > snapshot.sequence
      || (event.sequence === 0 && (event.causalAnchor ?? snapshot.sequence) >= snapshot.sequence);
  }).map(normalizeAgentEvent);
  return reduceTranscript([...snapshots, ...updates]);
}

/** Select one root-to-leaf path without relying on input array order. */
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

/** The live event window, reduced. */
export function reduceConversation(events: AgentEvent[]): ConversationItem[] {
  return reduceTranscript(events.map(normalizeAgentEvent));
}

/** Immutable forest entries on the active branch, reduced the same way. */
export function projectSessionConversation(entries: SessionEntry[], activeLeafId: string | null): ConversationItem[] {
  const branch = selectActiveBranch(entries, activeLeafId);
  const events: TranscriptEvent[] = [];
  for (const entry of branch) {
    const event = normalizeSessionEntry(entry);
    if (event) events.push(event);
  }
  return reduceTranscript(events);
}

/**
 * A message the user has sent that has not come back as a user turn yet.
 *
 * Text alone cannot say whether it has come back: "yes" or "continue" is often
 * already in the transcript from an earlier turn, and matching on text hid the
 * new bubble until the server answered. So a send also remembers `after`, the
 * stamp of the newest identical turn the chat already had when it was sent,
 * and only a turn stamped later answers it.
 */
export interface PendingSend {
  text: string;
  /**
   * Epoch milliseconds of the newest user turn with this text that already
   * existed at send time. Absent when there was none: then any turn with this
   * text answers it.
   */
  after?: number;
}

/** An optimistic bubble: the send, how the backend took it, and its images. */
export interface PendingMessage extends PendingSend {
  /** Set when the send arrived during a running turn; absent for a new turn. */
  delivery?: DeliveryNote;
  /** Data URIs of every image sent with it. */
  attachments?: readonly string[];
  /** The windows sent with it (Appshots), by name. */
  windows?: readonly string[];
}

function stampOf(item: ConversationItem): number {
  return Date.parse(item.createdAt ?? "");
}

function isUserTurn(item: ConversationItem): boolean {
  return item.type === "message" && item.role === "user";
}

/**
 * The stamp a new send of `text` has to beat: the newest user turn with that
 * text in any of these projections, or undefined when none has one.
 *
 * Both stamps come from the backend's clock, so the comparison never depends on
 * the client's. Turns without a readable stamp are skipped here and, in
 * `answeredPending`, answer anything: no worse than matching on text.
 */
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

/**
 * Which pending sends these rows answer, as indexes into `pending`.
 *
 * A row answers a send with the same trimmed text that it is newer than. Each
 * row answers one send at most, and sends claim rows in the order they were
 * sent, so two identical sends need two turns.
 *
 * One known limit: once the first of two identical sends in flight lands and
 * is dropped from `pending`, its row can answer the second, whose bubble then
 * goes a moment early. Nothing is left stranded either way.
 */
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

/** How a message sent while a turn was running was taken, while that still matters. */
export type DeliveryNote = "steered" | "queued" | "removed";

/** The queue id the backend stamped on a queued follow-up's row, when it has one. */
export function followUpQueueId(item: ConversationItem): string | undefined {
  const id = item.data.queueId;
  return typeof id === "string" && id ? id : undefined;
}

/**
 * Which acknowledged user turns still say how they were delivered, by row key.
 *
 * The backend persists a mid-turn message with `data.delivery` before it even
 * answers the send, so the optimistic bubble hands over to the real row almost
 * at once and the note has to live on the real row. A queued row carries its
 * queue id, so it is waiting exactly while the queue holds that id, and it says
 * it was not sent once the person removed it. A row from before the id was
 * stamped falls back to the count: the queue drains oldest first, so the
 * newest of those rows are the waiting ones. A steer joins the running step at
 * once, so it says so only while that step is still running and nothing has
 * answered after it.
 */
export function deliveryNotes(items: readonly ConversationItem[], queue: FollowUpQueue, turnActive: boolean): Map<string, DeliveryNote> {
  const notes = new Map<string, DeliveryNote>();
  const waiting = new Set(queue.waiting);
  const unstamped: ConversationItem[] = [];
  let stampedWaiting = 0;
  for (const item of items) {
    if (!isUserTurn(item) || item.data.delivery !== "queued") continue;
    const id = followUpQueueId(item);
    if (!id) unstamped.push(item);
    else if (waiting.has(id)) {
      notes.set(item.key, "queued");
      stampedWaiting++;
    } else if (queue.removed.has(id)) notes.set(item.key, "removed");
  }
  const unstampedWaiting = Math.max(0, waiting.size - stampedWaiting);
  for (const item of unstamped.slice(Math.max(0, unstamped.length - unstampedWaiting))) notes.set(item.key, "queued");
  if (!turnActive) return notes;
  let answeredAfter = false;
  for (let index = items.length - 1; index >= 0; index--) {
    const item = items[index];
    if (item.type === "message" && item.role === "assistant" && item.status !== "streaming") answeredAfter = true;
    else if (!answeredAfter && isUserTurn(item) && item.data.delivery === "steered") notes.set(item.key, "steered");
  }
  return notes;
}

/**
 * The optimistic pending rows that have not yet come back as real user turns.
 *
 * Delivery is judged per row, in the row's **own** session: a pending message
 * for an aside must reconcile against the aside's slice of the live stream,
 * never against whichever session happens to be selected. The selected
 * session gets one extra source — its durable projection — because its forest
 * is the only one the app holds in memory; every other session's user turn
 * still arrives on the global live stream, which is enough.
 *
 * Returns the same array reference when nothing was delivered, so callers can
 * keep referential equality for render stability.
 */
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

/**
 * The text two projections of one row would share, when they have no shared id.
 *
 * A row's `identity` is what tells the merge that a live frame and its persisted
 * twin are one thing, and it is only as good as the ids the two sides carry. A
 * tool call always names itself, and named prose does too, so their identities
 * agree and the dedupe below never has to guess.
 *
 * A thought usually does not. `liveKey` returns no key for an unnamed reasoning
 * frame (the reducer borrows the turn's), and the durable writer files the same
 * frame under the forest entry's own id, so the live row reads
 * `reasoning:<event id>` while its twin reads `entry:<entry id>`, which are two
 * numbering spaces that can never agree. Both rows then survive the merge, and
 * `coalesceThoughts` joins them into a single card whose body is the same
 * paragraph twice: one thought, printed twice, in the one component the
 * transcript has for thinking.
 *
 * So a row with no id to match on is matched on its text, the one thing the two
 * projections cannot word differently. Unnamed assistant prose already needed
 * this and already had it. A thought is the same problem with the same answer,
 * and the commoner case, since nearly every harness sends reasoning with no item
 * id. The match is on the whole trimmed body, so a row it drops is replaced by
 * one that says exactly the same thing, and the durable row is the one that
 * survives a reload anyway.
 */
function shadowRowText(item: ConversationItem): string | undefined {
  if (item.type === "reasoning") return item.text.trim() || undefined;
  if (item.type !== "message" || item.role === "user") return undefined;
  return item.text.trim() || undefined;
}

/**
 * How much of a streaming row has to be there before it counts as the opening of
 * the thought the forest already holds.
 *
 * A delta is never persisted, so a thought the forest has caught up with leaves
 * a live row holding only the opening of a body that is already stored whole. The
 * two cannot be compared for equality until the stream finishes, and a forest
 * poll is three seconds wide, which is long enough for the whole seam to be on
 * screen twice. Comparing prefixes fixes it, but "the newest stored thought
 * begins with what I have just streamed" only means something once there is
 * enough text to mean anything: the first few words of a thought are the part
 * two different thoughts are most likely to share.
 */
const STREAMED_PREFIX_FLOOR = 24;

/**
 * A row on one projection, remembered for the row it turned out to be the twin
 * of on the other.
 *
 * `sequence` is where the row belongs in the merged order. `identity` is what
 * the reader is already looking at, and a row that is replaced by its twin has
 * to keep answering to it: `rowKey` derives from identity, and `AnimatePresence`
 * treats a changed key as one row leaving and another arriving.
 */
interface Shadow {
  sequence: number;
  identity: string;
  startedAt?: string;
}

function shadowOf(item: ConversationItem): Shadow {
  return { sequence: item.sequence, identity: item.identity ?? itemIdentity(item), startedAt: item.createdAt };
}

/**
 * A stored thought, starting when its live twin did. Only its completion is
 * stored, so on its own it is a moment; the live row saw it begin.
 */
function startedWith(item: ConversationItem, startedAt: string | undefined): ConversationItem {
  if (item.type !== "reasoning" || !startedAt || !item.createdAt || !(Date.parse(startedAt) < Date.parse(item.createdAt))) return item;
  return { ...item, createdAt: startedAt, data: withThoughtDuration(item, startedAt, item.createdAt) };
}

/**
 * The stored row, standing in for the live row the reader was already watching.
 *
 * Only the identity moves. The stored row stays the survivor on purpose, since
 * it is the one the reader can branch from and the one that survives a reload,
 * and it keeps its own sequence unless the caller's pairing already moved it.
 */
function adopt(item: ConversationItem, shadow: Shadow): ConversationItem {
  if (item.identity === shadow.identity) return item;
  return { ...item, identity: shadow.identity };
}

const TURN_SCOPED_TYPES: ReadonlySet<ConversationItem["type"]> = new Set(["message", "reasoning"]);

/**
 * What the merge reads off the stored rows, kept per stored list.
 *
 * While an agent streams, the stored rows stay the same list batch after batch
 * and only the live rows grow, so the keys and texts of every stored row are
 * worked out once per list, not once per batch. Keyed rows depend on the turn
 * boundaries too, so they are kept with the boundaries they were read under.
 */
interface DurableSide {
  userSequences: number[];
  userIds: Set<string>;
  maxSequence: number;
  newestThought: ConversationItem | undefined;
  keyed?: {
    boundaries: string;
    byKey: Map<string, number[]>;
    textKeys: (string | undefined)[];
    texts: Set<string>;
  };
}

const durableSides = new WeakMap<readonly ConversationItem[], DurableSide>();

function durableSide(durableItems: readonly ConversationItem[]): DurableSide {
  const known = durableSides.get(durableItems);
  if (known) return known;
  const side: DurableSide = { userSequences: [], userIds: new Set(), maxSequence: -Infinity, newestThought: undefined };
  for (const item of durableItems) {
    if (item.sequence > side.maxSequence) side.maxSequence = item.sequence;
    if (item.type === "message" && item.role === "user") {
      side.userSequences.push(item.sequence);
      side.userIds.add(item.identity ?? itemIdentity(item));
    }
    if (item.type === "reasoning") side.newestThought = item;
  }
  durableSides.set(durableItems, side);
  return side;
}

function keyedDurable(durableItems: readonly ConversationItem[], side: DurableSide, boundaries: readonly number[]): NonNullable<DurableSide["keyed"]> {
  const signature = boundaries.join(",");
  if (side.keyed?.boundaries === signature) return side.keyed;
  const byKey = new Map<string, number[]>();
  const textKeys: (string | undefined)[] = [];
  const texts = new Set<string>();
  for (let i = 0; i < durableItems.length; i += 1) {
    const item = durableItems[i];
    const key = projectionMatchKey(item, boundaries);
    const list = byKey.get(key);
    if (list) list.push(i);
    else byKey.set(key, [i]);
    const text = shadowRowText(item);
    const textKey = text === undefined ? undefined : shadowTextKey(item, text, boundaries);
    textKeys.push(textKey);
    if (textKey !== undefined) texts.add(textKey);
  }
  side.keyed = { boundaries: signature, byKey, textKeys, texts };
  return side.keyed;
}

function collectTurnBoundaries(
  side: DurableSide,
  liveItems: readonly ConversationItem[],
): number[] {
  const boundaries: number[] = [...side.userSequences];
  for (const item of liveItems) {
    if (item.type !== "message" || item.role !== "user") continue;
    const identity = item.identity ?? itemIdentity(item);
    if (side.userIds.has(identity)) continue;
    // Only a live user message opening a turn beyond the durable frontier
    // introduces a new turn boundary before the forest poll catches up.
    if (item.sequence > side.maxSequence) boundaries.push(item.sequence);
  }
  if (boundaries.length <= 1) return boundaries;
  boundaries.sort((left, right) => left - right);
  const unique: number[] = [boundaries[0]];
  for (let i = 1; i < boundaries.length; i += 1) {
    if (boundaries[i] !== boundaries[i - 1]) unique.push(boundaries[i]);
  }
  return unique;
}

/** Number of turn boundaries at or before `sequence` (0 = before the first user message). */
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

/**
 * Pairing key for live vs durable reconciliation.
 *
 * Always includes item type (and user-vs-assistant role for messages) so a
 * provider that shares one wire id between a thought and its prose reply never
 * shadows one with the other. For per-turn prose and thought rows, also scopes
 * by turn bucket so a restarted process that resets its counter (`step-1`,
 * `step-5`) cannot drop a new turn's live row against an older durable one or
 * pull the new durable row backward into an earlier turn.
 */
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
  const side = durableSide(durableItems);
  const boundaries = collectTurnBoundaries(side, liveItems);
  const { byKey: durableByKey, textKeys: durableTextKeys, texts: durableTexts } = keyedDurable(durableItems, side, boundaries);
  const liveByKey = new Map<string, number[]>();
  for (let i = 0; i < liveItems.length; i += 1) {
    const key = projectionMatchKey(liveItems[i], boundaries);
    const list = liveByKey.get(key);
    if (list) list.push(i);
    else liveByKey.set(key, [i]);
  }

  // Pair durable and live rows one-to-one per match key so a historical turn
  // with duplicate provider ids inside the same turn neither drops an extra
  // live row nor pulls a later durable row backward onto an earlier live anchor.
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

  /**
   * The live row each shadowed text belongs to, and where it sat when it did.
   *
   * Held as one value because the pair is a pairing: the sequence says where the
   * row belongs in the merged order, and the identity says what the reader is
   * already looking at, which the survivor has to keep answering to. See
   * `Shadow`.
   */
  const liveShadows = new Map<string, Shadow>();
  for (let i = 0; i < liveItems.length; i += 1) {
    if (matchedLiveIndices.has(i)) continue;
    const live = liveItems[i];
    if (live.status !== "streaming" && live.itemId) continue;
    const text = shadowRowText(live);
    // Preserve find() semantics: the first matching item supplies the shadow,
    // which need not be the smallest sequence in an unsorted input.
    if (text !== undefined) {
      const key = shadowTextKey(live, text, boundaries);
      if (!liveShadows.has(key)) liveShadows.set(key, shadowOf(live));
    }
  }

  /**
   * The stored thought a live row is still streaming into, if one is.
   *
   * The thought being streamed is the newest one in the forest, so the newest
   * stored thought is the only one that can still be arriving. Comparing a
   * streaming row against all of them would let an old thought swallow a new one
   * that merely opens the same way. Resolved before the stored rows are mapped,
   * because the answer decides which identity the newest stored thought adopts.
   */
  const newestStoredThought = side.newestThought;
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
    const paired = pairedLiveIdx !== undefined ? liveItems[pairedLiveIdx] : undefined;
    const byIdentity = paired?.sequence;
    const textKey = durableTextKeys[durableIdx];
    // Paired on text, so the two ids never met. Handing the survivor the live
    // row's identity is what keeps the reader on the row they were already
    // reading: a row keyed off the stored entry instead is a different key, and
    // `AnimatePresence` answers a changed key by playing the old row's exit while
    // the new one enters, which is the doubled reply all over again.
    // The newest stored thought is the one a live row can be streaming *into*,
    // which is the pairing no text equality can make.
    const shadow = byIdentity !== undefined ? undefined
      : item === newestStoredThought
        ? (arriving ?? (textKey === undefined ? undefined : liveShadows.get(textKey)))
        : (textKey === undefined ? undefined : liveShadows.get(textKey));
    const anchor = byIdentity ?? shadow?.sequence;
    const anchored = anchor !== undefined && anchor < item.sequence ? { ...item, sequence: anchor } : item;
    const timed = startedWith(anchored, paired?.createdAt ?? shadow?.startedAt);
    return shadow === undefined ? timed : adopt(timed, shadow);
  });
  for (let i = 0; i < liveItems.length; i += 1) {
    if (matchedLiveIndices.has(i)) continue;
    const live = liveItems[i];
    const text = shadowRowText(live);
    if ((live.status === "streaming" || !live.itemId) && text !== undefined && durableTexts.has(shadowTextKey(live, text, boundaries))) continue;
    // Dropped in favour of the stored thought it is streaming into, which is the
    // one holding the whole body. That row adopted this one's identity above, so
    // the card the reader is watching mid-thought does not remount when the body
    // it was streaming finally arrives.
    if (arriving !== undefined && shadowOf(live).identity === arriving.identity) continue;
    items.push(live);
  }
  items.sort((a, b) => a.sequence - b.sequence);
  return items;
}

/** A worker-result payload stamped onto assistant prose, if that is all the text is. */
export function workerResultSummary(text: string): string | undefined {
  const prefix = "[worker result]";
  if (!text.startsWith(prefix)) return undefined;
  const rest = text.slice(prefix.length).trim();
  return rest || undefined;
}

/**
 * Read one conversation item as the tool call it describes.
 *
 * The reduced item already carries the facet the codec read at ingestion; this
 * derives one only for items assembled by hand (tests, previews) so no caller
 * has to know which is which.
 */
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

/* ── Worker delegation items ─────────────────────────────────────────────
   Four different provider events land as `delegation` items and the renderer
   used to sniff them apart with inline `"key" in data` checks. Naming the
   facets once means the fold below and the card that draws them can never
   disagree about what a row is. */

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

/** Replace a provider Agent tool card with its attributed child pointer. */
export function foldHarnessSubagents(items: ConversationItem[]): ConversationItem[] {
  const ids = new Set(items.filter(item => item.data.harnessSubagent === true).map(item => subagentSource(item)?.sessionId).filter((id): id is string => Boolean(id)));
  return items.filter(item => {
    if (item.type !== "activity" || !item.tool?.subagent) return true;
    if (item.itemId && ids.has(item.itemId)) return false;
    const linked = item.tool.subagent.providerSessionIds;
    return !linked?.length || !linked.every(id => ids.has(id));
  });
}

/**
 * Collapse each worker's result onto the row that spawned it.
 *
 * Letting the result arrive as its own row further down left the user with two
 * rows for one worker: a stale "delegated" and a disconnected outcome. One
 * worker is one line in the transcript, from "delegated" through to "done";
 * the worker itself is watched in the dock's Agents pane.
 *
 * Applied to the merged durable+live list rather than inside either projection,
 * because a spawn read from the forest and a result still only in the live
 * stream is the normal case mid-run.
 */
export function foldWorkerDelegations(items: ConversationItem[]): ConversationItem[] {
  // Where each child's spawn row sits in the output, and whether that row is
  // already this fold's own copy. A spawn no result reaches is passed through
  // as it came, so a settled card stays the same object batch after batch.
  const panelByChild = new Map<string, { at: number; owned: boolean }>();
  const folded: ConversationItem[] = [];
  for (const item of items) {
    if (item.type !== "delegation") { folded.push(item); continue; }
    const childSessionId = delegationChildSessionId(item);
    const facet = delegationFacet(item);
    if (!childSessionId) { folded.push(item); continue; }
    if (facet === "spawn") {
      panelByChild.set(childSessionId, { at: folded.length, owned: false });
      folded.push(item);
      continue;
    }
    const slot = facet === "result" ? panelByChild.get(childSessionId) : undefined;
    // An orphan result — durable history truncated, or a branch switched away
    // from the spawn — still has to render. Folding must never lose a row.
    if (!slot) { folded.push(item); continue; }
    // Copied before the first write, because the caller's item must not change
    // underneath it.
    if (!slot.owned) {
      folded[slot.at] = { ...folded[slot.at], data: { ...folded[slot.at].data } };
      slot.owned = true;
    }
    const panel = folded[slot.at];
    panel.data = { ...panel.data, ...item.data };
    panel.status = item.status ?? panel.status;
    panel.title = item.title ?? panel.title;
    // The panel's text is the *objective* — the one line saying what this
    // worker was asked to do. A result's text is the worker's own prose, which
    // is a different fact and can run to paragraphs; letting it overwrite the
    // objective turned a finished card into a wall of summary with the ask
    // gone. The worker's own words stay in its chat in the Agents pane.
    // Fill only when the spawn carried no objective at all.
    if (item.text && !panel.text && !workerResultSummary(item.text)) panel.text = item.text;
    // The panel keeps its own key and eventId: the key is what React reconciles
    // on, and the eventId is what the durable/live dedupe upstream matches.
  }
  return folded;
}
