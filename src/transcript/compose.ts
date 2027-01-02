import { alignTurns, foldHarnessSubagents, foldWorkerDelegations, mergeConversationProjections } from "../conversation";
import { foldRepeatedFailures } from "../providerFailure";
import { foldContextRows } from "./contextRows";
import type { ConversationItem } from "./item";

/**
 * A root branch summary that only says the session began. The chat opening is
 * already that statement; a card saying so is noise before the first message.
 */
function isSessionStartMarker(item: ConversationItem): boolean {
  return item.type === "branch-summary" && item.text.trim() === "Session started";
}

/**
 * What a chat shows: its stored history and the live stream, as one list.
 *
 * Folded after the merge, not inside either projection: mid-run the spawn is
 * already durable while the result is still only live.
 *
 * An unnamed tool start is still retained by both projections. It gets a row
 * once its action or output is known, so an early empty frame cannot flash a
 * generic tool group. Terminal results always remain.
 *
 * One compaction is one row, and a switch's note is told on the switch: see
 * `foldContextRows`.
 *
 * One provider failure is one card: Codex reports it twice and older Claude
 * rows kept its synthesized "API Error" message as a reply.
 */
export function composeTranscript(durable: ConversationItem[], live: ConversationItem[]): ConversationItem[] {
  const items = foldContextRows(mergeConversationProjections(durable, live));
  const folded = foldWorkerDelegations(foldRepeatedFailures(foldHarnessSubagents(items)).filter(item => item.type !== "raw"
    && !(item.type === "activity" && item.tool?.pendingIdentity)
    && !isSessionStartMarker(item)));
  // Re-stamped last, on one list: the two projections each counted turns from
  // their own start, so mid-turn a run carries two indices and the grouping
  // walk cuts it at the seam. See `alignTurns`.
  return alignTurns(folded);
}

/** A plan's steps, whatever else its payload carries. */
export function planSteps(data: Record<string, unknown>): Array<{ step: string; status: string }> {
  return Array.isArray(data.plan) ? data.plan.filter((v): v is { step: string; status: string } => !!v && typeof v === "object" && "step" in v && "status" in v) : [];
}
