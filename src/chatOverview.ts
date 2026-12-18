import { alignTurns, isToolItem, mergeConversationProjections, reduceConversation, toolCallDisplay, type ConversationItem } from "./conversation";
import { parseReplyPrompt } from "./replyTo";
import { turnChangesByTurn, type TurnChanges as TurnFileChanges } from "./turnChanges";
import { projectSessionConversationCached } from "./transcript/projectionCache";
import type { AgentEvent, BaseBranchDivergence, CompletionSummary, SessionEntry } from "./types";

export type OverviewTone = "passed" | "failed" | "waived" | "pending";

export type OverviewRow =
  | { kind: "where"; path: string; display: string; detail?: string }
  | { kind: "branch"; name: string; detail?: string }
  | { kind: "changes"; files: number; additions: number; deletions: number }
  | { kind: "checks"; tone: OverviewTone; label: string; detail?: string };

export type TurnChanges = { files: number; additions?: number; deletions?: number };

export type TurnHistoryEntry = {
  turn: number;
  key: string;
  title: string;
  entryId?: string;
  harness?: string;
  durationMs?: number;
  live: boolean;
  changes: TurnChanges | null;
};

export type ChatOverviewInput = {
  path?: string | null;
  projectName?: string;
  branch?: string | null;
  divergence?: BaseBranchDivergence | null;
  changes?: { files: number; additions: number; deletions: number } | null;
  completion?: CompletionSummary | null;
  items: readonly ConversationItem[];
  turnActive: boolean;
};

export type ChatOverviewModel = {
  headline?: string;
  rows: OverviewRow[];
  turns: TurnHistoryEntry[];
};

export function overviewPath(path: string): string {
  const parts = path.split("/").filter(Boolean);
  return parts.length > 3 ? `…/${parts.slice(-3).join("/")}` : path;
}

export function divergencePhrase(divergence: BaseBranchDivergence | null | undefined): string | undefined {
  if (!divergence || divergence.unavailableReason || !divergence.baseRef) return undefined;
  const { ahead, behind, baseRef } = divergence;
  if (ahead > 0 && behind > 0) return `${ahead} ahead, ${behind} behind ${baseRef}`;
  if (ahead > 0) return `${ahead} ahead of ${baseRef}`;
  if (behind > 0) return `${behind} behind ${baseRef}`;
  return `Up to date with ${baseRef}`;
}

const VERDICT: Record<CompletionSummary["verdict"], { label: string; tone: OverviewTone }> = {
  verified: { label: "Verified", tone: "passed" },
  waived: { label: "Verified with waiver", tone: "waived" },
  changes_requested: { label: "Changes requested", tone: "failed" },
  failed: { label: "Verification failed", tone: "failed" },
  superseded: { label: "Evidence superseded", tone: "pending" },
  verifying: { label: "Verifying", tone: "pending" },
};

function settledCheck(item: ConversationItem): "passed" | "failed" | undefined {
  const call = toolCallDisplay(item);
  if (!call.check || !call.command) return undefined;
  if (call.status === "failed" || (call.exitCode !== undefined && call.exitCode !== 0) || call.check.failures) return "failed";
  return call.status === "completed" ? "passed" : undefined;
}

export function checksRow(completion: CompletionSummary | null | undefined, items: readonly ConversationItem[]): Extract<OverviewRow, { kind: "checks" }> | undefined {
  if (completion) {
    const verdict = VERDICT[completion.verdict];
    const failing = completion.checks.find(check => check.required && check.status === "failed");
    const counts = `${completion.passedRequired} of ${completion.totalRequired} required checks passed`;
    return {
      kind: "checks",
      tone: verdict.tone,
      label: verdict.label,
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

export function turnTitle(text: string): string {
  const words = parseReplyPrompt(text)?.text ?? text;
  const line = words.split("\n").map(part => part.trim()).find(Boolean) ?? "";
  return line.replace(/\s+/g, " ") || "Message with no text";
}

export function formatTurnDuration(ms: number): string {
  const total = Math.max(1, Math.round(ms / 1000));
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  if (minutes >= 60) return `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, "0")}m`;
  if (minutes === 0) return `${seconds}s`;
  return `${minutes}m ${String(seconds).padStart(2, "0")}s`;
}

export function summarizeTurnChanges(changes: TurnFileChanges | undefined): TurnChanges | null {
  if (!changes || changes.files.length === 0) return null;
  const counted = changes.additions > 0 || changes.deletions > 0
    || changes.files.some(file => file.additions !== undefined || file.deletions !== undefined);
  return { files: changes.files.length, additions: counted ? changes.additions : undefined, deletions: counted ? changes.deletions : undefined };
}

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
  const checks = checksRow(input.completion, input.items);
  if (checks) rows.push(checks);
  return { headline: headline(input, checks), rows, turns: turnHistory(input.items, input.turnActive, input.path) };
}
