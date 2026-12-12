// Seat plans and what a seat costs over a range (#1431).

import { describe, expect, it } from "vitest";
import { isPlanFor, plansFor, suggestedPlan } from "../src/plans";
import { addDays, daysInMonth, flagOf, openDays, seatCostIn } from "../src/seat-cost";

describe("seat plans", () => {
  it("names plans per harness and takes other everywhere", () => {
    expect(plansFor("claude")).toEqual(["pro", "max5x", "max20x", "team_standard", "team_premium", "enterprise", "other"]);
    expect(plansFor("codex")).toEqual(["chatgpt_plus", "chatgpt_pro", "chatgpt_business", "chatgpt_enterprise", "other"]);
    expect(plansFor("cursor")).toEqual(["other"]);
    expect(plansFor("opencode")).toEqual(["other"]);
    expect(isPlanFor("claude", "max20x")).toBe(true);
    expect(isPlanFor("codex", "max20x")).toBe(false);
    expect(isPlanFor("cursor", "pro")).toBe(false);
    expect(isPlanFor("cursor", "other")).toBe(true);
  });

  it("reads the plan text a Mac sends as a suggested plan, ignoring case", () => {
    const cases: [string, string, string, string | null][] = [
      ["claude", "Pro", "pro", null],
      ["claude", "Max", "max5x", null],
      ["claude", "Max (5x)", "max5x", null],
      ["claude", "Max (20x)", "max20x", null],
      ["claude", "MAX (20X)", "max20x", null],
      ["claude", "Team", "team_standard", null],
      ["claude", "Enterprise", "enterprise", null],
      ["claude", "claude_free", "other", "claude_free"],
      ["codex", "plus", "chatgpt_plus", null],
      ["codex", "pro", "chatgpt_pro", null],
      ["codex", "team", "chatgpt_business", null],
      ["codex", "Business", "chatgpt_business", null],
      ["codex", "enterprise", "chatgpt_enterprise", null],
      ["codex", "edu", "other", "edu"],
      ["cursor", "Pro", "other", "Pro"],
    ];
    for (const [harness, text, plan, label] of cases) {
      expect(suggestedPlan(harness, text), `${harness} ${text}`).toEqual({ plan, plan_label: label });
    }
  });
});

describe("what a seat costs", () => {
  const TODAY = "2026-12-11";

  it("knows the days in each month, leap Februaries included", () => {
    expect([daysInMonth("2026-01-15"), daysInMonth("2026-02-01"), daysInMonth("2028-02-10"), daysInMonth("2026-04-30")]).toEqual([31, 28, 29, 30]);
    expect(addDays("2026-12-31", 1)).toBe("2027-01-01");
    expect(addDays("2028-03-01", -1)).toBe("2028-02-29");
  });

  it("costs exactly the monthly price for a whole month of 28, 29, 30 or 31 days", () => {
    const seat = { started_on: "2020-01-01", ended_on: null, monthly_microusd: 200_000_000 };
    for (const [from, to] of [
      ["2026-02-01", "2026-02-28"],
      ["2028-02-01", "2028-02-29"],
      ["2026-04-01", "2026-04-30"],
      ["2026-01-01", "2026-01-31"],
    ]) {
      // A later "today", so the leap February of 2028 has already passed.
      expect(seatCostIn(seat, from as string, to as string, "2030-01-01"), `${from}..${to}`).toBe(200_000_000);
    }
    // Twelve whole months.
    expect(seatCostIn(seat, "2025-01-01", "2025-12-31", TODAY)).toBe(12 * 200_000_000);
  });

  it("prorates by day within each month, rounding once for the range", () => {
    const seat = { started_on: "2026-01-20", ended_on: "2026-02-15", monthly_microusd: 31_000_000 };
    // January 20 to 31 is 12 of 31 days; February 1 to 14 is 14 of 28.
    expect(seatCostIn(seat, "2026-01-01", "2026-03-31", TODAY)).toBe(Math.round(31_000_000 * (12 / 31) + 31_000_000 * (14 / 28)));
    expect(seatCostIn(seat, "2026-01-01", "2026-01-31", TODAY)).toBe(12_000_000);
    // The end day itself is the first day without the seat.
    expect(openDays(seat, "2026-02-01", "2026-02-28", TODAY)).toEqual(["2026-02-01", "2026-02-14"]);
    expect(seatCostIn(seat, "2026-02-15", "2026-02-28", TODAY)).toBe(0);
    // Exact half-way sums round half up without floating-point drift.
    expect(seatCostIn({ started_on: "2026-02-28", ended_on: "2026-03-02", monthly_microusd: 434 }, "2026-02-01", "2026-03-31", TODAY)).toBe(30);
  });

  it("counts an open seat up to today, and nothing before it starts or once it ends on its first day", () => {
    const open = { started_on: "2026-12-01", ended_on: null, monthly_microusd: 31_000_000 };
    expect(openDays(open, "2026-12-01", "2026-12-31", TODAY)).toEqual(["2026-12-01", "2026-12-11"]);
    expect(seatCostIn(open, "2026-12-01", "2026-12-31", TODAY)).toBe(11_000_000);
    expect(seatCostIn(open, "2026-11-01", "2026-11-30", TODAY)).toBe(0);
    expect(seatCostIn({ ...open, ended_on: "2026-12-01" }, "2026-12-01", "2026-12-31", TODAY)).toBe(0);
  });

  it("flags an open seat unconfirmed when never seen and stale when not seen in 14 days", () => {
    expect(flagOf(null, TODAY)).toBe("unconfirmed");
    expect(flagOf(TODAY, TODAY)).toBeNull();
    expect(flagOf("2026-11-28", TODAY)).toBeNull();
    expect(flagOf("2026-11-27", TODAY)).toBe("stale");
  });
});
