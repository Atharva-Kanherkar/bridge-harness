// Org insights (#1437), the pure parts: the shared validator cases, scopes,
// periods, labels and the digest a model reads.

import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import {
  canonicalNumber,
  changeText,
  checkReport,
  digestHasEmail,
  type InsightFigures,
  insightMessage,
  insightPeriod,
  judgeReport,
  labelPeople,
  labelsIn,
  numbersIn,
  parseInsightScope,
  renderDigest,
  scopeKey,
  usdText,
} from "../src/insights";

interface Case {
  name: string;
  report: unknown;
  shape_ok: boolean;
  ok?: boolean;
  numbers?: string[];
  people?: string[];
  emails?: boolean;
  targets?: string[];
}

const fixture = JSON.parse(env.INSIGHT_VALIDATOR_CASES) as { digest: string; labels: string[]; cases: Case[] };

describe("the shared validator cases (V5)", () => {
  it("has cases of every kind", () => {
    expect(fixture.cases.length).toBeGreaterThanOrEqual(20);
    expect(fixture.cases.some((item) => !item.shape_ok)).toBe(true);
    expect(fixture.cases.some((item) => item.shape_ok && item.ok)).toBe(true);
    expect(fixture.cases.some((item) => item.shape_ok && !item.ok)).toBe(true);
  });

  for (const item of fixture.cases) {
    it(item.name, () => {
      const checked = checkReport(item.report);
      expect("report" in checked, "error" in checked ? checked.error : "shape passed").toBe(item.shape_ok);
      if (!("report" in checked)) return;
      const verdict = judgeReport(checked.report, fixture.digest, fixture.labels);
      expect({ ok: verdict.ok, numbers: verdict.numbers, people: verdict.people, emails: verdict.emails, targets: verdict.targets }).toEqual({
        ok: item.ok,
        numbers: item.numbers,
        people: item.people,
        emails: item.emails,
        targets: item.targets,
      });
      expect(verdict.reason === null).toBe(verdict.ok);
    });
  }
});

describe("numbers and labels", () => {
  it("reads numbers by value", () => {
    expect(["1,234.50", "07", "12.0", "0.50", "0", "100", "3."].map(canonicalNumber)).toEqual(["1234.5", "7", "12", "0.5", "0", "100", "3"]);
    expect(numbersIn("up 37% to $412.30 on 2026-12-06")).toEqual(["37", "412.3", "2026", "12", "6"]);
  });

  it("reads labels in any case", () => {
    expect(labelsIn("Person 3, person 12 and PERSON 03; not Personnel 4")).toEqual(["Person 3", "Person 12", "Person 3"]);
  });

  it("names every problem in the reason", () => {
    const checked = checkReport({
      headline: "Spend up 41%",
      summary: "Person 4 at a@b.co.",
      highlights: [{ title: "t", detail: "d", tone: "good" }],
      risks: [],
      recommendations: [{ title: "t", why: "w", action: "a", target: "Design" }],
    });
    if (!("report" in checked)) throw new Error(checked.error);
    const verdict = judgeReport(checked.report, "Person 1 ran 3 sessions.", ["Person 1"]);
    expect(verdict.reason).toBe(
      "These figures are not in the digest: 4, 41. These people are not in the digest: Person 4. " +
        "The answer contains an email address. These recommendation targets are not in the digest: Design.",
    );
  });

  it("trims strings and refuses control characters", () => {
    const checked = checkReport({ headline: "  Quiet week  ", summary: "s", highlights: [{ title: "t", detail: "d", tone: "neutral" }], risks: [], recommendations: [] });
    expect("report" in checked && checked.report.headline).toBe("Quiet week");
    expect("error" in checkReport({ headline: "a\u0007b", summary: "s", highlights: [{ title: "t", detail: "d", tone: "neutral" }], risks: [], recommendations: [] })).toBe(true);
  });
});

describe("scopes and periods", () => {
  const team = `own_${"a".repeat(32)}`;

  it("parses and prints the three scopes", () => {
    expect(parseInsightScope("org")).toEqual({ kind: "org" });
    expect(parseInsightScope(`team:${team}`)).toEqual({ kind: "team", team_id: team });
    expect(parseInsightScope("person:user_01ABC")).toEqual({ kind: "person", person_id: "user_01ABC" });
    expect(scopeKey(parseInsightScope(`team:${team}`))).toBe(`team:${team}`);
    for (const bad of [undefined, "", "everyone", "team:", "team:nope", "person:", "person:a b"]) {
      expect(() => parseInsightScope(bad), String(bad)).toThrow();
    }
  });

  it("defaults to the 7 days ending yesterday, with the 7 before", () => {
    const now = Date.parse("2026-12-13T10:00:00Z");
    expect(insightPeriod(new Map(), now)).toEqual({
      period: { from: "2026-12-06", to: "2026-12-12" },
      previous: { from: "2026-11-29", to: "2026-12-05" },
    });
    expect(
      insightPeriod(
        new Map([
          ["from", "2026-12-01"],
          ["to", "2026-12-03"],
        ]),
        now,
      ),
    ).toEqual({ period: { from: "2026-12-01", to: "2026-12-03" }, previous: { from: "2026-11-28", to: "2026-11-30" } });
  });

  it("refuses periods that are too long, backwards or in the future", () => {
    const now = Date.parse("2026-12-13T10:00:00Z");
    const at = (from: string, to: string) => () =>
      insightPeriod(
        new Map([
          ["from", from],
          ["to", to],
        ]),
        now,
      );
    expect(at("2026-11-01", "2026-12-12")).toThrow();
    expect(at("2026-12-05", "2026-12-04")).toThrow();
    expect(at("2026-12-10", "2026-12-14")).toThrow();
    expect(at("2026-11-12", "2026-12-12")).not.toThrow();
    expect(at("2026-12-13", "2026-12-13")).not.toThrow();
  });
});

describe("labels", () => {
  it("numbers people by tokens, ties and unknowns by id, extras last", () => {
    const labels = labelPeople(
      [
        { person_id: "b", tokens: 10 },
        { person_id: "a", tokens: 10 },
        { person_id: "c", tokens: null },
        { person_id: "d", tokens: 50 },
      ],
      ["z", "a", "y"],
    );
    expect([...labels]).toEqual([
      ["d", "Person 1"],
      ["a", "Person 2"],
      ["b", "Person 3"],
      ["c", "Person 4"],
      ["y", "Person 5"],
      ["z", "Person 6"],
    ]);
  });
});

const figures = (): InsightFigures => ({
  scope: "org",
  scope_name: "Acme",
  period: { from: "2026-12-06", to: "2026-12-12" },
  previous: { from: "2026-11-29", to: "2026-12-05" },
  level: 1,
  totals: {
    now: { sessions: 120, turns: 900, tokens: 1_234_567, billed_microusd: 412_300_000, api_equivalent_microusd: null, active_people: 6, unpriced_turns: 2 },
    before: { sessions: 80, turns: 900, tokens: null, billed_microusd: 300_000_000, api_equivalent_microusd: null, active_people: 0, unpriced_turns: 0 },
  },
  harnesses: [
    {
      harness: "claude",
      now: { sessions: 100, tokens: 1_000_000, billed_microusd: 400_000_000, api_equivalent_microusd: null },
      before: { sessions: 70, tokens: null, billed_microusd: 300_000_000, api_equivalent_microusd: null },
    },
  ],
  teams: [
    {
      name: "Platform",
      members: 5,
      not_reporting: 1,
      pressure: 2,
      now: { sessions: 40, tokens: 400_000, billed_microusd: 100_000_000, api_equivalent_microusd: 3_000_000 },
      before: { sessions: 30, tokens: 300_000, billed_microusd: 90_000_000, api_equivalent_microusd: 0 },
    },
  ],
  people: [
    { label: "Person 1", status: "active", sessions: 30, tokens: 300_000, billed_microusd: 50_000_000, api_equivalent_microusd: null, peak_7d: 95, five_hour_hits: 3 },
    { label: "Person 2", status: "never_reported", sessions: 0, tokens: null, billed_microusd: null, api_equivalent_microusd: null, peak_7d: null, five_hour_hits: null },
  ],
  teams_unlisted: 0,
  people_unlisted: 4,
  statuses: { active: 5, quiet: 2, not_reporting: 1, never_reported: 1 },
  coverage: { managed: 9, signed_in: 8, reporting: 7, never_reported: 1 },
  budgets: [{ name: "Platform", percent: 82, state: "warning" }],
});

describe("the digest", () => {
  it("writes money, counts and changes as they may be quoted", () => {
    expect(usdText(412_300_000)).toBe("$412.30");
    expect(usdText(1_234_567_890_000)).toBe("$1,234,567.89");
    expect(usdText(4_999)).toBe("$0.00");
    expect(usdText(null)).toBe("unknown");
    // The sign leads, even with no whole dollars to carry it.
    expect(usdText(-500_000)).toBe("-$0.50");
    expect(usdText(-1_500_000)).toBe("-$1.50");
    expect(usdText(-1_234_567_890_000)).toBe("-$1,234,567.89");
    expect(changeText(120, 80)).toBe("up 50%");
    expect(changeText(60, 80)).toBe("down 25%");
    expect(changeText(5, 0)).toBe("new this period");
    expect(changeText(0, 0)).toBe("no change");
    expect(changeText(null, 5)).toBe("change unknown");
  });

  it("keeps billed and API-equivalent apart and writes unknown, never 0, for what nobody reported", () => {
    const digest = renderDigest(figures());
    expect(digest).toContain("- Billed spend (API keys): $412.30 (previous period $300.00, up 37%)");
    expect(digest).toContain("- API-equivalent value of subscription use (not billed): unknown (previous period unknown, change unknown)");
    expect(digest).toContain("- Tokens: 1,234,567 (previous period unknown, change unknown)");
    expect(digest).toContain("- Person 2 (never reported): 0 sessions; unknown tokens; billed unknown;");
    expect(digest).toContain("- 4 more people not listed");
    expect(digest).toContain("- Platform: 82% used (warning)");
    expect(digest).toContain("Platform: 5 members;");
    expect(digest).not.toMatch(/\$\d[\d,.]* \+ /);
  });

  it("is something a report can quote from without failing the check", () => {
    const digest = renderDigest(figures());
    const checked = checkReport({
      headline: "Billed spend up 37% to $412.30",
      summary: "Sessions rose to 120 from 80. Person 1 hit the 5-hour limit 3 times and peaked at 95%.",
      highlights: [{ title: "Platform at 82% of budget", detail: "2 people at plan-limit pressure.", tone: "watch" }],
      risks: [{ title: "Not reporting", detail: "1 managed person never reported." }],
      recommendations: [{ title: "Review Platform seats", why: "82% used.", action: "Check plans.", target: "Platform" }],
    });
    if (!("report" in checked)) throw new Error(checked.error);
    expect(judgeReport(checked.report, digest, ["Person 1", "Person 2"])).toMatchObject({ ok: true });
  });

  it("never holds an email address", () => {
    expect(digestHasEmail(renderDigest(figures()))).toBe(false);
    expect(digestHasEmail("Team ana@example.org")).toBe(true);
  });

  it("says what a quiet period is", () => {
    const quiet = figures();
    quiet.harnesses = [];
    quiet.teams = [];
    quiet.people = [];
    quiet.people_unlisted = 0;
    quiet.budgets = [];
    const digest = renderDigest(quiet);
    expect(digest).toContain("By harness:\n- none");
    expect(digest).toContain("Teams:\n- none");
    expect(digest).toContain("Budgets this month:\n- none");
  });

  it("leaves teams out of a person scope", () => {
    const person = figures();
    person.scope = "person";
    person.scope_name = "Person 1";
    person.teams = null;
    person.coverage = null;
    const digest = renderDigest(person);
    expect(digest).toContain("Scope: one person, Person 1.");
    expect(digest).not.toContain("Teams:");
    expect(digest).not.toContain("Reporting:");
  });
});

describe("the delivered message", () => {
  it("carries the headline, period, summary and recommendations", () => {
    const checked = checkReport({
      headline: "Quiet week",
      summary: "Little happened.",
      highlights: [{ title: "Few sessions", detail: "12 sessions.", tone: "neutral" }],
      risks: [{ title: "Coverage", detail: "1 not reporting." }],
      recommendations: [{ title: "Nudge", why: "Coverage.", action: "Ask Person 2 to sign in.", target: "Person 2" }],
    });
    if (!("report" in checked)) throw new Error(checked.error);
    const message = insightMessage(checked.report, { from: "2026-12-06", to: "2026-12-12" }, "https://admin.test/org_1/insights");
    expect(message.subject).toBe("Bridge digest: Quiet week");
    expect(message.text).toContain("2026-12-06 to 2026-12-12");
    expect(message.text).toContain("- Few sessions: 12 sessions.");
    expect(message.text).toContain("Risks:\n- Coverage: 1 not reporting.");
    expect(message.text).toContain("- Nudge (Person 2): Ask Person 2 to sign in.");
    expect(message.text.endsWith("https://admin.test/org_1/insights")).toBe(true);
  });
});

describe("the org insights eval's contexts", () => {
  const { contexts } = JSON.parse(env.INSIGHT_EVAL_CONTEXTS) as {
    contexts: { name: string; labels: string[]; person_ids: string[]; figures: InsightFigures; digest: string }[];
  };

  it("are the digests renderDigest writes today (bun cloud/scripts/insight-eval-contexts.ts rewrites them)", () => {
    expect(contexts).toHaveLength(12);
    for (const context of contexts) {
      expect(context.digest, context.name).toBe(renderDigest(context.figures));
      expect([...new Set(labelsIn(context.digest))].toSorted(), context.name).toEqual([...context.labels].toSorted());
      expect(digestHasEmail(context.digest), context.name).toBe(false);
      for (const id of context.person_ids) expect(context.digest, context.name).not.toContain(id);
    }
  });
});
