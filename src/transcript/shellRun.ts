import type { ConversationItem } from "./item";

export function isShellRunItem(item: Pick<ConversationItem, "type" | "data">): boolean {
  return item.type === "activity" && item.data.origin === "person";
}

export function shellCommand(draft: string): string | null {
  const text = draft.trimStart();
  return text.startsWith("!") ? text.slice(1).trim() : null;
}

export type ShellRunState = "running" | "succeeded" | "failed" | "stopped" | "timed-out";

export interface ShellRunView {
  itemId?: string;
  command: string;
  cwd?: string;
  state: ShellRunState;
  exitCode?: number;
  durationMs?: number;
  output: string;
  truncated: boolean;
}

function text(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function count(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

export function shellRunView(item: ConversationItem): ShellRunView {
  const data = item.data;
  const completed = data.phase === "completed" || (item.status !== undefined && item.status !== "inProgress");
  const state: ShellRunState = !completed ? "running"
    : data.stopped === true ? "stopped"
    : data.timedOut === true ? "timed-out"
    : item.status === "completed" ? "succeeded"
    : "failed";
  return {
    itemId: item.itemId ?? text(data.itemId),
    command: text(data.command) ?? item.title ?? "",
    cwd: text(data.cwd),
    state,
    exitCode: count(data.exitCode),
    durationMs: count(data.durationMs),
    output: text(data.aggregatedOutput) ?? item.text,
    truncated: data.truncated === true,
  };
}

export function shellDuration(ms: number): string {
  if (ms < 10_000) return `${(Math.max(0, ms) / 1000).toFixed(1)}s`;
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  return `${Math.floor(seconds / 60)}m ${String(seconds % 60).padStart(2, "0")}s`;
}

export function folderName(path: string | null | undefined): string | undefined {
  const name = path?.split(/[\\/]+/).filter(Boolean).pop();
  return name || undefined;
}
