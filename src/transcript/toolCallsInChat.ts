/**
 * Which rows a chat draws under the "Tool calls in chat" setting.
 *
 * Display only. The whole list stays what every other reader works from
 * (processes, turn ends, copy, the model's own context); this decides the rows
 * alone, so switching back draws exactly what was there.
 *
 * Hiding may never cost the person something they have to act on: whatever
 * asks, failed, or was made for them shows in every mode (`alwaysDrawn`).
 *
 * Pure and React-free, so the rules are testable as data.
 */

import type { ToolCallsInChat } from "../protocol/generated/protocol";
import { delegationFacet, toolCallDisplay } from "../conversation";
import { agentSharingApprovalId } from "./agentArtifactChange";
import { orgChangeApprovalId } from "./orgChange";
import { groupItems, isToolItem } from "./grouping";
import { isHtmlRenderItem } from "./htmlRender";
import { subagentSource, type ConversationItem } from "./item";
import { isOutgoingItem } from "./outgoing";
import { isPersonalAppItem } from "./personalApp";
import { isThemeDraftItem } from "./themeDraft";
import { isShellRunItem } from "./shellRun";
import { cloudSetupRun } from "./cloudSetup";

/// Whether a call is one the reader is being asked to look at: the status the
/// provider gave it, a nonzero exit, or a check whose output reports failures.
/// The same predicate the collapsed run's marker uses, so the group, the
/// failure-only view and "Hide successful" can never disagree about what failed.
export function failedCall(item: ConversationItem): boolean {
  const call = toolCallDisplay(item);
  return call.status === "failed" || (call.exitCode !== undefined && call.exitCode !== 0) || !!call.check?.failures;
}

/** A worker's result that leaves something for the person to do or know. */
const UNFINISHED_RESULTS: ReadonlySet<unknown> = new Set(["failed", "blocked", "needs_delegation", "protocol_invalid"]);

function delegationNeedsTheReader(item: ConversationItem): boolean {
  switch (delegationFacet(item)) {
    case "blocked": return item.data.childBlocked === true;
    case "rejected": return true;
    case "result": return typeof item.data.failureCause === "string" || UNFINISHED_RESULTS.has(item.data.status);
    default: return false;
  }
}

/** Rows no mode hides: what asks the person, what failed, and what was made for them. */
function alwaysDrawn(item: ConversationItem): boolean {
  switch (item.type) {
    case "approval":
    case "permission":
    case "question":
    case "error":
    case "auto-plan":
      return true;
    case "checkpoint":
    case "compaction":
    case "context-compacted":
    case "branch-summary":
      return item.status === "failed";
    case "delegation":
      return delegationNeedsTheReader(item);
    default:
      return item.data.staleBase === true || isHtmlRenderItem(item) || isOutgoingItem(item) || isPersonalAppItem(item) || isThemeDraftItem(item)
        || isShellRunItem(item) || cloudSetupRun(item) !== undefined || agentSharingApprovalId(item) !== undefined || orgChangeApprovalId(item) !== undefined;
  }
}

function isPrompt(item: ConversationItem): boolean {
  return item.type === "message" && item.role === "user";
}

/** The agent's own words. A subagent's paragraph lands in the same list and is not the answer. */
function isAnswer(item: ConversationItem): boolean {
  return item.type === "message" && item.role !== "user" && item.text.trim() !== "" && !subagentSource(item);
}

function identityOf(item: ConversationItem): string {
  return item.identity ?? item.key;
}

/** The last thing the agent said, by the identity its live and stored rows share. */
export function lastAnswer(items: readonly ConversationItem[]): string | undefined {
  for (let index = items.length - 1; index >= 0; index -= 1) if (isAnswer(items[index])) return identityOf(items[index]);
  return undefined;
}

export interface DrawnOptions {
  /** The turn still running, if any: its words are not final yet. */
  liveTurn: number | null;
  /**
   * The last answer from when the chat was last at rest. A turn runs from the
   * moment of Send, before the message has a row and so before it has a turn
   * of its own; this is what keeps the answer above it on screen meanwhile.
   */
  settledAnswer?: string;
  /** A row a search or a reply card is jumping to. */
  keepEntryId?: string | null;
}

/** The rows to draw, in their order. "Show all" hands back the same list. */
export function drawnItems(items: ConversationItem[], mode: ToolCallsInChat, { liveTurn, settledAnswer, keepEntryId }: DrawnOptions): ConversationItem[] {
  if (mode === "showAll") return items;
  const kept = (item: ConversationItem) => !!keepEntryId && item.entryId === keepEntryId;

  if (mode === "zen") {
    const answers = new Map<number, ConversationItem>();
    for (const item of items) {
      if (isAnswer(item) && (item.turn !== liveTurn || identityOf(item) === settledAnswer)) answers.set(item.turn, item);
    }
    return items.filter(item => isPrompt(item) || answers.get(item.turn) === item || alwaysDrawn(item) || kept(item));
  }

  // The runs are the ones the chat would have drawn, so a thought or a plan
  // inside one goes with it and one that stood on its own stays.
  const hidden = new Set<ConversationItem>();
  for (const entry of groupItems(items)) {
    if (entry.kind !== "group") continue;
    for (const item of entry.items) {
      if (mode === "hideSuccessful" && isToolItem(item) && failedCall(item)) continue;
      hidden.add(item);
    }
  }
  return hidden.size ? items.filter(item => !hidden.has(item) || kept(item)) : items;
}

/**
 * Whether the running turn has done anything since the person's message, or
 * since the last answer when it was not a message that started it.
 */
export function hasWorkSince(items: readonly ConversationItem[], settledAnswer: string | undefined): boolean {
  const newest = items.at(-1);
  return !!newest && !isPrompt(newest) && identityOf(newest) !== settledAnswer;
}
