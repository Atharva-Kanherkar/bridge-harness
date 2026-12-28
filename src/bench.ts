// What the Bench screens say, worked out from the wire types and kept apart
// from React: which runs can be compared and why not, what an estimate means,
// and what a shared card may carry.

import type {
  BenchEstimate, BenchExclusion, BenchFamily, BenchModel, BenchPhase, BenchReport, BenchResult, BenchRun, BenchRunDetail, BenchRunStatus, BenchTask, BenchTier, BenchTierStatus, BenchVerdict,
} from "./protocol/generated/protocol";
import type { AdapterDescriptor } from "./types";
import { formatTokens, formatUsd } from "./usageReport";

/** The harnesses a replay can isolate from the person's files. Mirrors
 *  `bench::session::ISOLATED`; core refuses any other before it spends. */
const ISOLATED_HARNESSES: ReadonlySet<string> = new Set(["codex", "claude", "opencode"]);
export const canBenchmark = (harness: string): boolean => ISOLATED_HARNESSES.has(harness);

/** How many chats a benchmark picks when the person picked none. */
export const DEFAULT_PICKED = 10;
/** `MAX_BENCH_TASKS` on the wire. */
export const MAX_PICKED = 50;
export const MIN_LIMIT_CENTS = 100;
/** The limit when Bridge cannot say what a run costs. */
const UNKNOWN_LIMIT_CENTS = 500;

/** `bench/progress`: a hint that a run moved. Screens read the run again. */
export type BenchProgress = { runId: string; taskId?: string | null; phase: BenchPhase; verdict?: BenchVerdict | null; tier?: BenchTier | null };

/** What opens the Bench app on its setup: a model from the picker, or chats
 *  from the sidebar. `key` makes two equal requests two requests.
 *  `workspaceId` keeps the chats offered to that workspace's project. */
export type BenchRequest = { key: number; harness?: string; model?: string; effort?: string; sessionIds?: string[]; workspaceId?: string };

export const PHASE_LABEL: Record<BenchPhase, string> = {
  queued: "Waiting",
  preparing: "Making a copy",
  replaying: "Working",
  grading: "Grading",
  done: "Done",
  failed: "Failed",
};

export const VERDICT_LABEL: Record<BenchVerdict, string> = {
  resolved: "Resolved",
  unresolved: "Not resolved",
  counterexample: "Counterexample found",
  infra_error: "No verdict",
};

export const TIER_LABEL: Record<BenchTier, string> = {
  checks: "Project checks",
  hidden_tests: "Tests from the accepted change",
  reference_review: "Compared with the accepted change",
  proof: "Search for a counterexample",
};

export const STRONGEST_FIRST = ["proof", "reference_review", "hidden_tests", "checks"] as const satisfies readonly BenchTier[];

/** The tier a verdict comes from. `tier` on a result is the strongest one that
 *  ran, which on a failure can be one that passed: any failed tier fails it. */
export function decidingTier({ verdict, tier, tiers }: Pick<BenchResult, "verdict" | "tier" | "tiers">): BenchTier | null {
  if (verdict !== "unresolved") return tier ?? null;
  return STRONGEST_FIRST.find(name => tiers.some(entry => entry.tier === name && entry.status === "failed")) ?? null;
}

/** The same evidence where a row has no room for a sentence. */
export const TIER_SHORT: Record<BenchTier, string> = {
  checks: "Checks only",
  hidden_tests: "Hidden tests",
  reference_review: "Review",
  proof: "Extra tests",
};

/** What a row says a verdict rests on. */
export const evidenceShort = ({ verdict, tier }: Pick<BenchResult, "verdict" | "tier">): string | null =>
  !tier ? null : verdict === "counterexample" ? "A failing test" : TIER_SHORT[tier];

export const TIER_MEANING: Record<BenchTier, string> = {
  checks: "The project's own checks, run on the changed files. Weak evidence: they can pass without the request being done.",
  hidden_tests: "Tests that came with the accepted change, which the model never saw, ran on its work.",
  reference_review: "A model of another family compared the work with the change that was accepted.",
  proof: "Experimental. A model of another family wrote tests from the request, without seeing the accepted change. A test counts only when it passes on the accepted change. Finding no counterexample is evidence, not proof.",
};

export const TIER_STATUS_LABEL: Record<BenchTierStatus, string> = {
  passed: "Passed",
  failed: "Failed",
  unavailable: "Not usable",
};

export const RUN_STATUS_LABEL: Record<BenchRunStatus, string> = {
  running: "Running",
  completed: "Finished",
  cancelled: "Stopped",
  budget_reached: "Limit reached",
  interrupted: "Interrupted",
  failed: "Failed",
};

/** What a run that did not finish means for its numbers. */
export const RUN_STATUS_NOTE: Partial<Record<BenchRunStatus, string>> = {
  cancelled: "You stopped this run. Its numbers cover only the chats it had graded.",
  budget_reached: "This run reached its limit. Its numbers cover only the chats it had graded.",
  interrupted: "Bridge closed while this ran. Its numbers cover only the chats it had graded.",
};

export const EXCLUSION_LABEL: Record<BenchExclusion, string> = {
  no_start_state: "The commit they started from is unknown",
  no_outcome: "Nothing shows the change was accepted",
  reverted: "The change was reverted",
  abandoned: "The pull request was closed",
  non_git: "Not in a Git repository",
  needs_outside_context: "The request points at something a replay cannot see",
  several_changes: "They led to more than one change",
};

export const FAMILY_LABEL: Record<BenchFamily, string> = {
  feature: "Feature",
  fix: "Fix",
  refactor: "Refactor",
  docs: "Docs",
  tests: "Tests",
  performance: "Performance",
  chore: "Chore",
  other: "Other",
};

export const isTerminal = (run: BenchRun): boolean => run.status !== "running";
export const isSettled = (result: BenchResult): boolean => result.phase === "done" || result.phase === "failed";
export const plural = (count: number, one: string, many = `${one}s`): string => `${count} ${count === 1 ? one : many}`;
export const seconds = (ms: number): string => {
  const total = Math.max(0, Math.round(ms / 1000));
  if (total < 60) return `${total}s`;
  const minutes = Math.floor(total / 60);
  return minutes < 60 ? `${minutes}m ${String(total % 60).padStart(2, "0")}s` : `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, "0")}m`;
};
/** A guess at a length of time, without seconds it cannot know. */
export const roughly = (ms: number): string => {
  const minutes = Math.max(1, Math.round(ms / 60_000));
  return minutes < 60 ? `About ${minutes} min` : `About ${Math.floor(minutes / 60)} h${minutes % 60 ? ` ${minutes % 60} min` : ""}`;
};
const rate = (part: number, whole: number): string => `${Math.round(part / whole * 100)}%`;

/** A model as the person knows it, from the live catalog when it lists it. */
export function modelName(adapters: readonly AdapterDescriptor[], model: BenchModel): string {
  const label = adapters.find(adapter => adapter.id === model.harness)?.models.find(option => option.id === model.model)?.label;
  return label ?? model.model;
}

/** The effort a model runs at: the one asked for when it has that level, else
 *  its own default, the same rule a chat follows when its model changes. */
export function effortFor(adapters: readonly AdapterDescriptor[], { harness, model }: BenchModel, effort: string | null | undefined): string | null {
  const levels = adapters.find(adapter => adapter.id === harness)?.models.find(option => option.id === model)?.supportedEffortLevels;
  return effort && levels?.includes(effort) ? effort : null;
}

/** What the setup says a run will use. A cost Bridge does not know is said to
 *  be unknown: a blank or a zero would read as free. */
export function estimateWords(estimate: BenchEstimate, tasks: number): { tokens: string; cost: string; note?: string } {
  const unknown = estimate.guessedTasks >= tasks;
  if (unknown) return { tokens: "Unknown", cost: "Unknown", note: "These chats recorded no usage, so Bridge cannot say what this will cost. The limit still stops it." };
  return {
    tokens: formatTokens(estimate.tokens),
    cost: estimate.costMicrousd == null ? "Unknown" : formatUsd(estimate.costMicrousd),
    note: estimate.costMicrousd == null
      ? "Bridge has no price for this model. It counts the cost the agent reports, and the limit still stops it."
      : estimate.guessedTasks > 0
        ? `${plural(estimate.guessedTasks, "chat")} recorded no usage and ${estimate.guessedTasks === 1 ? "counts" : "count"} as typical.`
        : undefined,
  };
}

/** Room above the estimate, in whole dollars. */
export function suggestedLimitCents(estimate: BenchEstimate | undefined, tasks: number): number {
  if (!estimate || estimate.costMicrousd == null || estimate.guessedTasks >= tasks) return UNKNOWN_LIMIT_CENTS;
  return Math.max(MIN_LIMIT_CENTS, Math.ceil(estimate.costMicrousd * 1.5 / 1_000_000) * 100);
}

/** Cents from what was typed, or null when it is not an amount from $1 to $10,000. */
export function parseLimit(text: string): number | null {
  const typed = text.trim().replace(/^\$/, "");
  if (!/^\d+(\.\d{1,2})?$/.test(typed)) return null;
  const cents = Math.round(Number(typed) * 100);
  return cents >= MIN_LIMIT_CENTS && cents <= 1_000_000 ? cents : null;
}

/** The chats a success rate is out of. */
const graded = (report: BenchReport): number => report.resolved + report.unresolved + report.counterexamples;

/** Why `other` cannot be charted beside `base`; null when it can. A different
 *  reviewer is not a reason: see `Comparison.basis`. */
export function incomparable(base: BenchRun, other: BenchRun): string | null {
  if (!isTerminal(other)) return "Still running";
  if (graded(other.report) === 0) return "It has no verdicts";
  if (other.graderVersion !== base.graderVersion) return "Graded by another version of Bridge's grader";
  if (other.taskSetKey !== base.taskSetKey) return "Ran on other chats";
  return null;
}

export type ComparedRun = {
  run: BenchRun;
  resolved: number;
  /** Over the shared chats. */
  costMicrousd: number;
  wallMs: number;
  correctiveTurns: number;
};
export type Comparison = {
  /** `verdicts` when every run was graded the same way. `tests` when their
   *  reviewers differ, which they must across model families, or only some
   *  searched for a counterexample: then only the test results every run has
   *  are compared. */
  basis: "verdicts" | "tests";
  /** The chats every run has an answer for, and the answers. */
  tasks: { task: BenchTask; verdicts: ("resolved" | "unresolved")[] }[];
  runs: ComparedRun[];
  /** Chats at least one run has no answer for. */
  left: number;
};

type Verdict = "resolved" | "unresolved";
const verdictOf = (result: BenchResult | undefined): Verdict | undefined =>
  result?.verdict === "counterexample" ? "unresolved" : result?.verdict === "resolved" || result?.verdict === "unresolved" ? result.verdict : undefined;

/** What the tests alone say, on the tiers every run could use for the chat. */
function testVerdicts(results: readonly (BenchResult | undefined)[]): (Verdict | undefined)[] {
  const usable = (result: BenchResult | undefined, tier: BenchTier) => verdictOf(result) && result!.tiers.some(entry => entry.tier === tier && entry.status !== "unavailable");
  const tiers = (["checks", "hidden_tests"] as const).filter(tier => results.every(result => usable(result, tier)));
  return results.map(result => {
    const said = tiers.map(tier => result!.tiers.find(entry => entry.tier === tier)!.status);
    return said.length === 0 ? undefined : said.includes("failed") ? "unresolved" : "resolved";
  });
}

/** The runs side by side, over only the chats all of them have an answer for:
 *  a run stopped after three easy chats must not beat one that did all ten. */
export function compareRuns(details: readonly BenchRunDetail[]): Comparison {
  const [first] = details;
  if (!first) return { basis: "verdicts", tasks: [], runs: [], left: 0 };
  const basis = details.every(detail => detail.run.comparisonKey === first.run.comparisonKey) ? "verdicts" : "tests";
  const byTask = details.map(detail => new Map(detail.results.map(result => [result.task.taskId, result])));
  const tasks: Comparison["tasks"] = [];
  for (const { task } of first.results) {
    const results = byTask.map(entries => entries.get(task.taskId));
    const verdicts = basis === "verdicts" ? results.map(verdictOf) : testVerdicts(results);
    if (verdicts.every(verdict => verdict !== undefined)) tasks.push({ task, verdicts: verdicts as Verdict[] });
  }
  const mean = (values: number[]) => values.length ? Math.round(values.reduce((sum, value) => sum + value, 0) / values.length) : 0;
  return {
    basis,
    tasks,
    runs: details.map((detail, at) => {
      const results = tasks.map(({ task }) => byTask[at].get(task.taskId)!);
      return {
        run: detail.run,
        resolved: tasks.filter(({ verdicts }) => verdicts[at] === "resolved").length,
        costMicrousd: mean(results.map(result => result.costMicrousd)),
        wallMs: mean(results.map(result => result.wallMs)),
        correctiveTurns: results.reduce((sum, result) => sum + result.correctiveTurns, 0),
      };
    }),
    left: first.results.length - tasks.length,
  };
}

/** A patch by file, so the accepted change and the replay line up by path. */
export function patchFiles(patch: string): Map<string, string> {
  const files = new Map<string, string>();
  let path = "", lines: string[] = [];
  const keep = () => { if (lines.some(line => line)) files.set(path, [files.get(path), lines.join("\n")].filter(Boolean).join("\n")); };
  for (const line of patch.split("\n")) {
    const header = /^diff --git (?:"?a\/.+?"?) "?b\/(.+?)"?$/.exec(line);
    if (header) {
      keep();
      path = header[1];
      lines = [];
    }
    lines.push(line);
  }
  keep();
  return files;
}

/** The success rate with the number it is out of. */
export function successWords(run: BenchRun): { rate: string; of: string } {
  const verdicts = graded(run.report);
  if (verdicts === 0) return { rate: "None yet", of: isTerminal(run) ? "No chat got a verdict" : "No verdicts yet" };
  return { rate: rate(run.report.resolved, verdicts), of: `${run.report.resolved} of ${plural(verdicts, "chat")}` };
}

export type ShareCard = { model: string; date: string; headline: string; subline: string; facts: { label: string; value: string }[]; note: string };

/** What a shared card says. Only the model, totals and the date are read from
 *  the run: no title, path, request, code or error can reach it. */
export function shareCard(run: BenchRun, adapters: readonly AdapterDescriptor[], harnessName: (harness: string) => string): ShareCard {
  const { report } = run;
  const verdicts = graded(report);
  const tiers = report.resolvedByTier.filter(tier => tier.results > 0);
  return {
    model: cardModel(modelName(adapters, run)),
    date: new Date(run.startedAt).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" }),
    headline: verdicts > 0 ? `${report.resolved} of ${verdicts} resolved` : "No verdicts",
    subline: [harnessName(run.harness), run.effort && `${run.effort} effort`].filter(Boolean).join(", "),
    facts: [
      ...(verdicts > 0 ? [{ label: "Success rate", value: rate(report.resolved, verdicts) }] : []),
      ...(report.costPerResolvedMicrousd != null ? [{ label: "Cost per resolved chat", value: formatUsd(report.costPerResolvedMicrousd) }] : []),
      ...(report.averageWallMs != null ? [{ label: "Average time", value: seconds(report.averageWallMs) }] : []),
      ...(report.correctiveTurns > 0 ? [{ label: "Follow-ups needed", value: String(report.correctiveTurns) }] : []),
      ...(report.infraErrors > 0 ? [{ label: "No verdict", value: String(report.infraErrors) }] : []),
      ...tiers.map(tier => ({ label: `Resolved, ${tier.tier === "proof" ? "no counterexample found" : TIER_SHORT[tier.tier].toLowerCase()}`, value: String(tier.results) })),
    ],
    note: `${run.judge ? `Reviewed by ${cardModel(modelName(adapters, run.judge))}. ` : ""}Replayed from my own finished chats on my machine. This is evidence, not proof.`,
  };
}

/** A model id can be a file on this machine. A card gets its last part only. */
function cardModel(name: string): string {
  return /^(?:[~/]|[A-Za-z]:[\\/]|file:)/.test(name) ? name.split(/[\\/]/).filter(Boolean).at(-1) ?? "Local model" : name;
}

export function shareText(card: ShareCard): string {
  return [
    `Bridge Bench, ${card.date}`,
    `${card.model}${card.subline ? ` (${card.subline})` : ""}: ${card.headline}`,
    ...card.facts.map(fact => `${fact.label}: ${fact.value}`),
    card.note,
  ].join("\n");
}
