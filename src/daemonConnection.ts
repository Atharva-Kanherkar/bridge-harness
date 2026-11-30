// Whether the app can reach Bridge's background service (the daemon).
//
// The desktop host and the browser client both retry on their own and tell the
// frontend nothing, so this small store is where the two ways of learning the
// state meet. `api.ts` feeds it; `DaemonConnectionBanner` reads it through
// `useSyncExternalStore`. It never changes how a connection is made.

import { isDaemonUnreachable } from "./errors";
import type { WebDaemonStatus } from "./webDaemon";

export type DaemonConnection = "connected" | "reconnecting" | "refused";

let state: DaemonConnection = "connected";
const listeners = new Set<() => void>();

const set = (next: DaemonConnection) => {
  if (state === next) return;
  state = next;
  for (const listener of [...listeners]) listener();
};

export const getDaemonConnection = (): DaemonConnection => state;

export function subscribeDaemonConnection(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** A call failed. Only an "unreachable" failure counts; any other error means the daemon answered. */
export function reportDaemonCallFailure(error: unknown): void {
  if (isDaemonUnreachable(error)) set("reconnecting");
}

/** A call was answered, so the link is up. */
export function reportDaemonCallSuccess(): void {
  set("connected");
}

/** The host re-attached and sent its reconciliation events, so the link is up. */
export function reportDaemonReattached(): void {
  set("connected");
}

/** The browser client's own status. `connecting` (first load) changes nothing. */
export function reportWebDaemonStatus(status: WebDaemonStatus): void {
  if (status.state === "reconnecting") set("reconnecting");
  else if (status.state === "refused") set("refused");
  else if (status.state === "attached") set("connected");
}

/** Back to the starting state; tests only. */
export function resetDaemonConnection(): void {
  state = "connected";
  listeners.clear();
}
