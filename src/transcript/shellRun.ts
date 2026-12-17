/**
 * The person's own `!` commands: the composer's shell mode and the card a run
 * leaves in the chat.
 *
 * A run is recorded as the same `command.*` lifecycle an agent's shell call
 * uses, marked `origin: "person"` by core (`shell_command.rs`). The mark is
 * what keeps it out of the agent's tool group: it is something the person
 * did, between turns or during one, and it reads as its own card.
 */

import type { ConversationItem } from "./item";

/** Whether a row is a command the person ran from the composer. */
export function isShellRunItem(item: Pick<ConversationItem, "type" | "data">): boolean {
  return item.type === "activity" && item.data.origin === "person";
}

/**
 * The command a composer draft runs, when it is in shell mode: the text after
 * a leading `!`, trimmed ("" for a bare `!`). Null when the draft is a
 * message.
 */
export function shellCommand(draft: string): string | null {
  const text = draft.trimStart();
  return text.startsWith("!") ? text.slice(1).trim() : null;
}

/** How a run ended, as its card says it. */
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

/** A run row read for its card. Output streams into the row's text and the
 *  completed event's `aggregatedOutput` replaces it. */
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

/** A run's duration the way a terminal prompt reports one: 0.4s, 12s, 2m 05s. */
export function shellDuration(ms: number): string {
  if (ms < 10_000) return `${(Math.max(0, ms) / 1000).toFixed(1)}s`;
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  return `${Math.floor(seconds / 60)}m ${String(seconds % 60).padStart(2, "0")}s`;
}

/** A folder named by its last part, for "Runs in harness". */
export function folderName(path: string | null | undefined): string | undefined {
  const name = path?.split(/[\\/]+/).filter(Boolean).pop();
  return name || undefined;
}
