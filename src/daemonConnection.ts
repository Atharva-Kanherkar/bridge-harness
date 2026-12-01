// Whether the app can reach Bridge's background service (the daemon).
//
// The desktop host and the browser client both retry on their own and tell the
// frontend nothing, so this small store is where the two ways of learning the
// state meet. `api.ts` feeds it; `DaemonConnectionBanner` reads it through
// `useSyncExternalStore`. It never changes how a connection is made.
//
// What raises it: on the desktop, only a failure that carries one of the host's
// two link-down replies (`isDaemonLinkDown`); in a browser tab, the client's own
// status. Every other error leaves the state alone, because it means the daemon
// answered (a missing session, a provider fault) or says nothing certain about
// the link, and a banner that cries wolf is worse than none. What clears it: an
// answered call, a post-re-attach event, or an `attached` status. A refusal is
// final until the client attaches, since reconnecting cannot fix a bad link.

import { isDaemonLinkDown } from "./errors";
import type { WebDaemonStatus } from "./webDaemon";

export type DaemonConnection = "connected" | "reconnecting" | "refused";
export type DaemonRefusal = "unauthorized" | "incompatible_protocol";

let state: DaemonConnection = "connected";
let refusal: DaemonRefusal | null = null;
/** Bumped by every piece of evidence that the link is up, so a call that began
 * earlier cannot report "unreachable" over it. */
let evidence = 0;
/** Counts each return to `connected`, so the banner can note a recovery once. */
let recoveries = 0;
const listeners = new Set<() => void>();

const notify = () => {
  for (const listener of [...listeners]) {
    // One broken subscriber must not reject the call that reported, nor starve the rest.
    try { listener(); } catch { /* ignored */ }
  }
};

const set = (next: DaemonConnection, nextRefusal: DaemonRefusal | null = null) => {
  if (state === next && refusal === nextRefusal) return;
  if (next === "connected") recoveries += 1;
  state = next;
  refusal = nextRefusal;
  notify();
};

export const getDaemonConnection = (): DaemonConnection => state;
export const getDaemonRecoveries = (): number => recoveries;
export const getDaemonRefusal =(): DaemonRefusal | null => refusal;

export function subscribeDaemonConnection(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** Stamp a call when it starts; pass the stamp to `reportDaemonCallFailure`. */
export const daemonCallStamp = (): number => evidence;

/** A call failed. Only a link-down failure counts, and not one from a call that began before newer evidence. */
export function reportDaemonCallFailure(error: unknown, stamp: number = evidence): void {
  if (state === "refused" || stamp < evidence || !isDaemonLinkDown(error)) return;
  set("reconnecting");
}

/** A call was answered, so the link is up. */
export function reportDaemonCallSuccess(): void {
  evidence += 1;
  if (state !== "refused") set("connected");
}

/** The host re-attached and sent its reconciliation events, so the link is up. */
export function reportDaemonReattached(): void {
  reportDaemonCallSuccess();
}

/** The browser client's own status. `connecting` (first load) changes nothing. */
export function reportWebDaemonStatus(status: WebDaemonStatus): void {
  if (status.state === "refused") set("refused", status.cause);
  else if (status.state === "attached") { evidence += 1; set("connected"); }
  else if (status.state === "reconnecting" && state !== "refused") set("reconnecting");
}

/** Back to the starting state; tests only. */
export function resetDaemonConnection(): void {
  state = "connected";
  refusal = null;
  evidence = 0;
  recoveries = 0;
  listeners.clear();
}
