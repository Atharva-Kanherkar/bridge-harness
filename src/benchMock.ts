// The browser preview's benchmarks: finished chats, three earlier runs, and a
// run that walks every phase on a timer, so `bun run dev` shows the Bench app
// without a daemon. Nothing here is measured; the outcomes are fixed.

import type {
  BenchCandidates, BenchCandidatesParams, BenchEstimate, BenchEstimateParams, BenchExcludedChat, BenchModel, BenchPhase, BenchReport, BenchResult, BenchResultDetail, BenchRun, BenchRunDetail, BenchRunList, BenchTask, BenchTier, BenchTierResult, StartBenchParams,
} from "./protocol/generated/protocol";
import type { BenchProgress } from "./bench";

const DAY = 86_400_000;
const ago = (days: number) => new Date(Date.now() - days * DAY).toISOString();
const DEFAULT_TIERS: BenchTier[] = ["checks", "hidden_tests", "reference_review"];
const GRADER_VERSION = 1;

const CHATS: [string, string, BenchTask["family"], BenchModel, number, number, number | null][] = [
  ["session-1", "Build the structured session supervisor", "feature", { harness: "codex", model: "gpt-6.1-sol" }, 4, 1_240_000, 212],
  ["session-2", "Fix the flicker when the sidebar collapses", "fix", { harness: "codex", model: "gpt-5.6-terra" }, 2, 310_000, 208],
  ["session-bench-3", "Keep drafts when a chat is renamed", "fix", { harness: "claude", model: "sonnet" }, 1, 184_000, 201],
  ["session-bench-4", "Add a retry to the usage reader", "feature", { harness: "claude", model: "opus" }, 3, 655_000, 197],
  ["session-bench-5", "Split the event ledger from the store", "refactor", { harness: "claude", model: "opus" }, 5, 1_910_000, null],
  ["session-bench-6", "Document the worktree lifecycle", "docs", { harness: "codex", model: "gpt-5.6-luna" }, 1, 92_000, 190],
  ["session-bench-7", "Cover the approval queue with tests", "tests", { harness: "codex", model: "gpt-5.6-terra" }, 2, 402_000, 188],
  ["session-bench-8", "Stop reading the whole history at startup", "performance", { harness: "claude", model: "opus" }, 4, 988_000, 181],
];
const TASKS: BenchTask[] = CHATS.map(([sessionId, title, family, original, originalTurns, originalTokens, pullRequest], at) => ({
  taskId: `task-${at + 1}`, sessionId, workspaceId: "demo-1", title, family, source: pullRequest ? "pull_request" : "chat_snapshots", pullRequest,
  startCommit: (0x3f1a2b00 + at * 7919).toString(16).padStart(8, "0").repeat(5), original, originalTurns, originalTokens, changedFiles: 2 + at % 4, acceptedAt: ago(at + 2),
}));
const EXCLUDED: BenchExcludedChat[] = [
  { sessionId: "session-interrupted", title: "Write the event ledger migration", reason: "no_outcome" },
  { sessionId: "session-bench-x1", title: "Why does the build fail on CI?", reason: "no_outcome" },
  { sessionId: "session-bench-x2", title: "Fix the bug in the linked issue", reason: "needs_outside_context" },
  { sessionId: "session-bench-x3", title: "Try the new tab bar", reason: "reverted" },
  { sessionId: "session-bench-x4", title: "Plan the offsite", reason: "non_git" },
];

const judgeFor = (harness: string): BenchModel => harness === "claude" ? { harness: "codex", model: "gpt-5.6-terra" } : { harness: "claude", model: "opus" };
const tokensOf = (task: BenchTask) => task.originalTokens ?? 0;
/** Two dollars per million tokens, near enough for a preview. */
const costOf = (task: BenchTask) => tokensOf(task) * 2;

type Outcome = "resolved" | "weak" | "unresolved" | "infra";
const tier = (name: BenchTier, status: BenchTierResult["status"], summary: string): BenchTierResult => ({ tier: name, status, summary });
const OUTCOMES: Record<Outcome, BenchTierResult[]> = {
  resolved: [tier("checks", "passed", "bun run lint passed."), tier("hidden_tests", "passed", "3 accepted test files passed. They fail without the change."), tier("reference_review", "passed", "Does what was asked, by a different route than the accepted change.")],
  weak: [tier("checks", "passed", "bun run lint passed."), tier("hidden_tests", "unavailable", "The accepted change brought no tests."), tier("reference_review", "unavailable", "The reviewer gave no usable answer.")],
  unresolved: [tier("checks", "passed", "bun run lint passed."), tier("hidden_tests", "failed", "1 of 3 accepted test files failed."), tier("reference_review", "failed", "Misses the case where the list is empty.")],
  infra: [],
};

function waiting(task: BenchTask): BenchResult {
  return { task, phase: "queued", verdict: null, tier: null, tiers: [], correctiveTurns: 0, outsideLookups: 0, tokensIn: 0, tokensOut: 0, costMicrousd: 0, wallMs: 0, repositoryHead: null, dirtyDigest: null, error: null };
}

/** The search runs only when nothing failed, and the preview has it find a
 *  counterexample for one chat. */
const FOUND_IN = "task-4";
const SEARCHED = tier("proof", "passed", "No counterexample found. Passed: src/bench-drafts.test.ts for \"Keep the change small\".");
const FOUND = tier("proof", "failed", "Passes on the accepted change and fails on the replay: src/bench-drafts.test.ts for \"Keep the change small\".");

function finished(task: BenchTask, outcome: Outcome, scale: number, searches = false): BenchResult {
  const found = searches && outcome === "resolved" && task.taskId === FOUND_IN;
  const tiers = searches && outcome === "resolved" ? [...OUTCOMES.resolved, found ? FOUND : SEARCHED] : OUTCOMES[outcome];
  const verdict = found ? "counterexample" : outcome === "infra" ? "infra_error" : outcome === "unresolved" ? "unresolved" : "resolved";
  const strongest = tiers.filter(entry => entry.status !== "unavailable").at(-1)?.tier ?? null;
  return {
    ...waiting(task), phase: outcome === "infra" ? "failed" : "done", verdict, tier: strongest, tiers,
    correctiveTurns: outcome === "unresolved" ? 1 : 0, outsideLookups: task.taskId === "task-4" ? 2 : 0,
    tokensIn: Math.round(tokensOf(task) * 0.96 * scale), tokensOut: Math.round(tokensOf(task) * 0.04 * scale), costMicrousd: Math.round(costOf(task) * scale),
    wallMs: Math.round(60_000 + tokensOf(task) / 8 * scale), repositoryHead: task.startCommit, dirtyDigest: "b".repeat(64),
    error: outcome === "infra" ? "The agent stopped before it finished." : null,
  };
}

function summarize(results: readonly BenchResult[]): BenchReport {
  const count = (verdict: BenchResult["verdict"]) => results.filter(result => (result.verdict ?? null) === (verdict ?? null)).length;
  const sum = (value: (result: BenchResult) => number) => results.reduce((total, result) => total + value(result), 0);
  const resolved = count("resolved"), unresolved = count("unresolved"), counterexamples = count("counterexample"), infraErrors = count("infra_error"), settled = results.filter(result => result.verdict);
  const cost = sum(result => result.costMicrousd), graded = resolved + unresolved + counterexamples;
  return {
    tasks: results.length, resolved, unresolved, counterexamples, infraErrors, pending: count(null),
    successBps: graded ? Math.floor(resolved * 10_000 / graded) : null,
    resolvedByTier: [...DEFAULT_TIERS, "proof" as const].map(name => ({ tier: name, results: results.filter(result => result.verdict === "resolved" && result.tier === name).length })).filter(entry => entry.results),
    correctiveTurns: sum(result => result.correctiveTurns), tokensIn: sum(result => result.tokensIn), tokensOut: sum(result => result.tokensOut), costMicrousd: cost,
    costPerResolvedMicrousd: resolved ? Math.floor(cost / resolved) : null,
    averageWallMs: settled.length ? Math.floor(settled.reduce((total, result) => total + result.wallMs, 0) / settled.length) : null,
  };
}

function newRun(runId: string, model: BenchModel, effort: string | null, budgetCents: number, tasks: readonly BenchTask[], startedAt: string, judge = judgeFor(model.harness), tiers = DEFAULT_TIERS): BenchRunDetail {
  const taskSetKey = tasks.map(task => task.taskId).sort().join(",");
  const results = tasks.map(waiting);
  return {
    run: {
      runId, ...model, effort, judge, tiers, graderVersion: GRADER_VERSION, budgetCents, spentMicrousd: 0, status: "running", error: null, startedAt, completedAt: null,
      taskSetKey, comparisonKey: `${taskSetKey}|${judge.harness}/${judge.model}|${tiers.join(",")}`, report: summarize(results),
    },
    results,
  };
}

function pastRun(runId: string, model: BenchModel, effort: string | null, outcomes: Outcome[], scale: number, days: number): BenchRunDetail {
  const tasks = TASKS.slice(0, outcomes.length);
  const detail = newRun(runId, model, effort, 2_000, tasks, ago(days));
  detail.results = tasks.map((task, at) => finished(task, outcomes[at], scale));
  const report = summarize(detail.results);
  Object.assign(detail.run, { report, status: "completed", spentMicrousd: report.costMicrousd, completedAt: new Date(Date.parse(detail.run.startedAt) + report.tasks * (report.averageWallMs ?? 0)).toISOString() } satisfies Partial<BenchRun>);
  return detail;
}

function earlierRuns(): BenchRunDetail[] {
  return [
    pastRun("run-opus", { harness: "claude", model: "opus" }, "high", ["resolved", "resolved", "resolved", "resolved", "unresolved", "weak", "resolved", "resolved"], 1.1, 1),
    pastRun("run-sonnet", { harness: "claude", model: "sonnet" }, "high", ["unresolved", "resolved", "resolved", "resolved", "unresolved", "weak", "resolved", "infra"], 0.45, 2),
    pastRun("run-terra", { harness: "codex", model: "gpt-5.6-terra" }, "medium", ["resolved", "resolved", "unresolved", "resolved", "unresolved", "weak", "resolved", "resolved"], 0.6, 3),
    pastRun("run-haiku", { harness: "claude", model: "haiku" }, null, ["unresolved", "resolved", "unresolved"], 0.12, 9),
  ];
}

let runs = earlierRuns();
let nextRun = 1;
let timer: ReturnType<typeof setTimeout> | null = null;
/** How long the preview stays in each phase. Tests set it to run at once. */
let phaseMs = 900;
const listeners = new Set<(progress: BenchProgress) => void>();

/** Tests only: earlier runs back, nothing running, and the pace given. */
export function resetMockBench(pace = 900): void {
  if (timer) clearTimeout(timer);
  timer = null;
  runs = earlierRuns();
  nextRun = 1;
  phaseMs = pace;
  listeners.clear();
}

const copy = <T,>(value: T): T => structuredClone(value);
const find = (runId: string) => {
  const detail = runs.find(entry => entry.run.runId === runId);
  if (!detail) throw new Error("Bridge has no such benchmark.");
  return detail;
};

export function mockBenchCandidates(params: BenchCandidatesParams): BenchCandidates {
  const only = params.sessionIds ? new Set(params.sessionIds) : null;
  const kept = <T extends { sessionId: string }>(rows: T[]) => copy(only ? rows.filter(row => only.has(row.sessionId)) : rows);
  return { tasks: kept(TASKS), excluded: kept(EXCLUDED) };
}

export function mockBenchEstimate({ taskIds, harness }: BenchEstimateParams): BenchEstimate {
  const tasks = TASKS.filter(task => taskIds.includes(task.taskId));
  const tokens = tasks.reduce((sum, task) => sum + tokensOf(task), 0);
  return { tokens, costMicrousd: harness === "opencode" ? null : tokens * 2, wallMs: tasks.length * 240_000, guessedTasks: 0, judge: judgeFor(harness) };
}

function emit(detail: BenchRunDetail, result: BenchResult | null, phase: BenchPhase) {
  const progress: BenchProgress = { runId: detail.run.runId, taskId: result?.task.taskId ?? null, phase, verdict: result?.verdict ?? null, tier: result?.tier ?? null };
  for (const listener of [...listeners]) listener(progress);
}

function end(detail: BenchRunDetail, status: BenchRun["status"]) {
  if (timer) clearTimeout(timer);
  timer = null;
  for (const result of detail.results) if (result.phase !== "done" && result.phase !== "failed") result.phase = "queued";
  Object.assign(detail.run, { status, completedAt: new Date().toISOString(), report: summarize(detail.results) } satisfies Partial<BenchRun>);
  emit(detail, null, "done");
}

const LIVE: Outcome[] = ["resolved", "resolved", "unresolved", "resolved", "infra", "weak", "resolved", "resolved"];
const NEXT: Partial<Record<BenchPhase, BenchPhase>> = { queued: "preparing", preparing: "replaying", replaying: "grading" };

function step(detail: BenchRunDetail) {
  const at = detail.results.findIndex(result => result.phase !== "done" && result.phase !== "failed");
  if (at < 0) return end(detail, "completed");
  const result = detail.results[at];
  if (result.phase === "queued" && detail.run.spentMicrousd >= detail.run.budgetCents * 10_000) return end(detail, "budget_reached");
  const next = NEXT[result.phase];
  if (next) result.phase = next;
  else detail.results[at] = finished(result.task, LIVE[TASKS.findIndex(task => task.taskId === result.task.taskId) % LIVE.length], 0.5, detail.run.tiers.includes("proof"));
  const report = summarize(detail.results);
  Object.assign(detail.run, { report, spentMicrousd: report.costMicrousd } satisfies Partial<BenchRun>);
  emit(detail, detail.results[at], detail.results[at].phase);
  timer = setTimeout(() => step(detail), phaseMs);
}

export function mockStartBench(params: StartBenchParams, searches = false): { run: BenchRun } {
  if (runs.some(detail => detail.run.status === "running")) throw new Error("A benchmark is already running. Stop it or wait for it to finish.");
  const tasks = TASKS.filter(task => params.taskIds.includes(task.taskId));
  if (tasks.length === 0) throw new Error("Choose at least one chat.");
  const detail = newRun(`run-preview-${nextRun++}`, { harness: params.harness, model: params.model }, params.effort ?? null, params.budgetCents, tasks, new Date().toISOString(), params.judge ?? undefined, params.tiers ?? (searches ? [...DEFAULT_TIERS, "proof"] : DEFAULT_TIERS));
  runs = [detail, ...runs];
  timer = setTimeout(() => step(detail), phaseMs);
  return { run: copy(detail.run) };
}

export function mockCancelBench(runId: string): { run: BenchRun } {
  const detail = find(runId);
  if (detail.run.status === "running") end(detail, "cancelled");
  return { run: copy(detail.run) };
}

export const mockBenchRun = (runId: string): BenchRunDetail => copy(find(runId));
export const mockListBenchRuns = (): BenchRunList => copy({ runs: runs.map(detail => detail.run) });

const ACCEPTED_PATCH = `diff --git a/src/drafts.ts b/src/drafts.ts
--- a/src/drafts.ts
+++ b/src/drafts.ts
@@ -12,7 +12,9 @@ export function draftFor(chat: Chat): string {
 const drafts = new Map<string, string>();
 
 export function rename(chat: Chat, title: string): Chat {
-  drafts.delete(chat.title);
-  return { ...chat, title };
+  const next = { ...chat, title };
+  // Drafts belong to the chat, not to its name.
+  drafts.set(next.id, drafts.get(chat.id) ?? "");
+  return next;
 }
`;
const REPLAY_PATCH = `diff --git a/src/drafts.ts b/src/drafts.ts
--- a/src/drafts.ts
+++ b/src/drafts.ts
@@ -12,7 +12,7 @@ export function draftFor(chat: Chat): string {
 const drafts = new Map<string, string>();
 
 export function rename(chat: Chat, title: string): Chat {
-  drafts.delete(chat.title);
+  // The draft is keyed by id, so a new title keeps it.
   return { ...chat, title };
 }
`;

export function mockBenchResult(runId: string, taskId: string): BenchResultDetail {
  const result = find(runId).results.find(entry => entry.task.taskId === taskId);
  if (!result) throw new Error("That chat is not in this benchmark.");
  const settled = !!result.verdict && result.verdict !== "infra_error";
  return copy({
    result,
    request: `${result.task.title}. Keep the change small and add a test.`,
    transcript: result.phase === "queued" ? [] : [
      { speaker: "person", text: `${result.task.title}. Keep the change small and add a test.` },
      { speaker: "tool", text: "Read src/drafts.ts" },
      { speaker: "agent", text: "The draft is dropped because it is stored under the title. I keyed it by the chat's id and added a test." },
      ...(result.correctiveTurns ? [{ speaker: "person" as const, text: "It still loses the draft when the list is empty." }, { speaker: "agent" as const, text: "Handled the empty list." }] : []),
    ],
    replayPatch: settled ? REPLAY_PATCH : "",
    referencePatch: ACCEPTED_PATCH,
    evidence: settled ? result.tiers.filter(entry => entry.status !== "unavailable").map(entry => ({
      tier: entry.tier,
      label: entry.tier === "checks" ? "bun run lint" : entry.tier === "hidden_tests" ? "vitest on 3 accepted test files" : entry.tier === "proof" ? "src/bench-drafts.test.ts" : "Review by opus",
      passed: entry.status === "passed",
      output: entry.tier === "hidden_tests" && entry.status === "failed" ? "FAIL src/drafts.test.ts\n  keeps the draft of an empty list\n  expected 'hello' but got ''" : entry.summary,
    })) : [],
  } satisfies BenchResultDetail);
}

export function onMockBenchProgress(handler: (progress: BenchProgress) => void): () => void {
  listeners.add(handler);
  return () => { listeners.delete(handler); };
}
