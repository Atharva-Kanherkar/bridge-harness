/**
 * Which transcript rows are Bridge's own `bridge-org` write tools that left
 * an organization change waiting for the person, and the id of that change.
 *
 * Keyed on the canonical Bridge MCP identity (`bridgeTool.ts`), never on the
 * harness. Only Bridge's tool answer is read: text the model wrote, tool input,
 * or another server's tool of the same name never makes a card.
 */

import { bridgeTool, bridgeToolAnswers } from "./bridgeTool";
import type { ConversationItem } from "./item";

const ORG_TOOLS = ["policy_change", "team_create", "team_member_add", "member_invite", "budget_create", "decision_approve"] as const;
export const ORG_WRITE_TOOLS = new Set<string>(ORG_TOOLS);
const APPROVAL_ID = /^ochg_[0-9a-f]{32}$/;

/** Whether a tool row is one of Bridge's `bridge-org` write tools. */
export function isOrgChangeItem(item: ConversationItem): boolean {
  return bridgeTool(item, ORG_TOOLS, "bridge-org") !== undefined;
}

/** The id of the organization change a call left for the person, once the call has answered with one. */
export function orgChangeApprovalId(item: ConversationItem): string | undefined {
  if (!isOrgChangeItem(item)) return undefined;
  for (const answer of bridgeToolAnswers(item)) {
    if (answer.status === "needs_approval" && typeof answer.approvalId === "string" && APPROVAL_ID.test(answer.approvalId)) {
      return answer.approvalId;
    }
  }
  return undefined;
}
