import { reduceConversation } from "./conversation";
import type { AgentEvent } from "./types";

/// The approval a worker is blocked on, as the parent chat can answer it: the
/// id of the worker's own pending approval event, which is what
/// `sessions/resolve_approval` takes. The parent's mirror row carries no such
/// id, so it is read from the worker's own events.
///
/// Only a plain allow-once or decline is answerable from the mirror. A prompt
/// change has its own review card, and a provider permission that offers named
/// options needs the worker's own card to pick one, so both stay on the worker.
export function pendingWorkerApprovalEventId(events: readonly AgentEvent[], childSessionId: string): number | undefined {
  const mine = events.filter(event => event.sessionId === childSessionId);
  if (mine.length === 0) return undefined;
  const pending = reduceConversation(mine).filter(item =>
    (item.type === "approval" || item.type === "permission") && item.status === "pending");
  const latest = pending[pending.length - 1];
  if (!latest) return undefined;
  if (latest.data.approvalType === "prompt_mutation") return undefined;
  const actions = Array.isArray(latest.data.actions) ? latest.data.actions : [];
  const named = actions.some(action => !!action && typeof action === "object" && typeof (action as Record<string, unknown>).optionId === "string");
  return named ? undefined : latest.eventId;
}
