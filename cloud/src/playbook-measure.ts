/**
 * Whether a playbook helped (Team Dashboard 16, #1440): pure functions over
 * counts the organization's store already keeps. The store gathers the
 * counts (`OrgTelemetry.playbookResults`); everything here is arithmetic, so
 * the thresholds and the verdict are tested on known numbers.
 *
 * The estimate is a difference in differences: how much the target team's
 * metric changed from the 28 days before publishing to the days after, minus
 * how much the rest of the organization's changed over the same days. Every
 * metric here is better lower, so a negative estimate is an improvement. A
 * placebo over the two windows before publishing checks the groups were not
 * already drifting apart (regression to the mean after a spike is the usual
 * way a playbook looks good on its own).
 */

import type { PrimaryMetric } from "./playbook-store";

export const MEASURE_WINDOW_DAYS = 28;
export const MEASURE_LONG_WINDOW_DAYS = 56;
export const MIN_SESSIONS = 30;
export const MIN_PEOPLE = 5;
export const ADOPTION_FLOOR = 0.3;
/** Days a rule may go undelivered before it is flagged unused. */
export const UNUSED_AFTER_DAYS = 14;
/** Live playbooks measured per organization a day, newest first. */
export const MAX_MEASURED = 50;
/** The tokens of always-on rules one team should carry. */
export const CONTEXT_BUDGET_TOKENS = 2000;
/** Word overlap at which two rules are shown as a conflict. */
export const CONFLICT_OVERLAP = 0.5;
const Z95 = 1.96;
const DAY_MS = 86_400_000;

/** One group's metric over one window. */
export interface WindowStats {
  sessions: number;
  people: number;
  /** The metric's numerator: failures, denials, or microdollars. */
  num: number;
  /** Its denominator: calls, turns, approvals or sessions. */
  den: number;
  /** One value per day that had a denominator, for a mean's variance. */
  daily: number[];
}

export interface GroupStats {
  /** Days -56 to -29: the placebo's earlier window. */
  prior: WindowStats;
  /** Days -28 to -1. */
  before: WindowStats;
  /** Day 0 onwards, `after_days` long. */
  after: WindowStats;
}

export type Verdict = "measuring" | "likely_helped" | "no_detectable_change" | "likely_hurt" | "not_enough_data";
export type NoDataReason = "too_few_sessions" | "too_few_people" | "no_comparison" | "no_metric" | "pretrend" | "not_adopted";

export interface Guardrails {
  cost_per_session: { before: number | null; after: number | null };
  prs: { before: { merged: number; closed: number }; after: { merged: number; closed: number } };
}

export interface MeasureInput {
  metric: PrimaryMetric | null;
  published_at: string;
  now_ms: number;
  after_days: number;
  treatment: GroupStats;
  /** Null for an organization-wide playbook: there is nobody to compare with. */
  comparison: GroupStats | null;
  /** Null for a recommendation, which is never delivered to an agent. */
  adherence: { in_scope: number; delivered: number } | null;
  last_used: string | null;
  novelty: { weeks_1_2: WindowStats; weeks_3_4: WindowStats };
  guardrails: Guardrails;
}

type Counts = { sessions: number; people: number };

export interface MeasureResult {
  computed_at: string;
  adherence: number | null;
  adoption: "adopted" | "not_adopted" | null;
  last_used: string | null;
  never_used: boolean;
  verdict: Verdict;
  reason?: NoDataReason;
  estimate?: number;
  interval?: [number, number];
  windows: { before_days: number; after_days: number };
  counts: {
    treatment: { before: Counts; after: Counts };
    comparison: { before: Counts; after: Counts } | null;
  };
  novelty?: { weeks_1_2: number | null; weeks_3_4: number | null };
  guardrails: Guardrails;
}

/** A window's value of the metric, or null with no denominator. */
export function rateOf(stats: Pick<WindowStats, "num" | "den">): number | null {
  return stats.den > 0 ? stats.num / stats.den : null;
}

/**
 * The variance of a window's value. A rate of events per trial is binomial;
 * cost per session is a mean, estimated from its days. Infinity when it
 * cannot be estimated, which can never give a verdict.
 */
export function varianceOf(metric: PrimaryMetric, stats: WindowStats): number {
  const value = rateOf(stats);
  if (value === null) return Number.POSITIVE_INFINITY;
  if (metric.kind !== "cost_per_session") return Math.max(value * (1 - value), 0) / stats.den;
  const days = stats.daily.length;
  if (days < 2) return Number.POSITIVE_INFINITY;
  const mean = stats.daily.reduce((sum, day) => sum + day, 0) / days;
  const spread = stats.daily.reduce((sum, day) => sum + (day - mean) ** 2, 0) / (days - 1);
  return spread / days;
}

/** (treatment later - earlier) - (comparison later - earlier), with its 95% interval. */
export function differenceInDifferences(
  metric: PrimaryMetric,
  treatment: { earlier: WindowStats; later: WindowStats },
  comparison: { earlier: WindowStats; later: WindowStats },
): { estimate: number; interval: [number, number] } | null {
  const windows = [treatment.later, treatment.earlier, comparison.later, comparison.earlier];
  const [tl, te, cl, ce] = windows.map(rateOf);
  if (tl == null || te == null || cl == null || ce == null) return null;
  const estimate = tl - te - (cl - ce);
  const spread = Math.sqrt(windows.reduce((sum, window) => sum + varianceOf(metric, window), 0));
  if (!Number.isFinite(spread)) return null;
  return { estimate, interval: [estimate - Z95 * spread, estimate + Z95 * spread] };
}

const counts = (stats: WindowStats): Counts => ({ sessions: stats.sessions, people: stats.people });

/** Why there is too little data in these windows, or null when there is enough. */
export function shortfall(windows: WindowStats[]): NoDataReason | null {
  if (windows.some((stats) => stats.sessions < MIN_SESSIONS)) return "too_few_sessions";
  if (windows.some((stats) => stats.people < MIN_PEOPLE)) return "too_few_people";
  return null;
}

/** Days since publishing, whole. */
export const daysSince = (publishedAt: string, nowMs: number) => Math.floor((nowMs - Date.parse(publishedAt)) / DAY_MS);

/**
 * How long the after window should be: 28 days, grown day by day up to 56
 * while the 28-day one is short of data.
 */
export function afterDaysFor(publishedAt: string, nowMs: number, shortAt28: boolean): number {
  const elapsed = daysSince(publishedAt, nowMs);
  if (!shortAt28 || elapsed <= MEASURE_WINDOW_DAYS) return Math.min(Math.max(elapsed, 0), MEASURE_WINDOW_DAYS);
  return Math.min(elapsed, MEASURE_LONG_WINDOW_DAYS);
}

/** The before and after card for one playbook. */
export function measure(input: MeasureInput): MeasureResult {
  const { treatment, comparison } = input;
  const adherence =
    input.adherence === null ? null : input.adherence.in_scope === 0 ? 0 : Math.min(1, input.adherence.delivered / input.adherence.in_scope);
  const adoption = adherence === null ? null : adherence < ADOPTION_FLOOR ? "not_adopted" : "adopted";
  const base: MeasureResult = {
    computed_at: new Date(input.now_ms).toISOString(),
    adherence,
    adoption,
    last_used: input.last_used,
    never_used: input.adherence !== null && input.last_used === null,
    verdict: "measuring",
    windows: { before_days: MEASURE_WINDOW_DAYS, after_days: input.after_days },
    counts: {
      treatment: { before: counts(treatment.before), after: counts(treatment.after) },
      comparison: comparison === null ? null : { before: counts(comparison.before), after: counts(comparison.after) },
    },
    guardrails: input.guardrails,
  };
  if (daysSince(input.published_at, input.now_ms) < MEASURE_WINDOW_DAYS) return base;
  const noData = (reason: NoDataReason): MeasureResult => ({ ...base, verdict: "not_enough_data", reason });
  if (input.metric === null) return noData("no_metric");
  if (comparison === null) return noData("no_comparison");
  const short = shortfall([treatment.before, treatment.after, comparison.before, comparison.after]);
  if (short !== null) return noData(short);
  // Below the adoption floor a change cannot be the playbook's: no claim.
  if (adoption === "not_adopted") return noData("not_adopted");
  if (shortfall([treatment.prior, comparison.prior]) === null) {
    const placebo = differenceInDifferences(
      input.metric,
      { earlier: treatment.prior, later: treatment.before },
      { earlier: comparison.prior, later: comparison.before },
    );
    if (placebo !== null && (placebo.interval[0] > 0 || placebo.interval[1] < 0)) return noData("pretrend");
  }
  const did = differenceInDifferences(input.metric, { earlier: treatment.before, later: treatment.after }, { earlier: comparison.before, later: comparison.after });
  if (did === null) return noData("too_few_sessions");
  const verdict: Verdict = did.interval[1] < 0 ? "likely_helped" : did.interval[0] > 0 ? "likely_hurt" : "no_detectable_change";
  return {
    ...base,
    verdict,
    estimate: did.estimate,
    interval: did.interval,
    novelty: { weeks_1_2: rateOf(input.novelty.weeks_1_2), weeks_3_4: rateOf(input.novelty.weeks_3_4) },
  };
}

/** Why the daily job flags a live playbook, or null. Never a reason to retire. */
export function flagReasonOf(result: MeasureResult, kind: string, publishedAt: string, nowMs: number): "hurt" | "unused" | null {
  if (result.verdict === "likely_hurt") return "hurt";
  const afterSessions = result.counts.treatment.after.sessions;
  if (kind === "rule" && result.never_used && daysSince(publishedAt, nowMs) >= UNUSED_AFTER_DAYS && afterSessions >= MIN_SESSIONS) return "unused";
  return null;
}

/** A rule's always-on cost in an agent's context, roughly: four characters a token. */
export const tokensOf = (text: string) => Math.ceil(text.length / 4);

const wordsOf = (text: string) => new Set(text.toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? []);

/** Jaccard overlap of two texts' lowercased words, 0 to 1. */
export function overlap(a: string, b: string): number {
  const left = wordsOf(a);
  const right = wordsOf(b);
  if (left.size === 0 && right.size === 0) return 0;
  let shared = 0;
  for (const word of left) if (right.has(word)) shared += 1;
  return shared / (left.size + right.size - shared);
}
