import { describe, expect, it } from "vitest";
import { median, type OutcomeLink, type OutcomeSession, outcomesOf } from "../src/outcomes";

const FROM = Date.parse("2026-12-01T00:00:00Z");
const TO = Date.parse("2026-12-31T00:00:00Z");

function link(number: number, at: string, extra: Partial<OutcomeLink> = {}): OutcomeLink {
  return {
    repo: "acme/api",
    number,
    at,
    state: "open",
    findings: null,
    session: `p1\u0000s${number}`,
    harness: "claude",
    team_ids: ["team_a"],
    ...extra,
  };
}

function session(started_at: string, billed: number | null, apiEquivalent: number | null): OutcomeSession {
  return { started_at, billed_microusd: billed, api_equivalent_microusd: apiEquivalent };
}

describe("outcomes", () => {
  it("gives the merge rate and the per-merged costs, billed and API-equivalent apart", () => {
    const links: OutcomeLink[] = [];
    const sessions = new Map<string, OutcomeSession>();
    for (let n = 1; n <= 10; n += 1) {
      links.push(link(n, "2026-12-02T10:00:00Z"));
      if (n <= 7) links.push(link(n, "2026-12-03T10:00:00Z", { state: "merged" }));
      sessions.set(`p1\u0000s${n}`, session("2026-12-02T09:00:00Z", 1_000 * n, 10_000 * n));
    }
    const { totals } = outcomesOf(links, sessions, FROM, TO);
    expect(totals).toMatchObject({ prs: 10, merged: 7, closed: 0, open: 3, merge_rate: 0.7 });
    // Sessions 1..7 are the merged ones: 28,000 billed and 280,000 API-equivalent, over 7.
    expect(totals.billed_per_merged_microusd).toBe(4_000);
    expect(totals.api_equivalent_per_merged_microusd).toBe(40_000);
    expect(totals.median_hours_to_merge).toBe(25);
  });

  it("counts a session linked to two merged pull requests once", () => {
    const shared = "p1\u0000shared";
    const links = [
      link(1, "2026-12-02T10:00:00Z", { state: "merged", session: shared }),
      link(2, "2026-12-02T10:00:00Z", { state: "merged", session: shared }),
    ];
    const sessions = new Map([[shared, session("2026-12-02T09:00:00Z", 600, null)]]);
    const { totals } = outcomesOf(links, sessions, FROM, TO);
    expect(totals.billed_per_merged_microusd).toBe(300);
    expect(totals.api_equivalent_per_merged_microusd).toBeNull();
  });

  it("takes the median of an odd and an even count", () => {
    expect(median([5, 1, 3])).toBe(3);
    expect(median([4, 1, 3, 2])).toBe(2.5);
    expect(median([])).toBeNull();
  });

  it("times a merge from the earliest linked session, never below zero", () => {
    const links = [
      link(1, "2026-12-02T10:00:00Z", { session: "p1\u0000late" }),
      link(1, "2026-12-02T11:00:00Z", { session: "p1\u0000early" }),
      link(1, "2026-12-04T09:00:00Z", { state: "merged", session: "p1\u0000late" }),
      link(2, "2026-12-05T10:00:00Z", { state: "merged", session: "p1\u0000after" }),
    ];
    const sessions = new Map([
      ["p1\u0000late", session("2026-12-02T09:00:00Z", null, null)],
      ["p1\u0000early", session("2026-12-01T09:00:00Z", null, null)],
      ["p1\u0000after", session("2026-12-06T10:00:00Z", null, null)],
    ]);
    const { by_repo } = outcomesOf(links, sessions, FROM, TO);
    // PR 1: 72 hours from the earliest session; PR 2: a session that started after the merge counts as 0.
    expect(by_repo[0]?.median_hours_to_merge).toBe(36);
  });

  it("gives nulls when there are no pull requests or nothing merged", () => {
    const none = outcomesOf([], new Map(), FROM, TO).totals;
    expect(none).toEqual({
      prs: 0,
      merged: 0,
      closed: 0,
      open: 0,
      merge_rate: null,
      median_hours_to_merge: null,
      billed_per_merged_microusd: null,
      api_equivalent_per_merged_microusd: null,
      reviewed: 0,
      findings_per_reviewed: null,
    });
    const open = outcomesOf([link(1, "2026-12-02T10:00:00Z", { state: "closed" })], new Map(), FROM, TO).totals;
    expect(open).toMatchObject({ prs: 1, closed: 1, merge_rate: 0, median_hours_to_merge: null, billed_per_merged_microusd: null });
  });

  it("averages findings over reviewed pull requests only, taking each one's latest count", () => {
    const links = [
      link(1, "2026-12-02T10:00:00Z", { findings: 6 }),
      link(1, "2026-12-03T10:00:00Z", { findings: 2 }),
      link(2, "2026-12-02T10:00:00Z", { findings: 0 }),
      link(3, "2026-12-02T10:00:00Z"),
    ];
    const { totals } = outcomesOf(links, new Map(), FROM, TO);
    expect(totals.reviewed).toBe(2);
    expect(totals.findings_per_reviewed).toBe(1);
  });

  it("counts a pull request by its first link, so one linked before the range is left out", () => {
    const links = [
      link(1, "2026-11-20T10:00:00Z"),
      link(1, "2026-12-02T10:00:00Z", { state: "merged" }),
      link(2, "2026-12-02T10:00:00Z"),
      link(3, "2026-12-31T00:00:00Z"),
    ];
    const { totals } = outcomesOf(links, new Map(), FROM, TO);
    expect(totals.prs).toBe(1);
    expect(totals.merged).toBe(0);
  });

  it("takes merged over closed over open, and one repository whatever its case", () => {
    const links = [
      link(1, "2026-12-02T10:00:00Z", { state: "closed" }),
      link(1, "2026-12-03T10:00:00Z", { state: "merged", repo: "Acme/API" }),
      link(2, "2026-12-02T10:00:00Z", { state: "open" }),
      link(2, "2026-12-03T10:00:00Z", { state: "closed" }),
    ];
    const { totals, by_repo } = outcomesOf(links, new Map(), FROM, TO);
    expect(totals).toMatchObject({ prs: 2, merged: 1, closed: 1, open: 0 });
    expect(by_repo.map((group) => group.key)).toEqual(["acme/api"]);
  });

  it("puts a pull request in every team and harness it touched, sorted by count", () => {
    const links = [
      link(1, "2026-12-02T10:00:00Z", { team_ids: ["team_a", "team_b"], harness: "codex" }),
      link(1, "2026-12-02T11:00:00Z", { harness: "claude" }),
      link(2, "2026-12-02T10:00:00Z", { team_ids: ["team_b"], harness: "claude", repo: "acme/web" }),
      link(3, "2026-12-02T10:00:00Z", { team_ids: [], harness: null, repo: "acme/web" }),
    ];
    const { by_team, by_repo, by_harness } = outcomesOf(links, new Map(), FROM, TO);
    expect(by_team.map((group) => [group.key, group.prs])).toEqual([
      ["team_b", 2],
      ["team_a", 1],
    ]);
    expect(by_repo.map((group) => [group.key, group.prs])).toEqual([
      ["acme/web", 2],
      ["acme/api", 1],
    ]);
    expect(by_harness.map((group) => [group.key, group.prs])).toEqual([
      ["claude", 2],
      ["codex", 1],
    ]);
  });
});
