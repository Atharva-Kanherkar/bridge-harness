import type { ActiveTurnInput } from "./protocol/generated/protocol";
import type { BridgeEvent } from "./types";

/** How Bridge answered a submitted message. Mirrors the protocol's closed set. */
export type InputDelivery = "started" | "steered" | "queued";

/**
 * The follow-ups a session still has waiting for its next phase boundary.
 *
 * Folded from the durable event feed rather than kept in component state: a
 * reconnect replays the same rows, so the composer tells the user the same thing
 * after a restart as it did before one. Each row's body is the queue id, which
 * is what makes the fold exact — a summary count could not say which follow-up
 * a `delivered` row retired.
 */
export function queuedFollowUps(sessionId: string, events: BridgeEvent[]): string[] {
  return followUpQueue(sessionId, events).waiting;
}

/** A session's follow-up queue: what still waits, oldest first, and what the person removed. */
export interface FollowUpQueue {
  waiting: string[];
  removed: ReadonlySet<string>;
}

export const EMPTY_FOLLOW_UP_QUEUE: FollowUpQueue = { waiting: [], removed: new Set() };

/** The same fold as `queuedFollowUps`, keeping the removed ids so their rows can leave the transcript. */
export function followUpQueue(sessionId: string, events: BridgeEvent[]): FollowUpQueue {
  const waiting = new Set<string>();
  const removed = new Set<string>();
  // The feed arrives newest-first; the fold only makes sense oldest-first.
  for (const event of [...events].sort((a, b) => a.id - b.id)) {
    if (event.entityId !== sessionId) continue;
    if (event.kind === "session.input.queued") waiting.add(event.body);
    else if (event.kind === "session.input.discarded") {
      waiting.delete(event.body);
      removed.add(event.body);
    } else if (event.kind === "session.input.delivered" || event.kind === "session.input.abandoned") waiting.delete(event.body);
  }
  return { waiting: [...waiting], removed };
}

/** What the person can do to one waiting follow-up. */
export type FollowUpAction = "send" | "remove";

/** Native steering or host interruption delivers guidance; Queue stays explicit. */
export function activeTurnAction(_capabilities: string[] | undefined, preference: ActiveTurnInput): ActiveTurnInput {
  return preference;
}
