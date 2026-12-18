import { readWireKind } from "./transcript/wire";
import type { AgentEvent } from "./types";

export type LatencyFlow = "new_chat" | "send";
export type LatencyStep = { name: string; atMs: number };
type Reporter = (sessionId: string, flow: LatencyFlow, steps: LatencyStep[]) => void;

export interface SendFlight {
  flow: LatencyFlow;
  started: number;
  steps: LatencyStep[];
  sessionId?: string;
  submitted: boolean;
  outputSeen: boolean;
  frameSeen: boolean;
  done: boolean;
}

const ABANDON_AFTER_MS = 10 * 60_000;
const OUTPUT_KINDS = new Set([
  "message.delta", "reasoning.delta", "reasoning.started", "message.started",
  "tool.started", "command.started", "file_change.started", "message.completed",
]);

const bySession = new Map<string, SendFlight>();
let reporter: Reporter | undefined;
let nextFrame: (callback: () => void) => void = callback => {
  if (typeof requestAnimationFrame === "function") requestAnimationFrame(callback);
  else setTimeout(callback, 0);
};

export function setLatencyReporter(next: Reporter | undefined): void { reporter = next; }
export function setLatencyFrameScheduler(next: (callback: () => void) => void): void { nextFrame = next; }

function flight(flow: LatencyFlow, now: number): SendFlight {
  return { flow, started: now, steps: [], submitted: false, outputSeen: false, frameSeen: false, done: false };
}

export function beginNewChat(now = performance.now()): SendFlight {
  return flight("new_chat", now);
}

export function bindNewChat(target: SendFlight, sessionId: string): void {
  target.sessionId = sessionId;
  bySession.set(sessionId, target);
}

export function beginSend(sessionId: string, now = performance.now()): SendFlight {
  const created = bySession.get(sessionId);
  if (created && created.flow === "new_chat" && !created.submitted && !created.done) return created;
  const next = flight("send", now);
  next.sessionId = sessionId;
  bySession.set(sessionId, next);
  return next;
}

export function markFlight(target: SendFlight, name: string, now = performance.now()): void {
  if (target.done || target.steps.some(step => step.name === name)) return;
  target.steps.push({ name, atMs: Math.max(0, Math.round(now - target.started)) });
}

export function markSubmitted(target: SendFlight, now = performance.now()): void {
  markFlight(target, "submit_sent", now);
  target.submitted = true;
}

export function abandonFlight(target: SendFlight): void {
  target.done = true;
  if (target.sessionId && bySession.get(target.sessionId) === target) bySession.delete(target.sessionId);
}

function finish(target: SendFlight): void {
  if (target.done || !target.sessionId) return;
  target.done = true;
  if (bySession.get(target.sessionId) === target) bySession.delete(target.sessionId);
  reporter?.(target.sessionId, target.flow, target.steps);
}

export function observeSendLatency(event: AgentEvent, now = performance.now()): void {
  const target = bySession.get(event.sessionId);
  if (!target || !target.submitted || target.done) return;
  if (now - target.started > ABANDON_AFTER_MS) { abandonFlight(target); return; }
  if (!target.frameSeen) { target.frameSeen = true; markFlight(target, "first_frame", now); }
  if (target.outputSeen) return;
  const kind = readWireKind(event.kind);
  if (!OUTPUT_KINDS.has(kind) || event.role === "user") return;
  target.outputSeen = true;
  markFlight(target, "first_output_received", now);
  nextFrame(() => nextFrame(() => {
    markFlight(target, "first_output_painted");
    finish(target);
  }));
}
