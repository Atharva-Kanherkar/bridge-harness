// Whether a playbook helped (#1440): the estimate, its interval, every
// verdict and every reason there is too little data, on known numbers.

import { describe, expect, it } from "vitest";
import {
  afterDaysFor,
  bytesOf,
  differenceInDifferences,
  flagReasonOf,
  measure,
  overlap,
  renderBody,
  TEAM_HEADING,
  teamLine,
  tokensOf,
  type GroupStats,
  type MeasureInput,
  type WindowStats,
} from "../src/playbook-measure";

const DAY = 86_400_000;
const PUBLISHED = "2026-11-01T00:00:00.000Z";
const at = (days: number) => Date.parse(PUBLISHED) + days * DAY;
const FAILURES = { kind: "turn_failure_rate" } as const;
/** A binomial variance with one success and one failure added. */
const adjustedVariance = (num: number, den: number) => ((num + 1) / (den + 2)) * (1 - (num + 1) / (den + 2)) / (den + 2);

/** A window of `den` turns with `num` failures, from `sessions` sessions of `people` people. */
const win = (num: number, den: number, sessions = 200, people = 10, daily: number[] = []): WindowStats => ({ num, den, sessions, people, daily });
const group = (prior: WindowStats, before: WindowStats, after: WindowStats): GroupStats => ({ prior, before, after });
const flat = (rate: number) => win(rate * 2000, 2000);
/** A mean over days: one session a day, each worth its value. */
const days = (values: number[]) => win(values.reduce((sum, value) => sum + value, 0), values.length, 200, 10, values);

function input(overrides: Partial<MeasureInput> = {}): MeasureInput {
  return {
    metric: FAILURES,
    published_at: PUBLISHED,
    now_ms: at(30),
    after_days: 28,
    treatment: group(flat(0.2), flat(0.2), flat(0.1)),
    comparison: group(flat(0.2), flat(0.2), flat(0.2)),
    adherence: { in_scope: 100, reporting: 100, delivered: 80 },
    last_used: "2026-11-20T00:00:00.000Z",
    novelty: { weeks_1_2: win(12, 100), weeks_3_4: win(8, 100) },
    guardrails: { cost_per_session: { before: 400_000, after: 390_000 }, prs: { before: { merged: 4, closed: 1 }, after: { merged: 6, closed: 1 } } },
    ...overrides,
  };
}

describe("the estimate", () => {
  it("is the treatment's change minus the comparison's, with a 95% interval", () => {
    const did = differenceInDifferences(FAILURES, { earlier: win(40, 200), later: win(20, 200) }, { earlier: win(40, 200), later: win(40, 200) });
    expect(did?.estimate).toBeCloseTo(-0.1, 10);
    // Two windows at 0.2 and one at 0.1, each binomial over 200 trials, with
    // one success and one failure added to each (Agresti and Caffo).
    const spread = Math.sqrt(3 * adjustedVariance(40, 200) + adjustedVariance(20, 200));
    expect(did?.interval[0]).toBeCloseTo(-0.1 - 1.96 * spread, 10);
    expect(did?.interval[1]).toBeCloseTo(-0.1 + 1.96 * spread, 10);
  });

  it("estimates a mean's variance from its days, and gives none from one day", () => {
    const cost = { kind: "cost_per_session" } as const;
    expect(differenceInDifferences(cost, { earlier: days([10, 12, 11]), later: days([8, 9, 7]) }, { earlier: days([10, 11, 12]), later: days([10, 12, 11]) })?.estimate).toBeCloseTo(-3, 10);
    expect(differenceInDifferences(cost, { earlier: days([10]), later: days([8, 9]) }, { earlier: days([10, 11]), later: days([10, 12]) })).toBeNull();
  });

  it("is absent when a window has no denominator", () => {
    expect(differenceInDifferences(FAILURES, { earlier: win(0, 0), later: win(1, 10) }, { earlier: win(1, 10), later: win(1, 10) })).toBeNull();
  });
});

describe("the verdict", () => {
  it("says likely helped, likely hurt or no detectable change from the interval", () => {
    expect(measure(input()).verdict).toBe("likely_helped");
    expect(measure(input({ treatment: group(flat(0.2), flat(0.2), flat(0.3)) })).verdict).toBe("likely_hurt");
    expect(measure(input({ treatment: group(flat(0.2), flat(0.2), flat(0.2)) })).verdict).toBe("no_detectable_change");
    const helped = measure(input());
    expect(helped.estimate).toBeCloseTo(-0.1, 10);
    expect(helped.interval?.[1]).toBeLessThan(0);
    expect(helped.novelty).toEqual({ weeks_1_2: 0.12, weeks_3_4: 0.08 });
  });

  it("is measuring before day 28, with adherence already shown", () => {
    const early = measure(input({ now_ms: at(10), after_days: 10 }));
    expect(early.verdict).toBe("measuring");
    expect(early.adherence).toBe(0.8);
    expect(early.estimate).toBeUndefined();
  });

  it("names why there is not enough data, and never carries an estimate then", () => {
    const cases: [Partial<MeasureInput>, string][] = [
      [{ metric: null }, "no_metric"],
      [{ comparison: null }, "no_comparison"],
      [{ treatment: group(flat(0.2), win(40, 200, 29, 10), flat(0.1)) }, "too_few_sessions"],
      [{ comparison: group(flat(0.2), flat(0.2), win(40, 200, 200, 4)) }, "too_few_people"],
      [{ adherence: { in_scope: 100, reporting: 100, delivered: 29 } }, "not_adopted"],
      // Enough sessions, but only 29 failed-or-not turns in one window.
      [{ treatment: group(flat(0.2), win(6, 29), flat(0.1)) }, "too_few_observations"],
      // Below Activity nobody reports a delivery: adoption is unknown, not zero.
      [{ adherence: { in_scope: 100, reporting: 0, delivered: 0 } }, "delivery_unknown"],
      // The treatment was already falling faster before it was published.
      [{ treatment: group(flat(0.4), flat(0.2), flat(0.1)) }, "pretrend"],
    ];
    for (const [overrides, reason] of cases) {
      const result = measure(input(overrides));
      expect([result.verdict, result.reason], reason).toEqual(["not_enough_data", reason]);
      expect(result.estimate, reason).toBeUndefined();
      expect(result.interval, reason).toBeUndefined();
      expect(result.counts.treatment.before.sessions, reason).toBeGreaterThan(0);
    }
  });

  it("skips the placebo when the earlier windows are too thin to judge", () => {
    expect(measure(input({ treatment: group(win(10, 20, 5, 2), flat(0.2), flat(0.1)) })).verdict).toBe("likely_helped");
  });

  it("calls adoption under 30% not adopted, and a never-delivered rule never used", () => {
    const unused = measure(input({ adherence: { in_scope: 50, reporting: 50, delivered: 0 }, last_used: null }));
    expect([unused.adoption, unused.never_used, unused.adherence]).toEqual(["not_adopted", true, 0]);
    const recommendation = measure(input({ adherence: null, last_used: null }));
    expect([recommendation.adoption, recommendation.never_used, recommendation.adherence]).toEqual([null, false, null]);
  });
});

describe("the #1591 review: sparse counts and sessions that cannot report", () => {
  it("never gives a verdict from one tool call a window, and a rate of 0 or 1 still has a spread", () => {
    const tool = { kind: "tool_failure_rate", tool: "Bash" } as const;
    const one = (failures: number) => win(failures, 1);
    const sparse = measure(input({ metric: tool, treatment: group(one(0), one(0), one(1)), comparison: group(one(0), one(0), one(0)) }));
    expect([sparse.verdict, sparse.reason]).toEqual(["not_enough_data", "too_few_observations"]);
    expect(sparse.interval).toBeUndefined();
    // At the boundary (every call failed after, none before) the interval is not a point.
    const did = differenceInDifferences(tool, { earlier: win(0, 40), later: win(40, 40) }, { earlier: win(0, 40), later: win(0, 40) });
    const [low, high] = did?.interval ?? [0, 0];
    expect(high - low).toBeGreaterThan(0.1);
  });

  it("claims no adoption and flags nothing unused when too few sessions could report a delivery", () => {
    const usageOnly = { in_scope: 400, reporting: 0, delivered: 0 };
    const result = measure(input({ now_ms: at(20), after_days: 20, adherence: usageOnly, last_used: null }));
    expect([result.adoption, result.adherence, result.never_used]).toEqual(["unknown", null, false]);
    expect(flagReasonOf(result, "rule", PUBLISHED, at(20))).toBeNull();
    // 29 sessions that could report are still too few to call it unused.
    const thin = measure(input({ now_ms: at(20), after_days: 20, adherence: { in_scope: 400, reporting: 29, delivered: 0 }, last_used: null }));
    expect([thin.adoption, thin.never_used, flagReasonOf(thin, "rule", PUBLISHED, at(20))]).toEqual(["unknown", false, null]);
  });
});

describe("the desktop's team section", () => {
  it("renders a rule's line as taste::chat_rules::team_line does", () => {
    // The same line `chat_rules_tests.rs` expects from the desktop.
    expect(teamLine({ id: "pbk_optional", required: false, owner_name: "Platform", path_globs: [], rule_kind: "code_prefer", text: "Prefer small PRs" })).toBe(
      "[pbk_opti] team rule (Platform): Prefer: Prefer small PRs",
    );
    expect(
      teamLine({ id: "pbk_0123456789", required: true, owner_name: null, path_globs: ["payments/**", "api/*.ts"], rule_kind: "review_avoid", text: "Check\n  permissions " }),
    ).toBe("[pbk_0123] required team rule (paths: payments/**, api/*.ts): Avoid: Check permissions");
    expect(renderBody(" one\r\n\n two ")).toBe("one two");
  });

  it("counts UTF-8 bytes, as the desktop's cap does", () => {
    expect(bytesOf("é".repeat(800))).toBe(1600);
    expect(bytesOf(TEAM_HEADING)).toBe(TEAM_HEADING.length);
  });
});

describe("windows and flags", () => {
  it("grows the after window to 56 days while 28 are short of data, and no further", () => {
    expect(afterDaysFor(PUBLISHED, at(10), true)).toBe(10);
    expect(afterDaysFor(PUBLISHED, at(40), false)).toBe(28);
    expect(afterDaysFor(PUBLISHED, at(40), true)).toBe(40);
    expect(afterDaysFor(PUBLISHED, at(90), true)).toBe(56);
  });

  it("flags a hurt playbook, and a rule nobody got after 14 days of a busy team, and nothing else", () => {
    expect(flagReasonOf(measure(input({ treatment: group(flat(0.2), flat(0.2), flat(0.3)) })), "rule", PUBLISHED, at(30))).toBe("hurt");
    const unused = measure(input({ now_ms: at(15), after_days: 15, adherence: { in_scope: 60, reporting: 60, delivered: 0 }, last_used: null }));
    expect(flagReasonOf(unused, "rule", PUBLISHED, at(15))).toBe("unused");
    expect(flagReasonOf(unused, "rule", PUBLISHED, at(13))).toBeNull();
    expect(flagReasonOf(unused, "mcp_setup", PUBLISHED, at(15))).toBeNull();
    expect(flagReasonOf(measure(input()), "rule", PUBLISHED, at(30))).toBeNull();
  });
});

describe("review helpers", () => {
  it("counts a rule's tokens at four characters each, rounded up", () => {
    expect(tokensOf("")).toBe(0);
    expect(tokensOf("abcde")).toBe(2);
  });

  it("measures word overlap, ignoring case and punctuation", () => {
    expect(overlap("Run tests with bun test.", "run TESTS with bun test")).toBe(1);
    expect(overlap("Use bun", "Use npm")).toBeCloseTo(1 / 3, 10);
    expect(overlap("", "")).toBe(0);
  });
});
