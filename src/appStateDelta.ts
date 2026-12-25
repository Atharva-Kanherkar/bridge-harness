import type { AppStateDelta } from "./protocol/generated/protocol";
import type { BridgeState } from "./types";

/**
 * The app state after `delta`, applied to `held`, the document at
 * `delta.since`. Follows the wire contract (`AppStateDelta`): changed
 * sessions replace theirs in place, new ones are appended in order, removed
 * ids drop out, and a present list replaces its own. Sessions that did not
 * change keep their object, so memoized views of them stay valid.
 */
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
  // What is left was not held: new sessions, in the order the host sent them.
  for (const session of delta.sessions) if (changed.has(session.id)) sessions.push(session);
  return {
    projects: delta.projects ?? held.projects,
    workspaces: delta.workspaces ?? held.workspaces,
    sessions,
    events: delta.events ?? held.events,
  };
}

/** Documents kept by revision. A read applies to the one it names, so two
 *  reads in flight at once never apply to each other's answer. */
const KEPT = 4;

export type AppStateReader = () => Promise<BridgeState>;

/**
 * Reads the app state as changes since the last document this client holds.
 *
 * `readDelta` asks the host for a change since a revision; `readWhole` is the
 * plain read, used for good once the host turns out not to have the delta
 * method (a daemon from before it). `isMissingMethod` tells that rejection
 * apart from every other failure, which is passed on.
 *
 * One read runs at a time, so an older document never lands after a newer
 * one. Calls made during a read share the read that follows it, which sees
 * everything that happened before they were made.
 */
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
  const readOnce = async (): Promise<BridgeState> => {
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
      // The document this change applies to is gone from here (it can only
      // be when many reads overlapped): read it whole.
      delta = await readDelta(undefined);
      held = undefined;
    }
    const state = applyAppStateDelta(held, delta);
    remember(delta.revision, state);
    return state;
  };
  let running: Promise<BridgeState> | undefined;
  let queued: Promise<BridgeState> | undefined;
  const run = (): Promise<BridgeState> => {
    queued = undefined;
    const read = readOnce();
    running = read;
    const clear = () => { if (running === read) running = undefined; };
    read.then(clear, clear);
    return read;
  };
  return () => {
    if (queued) return queued;
    if (!running) return run();
    queued = running.then(run, run);
    return queued;
  };
}
