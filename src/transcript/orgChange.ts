/**
 * Which transcript rows are Bridge's own `bridge-org` write tools that left
 * an organization change waiting for the person (#1554), and the id of that
 * change.
 *
 * Keyed on the server and tool, never on the harness: Claude names the tool
 * `mcp__bridge-org__policy_change`, Codex sends an `mcpToolCall` with
 * `server: "bridge-org"`, and OpenCode names it `bridge-org_policy_change`.
 * Only Bridge's tool answer is read: text the model wrote, or another
 * server's tool of the same name, never makes a card.
 */

import type { ConversationItem } from "./item";
import { answers, parsed } from "./agentArtifactChange";

const SERVER = "bridge-org";
export const ORG_WRITE_TOOLS = new Set(["policy_change", "team_create", "team_member_add", "member_invite", "budget_create", "decision_approve"]);
const APPROVAL_ID = /^ochg_[0-9a-f]{32}$/;

function toolOf(data: Record<string, unknown>): string | undefined {
  if (typeof data.name === "string" && data.name.startsWith(`mcp__${SERVER}__`)) return data.name.slice(`mcp__${SERVER}__`.length);
  if (data.type === "mcpToolCall") return data.server === SERVER && typeof data.tool === "string" ? data.tool : undefined;
  if (typeof data.tool === "string" && data.tool.startsWith(`${SERVER}_`)) return data.tool.slice(`${SERVER}_`.length);
  return undefined;
}

/** Whether a tool row is one of Bridge's `bridge-org` write tools. */
export function isOrgChangeItem(item: ConversationItem): boolean {
  if (item.type !== "activity" && item.type !== "artifact") return false;
  const tool = toolOf(item.data);
  return tool !== undefined && ORG_WRITE_TOOLS.has(tool);
}

/** The id of the organization change a call left for the person, once the call has answered with one. */
export function orgChangeApprovalId(item: ConversationItem): string | undefined {
  if (!isOrgChangeItem(item)) return undefined;
  for (const candidate of answers(item)) {
    const answer = parsed(candidate);
    if (answer?.status === "needs_approval" && typeof answer.approvalId === "string" && APPROVAL_ID.test(answer.approvalId)) {
      return answer.approvalId;
    }
  }
  return undefined;
}
