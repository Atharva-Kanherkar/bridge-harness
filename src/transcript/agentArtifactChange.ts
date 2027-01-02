/**
 * Which transcript rows are Bridge's own `notes_share` or `notes_publish`
 * calls that left a sharing change waiting for the person (A6), and the id
 * of that change.
 *
 * Keyed on the canonical Bridge MCP identity (`bridgeTool.ts`), never on the
 * harness. Only Bridge's tool answer is read: text the model wrote, or another
 * server's tool of the same name, never makes a card.
 */

import { bridgeTool, bridgeToolAnswers } from "./bridgeTool";
import type { ConversationItem } from "./item";

const TOOLS = ["notes_share", "notes_publish"] as const;
const APPROVAL_ID = /^achg_[0-9a-f]{32}$/;

/** Whether a tool row is Bridge's `notes_share` or `notes_publish`. */
export function isAgentSharingItem(item: ConversationItem): boolean {
  return bridgeTool(item, TOOLS) !== undefined;
}

/** The id of the sharing change a call left for the person, once the call has answered with one. */
export function agentSharingApprovalId(item: ConversationItem): string | undefined {
  if (!isAgentSharingItem(item)) return undefined;
  for (const answer of bridgeToolAnswers(item)) {
    if (answer.status === "needs_approval" && typeof answer.approvalId === "string" && APPROVAL_ID.test(answer.approvalId)) {
      return answer.approvalId;
    }
  }
  return undefined;
}
