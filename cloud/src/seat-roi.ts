// Seat ROI (Team Dashboard 17): one verdict per open seat, from TD11's decision rules, with the monthly impact
// of acting on it and what the seat's use would have cost at list API prices. Pure, so the verdict table can be
// checked without a store.
//
// A verdict needs a full window of data. When Bridge never saw the harness used on the seat, when nobody's data
// for the harness arrived lately, or when the seat has fewer than 30 days of data, the verdict is `thin_data`
// and the rules' answer is still shown as a best guess, never as a recommendation.

import { harnessName, rulesOf, STALLED_DAYS, WINDOW_DAYS, type DecisionSettings, type RuleSeat, type SeatFacts } from "./decision-rules";
import { addDays } from "./seat-cost";

export const ROI_VERDICTS = ["thin_data", "barely_used", "needs_more", "at_limit", "could_downgrade", "right_sized"] as const;
export type RoiVerdict = (typeof ROI_VERDICTS)[number];
export type RoiGuess = Exclude<RoiVerdict, "thin_data">;

/** The days of data a verdict needs: the rules' window. */
export const ROI_MIN_DAYS = WINDOW_DAYS;

export interface RoiInput {
  seat: RuleSeat;
  facts: SeatFacts;
  /** The first day Bridge saw the person use the harness, or null for never. */
  first_seen_day: string | null;
  settings: DecisionSettings;
  today: string;
  /** The latest monthly price of a plan on this seat's harness, or null when it is not known. */
  price_of: (plan: string) => number | null;
  /** The person's `subscription` turn cost on the harness in the window, or null when none was priced. */
  api_equivalent_microusd: number | null;
  /** What the seat cost over the window. */
  seat_cost_microusd: number;
}

export interface RoiAnswer {
  verdict: RoiVerdict;
  reason: string;
  best_guess: RoiGuess;
  suggested_plan: string | null;
  monthly_impact_microusd: number | null;
  value_multiple: number | null;
}

const days = (n: number) => `${n} ${n === 1 ? "day" : "days"}`;

/** Whole days from `from` to `to`, both counted. */
const daysThrough = (from: string, to: string) => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000) + 1;

/** Why a seat's data is too thin for a verdict, in words, or null when it is enough. */
export function thinDataReason(input: Pick<RoiInput, "seat" | "facts" | "first_seen_day" | "today">): string | null {
  const { seat, facts, first_seen_day: firstSeen, today } = input;
  const name = harnessName(seat.harness);
  if (!facts.seen || firstSeen === null) return `Bridge has not seen ${name} used on this seat yet; verdicts need ${ROI_MIN_DAYS} days of data.`;
  if (facts.harness_last_day === null || facts.harness_last_day < addDays(today, -(STALLED_DAYS - 1))) {
    return `No ${name} data has reached Bridge in the last ${STALLED_DAYS} days; verdicts need fresh data.`;
  }
  const since = seat.started_on > firstSeen ? seat.started_on : firstSeen;
  const have = Math.max(0, daysThrough(since, today));
  if (have < ROI_MIN_DAYS) return `Only ${days(have)} of ${name} data on this seat; verdicts need ${ROI_MIN_DAYS}.`;
  return null;
}

/** The verdict, impact and value multiple of one open seat. */
export function seatRoi(input: RoiInput): RoiAnswer {
  const { seat, facts, settings } = input;
  const proposal = rulesOf(seat, facts, settings);
  let guess: RoiGuess = "right_sized";
  let suggested: string | null = null;
  if (proposal?.kind === "cancel") guess = "barely_used";
  else if (proposal?.kind === "upgrade") {
    guess = proposal.plan === null ? "at_limit" : "needs_more";
    suggested = proposal.plan;
  } else if (proposal?.kind === "downgrade") {
    guess = "could_downgrade";
    suggested = proposal.plan;
  }
  const reason =
    proposal?.reason_text ??
    `Used ${harnessName(seat.harness)} on ${days(facts.active_days_30d)} of the last ${WINDOW_DAYS}, within the plan's limits.`;
  const thin = thinDataReason(input);
  return {
    verdict: thin === null ? guess : "thin_data",
    reason: thin ?? reason,
    best_guess: guess,
    suggested_plan: suggested,
    monthly_impact_microusd: impactOf(guess, suggested, seat.monthly_microusd, input.price_of),
    value_multiple: valueMultiple(input.api_equivalent_microusd, input.seat_cost_microusd, seat.monthly_microusd),
  };
}

/** What acting on the guess changes the monthly bill by: positive costs more, negative saves. */
function impactOf(guess: RoiGuess, suggested: string | null, monthly: number, priceOf: (plan: string) => number | null): number | null {
  if (guess === "barely_used") return -monthly;
  if ((guess === "needs_more" || guess === "could_downgrade") && suggested !== null) {
    const next = priceOf(suggested);
    return next === null ? null : next - monthly;
  }
  return null;
}

/** The API-equivalent over the seat's cost in the window, to one decimal; null when either side is missing. */
export function valueMultiple(apiEquivalent: number | null, seatCost: number, monthly: number): number | null {
  if (apiEquivalent === null || monthly <= 0 || seatCost <= 0) return null;
  return Math.round((apiEquivalent / seatCost) * 10) / 10;
}
