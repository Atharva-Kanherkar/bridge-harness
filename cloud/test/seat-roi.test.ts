import { describe, expect, it } from "vitest";
import { DEFAULT_DECISION_SETTINGS, type RuleSeat, type SeatFacts } from "../src/decision-rules";
import { type RoiInput, seatRoi, valueMultiple } from "../src/seat-roi";
import { addDays } from "../src/seat-cost";

const USD = 1_000_000;
const TODAY = "2026-12-17";
const PRICES: Record<string, number> = { pro: 20 * USD, max5x: 100 * USD, max20x: 200 * USD };

function seat(overrides: Partial<RuleSeat> = {}): RuleSeat {
  return {
    seat_id: "seat_1",
    person_id: "user_1",
    harness: "claude",
    plan: "pro",
    plan_label: null,
    monthly_microusd: 20 * USD,
    started_on: "2026-06-01",
    ...overrides,
  };
}

/** A seat used most days and well inside its limits. */
function facts(overrides: Partial<SeatFacts> = {}): SeatFacts {
  return {
    seen: true,
    harness_last_day: TODAY,
    weekly_peaks: [40, 35, 50, 45],
    peak_30d: 50,
    peak_prev_30d: 45,
    cap_hits_30d: 0,
    rate_limit_days_30d: 0,
    active_days_30d: 18,
    active_days_prev_30d: 17,
    sessions_30d: 60,
    last_decided_on: null,
    ...overrides,
  };
}

function input(overrides: Partial<RoiInput> = {}): RoiInput {
  return {
    seat: seat(),
    facts: facts(),
    first_seen_day: "2026-06-01",
    settings: DEFAULT_DECISION_SETTINGS,
    today: TODAY,
    price_of: (plan) => PRICES[plan] ?? null,
    api_equivalent_microusd: 64 * USD,
    seat_cost_microusd: 20 * USD,
    ...overrides,
  };
}

const UPGRADE: Partial<SeatFacts> = { weekly_peaks: [95, 97, 99, 60], cap_hits_30d: 8 };

describe("seat ROI verdicts", () => {
  it("calls a one-week seat thin data with the 7-day reason, and still gives a best guess", () => {
    const answer = seatRoi(input({ seat: seat({ started_on: addDays(TODAY, -6) }), facts: facts(UPGRADE) }));
    expect(answer.verdict).toBe("thin_data");
    expect(answer.reason).toBe("Only 7 days of Claude data on this seat; verdicts need 30.");
    expect(answer.best_guess).toBe("needs_more");
    expect(answer.suggested_plan).toBe("max5x");
  });

  it("counts the days from when Bridge first saw the harness used, when that is later than the seat", () => {
    const answer = seatRoi(input({ first_seen_day: addDays(TODAY, -9) }));
    expect(answer).toMatchObject({ verdict: "thin_data", reason: "Only 10 days of Claude data on this seat; verdicts need 30.", best_guess: "right_sized" });
    expect(seatRoi(input({ first_seen_day: addDays(TODAY, -29) })).verdict).toBe("right_sized");
  });

  it("calls a never-seen seat thin data", () => {
    const answer = seatRoi(input({ facts: facts({ seen: false, sessions_30d: 0, active_days_30d: 0, active_days_prev_30d: 0 }), first_seen_day: null }));
    expect(answer.verdict).toBe("thin_data");
    expect(answer.reason).toBe("Bridge has not seen Claude used on this seat yet; verdicts need 30 days of data.");
    expect(answer.best_guess).toBe("barely_used");
  });

  it("calls a seat whose harness went quiet thin data", () => {
    const answer = seatRoi(input({ facts: facts({ harness_last_day: addDays(TODAY, -7) }) }));
    expect(answer.verdict).toBe("thin_data");
    expect(answer.reason).toBe("No Claude data has reached Bridge in the last 7 days; verdicts need fresh data.");
  });

  it("calls cancel facts barely used, saving the monthly price", () => {
    const answer = seatRoi(input({ facts: facts({ active_days_30d: 2, active_days_prev_30d: 1, sessions_30d: 3 }) }));
    expect(answer).toMatchObject({ verdict: "barely_used", best_guess: "barely_used", monthly_impact_microusd: -20 * USD, suggested_plan: null });
    expect(answer.reason).toBe("Used Claude on 2 days in the last 30 and 1 day in the 30 before.");
  });

  it("calls upgrade facts on Pro needs more, costing the price difference", () => {
    const answer = seatRoi(input({ facts: facts(UPGRADE) }));
    expect(answer).toMatchObject({ verdict: "needs_more", suggested_plan: "max5x", monthly_impact_microusd: 80 * USD });
  });

  it("gives no impact when the next plan's price is unknown", () => {
    expect(seatRoi(input({ facts: facts(UPGRADE), price_of: () => null })).monthly_impact_microusd).toBeNull();
  });

  it("calls upgrade facts on the top plan at its limit, with no impact", () => {
    const answer = seatRoi(input({ seat: seat({ plan: "max20x", monthly_microusd: 200 * USD }), facts: facts(UPGRADE) }));
    expect(answer).toMatchObject({ verdict: "at_limit", suggested_plan: null, monthly_impact_microusd: null });
  });

  it("calls downgrade facts could downgrade, saving the difference", () => {
    const answer = seatRoi(input({ seat: seat({ plan: "max20x", monthly_microusd: 200 * USD }), facts: facts({ peak_30d: 10, peak_prev_30d: 12 }) }));
    expect(answer).toMatchObject({ verdict: "could_downgrade", suggested_plan: "max5x", monthly_impact_microusd: -100 * USD });
  });

  it("calls a quiet but healthy seat right sized, with no impact", () => {
    const answer = seatRoi(input());
    expect(answer).toMatchObject({ verdict: "right_sized", best_guess: "right_sized", monthly_impact_microusd: null });
    expect(answer.reason).toBe("Used Claude on 18 days of the last 30, within the plan's limits.");
  });

  it("gives 6.4x for $640 of API-equivalent on a $100 seat over a full window, and none without a price or use", () => {
    expect(valueMultiple(640 * USD, 100 * USD, 100 * USD)).toBe(6.4);
    expect(seatRoi(input({ api_equivalent_microusd: 640 * USD, seat_cost_microusd: 100 * USD, seat: seat({ plan: "max5x", monthly_microusd: 100 * USD }) })).value_multiple).toBe(6.4);
    expect(valueMultiple(640 * USD, 0, 0)).toBeNull();
    expect(valueMultiple(640 * USD, 0, 100 * USD)).toBeNull();
    expect(valueMultiple(null, 100 * USD, 100 * USD)).toBeNull();
  });
});
