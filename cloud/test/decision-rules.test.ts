// The plan decision rules (#1435), pure: every rule with a passing and a
// failing fixture, every skip reason, the settings and the nightly time.

import { describe, expect, it } from "vitest";
import {
  budgetWarningOf,
  DEFAULT_DECISION_SETTINGS,
  isTimeZone,
  judgeSeat,
  mergeSettings,
  nextLocalRun,
  type RuleSeat,
  type SeatFacts,
} from "../src/decision-rules";

const TODAY = "2026-12-12";
const settings = DEFAULT_DECISION_SETTINGS;

const seat = (over: Partial<RuleSeat> = {}): RuleSeat => ({
  seat_id: "seat_1",
  person_id: "p_ada",
  harness: "claude",
  plan: "max5x",
  plan_label: null,
  monthly_microusd: 100_000_000,
  started_on: "2026-09-01",
  ...over,
});

/** A seat in steady, unremarkable use. */
const facts = (over: Partial<SeatFacts> = {}): SeatFacts => ({
  seen: true,
  harness_last_day: TODAY,
  weekly_peaks: [50, 50, 50, 50],
  peak_30d: 50,
  peak_prev_30d: 50,
  cap_hits_30d: 0,
  rate_limit_days_30d: null,
  active_days_30d: 12,
  active_days_prev_30d: 12,
  sessions_30d: 30,
  last_decided_on: null,
  ...over,
});

describe("skips", () => {
  it("skips a seat nobody ever saw used: not set up is not the same as not using", () => {
    expect(judgeSeat(seat(), facts({ seen: false, sessions_30d: 0, active_days_30d: 0 }), settings, TODAY)).toEqual({ skip: "not_seen" });
  });

  it("skips every seat of a harness nobody reported on for 7 days, instead of cancelling them all", () => {
    expect(judgeSeat(seat(), facts({ harness_last_day: "2026-12-05", sessions_30d: 0, active_days_30d: 0 }), settings, TODAY)).toEqual({ skip: "stalled" });
    expect(judgeSeat(seat(), facts({ harness_last_day: null, sessions_30d: 0, active_days_30d: 0 }), settings, TODAY)).toEqual({ skip: "stalled" });
    // Reported 6 days ago: within the 7 days.
    expect(judgeSeat(seat(), facts({ harness_last_day: "2026-12-06", sessions_30d: 0, active_days_30d: 0 }), settings, TODAY)).toMatchObject({ kind: "cancel" });
  });

  it("skips a seat started or decided in the last 30 days", () => {
    expect(judgeSeat(seat({ started_on: "2026-11-13" }), facts({ sessions_30d: 0, active_days_30d: 0 }), settings, TODAY)).toEqual({ skip: "cooldown" });
    expect(judgeSeat(seat(), facts({ sessions_30d: 0, active_days_30d: 0, last_decided_on: "2026-11-20" }), settings, TODAY)).toEqual({ skip: "cooldown" });
    // 30 days ago is outside the window.
    expect(judgeSeat(seat({ started_on: "2026-11-12" }), facts({ sessions_30d: 0, active_days_30d: 0 }), settings, TODAY)).toMatchObject({ kind: "cancel" });
  });

  it("says nothing about a seat in steady use", () => {
    expect(judgeSeat(seat(), facts(), settings, TODAY)).toBeNull();
  });
});

describe("cancel", () => {
  it("proposes cancelling a seat with no session in 30 days", () => {
    const verdict = judgeSeat(seat(), facts({ sessions_30d: 0, active_days_30d: 0 }), settings, TODAY);
    expect(verdict).toMatchObject({ kind: "cancel", plan: null, reason_text: "No Claude sessions in the last 30 days." });
  });

  it("proposes cancelling a seat used on fewer than 4 days in each of two months", () => {
    const verdict = judgeSeat(seat(), facts({ sessions_30d: 3, active_days_30d: 2, active_days_prev_30d: 3 }), settings, TODAY);
    expect(verdict).toMatchObject({ kind: "cancel", reason_text: "Used Claude on 2 days in the last 30 and 3 days in the 30 before." });
  });

  it("counts turns on a session started earlier as use", () => {
    expect(judgeSeat(seat(), facts({ sessions_30d: 0, active_days_30d: 5 }), settings, TODAY)).toBeNull();
  });

  it("keeps a seat that was quiet for one month only", () => {
    expect(judgeSeat(seat(), facts({ sessions_30d: 3, active_days_30d: 2, active_days_prev_30d: 9 }), settings, TODAY)).toBeNull();
  });
});

describe("upgrade", () => {
  const busy = { active_days_30d: 22 };

  it("proposes the next plan up after 3 of 4 weeks at the weekly limit", () => {
    const verdict = judgeSeat(seat({ plan: "pro" }), facts({ ...busy, weekly_peaks: [95, 91, 60, 100], peak_30d: 100 }), settings, TODAY);
    expect(verdict).toMatchObject({
      kind: "upgrade",
      plan: "max5x",
      evidence: { peak_weeks: 3, rate_limit_days_30d: null },
      reason_text: "Reached 90% of the weekly limit in 3 of the last 4 weeks, on 22 days of the last 30. Max 5x is the next plan up.",
    });
  });

  it("proposes an upgrade after 6 five-hour limit hits", () => {
    const verdict = judgeSeat(seat({ plan: "max20x" }), facts({ ...busy, cap_hits_30d: 6 }), settings, TODAY);
    expect(verdict).toMatchObject({ kind: "upgrade", plan: null, reason_text: "Hit the 5-hour limit 6 times in the last 30 days, on 22 days of the last 30." });
  });

  it("does not upgrade on 2 weeks at the limit, 5 cap hits, or unknown rate limits", () => {
    expect(judgeSeat(seat(), facts({ ...busy, weekly_peaks: [95, 91, null, 60], cap_hits_30d: 5 }), settings, TODAY)).toBeNull();
    expect(judgeSeat(seat(), facts({ ...busy, rate_limit_days_30d: null }), settings, TODAY)).toBeNull();
  });

  it("upgrades on rate-limit days once they are known", () => {
    expect(judgeSeat(seat(), facts({ ...busy, rate_limit_days_30d: 6 }), settings, TODAY)).toMatchObject({ kind: "upgrade" });
  });

  it("does not upgrade someone under the active-day floor, however hard they hit the limit", () => {
    expect(judgeSeat(seat(), facts({ active_days_30d: 14, weekly_peaks: [100, 100, 100, 100], cap_hits_30d: 20 }), settings, TODAY)).toBeNull();
  });

  it("honours the organization's thresholds", () => {
    const strict = { ...settings, upgrade_peak_weeks: 4 };
    expect(judgeSeat(seat(), facts({ ...busy, weekly_peaks: [95, 91, 60, 100] }), strict, TODAY)).toBeNull();
  });
});

describe("downgrade", () => {
  it("proposes Pro for a Max 5x seat whose peak projects under 80% for two months", () => {
    const verdict = judgeSeat(seat(), facts({ peak_30d: 12, peak_prev_30d: 15.5 }), settings, TODAY);
    expect(verdict).toMatchObject({
      kind: "downgrade",
      plan: "pro",
      evidence: { projected_30d: 60, projected_prev_30d: 77.5, ratio_from: 5, ratio_to: 1 },
      reason_text: "On Pro the weekly peak would have been 60% in the last 30 days and 77.5% in the 30 before, with no 5-hour limit hits.",
    });
  });

  it("projects Max 20x onto Max 5x and Team Premium onto Team Standard", () => {
    expect(judgeSeat(seat({ plan: "max20x", monthly_microusd: 200_000_000 }), facts({ peak_30d: 10, peak_prev_30d: 19 }), settings, TODAY)).toMatchObject({
      kind: "downgrade",
      plan: "max5x",
    });
    expect(judgeSeat(seat({ plan: "team_premium", monthly_microusd: 150_000_000 }), facts({ peak_30d: 10, peak_prev_30d: 10 }), settings, TODAY)).toMatchObject({
      kind: "downgrade",
      plan: "team_standard",
      evidence: { projected_30d: 50 },
    });
  });

  it("does not downgrade when either month projects to 80% or more", () => {
    expect(judgeSeat(seat(), facts({ peak_30d: 12, peak_prev_30d: 16 }), settings, TODAY)).toBeNull();
  });

  it("does not downgrade a seat under $100 a month", () => {
    expect(judgeSeat(seat({ monthly_microusd: 99_990_000 }), facts({ peak_30d: 1, peak_prev_30d: 1 }), settings, TODAY)).toBeNull();
  });

  it("does not downgrade after a 5-hour limit hit", () => {
    expect(judgeSeat(seat(), facts({ peak_30d: 1, peak_prev_30d: 1, cap_hits_30d: 1 }), settings, TODAY)).toBeNull();
  });

  it("does not downgrade without a reading in both months", () => {
    expect(judgeSeat(seat(), facts({ peak_30d: 1, peak_prev_30d: null }), settings, TODAY)).toBeNull();
  });

  it("never proposes a downgrade for a plan with no known ratio", () => {
    expect(judgeSeat(seat({ harness: "codex", plan: "chatgpt_pro", monthly_microusd: 200_000_000 }), facts({ peak_30d: 1, peak_prev_30d: 1 }), settings, TODAY)).toBeNull();
    expect(judgeSeat(seat({ plan: "other", plan_label: "Max (custom)" }), facts({ peak_30d: 1, peak_prev_30d: 1 }), settings, TODAY)).toBeNull();
    expect(judgeSeat(seat({ plan: "pro" }), facts({ peak_30d: 1, peak_prev_30d: 1 }), settings, TODAY)).toBeNull();
  });
});

describe("budget warning", () => {
  it("warns when open seats reach 80% of the organization budget", () => {
    expect(budgetWarningOf(850_000_000, 1_000_000_000, settings)).toMatchObject({
      kind: "budget_warning",
      evidence: { percent: 85 },
      reason_text: "Open seats cost $850.00 a month, 85% of the organization's $1,000.00 budget.",
    });
  });

  it("is quiet under 80% and without an organization budget", () => {
    expect(budgetWarningOf(790_000_000, 1_000_000_000, settings)).toBeNull();
    expect(budgetWarningOf(5_000_000_000, null, settings)).toBeNull();
  });
});

describe("settings", () => {
  it("keeps what is not given and checks what is", () => {
    expect(mergeSettings(settings, { time_zone: "Asia/Kolkata", upgrade_cap_hits: 8 })).toEqual({
      settings: { ...settings, time_zone: "Asia/Kolkata", upgrade_cap_hits: 8 },
    });
    expect(mergeSettings(settings, { time_zone: "Mars/Base" })).toMatchObject({ field: "time_zone" });
    expect(mergeSettings(settings, { upgrade_peak_weeks: 5 })).toEqual({ field: "upgrade_peak_weeks", reason: "a whole number from 1 to 4" });
    expect(mergeSettings(settings, { downgrade_peak_percent: 80.5 })).toMatchObject({ field: "downgrade_peak_percent" });
    expect(mergeSettings(settings, { cancel_active_days: "4" })).toMatchObject({ field: "cancel_active_days" });
  });

  it("knows a time zone by its IANA name", () => {
    expect(isTimeZone("America/New_York")).toBe(true);
    expect(isTimeZone("Mars/Base")).toBe(false);
    expect(isTimeZone("")).toBe(false);
  });
});

const at = (iso: string) => Date.parse(iso);

describe("the nightly run", () => {
  it("runs at the next 04:00 in UTC", () => {
    expect(new Date(nextLocalRun(at("2026-12-12T03:59:00Z"), "UTC")).toISOString()).toBe("2026-12-12T04:00:00.000Z");
    expect(new Date(nextLocalRun(at("2026-12-12T04:00:00Z"), "UTC")).toISOString()).toBe("2026-12-13T04:00:00.000Z");
  });

  it("runs at 04:00 in the organization's time zone, across a daylight saving change", () => {
    // New York leaves summer time on 2026-11-01 at 02:00.
    expect(new Date(nextLocalRun(at("2026-10-31T12:00:00Z"), "America/New_York")).toISOString()).toBe("2026-11-01T09:00:00.000Z");
    expect(new Date(nextLocalRun(at("2026-11-01T09:00:00Z"), "America/New_York")).toISOString()).toBe("2026-11-02T09:00:00.000Z");
    expect(new Date(nextLocalRun(at("2026-10-30T12:00:00Z"), "America/New_York")).toISOString()).toBe("2026-10-31T08:00:00.000Z");
  });

  it("runs at 04:00 India time, a half-hour zone", () => {
    expect(new Date(nextLocalRun(at("2026-12-12T00:00:00Z"), "Asia/Kolkata")).toISOString()).toBe("2026-12-12T22:30:00.000Z");
  });
});

describe("plans", () => {
  it("names only real plans as the next one up or down, and gives each a ratio when it can be downgraded", async () => {
    const { NEXT_PLAN_DOWN, NEXT_PLAN_UP, isPlanFor, planRatio } = await import("../src/plans");
    for (const table of [NEXT_PLAN_UP, NEXT_PLAN_DOWN]) {
      for (const [harness, moves] of Object.entries(table)) {
        for (const [from, to] of Object.entries(moves ?? {})) {
          expect(isPlanFor(harness as "claude", from), `${harness}.${from}`).toBe(true);
          expect(isPlanFor(harness as "claude", to), `${harness}.${to}`).toBe(true);
        }
      }
    }
    for (const [harness, moves] of Object.entries(NEXT_PLAN_DOWN)) {
      for (const [from, to] of Object.entries(moves ?? {})) {
        expect(planRatio(harness, from) ?? 0, `${from} above ${to}`).toBeGreaterThan(planRatio(harness, to) ?? Infinity);
      }
    }
  });
});
