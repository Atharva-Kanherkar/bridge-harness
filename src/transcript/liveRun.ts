/**
 * A stretch of work as one row, and which row speaks for the turn right now.
 *
 * `groupItems` decides what belongs to a run of tool calls. This folds the
 * thoughts standing beside a run into it, so thinking, acting and thinking
 * again is one row from its first thought to its finished line, and names the
 * one row that is live. Everything else on screen is either settled or a card
 * with its own state, so a running turn never announces itself twice.
 *
 * Pure and React-free, so the rules are testable as data.
 */

import { isToolItem, toolCallDisplay, type ConversationItem, type Rendered } from "../conversation";
import { isToolLive } from "./toolCall";

type Entry = Extract<Rendered, { kind: "item" }>;
type Run = Extract<Rendered, { kind: "group" }>;

function isThought(entry: Rendered): entry is Entry & { item: { type: "reasoning" } } {
  return entry.kind === "item" && entry.item.type === "reasoning";
}

/**
 * The transcript's rows with each run's thoughts inside it.
 *
 * A run goes by the key of whatever opened it, a thought or a call, so the row
 * keeps its place when the first tool call arrives. A plan ends a run that has
 * only thought so far. After tool work it is held below the run, and a thought
 * that follows it still belongs to the run: the next call would pull both in.
 * With thinking hidden, thoughts leave no row and no step.
 */
export function joinRuns(entries: readonly Rendered[], showThinking: boolean): Rendered[] {
  const out: Rendered[] = [];
  let lead: Entry | undefined;
  let run: { at: number; turn: number | undefined; owned: boolean } | undefined;
  const closeLead = () => {
    if (lead) out.push({ kind: "group", key: lead.key, items: [lead.item] });
    lead = undefined;
  };
  for (const entry of entries) {
    if (isThought(entry)) {
      if (!showThinking) continue;
      if (run && run.turn === entry.item.turn) {
        const held = out[run.at] as Run;
        if (run.owned) held.items.push(entry.item);
        else out[run.at] = { ...held, items: [...held.items, entry.item] };
        run.owned = true;
      } else {
        closeLead();
        run = undefined;
        lead = entry;
      }
      continue;
    }
    if (entry.kind === "group") {
      const turn = entry.items.at(-1)?.turn;
      const steps = showThinking ? entry.items : entry.items.filter(item => item.type !== "reasoning");
      const opens = lead?.item.turn === turn ? lead : undefined;
      if (opens) lead = undefined;
      closeLead();
      run = { at: out.length, turn, owned: !!opens || steps !== entry.items };
      out.push(opens ? { kind: "group", key: opens.key, items: [opens.item, ...steps] }
        : steps === entry.items ? entry : { ...entry, items: steps });
      continue;
    }
    closeLead();
    if (!(entry.kind === "item" && entry.item.type === "plan")) run = undefined;
    out.push(entry);
  }
  closeLead();
  return out;
}

/** The newest run and how far it had got: what tells work that settled from work that went on. */
export function lastRunMark(entries: readonly Rendered[]): string | undefined {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index];
    if (entry.kind === "group") return `${entry.key}:${entry.items.length}`;
  }
  return undefined;
}

export interface LiveRunOptions {
  /** The turn that is running. */
  turn: number;
  /** The agent is between steps or in one, so the last run is still open. */
  working: boolean;
  /** `lastRunMark` from when the chat was last at rest: that run has finished. */
  settledRun?: string | undefined;
  runtimeActive: boolean;
}

/** Rows that say nothing yet, or stand under the run they belong to. */
function passesThrough(item: ConversationItem): boolean {
  return item.type === "plan" || (item.type === "message" && item.role !== "user" && !item.text.trim());
}

/**
 * The key of the one row that is live, if a run is what the turn is doing.
 *
 * The run at the foot of the turn stays live through the gaps between its
 * steps. Words, a card or an error under it end it; a call still running above
 * them keeps its run live. Background work is not the turn's, so it never is.
 */
export function liveRunKey(entries: readonly Rendered[], { turn, working, settledRun, runtimeActive }: LiveRunOptions): string | undefined {
  let trailing = working;
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index];
    if (entry.kind === "raw-group") continue;
    if ((entry.kind === "group" ? entry.items.at(-1)?.turn : entry.item.turn) !== turn) return undefined;
    if (entry.kind === "group") {
      if (trailing && `${entry.key}:${entry.items.length}` !== settledRun) return entry.key;
      if (entry.items.some(item => {
        if (!isToolItem(item)) return false;
        const call = toolCallDisplay(item);
        return !call.background && isToolLive(call, true, runtimeActive);
      })) return entry.key;
      trailing = false;
    } else if (!passesThrough(entry.item)) {
      trailing = false;
    }
  }
  return undefined;
}

/** Whether the turn's last row is a card still being written, which draws its own placeholder. */
export function endsOnUnfinishedCard(entries: readonly Rendered[], turn: number): boolean {
  const last = entries.at(-1);
  return last?.kind === "item" && last.item.turn === turn && isToolItem(last.item) && toolCallDisplay(last.item).status === "running";
}

/** The agent's words when they are the last thing in the turn, as a mark that moves while they are written. */
export function replyMark(entries: readonly Rendered[], turn: number): string | undefined {
  const last = entries.at(-1);
  if (last?.kind !== "item" || last.item.turn !== turn) return undefined;
  const { item } = last;
  if (item.type !== "message" || item.role === "user" || !item.text.trim()) return undefined;
  return `${last.key}:${item.text.length}:${item.status ?? ""}`;
}

/** Runs the turn ended on with an error, by key. */
export function failedRuns(entries: readonly Rendered[]): Set<string> {
  const failed = new Set<string>();
  entries.forEach((entry, index) => {
    const next = entries[index + 1];
    if (entry.kind === "group" && next?.kind === "item" && next.item.type === "error" && next.item.status !== "retrying" && next.item.status !== "degraded"
      && next.item.turn === entry.items.at(-1)?.turn) failed.add(entry.key);
  });
  return failed;
}
