import { delegationChildSessionId, delegationFacet, sameItem, sameItems, type ConversationItem } from "../conversation";
import type { Session, WorkerRuntimeRecord } from "../types";
import { useNow } from "../useNow";
import { agentName, agentTopic } from "./agentIdentity";
import { workerStatus, type WorkerTone } from "./workerStatus";

export type WorkerState = "working" | "needs-you" | "done" | "failed" | "stopped";

export const WORKER_STATES: readonly WorkerState[] = ["working", "needs-you", "done", "failed", "stopped"];

export const WORKER_STATE_WORDS: Record<WorkerState, string> = {
  working: "working",
  "needs-you": "needs you",
  done: "done",
  failed: "failed",
  stopped: "stopped",
};

export const WORKER_STATE_TEXT: Record<WorkerState, string> = {
  working: "text-info",
  "needs-you": "text-warning",
  done: "text-success",
  failed: "text-destructive",
  stopped: "text-muted-foreground",
};

export function isLiveState(state: WorkerState): boolean {
  return state === "working" || state === "needs-you";
}

export function stateOfTone(tone: WorkerTone): WorkerState {
  switch (tone) {
    case "working": return "working";
    case "waiting":
    case "attention": return "needs-you";
    case "warm":
    case "done": return "done";
    case "failed":
    case "stalled": return "failed";
    case "idle": return "stopped";
  }
}

export type FanOut = {
  key: string;
  turn: number;
  members: ConversationItem[];
};

export type FanOuts = {
  byHead: Map<string, FanOut>;
  absorbed: Set<string>;
  blocked: Map<string, ConversationItem>;
};

export function isQuietWorkerRow(item: ConversationItem): boolean {
  if (!isBridgeWorkerRow(item)) return false;
  const facet = delegationFacet(item);
  if (facet === "spawn") return true;
  return facet === "result" && typeof item.data.failureCause !== "string";
}

function isBridgeWorkerRow(item: ConversationItem): boolean {
  return item.type === "delegation" && !!delegationChildSessionId(item) && item.data.harnessSubagent !== true;
}

function isWorkerRow(item: ConversationItem): boolean {
  if (!isBridgeWorkerRow(item)) return false;
  const facet = delegationFacet(item);
  return facet === "spawn" || facet === "result";
}

export function groupFanOuts(items: readonly ConversationItem[]): FanOuts {
  const byHead = new Map<string, FanOut>();
  const absorbed = new Set<string>();
  const blocked = new Map<string, ConversationItem>();
  let open: FanOut | null = null;
  for (const item of items) {
    if (item.type === "delegation" && delegationFacet(item) === "blocked") {
      const child = delegationChildSessionId(item);
      if (child) blocked.set(child, item);
    }
    if (isWorkerRow(item)) {
      if (open && open.turn === item.turn) {
        open.members.push(item);
      } else {
        open = { key: item.key, turn: item.turn, members: [item] };
        byHead.set(item.key, open);
      }
      continue;
    }
    if (item.type !== "delegation") open = null;
  }
  for (const fanOut of byHead.values()) {
    for (const member of fanOut.members) {
      if (member.key !== fanOut.key && isQuietWorkerRow(member)) absorbed.add(member.key);
    }
  }
  return { byHead, absorbed, blocked };
}

export function sameFanOuts(left: FanOuts, right: FanOuts): boolean {
  if (left === right) return true;
  if (left.byHead.size !== right.byHead.size || left.absorbed.size !== right.absorbed.size || left.blocked.size !== right.blocked.size) return false;
  for (const [key, fanOut] of left.byHead) {
    const other = right.byHead.get(key);
    if (!other || other.turn !== fanOut.turn || !sameItems(fanOut.members, other.members)) return false;
  }
  for (const key of left.absorbed) if (!right.absorbed.has(key)) return false;
  for (const [child, item] of left.blocked) {
    const other = right.blocked.get(child);
    if (!other || !sameItem(item, other)) return false;
  }
  return true;
}

export type WorkerLookup = {
  sessions?: readonly Session[];
  runtimes?: readonly WorkerRuntimeRecord[];
};

export type FanOutWorker = {
  childSessionId: string;
  item: ConversationItem;
  name: string;
  harness?: string;
  state: WorkerState;
  startedAt?: number;
  endedAt?: number;
};

function epoch(value: string | null | undefined): number | undefined {
  if (!value) return undefined;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function transcriptState(item: ConversationItem, blocked?: ConversationItem): WorkerState {
  if ("delivered" in item.data) {
    const status = typeof item.data.status === "string" ? item.data.status : "";
    if (typeof item.data.failureCause === "string" || status === "failed") return "failed";
    if (status === "protocol_invalid" || status === "blocked" || status === "needs_delegation") return "needs-you";
    if (status === "cancelled") return "stopped";
    return "done";
  }
  if (blocked?.data.childBlocked === true) return "needs-you";
  return "working";
}

export function fanOutWorkers(fanOut: FanOut, blocked: ReadonlyMap<string, ConversationItem>, lookup: WorkerLookup = {}): FanOutWorker[] {
  return fanOut.members.flatMap(item => {
    const childSessionId = delegationChildSessionId(item);
    if (!childSessionId) return [];
    const session = lookup.sessions?.find(candidate => candidate.id === childSessionId);
    const runtime = lookup.runtimes?.find(candidate => candidate.sessionId === childSessionId);
    const settledHere = "delivered" in item.data;
    const state = !settledHere && session && runtime
      ? stateOfTone(workerStatus(session, runtime).tone)
      : transcriptState(item, blocked.get(childSessionId));
    const reported = runtime?.resultStatus === "reported" ? runtime.updatedAt : undefined;
    const dataHarness = typeof item.data.harness === "string" ? item.data.harness : undefined;
    return [{
      childSessionId,
      item,
      name: (session && agentTopic(session)) ?? agentName(childSessionId),
      harness: session?.harness ?? dataHarness,
      state,
      startedAt: epoch(session?.startedAt) ?? epoch(item.createdAt),
      endedAt: isLiveState(state) ? undefined : epoch(session?.endedAt) ?? epoch(reported),
    }];
  });
}

export type FanOutSummary = {
  total: number;
  counts: Record<WorkerState, number>;
  waiting: FanOutWorker[];
  marks: FanOutWorker[];
  overflow: number;
  live: boolean;
  startedAt?: number;
  settledAt?: number;
};

export const MAX_FAN_OUT_MARKS = 3;

export function summarizeFanOut(workers: readonly FanOutWorker[]): FanOutSummary {
  const counts = Object.fromEntries(WORKER_STATES.map(state => [state, 0])) as Record<WorkerState, number>;
  for (const worker of workers) counts[worker.state] += 1;
  const waiting = workers.filter(worker => isLiveState(worker.state));
  const starts = workers.flatMap(worker => worker.startedAt === undefined ? [] : [worker.startedAt]);
  const ends = workers.flatMap(worker => worker.endedAt === undefined ? [] : [worker.endedAt]);
  const live = waiting.length > 0;
  return {
    total: workers.length,
    counts,
    waiting,
    marks: workers.slice(0, MAX_FAN_OUT_MARKS),
    overflow: Math.max(0, workers.length - MAX_FAN_OUT_MARKS),
    live,
    startedAt: starts.length ? Math.min(...starts) : undefined,
    settledAt: !live && ends.length ? Math.max(...ends) : undefined,
  };
}

export function fanOutCountParts(counts: Record<WorkerState, number>): Array<{ state: WorkerState; text: string }> {
  return WORKER_STATES.filter(state => counts[state] > 0).map(state => ({ state, text: `${counts[state]} ${WORKER_STATE_WORDS[state]}` }));
}

export function formatWorkerClock(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = String(total % 60).padStart(2, "0");
  return hours ? `${hours}:${String(minutes).padStart(2, "0")}:${seconds}` : `${minutes}:${seconds}`;
}

export function fanOutElapsed(summary: Pick<FanOutSummary, "startedAt" | "settledAt" | "live">, now: number): number | undefined {
  if (summary.startedAt === undefined) return undefined;
  if (summary.live) return now - summary.startedAt;
  return summary.settledAt === undefined ? undefined : summary.settledAt - summary.startedAt;
}

export function sentenceCase(label: string): string {
  const lower = label.toLowerCase();
  return lower.charAt(0).toUpperCase() + lower.slice(1);
}

export function useTickingNow(active: boolean): number {
  return useNow(active ? 1000 : null);
}
