import type { AppStateDelta, AppStateWindow } from "./protocol/generated/protocol";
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

/** A windowed read's document and what the window left out. `window` is null
 *  when the document holds every chat: a host from before windows. */
export type WindowedAppState = { state: BridgeState; window: AppStateWindow | null };

export type AppStateWindowReader = (settledLimit: number) => Promise<WindowedAppState>;

/** Runs one read at a time, so an older document never lands after a newer
 *  one. Calls made during a read share the read that follows it, which sees
 *  everything that happened before they were made. */
function oneAtATime<A, T>(readOnce: (arg: A) => Promise<T>): (arg: A) => Promise<T> {
  let running: Promise<T> | undefined;
  let queued: Promise<T> | undefined;
  let queuedArg: A;
  const run = (arg: A): Promise<T> => {
    queued = undefined;
    const read = readOnce(arg);
    running = read;
    const clear = () => { if (running === read) running = undefined; };
    read.then(clear, clear);
    return read;
  };
  return arg => {
    queuedArg = arg;
    if (queued) return queued;
    if (!running) return run(arg);
    const next = () => run(queuedArg);
    queued = running.then(next, next);
    return queued;
  };
}

/** Applies each answer to the document it names, reading whole when that
 *  document is no longer held. */
function deltaChain(readDelta: (since: string | undefined) => Promise<AppStateDelta>) {
  const kept = new Map<string, WindowedAppState>();
  let latest: string | undefined;
  const remember = (revision: string, held: WindowedAppState) => {
    kept.delete(revision);
    kept.set(revision, held);
    while (kept.size > KEPT) kept.delete(kept.keys().next().value as string);
    latest = revision;
  };
  return {
    forget() {
      kept.clear();
      latest = undefined;
    },
    async read(): Promise<WindowedAppState> {
      let delta = await readDelta(latest);
      let held = delta.since ? kept.get(delta.since) : undefined;
      if (!delta.full && !held) {
        // The document this change applies to is gone from here (it can only
        // be when many reads overlapped): read it whole.
        delta = await readDelta(undefined);
        held = undefined;
      }
      const next = { state: applyAppStateDelta(held?.state, delta), window: delta.window ?? null };
      remember(delta.revision, next);
      return next;
    },
  };
}

/**
 * Reads the app state as changes since the last document this client holds.
 *
 * `readDelta` asks the host for a change since a revision; `readWhole` is the
 * plain read, used for good once the host turns out not to have the delta
 * method (a daemon from before it). `isMissingMethod` tells that rejection
 * apart from every other failure, which is passed on.
 */
export function createAppStateReader(
  readDelta: (since: string | undefined) => Promise<AppStateDelta>,
  readWhole: () => Promise<BridgeState>,
  isMissingMethod: (error: unknown) => boolean,
): AppStateReader {
  const chain = deltaChain(readDelta);
  let unsupported = false;
  const read = oneAtATime(async (): Promise<BridgeState> => {
    if (unsupported) return readWhole();
    try {
      return (await chain.read()).state;
    } catch (error) {
      if (!isMissingMethod(error)) throw error;
      unsupported = true;
      return readWhole();
    }
  });
  return () => read(undefined);
}

/**
 * Reads a window of the app state (`settledLimit` on
 * `state/get_app_state_delta`) as changes since the last one this client
 * holds. Each limit is its own series on the host, so a read with a new limit
 * starts from a whole document.
 */
export function createAppStateWindowReader(
  readDelta: (since: string | undefined, settledLimit: number) => Promise<AppStateDelta>,
): AppStateWindowReader {
  let limit: number | undefined;
  const chain = deltaChain(since => readDelta(since, limit as number));
  return oneAtATime(async (settledLimit: number) => {
    if (settledLimit !== limit) {
      chain.forget();
      limit = settledLimit;
    }
    return chain.read();
  });
}
