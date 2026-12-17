// What a person can answer to a permission, and how the answer reads after.
// Pure, so the desktop and the phone offer the same choices.

import type { ConversationItem } from "./transcript/item";
import { friendlyError } from "./errors";
import type { ApprovalDecision } from "./protocol/generated/protocol";

export type PermissionAction = { decision: ApprovalDecision; optionId?: string; label: string };

export function offeredPermissionActions(data: Record<string, unknown>): PermissionAction[] {
  if (!Array.isArray(data.actions)) return [];
  return data.actions.flatMap(value => {
    if (!value || typeof value !== "object") return [];
    const action = value as Record<string, unknown>;
    const decision = action.decision;
    const label = action.label;
    if (!(["accept", "acceptForSession", "decline", "cancel"] as unknown[]).includes(decision) || typeof label !== "string") return [];
    return [{ decision: decision as ApprovalDecision, optionId: typeof action.optionId === "string" ? action.optionId : undefined, label }];
  });
}

export function resolutionCopy(item: ConversationItem): string {
  const actor = typeof item.data.resolvedBy === "string" ? item.data.resolvedBy : "";
  const reason = typeof item.data.reason === "string" ? item.data.reason : "";
  const labels: Record<string, string> = {
    settling: "Applying decision",
    allowed_once: "Allowed once",
    allowed_for_session: "Allowed for this session",
    accept: "Allowed once",
    acceptForSession: "Allowed for this session",
    answered: "Answered",
    declined: "Declined",
    decline: "Declined",
    cancelled: "Cancelled",
    cancel: "Cancelled",
    failed: "Could not be delivered",
  };
  const outcome = labels[item.status ?? ""] ?? item.status ?? "Resolved";
  const verdict = [outcome, actor ? `by ${actor}` : ""].filter(Boolean).join(" ");
  // A delivery that failed carries the error as its reason: shown plain, or not at all.
  const shown = item.status === "failed" ? friendlyError(reason, "") : reason;
  return shown ? `${verdict} · ${shown}` : verdict;
}
