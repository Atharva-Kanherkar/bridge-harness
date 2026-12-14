import type { Board, BoardMetric, CostLedgers, PeopleList, PeopleRow, PersonUsage, UsageTotals } from "../api";

export const zeroTotals = (overrides: Partial<UsageTotals> = {}): UsageTotals => ({
  sessions: 0,
  turns: 0,
  tokens: { uncached_input: null, cache_read: null, cache_write: null, output: null, reasoning: null },
  cost: { reported_microusd: null, estimated_microusd: null },
  unpriced_turns: 0,
  active_minutes: 0,
  ...overrides,
});

/** Cost ledgers with nothing priced, run in Bridge or not. */
export const noLedgers = (overrides: Partial<CostLedgers> = {}): CostLedgers => ({
  bridge_microusd: null,
  all_microusd: null,
  outside_microusd: null,
  outside_turns: 0,
  ...overrides,
});

const byMetric = <Row>(rows: Row[]): Record<BoardMetric, Row[]> => ({
  sessions: rows,
  tokens: rows,
  billed: rows,
  api_equivalent: rows,
});

/** An Overview read with nothing in it, at `level`, as an admin sees it. */
export function emptyBoard(level: Board["level"] = 1, overrides: Partial<Board> = {}): Board {
  return {
    from: "2026-11-11",
    to: "2026-12-10",
    tz: "UTC",
    level,
    totals: zeroTotals(),
    by_harness: [],
    people_reporting: 0,
    kpis: { sessions: 0, tokens: null, billed_microusd: 0, api_equivalent_microusd: null, active_people: 0, unpriced_turns: 0, ledgers: noLedgers() },
    trend: [],
    heatmap: { tz: "UTC", cells: [] },
    pressure: { people: [], not_measured: [] },
    coverage: { managed: 0, signed_in: 0, reporting: 0, never_reported: 0, people: [] },
    top: { people: byMetric([]), teams: byMetric([]), repositories: byMetric([]), models: byMetric([]) },
    names: { people: {}, teams: {} },
    ...overrides,
  };
}

/** Two people on two harnesses over two days, with a plan near its limit and one person never reporting. */
export function fullBoard(overrides: Partial<Board> = {}): Board {
  return emptyBoard(1, {
    from: "2026-12-09",
    to: "2026-12-10",
    totals: zeroTotals({
      sessions: 5,
      turns: 40,
      tokens: { uncached_input: 1000, cache_read: 20_000, cache_write: 500, output: 3000, reasoning: null },
      cost: { reported_microusd: 1_500_000, estimated_microusd: 4_000_000 },
      unpriced_turns: 2,
      active_minutes: 90,
    }),
    by_harness: [
      { harness: "claude", ...zeroTotals({ sessions: 3 }) },
      { harness: "codex", ...zeroTotals({ sessions: 2 }) },
    ],
    people_reporting: 2,
    kpis: {
      sessions: 5,
      tokens: 24_500,
      billed_microusd: 1_500_000,
      api_equivalent_microusd: 2_500_000,
      active_people: 2,
      unpriced_turns: 2,
      ledgers: noLedgers({ bridge_microusd: 4_000_000, all_microusd: 4_600_000, outside_microusd: 600_000, outside_turns: 3 }),
    },
    trend: [
      { day: "2026-12-09", harness: "claude", sessions: 2, tokens: 10_000, billed_microusd: 0, api_equivalent_microusd: 2_500_000 },
      { day: "2026-12-10", harness: "claude", sessions: 1, tokens: 4_500, billed_microusd: 0, api_equivalent_microusd: null },
      { day: "2026-12-10", harness: "codex", sessions: 2, tokens: 10_000, billed_microusd: 1_500_000, api_equivalent_microusd: null },
    ],
    heatmap: {
      tz: "UTC",
      cells: [
        {
          weekday: 1,
          hour: 14,
          sessions: 3,
          active_minutes: 60,
          tokens: 20_000,
          top: {
            sessions: [{ person_id: "p_ada", value: 2 }, { person_id: "p_cy", value: 1 }],
            active_minutes: [{ person_id: "p_ada", value: 60 }],
            tokens: [{ person_id: "p_ada", value: 20_000 }],
          },
        },
        { weekday: 2, hour: 9, sessions: 2, active_minutes: 30, tokens: 4_500, top: { sessions: [], active_minutes: [], tokens: [] } },
      ],
    },
    pressure: { people: [{ person_id: "p_ada", harness: "claude", peak_7d: 96, five_hour_hits: 2 }], not_measured: ["codex"] },
    coverage: {
      managed: 3,
      signed_in: 2,
      reporting: 2,
      never_reported: 1,
      people: [
        { person_id: "p_ada", signed_in: true, reporting: true, ever_reported: true },
        { person_id: "p_cy", signed_in: true, reporting: true, ever_reported: true },
        { person_id: "p_dee", signed_in: false, reporting: false, ever_reported: false },
      ],
    },
    top: {
      people: {
        sessions: [{ person_id: "p_ada", value: 3 }, { person_id: "p_cy", value: 2 }],
        tokens: [{ person_id: "p_cy", value: 14_500 }, { person_id: "p_ada", value: 10_000 }],
        billed: [{ person_id: "p_cy", value: 1_500_000 }],
        api_equivalent: [{ person_id: "p_ada", value: 2_500_000 }],
      },
      teams: byMetric([{ team_id: "own_platform", value: 3 }]),
      repositories: byMetric([{ repo: "acme/api", value: 3 }, { repo: null, value: 2 }]),
      models: byMetric([{ model: "opus", value: 3 }]),
    },
    names: {
      people: {
        p_ada: { name: "Ada Lovelace", email: "ada@acme.test" },
        p_cy: { name: "Cy Young", email: "cy@acme.test" },
        p_dee: { name: null, email: "dee@acme.test" },
      },
      teams: { own_platform: "Platform" },
    },
    ...overrides,
  });
}

/** A person read (#1430) with nothing in it; `overrides` fills sections. */
export function personUsage(overrides: Partial<PersonUsage> = {}): PersonUsage {
  return {
    from: "2026-11-11",
    to: "2026-12-10",
    level: 1,
    person: { id: "p_ada", name: "Ada", email: "ada@acme.test" },
    totals: zeroTotals(),
    by_day: [],
    by_harness: [],
    by_account: [],
    quota: [],
    kpis: {
      sessions: 0,
      turns: 0,
      tokens: null,
      billed_microusd: null,
      api_equivalent_microusd: null,
      active_minutes: 0,
      unpriced_turns: 0,
      active_days: 0,
      ledgers: noLedgers(),
    },
    trend: [],
    models: [],
    tools: [],
    pressure: [],
    ...overrides,
  };
}

/** A People list read (#1430) holding `people`. */
export function peopleList(people: PeopleRow[], overrides: Partial<PeopleList> = {}): PeopleList {
  return {
    from: "2026-11-11",
    to: "2026-12-10",
    level: 1,
    sort: "active_days",
    dir: "desc",
    total: people.length,
    harnesses: [],
    people,
    next_cursor: null,
    ...overrides,
  };
}
