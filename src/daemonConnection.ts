import { isDaemonLinkDown } from "./errors";
import type { WebDaemonStatus } from "./webDaemon";

export type DaemonConnection = "connected" | "reconnecting" | "refused";
export type DaemonRefusal = "unauthorized" | "incompatible_protocol";

let state: DaemonConnection = "connected";
let refusal: DaemonRefusal | null = null;
let evidence = 0;
let recoveries = 0;
const listeners = new Set<() => void>();

const notify = () => {
  for (const listener of [...listeners]) {
    try { listener(); } catch { }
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

export const daemonCallStamp = (): number => evidence;

export function reportDaemonCallFailure(error: unknown, stamp: number = evidence): void {
  if (state === "refused" || stamp < evidence || !isDaemonLinkDown(error)) return;
  set("reconnecting");
}

export function reportDaemonCallSuccess(): void {
  evidence += 1;
  if (state !== "refused") set("connected");
}

export function reportDaemonReattached(): void {
  reportDaemonCallSuccess();
}

export function reportWebDaemonStatus(status: WebDaemonStatus): void {
  if (status.state === "refused") set("refused", status.cause);
  else if (status.state === "attached") { evidence += 1; set("connected"); }
  else if (status.state === "reconnecting" && state !== "refused") set("reconnecting");
}

export function resetDaemonConnection(): void {
  state = "connected";
  refusal = null;
  evidence = 0;
  recoveries = 0;
  listeners.clear();
}
