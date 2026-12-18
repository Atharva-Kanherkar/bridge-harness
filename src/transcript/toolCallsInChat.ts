import type { ToolCallsInChat } from "../protocol/generated/protocol";
import { delegationFacet, toolCallDisplay } from "../conversation";
import { agentSharingApprovalId } from "./agentArtifactChange";
import { groupItems, isToolItem } from "./grouping";
import { isHtmlRenderItem } from "./htmlRender";
import { subagentSource, type ConversationItem } from "./item";
import { isOutgoingItem } from "./outgoing";
import { isPersonalAppItem } from "./personalApp";
import { isShellRunItem } from "./shellRun";

export function failedCall(item: ConversationItem): boolean {
  const call = toolCallDisplay(item);
  return call.status === "failed" || (call.exitCode !== undefined && call.exitCode !== 0) || !!call.check?.failures;
}

const UNFINISHED_RESULTS: ReadonlySet<unknown> = new Set(["failed", "blocked", "needs_delegation", "protocol_invalid"]);

function delegationNeedsTheReader(item: ConversationItem): boolean {
  switch (delegationFacet(item)) {
    case "blocked": return item.data.childBlocked === true;
    case "rejected": return true;
    case "result": return typeof item.data.failureCause === "string" || UNFINISHED_RESULTS.has(item.data.status);
    default: return false;
  }
}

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
      return item.data.staleBase === true || isHtmlRenderItem(item) || isOutgoingItem(item) || isPersonalAppItem(item)
        || isShellRunItem(item) || agentSharingApprovalId(item) !== undefined;
  }
}

function isPrompt(item: ConversationItem): boolean {
  return item.type === "message" && item.role === "user";
}

function isAnswer(item: ConversationItem): boolean {
  return item.type === "message" && item.role !== "user" && item.text.trim() !== "" && !subagentSource(item);
}

function identityOf(item: ConversationItem): string {
  return item.identity ?? item.key;
}

export function lastAnswer(items: readonly ConversationItem[]): string | undefined {
  for (let index = items.length - 1; index >= 0; index -= 1) if (isAnswer(items[index])) return identityOf(items[index]);
  return undefined;
}

export interface DrawnOptions {
  liveTurn: number | null;
  settledAnswer?: string;
  keepEntryId?: string | null;
}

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

export function hasWorkSince(items: readonly ConversationItem[], settledAnswer: string | undefined): boolean {
  const newest = items.at(-1);
  return !!newest && !isPrompt(newest) && identityOf(newest) !== settledAnswer;
}
