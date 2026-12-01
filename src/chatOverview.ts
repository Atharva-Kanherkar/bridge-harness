/**
 * The chat overview at the head of the dock's Work pane: where the chat runs,
 * its branch, its uncommitted changes, its latest checks, and one line per
 * turn. React-free, so every row's rule tests as data.
 *
 * Every row reads a fact Bridge already holds and hides when that fact is
 * absent. Nothing here estimates: a turn with no timed tool calls has no
 * duration, and a branch with no base comparison has no ahead/behind line.
 */

import { alignTurns, isToolItem, mergeConversationProjections, reduceConversation, toolCallDisplay, type ConversationItem } from "./conversation";
import { completionVerdict } from "./completionVerdict";
import { parseReplyPrompt } from "./replyTo";
import { turnChangesByTurn, type TurnChanges as TurnFileChanges } from "./turnChanges";
import { projectSessionConversationCached } from "./transcript/projectionCache";
import type { AgentEvent, BaseBranchDivergence, CompletionSummary, SessionEntry } from "./types";

export type OverviewTone = "passed" | "failed" | "waived" | "pending";

export type OverviewRow =
  | { kind: "where"; path: string; display: string; detail?: string }
  | { kind: "branch"; name: string; detail?: string }
  | { kind: "changes"; files: number; additions: number; deletions: number }
  | { kind: "checks"; tone: OverviewTone; label: string; detail?: string; verifiable?: boolean };

/** Files a turn's own edit calls touched. Counts are absent when no call reported any. */
export type TurnChanges = { files: number; additions?: number; deletions?: number };

export type TurnHistoryEntry = {
  turn: number;
  key: string;
  /** The first line of the prompt that opened the turn. */
  title: string;
  /** The prompt's forest entry, when it is durable: what a reveal scrolls to. */
  entryId?: string;
  /** The runtime that answered, as stamped on its rows. */
  harness?: string;
  /** Wall-clock span of the turn's tool calls, the same measure as "Worked for". */
  durationMs?: number;
  /** The turn still in flight. Its duration and changes are not final, so neither is shown. */
  live: boolean;
  /** Null when the turn edited nothing. */
  changes: TurnChanges | null;
};

export type ChatOverviewInput = {
  /** Where the chat's agent works: its own cwd, else its workspace checkout. */
  path?: string | null;
  projectName?: string;
  branch?: string | null;
  divergence?: BaseBranchDivergence | null;
  /** The workspace's uncommitted stats, or null when the chat has no repository. */
  changes?: { files: number; additions: number; deletions: number } | null;
  completion?: CompletionSummary | null;
  items: readonly ConversationItem[];
  turnActive: boolean;
  /** A worker's chat: the chat that started it verifies the branch, so this one never offers Verify. */
  worker?: boolean;
};

/** Why a worker's own chat has no Verify: its changes are checked from the chat that started it. */
export const WORKER_CHECKS_DETAIL = "Verified from the chat that started this worker";

export type ChatOverviewModel = {
  headline?: string;
  rows: OverviewRow[];
  turns: TurnHistoryEntry[];
};

/** The leaf directories identify a checkout; the ancestors rarely do. */
export function overviewPath(path: string): string {
  const parts = path.split("/").filter(Boolean);
  return parts.length > 3 ? `…/${parts.slice(-3).join("/")}` : path;
}

/** "2 ahead of origin/main", or nothing when the comparison is unavailable. */
export function divergencePhrase(divergence: BaseBranchDivergence | null | undefined): string | undefined {
  if (!divergence || divergence.unavailableReason || !divergence.baseRef) return undefined;
  const { ahead, behind, baseRef } = divergence;
  if (ahead > 0 && behind > 0) return `${ahead} ahead, ${behind} behind ${baseRef}`;
  if (ahead > 0) return `${ahead} ahead of ${baseRef}`;
  if (behind > 0) return `${behind} behind ${baseRef}`;
  return `Up to date with ${baseRef}`;
}

/** A check run settled one way or the other, read the way the transcript's check rows read it. */
function settledCheck(item: ConversationItem): "passed" | "failed" | undefined {
  const call = toolCallDisplay(item);
  if (!call.check || !call.command) return undefined;
  if (call.status === "failed" || (call.exitCode !== undefined && call.exitCode !== 0) || call.check.failures) return "failed";
  return call.status === "completed" ? "passed" : undefined;
}

/**
 * The latest verification result. Bridge's own completion proof wins; without
 * one, the newest settled test, build, typecheck or lint run in the chat.
 */
export function checksRow(completion: CompletionSummary | null | undefined, items: readonly ConversationItem[]): Extract<OverviewRow, { kind: "checks" }> | undefined {
  if (completion) {
    const verdict = completionVerdict(completion);
    const failing = completion.checks.find(check => check.required && check.status === "failed");
    const counts = `${completion.passedRequired} of ${completion.totalRequired} required checks passed`;
    return {
      kind: "checks",
      tone: verdict.tone,
      label: verdict.title,
      detail: failing ? `${failing.command || failing.checkId} failed · ${counts}` : counts,
    };
  }
  for (let index = items.length - 1; index >= 0; index--) {
    const item = items[index];
    if (!isToolItem(item)) continue;
    const outcome = settledCheck(item);
    if (!outcome) continue;
    const call = toolCallDisplay(item);
    return {
      kind: "checks",
      tone: outcome,
      label: call.command!,
      detail: [outcome === "passed" ? "Passed" : "Failed", call.check?.summary].filter(Boolean).join(" · "),
    };
  }
  return undefined;
}

/** The prompt's first line, whitespace folded. CSS truncates the rest. A
 *  reply is titled by the user's own words, not by the quote it carries. */
export function turnTitle(text: string): string {
  const words = parseReplyPrompt(text)?.text ?? text;
  const line = words.split("\n").map(part => part.trim()).find(Boolean) ?? "";
  return line.replace(/\s+/g, " ") || "Message with no text";
}

/** The transcript's own duration words, so a turn reads the same here as under "Worked for". */
export function formatTurnDuration(ms: number): string {
  const total = Math.max(1, Math.round(ms / 1000));
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  if (minutes >= 60) return `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, "0")}m`;
  if (minutes === 0) return `${seconds}s`;
  return `${minutes}m ${String(seconds).padStart(2, "0")}s`;
}

/**
 * One turn's changes as the overview counts them, read from the same per-turn
 * fold the transcript's changes card draws, so the two can never disagree.
 * Line counts nobody reported stay unknown rather than reading as zero.
 */
export function summarizeTurnChanges(changes: TurnFileChanges | undefined): TurnChanges | null {
  if (!changes || changes.files.length === 0) return null;
  const counted = changes.additions > 0 || changes.deletions > 0
    || changes.files.some(file => file.additions !== undefined || file.deletions !== undefined);
  return { files: changes.files.length, additions: counted ? changes.additions : undefined, deletions: counted ? changes.deletions : undefined };
}

/** Wall-clock the turn's tool calls occupied: the union's span, as "Worked for" measures it. */
function turnDuration(items: readonly ConversationItem[]): number | undefined {
  let start = Infinity;
  let end = -Infinity;
  for (const item of items) {
    if (!isToolItem(item)) continue;
    const at = item.createdAt ? Date.parse(item.createdAt) : NaN;
    if (!Number.isFinite(at)) continue;
    start = Math.min(start, at);
    end = Math.max(end, at + (toolCallDisplay(item).durationMs ?? 0));
  }
  const span = end - start;
  return Number.isFinite(span) && span > 0 ? span : undefined;
}

function isUserTurn(item: ConversationItem): boolean {
  return item.type === "message" && item.role === "user";
}

/**
 * One entry per turn the person opened, newest first. Rows before the first
 * prompt (turn 0) belong to no turn and are skipped.
 */
export function turnHistory(items: readonly ConversationItem[], turnActive: boolean, cwd?: string | null): TurnHistoryEntry[] {
  const byTurn = turnChangesByTurn(items, cwd);
  const turns = new Map<number, ConversationItem[]>();
  for (const item of items) {
    if (item.turn <= 0) continue;
    const rows = turns.get(item.turn);
    if (rows) rows.push(item);
    else turns.set(item.turn, [item]);
  }
  const last = Math.max(0, ...turns.keys());
  const entries: TurnHistoryEntry[] = [];
  for (const [turn, rows] of turns) {
    const prompt = rows.find(isUserTurn);
    if (!prompt) continue;
    const live = turnActive && turn === last;
    entries.push({
      turn,
      key: prompt.identity ?? prompt.key,
      title: turnTitle(prompt.text),
      entryId: prompt.entryId,
      harness: rows.find(row => !isUserTurn(row) && row.harness)?.harness,
      durationMs: live ? undefined : turnDuration(rows),
      live,
      changes: live ? null : summarizeTurnChanges(byTurn.get(turn)),
    });
  }
  return entries.sort((a, b) => b.turn - a.turn);
}

/** The chat's rows, durable and live merged and numbered by turn, the way the transcript sees them. */
export function chatConversationItems(entries: SessionEntry[] | undefined, activeLeafId: string | null, events: AgentEvent[]): ConversationItem[] {
  const durable = entries?.length ? projectSessionConversationCached(entries, activeLeafId) : [];
  return alignTurns(mergeConversationProjections(durable, reduceConversation(events)));
}

function headline(input: ChatOverviewInput, checks: OverviewRow | undefined): string | undefined {
  if (input.turnActive) return "Working";
  if (checks?.kind === "checks" && checks.tone === "failed") return "Checks failed";
  if (!input.changes) return undefined;
  return input.changes.files > 0 ? "Changes to review" : "No uncommitted changes";
}

export function chatOverview(input: ChatOverviewInput): ChatOverviewModel {
  const rows: OverviewRow[] = [];
  if (input.path) rows.push({ kind: "where", path: input.path, display: overviewPath(input.path), detail: input.projectName || undefined });
  const branch = input.divergence && !input.divergence.unavailableReason && input.divergence.branch ? input.divergence.branch : input.branch;
  if (branch) rows.push({ kind: "branch", name: branch, detail: divergencePhrase(input.divergence) });
  if (input.changes) rows.push({ kind: "changes", ...input.changes });
  // Something to verify: uncommitted edits, or commits the default branch
  // lacks. The count is the one the gate itself measures from, so a branch
  // pushed to its own remote copy still has something to verify.
  const changed = (input.changes?.files ?? 0) > 0
    || (!!input.divergence && !input.divergence.unavailableReason && (input.divergence.defaultBaseAhead ?? input.divergence.ahead) > 0);
  let checks = checksRow(input.completion, input.items);
  if (!checks && changed) checks = { kind: "checks", tone: "pending", label: "Not verified", detail: input.worker ? WORKER_CHECKS_DETAIL : "No checks have run on these changes" };
  // A gate already running, or a turn still writing, has nothing new to verify.
  if (checks && changed && !input.turnActive && input.completion?.verdict !== "verifying") checks = { ...checks, verifiable: true };
  if (checks) rows.push(checks);
  return { headline: headline(input, checks), rows, turns: turnHistory(input.items, input.turnActive, input.path) };
}
