/**
 * Which rows of a chat ask the person to approve something, oldest first.
 *
 * Read from the whole chat, never from the rows on screen: the transcript
 * mounts only what is near the reader, and a request matters most once the
 * reply has pushed it far up.
 */

import { agentSharingApprovalId } from "./agentArtifactChange";
import { isStandingApproval } from "./grouping";
import type { ConversationItem } from "./item";
import { orgChangeApprovalId } from "./orgChange";

export type ApprovalAsk =
  | { kind: "decision"; item: ConversationItem }
  | { kind: "sharing" | "organization"; item: ConversationItem; approvalId: string };

function isOpenDecision(item: ConversationItem): boolean {
  if (item.type === "approval") return item.status === "pending";
  return item.type === "permission" && (item.status === "pending" || item.status === "settling") && !isStandingApproval(item);
}

/** A question stops the agent the way a decision does, though its card stays in the chat. */
function stopsTheAgent(item: ConversationItem): boolean {
  return isOpenDecision(item) || (item.type === "question" && item.status === "pending");
}

/**
 * A sharing or organization request is listed whatever became of it: its row
 * never says, only Bridge's record does. A permission or an approval says so
 * itself, but older histories hold some that nothing ever closed. So only one
 * turn's are listed: the latest, or, while the agent is `blocked`, the newest
 * that has one or an open question (the person may have written since).
 */
export function approvalAsks(items: readonly ConversationItem[], { latestTurn, blocked }: { latestTurn: number; blocked: boolean }): ApprovalAsk[] {
  const asks: ApprovalAsk[] = [];
  const seen = new Set<string>();
  const request = (kind: "sharing" | "organization", item: ConversationItem, approvalId: string) => {
    if (seen.has(approvalId)) return;
    seen.add(approvalId);
    asks.push({ kind, item, approvalId });
  };
  const askingTurn = blocked ? Math.max(...items.filter(stopsTheAgent).map(item => item.turn)) : latestTurn;
  for (const item of items) {
    if (item.type === "permission" || item.type === "approval") {
      if (isOpenDecision(item) && item.turn === askingTurn) asks.push({ kind: "decision", item });
      continue;
    }
    const sharing = agentSharingApprovalId(item);
    if (sharing) { request("sharing", item, sharing); continue; }
    const organization = orgChangeApprovalId(item);
    if (organization) request("organization", item, organization);
  }
  return asks;
}
