/**
 * Which rows of a chat ask the person to approve something, oldest first.
 *
 * Read from the whole chat, never from the rows on screen: the transcript
 * mounts only what is near the reader, and a request matters most once the
 * reply has pushed it far up.
 */

import { agentSharingApprovalId } from "./agentArtifactChange";
import type { ConversationItem } from "./item";
import { orgChangeApprovalId } from "./orgChange";

export type ApprovalAsk =
  | { kind: "decision"; item: ConversationItem }
  | { kind: "sharing" | "organization"; item: ConversationItem; approvalId: string };

/**
 * A sharing or organization request is listed whatever became of it: its row
 * never says, only Bridge's record does. A permission or an approval says so
 * itself. One left open by an earlier turn is not listed unless the agent is
 * `blocked` now, because nothing waits for that answer any more.
 */
export function approvalAsks(items: readonly ConversationItem[], { latestTurn, blocked }: { latestTurn: number; blocked: boolean }): ApprovalAsk[] {
  const asks: ApprovalAsk[] = [];
  const seen = new Set<string>();
  const request = (kind: "sharing" | "organization", item: ConversationItem, approvalId: string) => {
    if (seen.has(approvalId)) return;
    seen.add(approvalId);
    asks.push({ kind, item, approvalId });
  };
  for (const item of items) {
    if (item.type === "permission" || item.type === "approval") {
      const open = item.status === "pending" || (item.type === "permission" && item.status === "settling");
      if (open && (blocked || item.turn === latestTurn)) asks.push({ kind: "decision", item });
      continue;
    }
    const sharing = agentSharingApprovalId(item);
    if (sharing) { request("sharing", item, sharing); continue; }
    const organization = orgChangeApprovalId(item);
    if (organization) request("organization", item, organization);
  }
  return asks;
}
