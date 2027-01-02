import { SWITCH_REASON } from "./codec";
import type { ConversationItem } from "./item";

const CONTEXT_TYPES: ReadonlySet<ConversationItem["type"]> = new Set([
  "checkpoint", "compaction", "context-compacted", "branch-summary", "handoff-note",
]);

/** The row a model switch's note, or its failure, is told on. */
function switchOf(items: readonly ConversationItem[], at: number, switchItemId: unknown, askedAt: number): number | undefined {
  if (typeof switchItemId === "string") {
    const named = items.findIndex(item => item.type === "model-change" && item.itemId === switchItemId);
    return named === -1 ? undefined : named;
  }
  // An older chat's note names no switch. It was asked for just before its
  // switch committed, so the switch is the nearest one after the request.
  for (let index = at - 1; index > askedAt; index -= 1) if (items[index].type === "model-change") return index;
  for (let index = at + 1; index < items.length; index += 1) if (items[index].type === "model-change") return index;
  return undefined;
}

/** A failure the person is owed: they asked for it, and did not stop it. */
function isAskedForFailure(item: ConversationItem, asked: unknown): boolean {
  return item.status === "failed" && (item.data.trigger ?? asked) === "manual" && item.data.failureKind !== "stopped";
}

/**
 * One row for each thing that happened to a chat's context.
 *
 * Bridge stores a compaction as up to four entries and a switch's note beside
 * the switch. Those are its records; a reader sees one line for the compaction
 * and one for the switch, whatever it took to get there.
 */
export function foldContextRows(items: ConversationItem[]): ConversationItem[] {
  if (!items.some(item => CONTEXT_TYPES.has(item.type))) return items;
  const notes = new Map<number, NonNullable<ConversationItem["note"]>>();
  const boundaries = new Set<unknown>();
  const dropped = new Set<number>();
  let asked: unknown;
  let askedAt = -1;
  let failure: number | undefined;

  const tell = (at: number, note: NonNullable<ConversationItem["note"]>) => {
    dropped.add(at);
    const target = switchOf(items, at, items[at].data.switchItemId, askedAt);
    if (target !== undefined) notes.set(target, note);
  };
  /** A newer compaction answers for an earlier one that failed. */
  const supersede = () => {
    if (failure !== undefined) dropped.add(failure);
    failure = undefined;
  };

  items.forEach((item, at) => {
    if (item.type === "handoff-note") {
      tell(at, { outcome: item.status === "failed" ? "failed" : "saved", text: item.text });
    } else if (item.type === "context-compacted") {
      supersede();
    } else if (item.type === "compaction" && item.status === "requested") {
      dropped.add(at);
      asked = item.data.reason;
      askedAt = at;
      if (asked !== SWITCH_REASON) supersede();
    } else if (item.type === "compaction" && item.status === "failed") {
      if ((item.data.trigger ?? asked) === SWITCH_REASON) tell(at, { outcome: "failed", text: "" });
      else if (isAskedForFailure(item, asked)) { supersede(); failure = at; }
      else dropped.add(at);
    } else if (item.type === "compaction") {
      boundaries.add(item.data.firstRetainedEntryId);
      if (item.data.reason === SWITCH_REASON) dropped.add(at);
      else supersede();
    }
  });
  boundaries.delete(undefined);

  return items.flatMap((item, at) => {
    if (dropped.has(at)) return [];
    if (item.type === "checkpoint" && boundaries.has(item.data.firstRetainedEntryId)) return [];
    if (item.type === "branch-summary" && boundaries.has(item.entryId)) return [];
    const note = notes.get(at);
    return [note ? { ...item, note } : item];
  });
}
