import { usd } from "./budgets";
import { NEXT_PLAN_DOWN, NEXT_PLAN_UP, OTHER_PLAN, PLAN_NAMES, isSeatHarness, planRatio } from "./plans";
import { addDays } from "./seat-cost";

export const WINDOW_DAYS = 30;
export const PEAK_WEEKS = 4;
export const COOLDOWN_DAYS = 30;
export const STALLED_DAYS = 7;
export const NIGHTLY_HOUR = 4;

export interface DecisionSettings {
  time_zone: string;
  upgrade_peak_percent: number;
  upgrade_peak_weeks: number;
  upgrade_cap_hits: number;
  upgrade_rate_limit_days: number;
  upgrade_active_days: number;
  downgrade_min_monthly_microusd: number;
  downgrade_peak_percent: number;
  cancel_active_days: number;
  budget_warning_percent: number;
}

export const DEFAULT_DECISION_SETTINGS: DecisionSettings = {
  time_zone: "UTC",
  upgrade_peak_percent: 90,
  upgrade_peak_weeks: 3,
  upgrade_cap_hits: 6,
  upgrade_rate_limit_days: 6,
  upgrade_active_days: 15,
  downgrade_min_monthly_microusd: 100_000_000,
  downgrade_peak_percent: 80,
  cancel_active_days: 4,
  budget_warning_percent: 80,
};

const RANGES: Record<Exclude<keyof DecisionSettings, "time_zone">, [number, number]> = {
  upgrade_peak_percent: [1, 100],
  upgrade_peak_weeks: [1, PEAK_WEEKS],
  upgrade_cap_hits: [1, 1000],
  upgrade_rate_limit_days: [1, WINDOW_DAYS],
  upgrade_active_days: [0, WINDOW_DAYS],
  downgrade_min_monthly_microusd: [0, 10_000_000_000],
  downgrade_peak_percent: [1, 100],
  cancel_active_days: [1, WINDOW_DAYS],
  budget_warning_percent: [1, 200],
};

export const SETTING_KEYS = Object.keys(DEFAULT_DECISION_SETTINGS) as (keyof DecisionSettings)[];

export function isTimeZone(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0 || value.length > 64) return false;
  try {
    return new Intl.DateTimeFormat("en-US", { timeZone: value }).resolvedOptions().timeZone !== "";
  } catch {
    return false;
  }
}

export function mergeSettings(current: DecisionSettings, patch: Record<string, unknown>): { settings: DecisionSettings } | { field: string; reason: string } {
  const next: DecisionSettings = { ...current };
  for (const key of SETTING_KEYS) {
    const value = patch[key];
    if (value === undefined) continue;
    if (key === "time_zone") {
      if (!isTimeZone(value)) return { field: key, reason: "an IANA time zone, like Europe/Berlin" };
      next.time_zone = value;
      continue;
    }
    const [min, max] = RANGES[key];
    if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
      return { field: key, reason: `a whole number from ${min} to ${max}` };
    }
    next[key] = value;
  }
  return { settings: next };
}

export interface RuleSeat {
  seat_id: string;
  person_id: string;
  harness: string;
  plan: string;
  plan_label: string | null;
  monthly_microusd: number;
  started_on: string;
}

export interface SeatFacts {
  seen: boolean;
  harness_last_day: string | null;
  weekly_peaks: (number | null)[];
  peak_30d: number | null;
  peak_prev_30d: number | null;
  cap_hits_30d: number;
  rate_limit_days_30d: number | null;
  active_days_30d: number;
  active_days_prev_30d: number;
  sessions_30d: number;
  last_decided_on: string | null;
}

export type SkipReason = "not_seen" | "stalled" | "cooldown";
export type RuleKind = "upgrade" | "downgrade" | "cancel";

export interface Proposal {
  kind: RuleKind | "budget_warning";
  plan: string | null;
  evidence: Record<string, unknown>;
  reason_text: string;
}

export type Verdict = { skip: SkipReason } | Proposal | null;

const HARNESS_NAMES: Record<string, string> = {
  claude: "Claude",
  codex: "Codex",
  opencode: "OpenCode",
  cursor: "Cursor",
  pi: "Pi",
  grok: "Grok",
  antigravity: "Antigravity",
  gemini: "Gemini",
};

export const harnessName = (harness: string) => HARNESS_NAMES[harness] ?? "the agent";
export const planName = (plan: string, label: string | null = null) => (plan === OTHER_PLAN ? (label ?? "Other") : (PLAN_NAMES[plan] ?? plan));
const days = (n: number) => `${n} ${n === 1 ? "day" : "days"}`;
const times = (n: number) => `${n} ${n === 1 ? "time" : "times"}`;

export function skipOf(seat: RuleSeat, facts: SeatFacts, today: string): SkipReason | null {
  if (!facts.seen) return "not_seen";
  if (facts.harness_last_day === null || facts.harness_last_day < addDays(today, -(STALLED_DAYS - 1))) return "stalled";
  const cooldownFrom = addDays(today, -(COOLDOWN_DAYS - 1));
  if (seat.started_on >= cooldownFrom) return "cooldown";
  if (facts.last_decided_on !== null && facts.last_decided_on >= cooldownFrom) return "cooldown";
  return null;
}

function cancelOf(seat: RuleSeat, facts: SeatFacts, settings: DecisionSettings): Proposal | null {
  const evidence = {
    sessions_30d: facts.sessions_30d,
    active_days_30d: facts.active_days_30d,
    active_days_prev_30d: facts.active_days_prev_30d,
    cancel_active_days: settings.cancel_active_days,
  };
  const name = harnessName(seat.harness);
  if (facts.sessions_30d === 0 && facts.active_days_30d === 0) {
    return { kind: "cancel", plan: null, evidence, reason_text: `No ${name} sessions in the last 30 days.` };
  }
  if (facts.active_days_30d < settings.cancel_active_days && facts.active_days_prev_30d < settings.cancel_active_days) {
    return {
      kind: "cancel",
      plan: null,
      evidence,
      reason_text: `Used ${name} on ${days(facts.active_days_30d)} in the last 30 and ${days(facts.active_days_prev_30d)} in the 30 before.`,
    };
  }
  return null;
}

function upgradeOf(seat: RuleSeat, facts: SeatFacts, settings: DecisionSettings): Proposal | null {
  if (facts.active_days_30d < settings.upgrade_active_days) return null;
  const peakWeeks = facts.weekly_peaks.slice(0, PEAK_WEEKS).filter((peak) => peak !== null && peak >= settings.upgrade_peak_percent).length;
  const byPeaks = peakWeeks >= settings.upgrade_peak_weeks;
  const byCaps = facts.cap_hits_30d >= settings.upgrade_cap_hits;
  const byRateLimits = facts.rate_limit_days_30d !== null && facts.rate_limit_days_30d >= settings.upgrade_rate_limit_days;
  if (!byPeaks && !byCaps && !byRateLimits) return null;
  const up = isSeatHarness(seat.harness) ? (NEXT_PLAN_UP[seat.harness]?.[seat.plan] ?? null) : null;
  const reasons: string[] = [];
  if (byPeaks) reasons.push(`Reached ${settings.upgrade_peak_percent}% of the weekly limit in ${peakWeeks} of the last ${PEAK_WEEKS} weeks`);
  if (byCaps) reasons.push(`hit the 5-hour limit ${times(facts.cap_hits_30d)} in the last 30 days`);
  if (byRateLimits) reasons.push(`was rate limited on ${days(facts.rate_limit_days_30d ?? 0)} in the last 30`);
  const first = reasons.join(", and ");
  return {
    kind: "upgrade",
    plan: up,
    evidence: {
      weekly_peaks: facts.weekly_peaks.slice(0, PEAK_WEEKS),
      peak_weeks: peakWeeks,
      cap_hits_30d: facts.cap_hits_30d,
      rate_limit_days_30d: facts.rate_limit_days_30d,
      active_days_30d: facts.active_days_30d,
    },
    reason_text: `${first.charAt(0).toUpperCase()}${first.slice(1)}, on ${days(facts.active_days_30d)} of the last 30.${up ? ` ${planName(up)} is the next plan up.` : ""}`,
  };
}

const projected = (peak: number, from: number, to: number) => Math.round(((peak * from) / to) * 10) / 10;

function downgradeOf(seat: RuleSeat, facts: SeatFacts, settings: DecisionSettings): Proposal | null {
  if (seat.monthly_microusd < settings.downgrade_min_monthly_microusd) return null;
  if (!isSeatHarness(seat.harness)) return null;
  const down = NEXT_PLAN_DOWN[seat.harness]?.[seat.plan];
  if (!down) return null;
  const from = planRatio(seat.harness, seat.plan);
  const to = planRatio(seat.harness, down);
  if (from === null || to === null) return null;
  if (facts.peak_30d === null || facts.peak_prev_30d === null) return null;
  if (facts.cap_hits_30d > 0 || (facts.rate_limit_days_30d ?? 0) > 0) return null;
  const recent = projected(facts.peak_30d, from, to);
  const before = projected(facts.peak_prev_30d, from, to);
  if (recent >= settings.downgrade_peak_percent || before >= settings.downgrade_peak_percent) return null;
  return {
    kind: "downgrade",
    plan: down,
    evidence: {
      peak_30d: facts.peak_30d,
      peak_prev_30d: facts.peak_prev_30d,
      projected_30d: recent,
      projected_prev_30d: before,
      ratio_from: from,
      ratio_to: to,
      cap_hits_30d: facts.cap_hits_30d,
      rate_limit_days_30d: facts.rate_limit_days_30d,
      monthly_microusd: seat.monthly_microusd,
    },
    reason_text: `On ${planName(down)} the weekly peak would have been ${recent}% in the last 30 days and ${before}% in the 30 before, with no 5-hour limit hits.`,
  };
}

export function judgeSeat(seat: RuleSeat, facts: SeatFacts, settings: DecisionSettings, today: string): Verdict {
  const skip = skipOf(seat, facts, today);
  if (skip) return { skip };
  return rulesOf(seat, facts, settings);
}

export function rulesOf(seat: RuleSeat, facts: SeatFacts, settings: DecisionSettings): Proposal | null {
  return cancelOf(seat, facts, settings) ?? upgradeOf(seat, facts, settings) ?? downgradeOf(seat, facts, settings);
}

export function budgetWarningOf(seatsMonthly: number, budgetMonthly: number | null, settings: DecisionSettings): Proposal | null {
  if (budgetMonthly === null || budgetMonthly <= 0) return null;
  const percent = Math.floor((seatsMonthly * 100) / budgetMonthly);
  if (percent < settings.budget_warning_percent) return null;
  return {
    kind: "budget_warning",
    plan: null,
    evidence: { seats_monthly_microusd: seatsMonthly, budget_month_microusd: budgetMonthly, percent },
    reason_text: `Open seats cost ${usd(seatsMonthly)} a month, ${percent}% of the organization's ${usd(budgetMonthly)} budget.`,
  };
}

interface LocalParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

function localParts(ms: number, timeZone: string): LocalParts {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).formatToParts(new Date(ms));
  const part = (type: Intl.DateTimeFormatPartTypes) => Number(parts.find((entry) => entry.type === type)?.value ?? 0);
  return { year: part("year"), month: part("month"), day: part("day"), hour: part("hour"), minute: part("minute"), second: part("second") };
}

function zonedInstant(year: number, month: number, day: number, hour: number, timeZone: string): number {
  const wall = Date.UTC(year, month - 1, day, hour);
  let guess = wall;
  for (let pass = 0; pass < 2; pass += 1) {
    const local = localParts(guess, timeZone);
    const offset = Date.UTC(local.year, local.month - 1, local.day, local.hour, local.minute, local.second) - Math.floor(guess / 1000) * 1000;
    guess = wall - offset;
  }
  return guess;
}

export function nextLocalRun(nowMs: number, timeZone: string, hour = NIGHTLY_HOUR): number {
  const today = localParts(nowMs, timeZone);
  const atToday = zonedInstant(today.year, today.month, today.day, hour, timeZone);
  if (atToday > nowMs) return atToday;
  const tomorrow = new Date(Date.UTC(today.year, today.month - 1, today.day + 1));
  return zonedInstant(tomorrow.getUTCFullYear(), tomorrow.getUTCMonth() + 1, tomorrow.getUTCDate(), hour, timeZone);
}
