import type { PrimaryMetric } from "./playbook-store";

export const MEASURE_WINDOW_DAYS = 28;
export const MEASURE_LONG_WINDOW_DAYS = 56;
export const MIN_SESSIONS = 30;
export const MIN_PEOPLE = 5;
export const MIN_OBSERVATIONS = 30;
export const ADOPTION_FLOOR = 0.3;
export const UNUSED_AFTER_DAYS = 14;
export const MAX_MEASURED = 50;
export const CONTEXT_BUDGET_TOKENS = 2000;
export const CONFLICT_OVERLAP = 0.5;
const Z95 = 1.96;
const DAY_MS = 86_400_000;

export interface WindowStats {
  sessions: number;
  people: number;
  num: number;
  den: number;
  daily: number[];
}

export interface GroupStats {
  prior: WindowStats;
  before: WindowStats;
  after: WindowStats;
}

export type Verdict = "measuring" | "likely_helped" | "no_detectable_change" | "likely_hurt" | "not_enough_data";
export type NoDataReason =
  | "too_few_sessions"
  | "too_few_people"
  | "too_few_observations"
  | "no_comparison"
  | "no_metric"
  | "pretrend"
  | "not_adopted"
  | "delivery_unknown";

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
  comparison: GroupStats | null;
  adherence: { in_scope: number; reporting: number; delivered: number } | null;
  last_used: string | null;
  novelty: { weeks_1_2: WindowStats; weeks_3_4: WindowStats };
  guardrails: Guardrails;
}

type Counts = { sessions: number; people: number };

export interface MeasureResult {
  computed_at: string;
  adherence: number | null;
  adoption: "adopted" | "not_adopted" | "unknown" | null;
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

export function rateOf(stats: Pick<WindowStats, "num" | "den">): number | null {
  return stats.den > 0 ? stats.num / stats.den : null;
}

export function varianceOf(metric: PrimaryMetric, stats: WindowStats): number {
  const value = rateOf(stats);
  if (value === null) return Number.POSITIVE_INFINITY;
  if (metric.kind !== "cost_per_session") {
    const adjusted = (stats.num + 1) / (stats.den + 2);
    return (adjusted * (1 - adjusted)) / (stats.den + 2);
  }
  const days = stats.daily.length;
  if (days < 2) return Number.POSITIVE_INFINITY;
  const mean = stats.daily.reduce((sum, day) => sum + day, 0) / days;
  const spread = stats.daily.reduce((sum, day) => sum + (day - mean) ** 2, 0) / (days - 1);
  return spread / days;
}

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

export function shortfall(windows: WindowStats[], metric: PrimaryMetric | null = null): NoDataReason | null {
  if (windows.some((stats) => stats.sessions < MIN_SESSIONS)) return "too_few_sessions";
  if (windows.some((stats) => stats.people < MIN_PEOPLE)) return "too_few_people";
  if (metric !== null && metric.kind !== "cost_per_session" && windows.some((stats) => stats.den < MIN_OBSERVATIONS)) return "too_few_observations";
  return null;
}

export const daysSince = (publishedAt: string, nowMs: number) => Math.floor((nowMs - Date.parse(publishedAt)) / DAY_MS);

export function afterDaysFor(publishedAt: string, nowMs: number, shortAt28: boolean): number {
  const elapsed = daysSince(publishedAt, nowMs);
  if (!shortAt28 || elapsed <= MEASURE_WINDOW_DAYS) return Math.min(Math.max(elapsed, 0), MEASURE_WINDOW_DAYS);
  return Math.min(elapsed, MEASURE_LONG_WINDOW_DAYS);
}

export function measure(input: MeasureInput): MeasureResult {
  const { treatment, comparison } = input;
  const known = input.adherence !== null && input.adherence.reporting >= MIN_SESSIONS;
  const adherence = input.adherence === null || !known ? null : Math.min(1, input.adherence.delivered / input.adherence.reporting);
  const adoption = input.adherence === null ? null : adherence === null ? "unknown" : adherence < ADOPTION_FLOOR ? "not_adopted" : "adopted";
  const base: MeasureResult = {
    computed_at: new Date(input.now_ms).toISOString(),
    adherence,
    adoption,
    last_used: input.last_used,
    never_used: known && input.adherence?.delivered === 0,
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
  const short = shortfall([treatment.before, treatment.after, comparison.before, comparison.after], input.metric);
  if (short !== null) return noData(short);
  if (adoption === "not_adopted") return noData("not_adopted");
  if (adoption === "unknown") return noData("delivery_unknown");
  if (shortfall([treatment.prior, comparison.prior], input.metric) === null) {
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

export function flagReasonOf(result: MeasureResult, kind: string, publishedAt: string, nowMs: number): "hurt" | "unused" | null {
  if (result.verdict === "likely_hurt") return "hurt";
  if (kind === "rule" && result.never_used && daysSince(publishedAt, nowMs) >= UNUSED_AFTER_DAYS) return "unused";
  return null;
}

export { bytesOf, renderBody, TEAM_HEADING, TEAM_RULES_MAX_BYTES, teamLine } from "./playbook-line";

export const tokensOf = (text: string) => Math.ceil(text.length / 4);

const wordsOf = (text: string) => new Set(text.toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? []);

export function overlap(a: string, b: string): number {
  const left = wordsOf(a);
  const right = wordsOf(b);
  if (left.size === 0 && right.size === 0) return 0;
  let shared = 0;
  for (const word of left) if (right.has(word)) shared += 1;
  return shared / (left.size + right.size - shared);
}
