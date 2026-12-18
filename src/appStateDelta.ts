import type { AppStateDelta } from "./protocol/generated/protocol";
import type { BridgeState } from "./types";

export function applyAppStateDelta(held: BridgeState | undefined, delta: AppStateDelta): BridgeState {
  if (delta.full) return delta.full;
  if (!held) throw new Error("A state change arrived without the state it applies to.");
  const unchanged = !delta.sessions.length && !delta.removedSessionIds.length
    && !delta.projects && !delta.workspaces && !delta.events;
  if (unchanged) return held;
  const changed = new Map(delta.sessions.map(session => [session.id, session]));
  const removed = new Set(delta.removedSessionIds);
  const sessions = [];
  for (const session of held.sessions) {
    if (removed.has(session.id)) continue;
    const next = changed.get(session.id);
    sessions.push(next ?? session);
    if (next) changed.delete(session.id);
  }
  for (const session of delta.sessions) if (changed.has(session.id)) sessions.push(session);
  return {
    projects: delta.projects ?? held.projects,
    workspaces: delta.workspaces ?? held.workspaces,
    sessions,
    events: delta.events ?? held.events,
  };
}

const KEPT = 4;

export type AppStateReader = () => Promise<BridgeState>;

export function createAppStateReader(
  readDelta: (since: string | undefined) => Promise<AppStateDelta>,
  readWhole: () => Promise<BridgeState>,
  isMissingMethod: (error: unknown) => boolean,
): AppStateReader {
  const kept = new Map<string, BridgeState>();
  let latest: string | undefined;
  let unsupported = false;
  const remember = (revision: string, state: BridgeState) => {
    kept.delete(revision);
    kept.set(revision, state);
    while (kept.size > KEPT) kept.delete(kept.keys().next().value as string);
    latest = revision;
  };
  return async () => {
    if (unsupported) return readWhole();
    let delta: AppStateDelta;
    try {
      delta = await readDelta(latest);
    } catch (error) {
      if (!isMissingMethod(error)) throw error;
      unsupported = true;
      return readWhole();
    }
    let held = delta.since ? kept.get(delta.since) : undefined;
    if (!delta.full && !held) {
      delta = await readDelta(undefined);
      held = undefined;
    }
    const state = applyAppStateDelta(held, delta);
    remember(delta.revision, state);
    return state;
  };
}
