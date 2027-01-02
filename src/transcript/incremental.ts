/**
 * The live window, reduced a batch at a time.
 *
 * `reduceConversation` normalizes and folds every event in the window on every
 * batch, so a long turn costs more with each delta it streams. This keeps the
 * fold between batches and applies only what changed, when what changed can be
 * applied on top:
 *
 * - events appended after the last one folded, in causal order;
 * - a streamed delta that grew in place. `appendAgentEventBatch` merges a
 *   delta into the item's earlier one (and keeps its causal anchor, so it
 *   sorts where the earlier one did); folding just the added text gives the
 *   same row, as long as nothing folded after it could have read or changed
 *   that row or the turn it belongs to.
 *
 * Anything else (the window trimmed at its head, a rewind, an event that moved,
 * a snapshot that replaced text rather than extending it) folds the whole
 * window again, exactly as `reduceConversation` does. Rows come back as new
 * objects every time, as before; what is saved is the folding.
 */

import { readWireKind } from "./wire";
import { normalizeAgentEvent } from "./codec";
import type { TranscriptEvent } from "./events";
import type { ConversationItem } from "./item";
import { applyEvent, createFold, finishFold, type Fold } from "./reducer";
import type { AgentEvent } from "../types";

/** Raw kinds whose merge appends text, and the field the fold appends it from. */
const GROWING = new Set(["message.delta", "reasoning.delta", "command.output_delta", "diff.delta"]);

/**
 * Event types that change what a later delta would fold into: the turn, the
 * compaction window, a candidate a completion adopts, thinking settling. A
 * grown delta folded after one of these could land differently than it did
 * where it sits.
 */
const ORDER_SENSITIVE = new Set<TranscriptEvent["type"]>([
  "message.completed", "thinking.started", "thinking.completed",
  "turn.started", "turn.completed", "session.lifecycle",
  "compaction", "checkpoint", "context.compacted", "handoff.note",
]);

/** Each raw event's normalized form. Events are never mutated, and neither is a normalized one. */
const normalized = new WeakMap<AgentEvent, TranscriptEvent>();
function normalize(event: AgentEvent): TranscriptEvent {
  let value = normalized.get(event);
  if (!value) { value = normalizeAgentEvent(event); normalized.set(event, value); }
  return value;
}

/** A transient frame placed at its anchor: the same object while the anchor holds. */
const anchored = new WeakMap<TranscriptEvent, { at: number; event: TranscriptEvent }>();

/** One position of the causal order, and the raw event it came from. */
interface Placed { raw: AgentEvent; event: TranscriptEvent }

/** `orderTranscript`, keeping each position's raw event and reusing placed frames. */
function order(events: readonly AgentEvent[]): Placed[] {
  const placed = events.map(raw => ({ raw, event: normalize(raw) }));
  const firstDurable = placed.find(item => item.event.envelope.sequence > 0)?.event.envelope.sequence;
  let lastDurable = (firstDurable ?? Number.MAX_SAFE_INTEGER) - 1;
  for (const item of placed) {
    const { envelope } = item.event;
    if (envelope.sequence > 0) { lastDurable = envelope.sequence; continue; }
    const at = (envelope.causalAnchor ?? lastDurable) + 0.5;
    const held = anchored.get(item.event);
    if (held?.at === at) { item.event = held.event; continue; }
    const event = { ...item.event, envelope: { ...envelope, sequence: at } } as TranscriptEvent;
    anchored.set(item.event, { at, event });
    item.event = event;
  }
  return placed.sort((left, right) => left.event.envelope.sequence - right.event.envelope.sequence);
}

/**
 * What a grown delta adds, as an event the fold can apply on its own; undefined
 * when it did not just grow, or when folding only the added text would leave a
 * row different from folding the grown event whole.
 *
 * The grown event is the earlier one with more text, but its other fields are
 * the newest frame's. A full fold reads them from it; folding on top kept the
 * earlier frame's. So:
 * - `createdAt` is read only when the event opens its row: the caller moves it
 *   onto a row the earlier event opened (see `creations`).
 * - A progress frame's title replaces the row's only when it is not blank, and
 *   its status only when it is set. When the newest frame's would not replace
 *   the earlier frame's, the row would keep a value a full fold never wrote,
 *   so that change folds in full.
 */
function growth(before: Placed, after: Placed): TranscriptEvent | undefined {
  const kind = readWireKind(after.raw.kind);
  if (!GROWING.has(kind) || readWireKind(before.raw.kind) !== kind) return undefined;
  if (before.raw.sessionId !== after.raw.sessionId || (before.raw.itemId ?? "") !== (after.raw.itemId ?? "")) return undefined;
  if (before.event.envelope.sequence !== after.event.envelope.sequence) return undefined;
  const was = before.raw.text ?? "";
  const now = after.raw.text ?? "";
  if (now.length <= was.length || !now.startsWith(was)) return undefined;
  const added = now.slice(was.length);
  const event = after.event;
  if (event.type === "message.delta" || event.type === "thinking.delta") return { ...event, text: added };
  if (event.type === "tool.progress" && before.event.type === "tool.progress") {
    const earlier = before.event;
    if (!event.title?.trim() && event.title !== earlier.title) return undefined;
    if (event.status == null && earlier.status != null) return undefined;
    return { ...event, outputDelta: added };
  }
  return undefined;
}

/** Whether `event` could change how an earlier delta for `itemId` folds. */
function touches(event: TranscriptEvent, itemId: string | undefined): boolean {
  return ORDER_SENSITIVE.has(event.type) || (!!itemId && event.envelope.itemId === itemId);
}

export interface LiveReducer {
  /** The window's rows, as `reduceConversation(events)` returns them. */
  reduce(events: readonly AgentEvent[]): ConversationItem[];
  /** How the last call folded: for tests and the streaming report. */
  readonly last: "unchanged" | "incremental" | "full";
}

export function createLiveReducer(): LiveReducer {
  let fold: Fold | null = null;
  let folded: Placed[] = [];
  let input: readonly AgentEvent[] | null = null;
  let output: ConversationItem[] = [];
  let last: LiveReducer["last"] = "full";

  const full = (placed: Placed[]) => {
    fold = createFold();
    fold.creations = new Map();
    for (const item of placed) applyEvent(fold, item.event);
    last = "full";
  };

  return {
    get last() { return last; },
    reduce(events) {
      if (events === input) { last = "unchanged"; return output; }
      const placed = order(events);
      // What changed against the fold: deltas that grew where they sit, then
      // events after the last one folded. Anything else, and the fold starts over.
      let extend: { before: TranscriptEvent; after: TranscriptEvent; added: TranscriptEvent }[] | null = fold && placed.length >= folded.length ? [] : null;
      // Where the last order-sensitive event and each item's last event sit,
      // read once: a grown delta folds on top only from after both.
      let sensitive = -1;
      const lastFor = new Map<string, number>();
      if (extend) folded.forEach((item, index) => {
        if (touches(item.event, undefined)) sensitive = index;
        const itemId = item.event.envelope.itemId;
        if (itemId) lastFor.set(itemId, index);
      });
      for (let index = 0; extend && index < folded.length; index += 1) {
        const before = folded[index];
        const after = placed[index];
        if (before.event === after.event) continue;
        const added = growth(before, after);
        const itemId = before.event.envelope.itemId;
        if (!added || sensitive > index || (itemId !== undefined && (lastFor.get(itemId) ?? -1) > index)) extend = null;
        else extend.push({ before: before.event, after: after.event, added });
      }
      if (extend && fold) {
        const creations = fold.creations!;
        for (const { before, after, added } of extend) {
          applyEvent(fold, added);
          // A row the earlier event opened is the row the grown event opens
          // in a full fold, which stamps it with the grown event's time (rows
          // that carry one: a thought does not).
          const opened = creations.get(before);
          if (opened && "createdAt" in opened) opened.createdAt = after.envelope.createdAt;
          const row = opened ?? creations.get(added);
          creations.delete(before);
          creations.delete(added);
          if (row) creations.set(after, row);
        }
        for (let index = folded.length; index < placed.length; index += 1) applyEvent(fold, placed[index].event);
        last = "incremental";
      } else full(placed);
      folded = placed;
      input = events;
      output = finishFold(fold!);
      return output;
    },
  };
}
