import type { ActiveTurnInput } from "./activeTurnSettings";
import type { BridgeEvent } from "./types";

export type InputDelivery = "started" | "steered" | "queued";

export function queuedFollowUps(sessionId: string, events: BridgeEvent[]): string[] {
  const waiting = new Set<string>();
  for (const event of [...events].sort((a, b) => a.id - b.id)) {
    if (event.entityId !== sessionId) continue;
    if (event.kind === "session.input.queued") waiting.add(event.body);
    else if (
      event.kind === "session.input.delivered"
      || event.kind === "session.input.discarded"
      || event.kind === "session.input.abandoned"
    ) waiting.delete(event.body);
  }
  return [...waiting];
}

export function activeTurnAction(_capabilities: string[] | undefined, preference: ActiveTurnInput): ActiveTurnInput {
  return preference;
}
