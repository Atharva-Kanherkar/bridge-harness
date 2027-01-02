/**
 * Which transcript rows are calls to Bridge's own `outgoing_draft` tool, and
 * the draft each one made.
 *
 * Keyed on the canonical Bridge MCP identity (`bridgeTool.ts`), never on the
 * harness. Another server's `outgoing_draft` is just a tool call.
 */

import { bridgeTool, bridgeToolAnswers, bridgeToolData, bridgeToolFailed, bridgeToolSettled, bridgeToolTextOutputs } from "./bridgeTool";
import type { ConversationItem } from "./item";

const TOOLS = ["outgoing_draft"] as const;

type Data = Record<string, unknown>;

/** Whether a tool row's data names Bridge's `outgoing_draft` tool. */
export function isOutgoingCallData(data: Data): boolean {
  return bridgeToolData(data, TOOLS) !== undefined;
}

export function isOutgoingItem(item: ConversationItem): boolean {
  return bridgeTool(item, TOOLS) !== undefined;
}

/** The id of the draft a call made, once the call has answered. */
export function outgoingDraftId(item: ConversationItem): string | undefined {
  if (!isOutgoingItem(item)) return undefined;
  for (const answer of bridgeToolAnswers(item)) {
    if (typeof answer.id === "string" && typeof answer.state === "string") return answer.id;
  }
  return undefined;
}

/** The refusal the core sent back, for a call that drafted nothing. */
export function outgoingRefusal(item: ConversationItem): string | undefined {
  return bridgeToolTextOutputs(item, { includeErrors: true, includeItemText: true })[0];
}

export type OutgoingCallState = "drafting" | "drafted" | "refused";

/**
 * Where a draft call is. A refused call answers with plain text rather than
 * a draft, and some harnesses report it as completed, so "completed without
 * a draft id" counts as refused.
 */
export function outgoingCallState(item: ConversationItem): OutgoingCallState {
  if (outgoingDraftId(item)) return "drafted";
  return bridgeToolFailed(item) || bridgeToolSettled(item) ? "refused" : "drafting";
}
