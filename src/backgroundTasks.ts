import { toolCallDisplay, type ConversationItem } from "./conversation";

export type BackgroundTaskKind = "running" | "watching";

export interface BackgroundTaskView {
  key: string;
  itemId?: string;
  kind: BackgroundTaskKind;
  label: string;
  command?: string;
  elapsedMs?: number;
  detail?: string;
  outputTail: string[];
  logFiles: string[];
  stopFailure?: { reason: string; at: string };
}

const GENERIC_TITLES = /^(bash|shell|monitor|task|command|terminal|local_bash|background update)$/i;
const TAIL_LINES = 6;

export function redirectTargets(command?: string): string[] {
  if (!command) return [];
  const files = new Set<string>();
  for (const match of command.matchAll(/(?:^|[\s;(|])[0-9&]?>>?\s*([^\s;&|()<>]+)/g)) {
    const path = match[1].replace(/^["']|["']$/g, "");
    if (path && path !== "/dev/null") files.add(path);
  }
  return [...files];
}

const baseName = (path: string) => path.split("/").filter(Boolean).at(-1) ?? path;

export function formatElapsed(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${String(seconds % 60).padStart(2, "0")}s`;
  return `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, "0")}m`;
}

export const backgroundTaskKey = (item: ConversationItem) => toolCallDisplay(item).sourceCallId ?? item.identity ?? item.key;

export function describeBackgroundTask(item: ConversationItem, now: number): BackgroundTaskView {
  const call = toolCallDisplay(item);
  const title = item.title?.trim();
  const label = (title && !GENERIC_TITLES.test(title) ? title : undefined)
    ?? call.intent ?? call.target ?? call.command ?? "Background task";
  const started = item.createdAt ? Date.parse(item.createdAt) : Number.NaN;
  const outputTail = (call.output ?? "").split("\n").map(line => line.trimEnd()).filter(line => line.trim()).slice(-TAIL_LINES);
  const logFiles = redirectTargets(call.command).map(baseName);
  const news = call.progress ?? outputTail.at(-1) ?? (logFiles.length ? `Writing to ${logFiles.at(-1)}` : undefined);
  return {
    key: backgroundTaskKey(item),
    itemId: item.itemId,
    kind: call.passive ? "watching" : "running",
    label,
    command: call.command,
    elapsedMs: Number.isFinite(started) ? Math.max(0, now - started) : call.durationMs,
    detail: news && news !== label ? news : undefined,
    outputTail,
    logFiles,
    ...(call.stopError ? { stopFailure: { reason: call.stopError, at: call.stopFailedAt ?? "" } } : {}),
  };
}

export type BackgroundOutcome = "done" | "failed" | "stopped";

export function backgroundOutcome(item: ConversationItem): BackgroundOutcome | undefined {
  const call = toolCallDisplay(item);
  if (call.status === "running") return undefined;
  if (item.status === "stopped") return "stopped";
  if (call.status === "failed" || (call.exitCode !== undefined && call.exitCode !== 0)) return "failed";
  return call.status === "completed" && !call.statusLabel ? "done" : undefined;
}

export type BackgroundWork = {
  scope: string;
  items: ConversationItem[];
  signature: string;
  outcomeOf: (key: string) => BackgroundOutcome | undefined;
};

export type BackgroundWorkStore = {
  publish: (work: BackgroundWork) => void;
  read: () => BackgroundWork | null;
  subscribe: (listener: () => void) => () => void;
};

export function createBackgroundWorkStore(): BackgroundWorkStore {
  let current: BackgroundWork | null = null;
  const listeners = new Set<() => void>();
  return {
    publish(work) {
      const changed = !current || current.scope !== work.scope || current.signature !== work.signature;
      if (!changed && current) { current.outcomeOf = work.outcomeOf; return; }
      current = { ...work };
      for (const listener of listeners) listener();
    },
    read: () => current,
    subscribe(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
}

export const backgroundWork = createBackgroundWorkStore();
