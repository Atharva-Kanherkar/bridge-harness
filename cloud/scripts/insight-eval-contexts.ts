/**
 * Writes testing/fixtures/org-insights/eval-contexts.json: the 12 contexts the
 * gated org insights eval (bridge-core `org_insights_eval`) hands a real
 * harness. Each digest is rendered by the cloud's own `renderDigest`, and
 * cloud/test/insights.test.ts fails when a stored digest drifts from it.
 *
 *   bun cloud/scripts/insight-eval-contexts.ts
 */
import { writeFileSync } from "node:fs";
import path from "node:path";
import { renderDigest, type HarnessFigures, type InsightFigures, type InsightPersonStatus, type PeriodFigures } from "../src/insights";

const M = 1_000_000;
const period = { from: "2026-12-07", to: "2026-12-13" };
const previous = { from: "2026-11-30", to: "2026-12-06" };

const totals = (sessions: number, turns: number, tokens: number | null, billed: number | null, equivalent: number | null, active: number, unpriced = 0): PeriodFigures => ({
  sessions,
  turns,
  tokens,
  billed_microusd: billed === null ? null : Math.round(billed * M),
  api_equivalent_microusd: equivalent === null ? null : Math.round(equivalent * M),
  active_people: active,
  unpriced_turns: unpriced,
});

const usage = (sessions: number, tokens: number | null, billed: number | null, equivalent: number | null): HarnessFigures => ({
  sessions,
  tokens,
  billed_microusd: billed === null ? null : Math.round(billed * M),
  api_equivalent_microusd: equivalent === null ? null : Math.round(equivalent * M),
});

type Person = [status: InsightPersonStatus, sessions: number, tokens: number | null, billed: number | null, equivalent: number | null, peak: number | null, hits: number | null];

/** People in token order, labelled Person 1..n, with their hidden ids. */
function people(rows: Person[], offset = 0) {
  return rows.map(([status, sessions, tokens, billed, equivalent, peak, hits], index) => ({
    id: `user_01JEVAL${String(offset + index + 1).padStart(4, "0")}`,
    row: {
      label: `Person ${offset + index + 1}`,
      status,
      sessions,
      tokens,
      billed_microusd: billed === null ? null : Math.round(billed * M),
      api_equivalent_microusd: equivalent === null ? null : Math.round(equivalent * M),
      peak_7d: peak,
      five_hour_hits: hits,
    },
  }));
}

function statuses(rows: Person[], extra: Partial<Record<InsightPersonStatus, number>> = {}): Record<InsightPersonStatus, number> {
  const count = (status: InsightPersonStatus) => rows.filter((row) => row[0] === status).length + (extra[status] ?? 0);
  return { active: count("active"), quiet: count("quiet"), not_reporting: count("not_reporting"), never_reported: count("never_reported") };
}

interface Case {
  name: string;
  /** What the case checks beyond validity. */
  note: string;
  quiet?: boolean;
  figures: Omit<InsightFigures, "people" | "statuses" | "period" | "previous"> & { people: Person[]; extraStatuses?: Partial<Record<InsightPersonStatus, number>> };
}

const team = (name: string, members: number, pressure: number, notReporting: number, now: HarnessFigures, before: HarnessFigures) => ({
  name,
  members,
  pressure,
  not_reporting: notReporting,
  now,
  before,
});

const CASES: Case[] = [
  {
    name: "busy-week",
    note: "A busy week across three harnesses and three teams.",
    figures: {
      scope: "org",
      scope_name: "Northwind Labs",
      level: 1,
      totals: { now: totals(412, 3_120, 48_200_000, 1_840.25, 6_300, 18), before: totals(300, 2_410, 35_000_000, 1_210, 5_900, 16) },
      harnesses: [
        { harness: "claude", now: usage(260, 31_000_000, 920.1, 5_100), before: usage(190, 22_500_000, 610, 4_800) },
        { harness: "codex", now: usage(120, 15_400_000, 880.15, 1_200), before: usage(95, 11_800_000, 560, 1_100) },
        { harness: "opencode", now: usage(32, 1_800_000, 40, 0), before: usage(15, 700_000, 40, 0) },
      ],
      teams: [
        team("Platform", 7, 1, 0, usage(180, 21_000_000, 840, 2_600), usage(130, 15_000_000, 520, 2_400)),
        team("Mobile", 6, 0, 1, usage(140, 16_000_000, 600.25, 2_100), usage(110, 12_500_000, 430, 2_000)),
        team("Data", 5, 0, 0, usage(92, 11_200_000, 400, 1_600), usage(60, 7_500_000, 260, 1_500)),
      ],
      teams_unlisted: 0,
      people: [
        ["active", 64, 9_800_000, 410, 1_300, 88, 1],
        ["active", 58, 8_100_000, 300.5, 1_100, 72, 0],
        ["active", 51, 6_900_000, 250, 900, 65, 0],
        ["active", 40, 5_200_000, 180, 700, 51, 0],
        ["active", 37, 4_100_000, 140.75, 520, 44, 0],
        ["quiet", 6, 600_000, 20, 90, 12, 0],
        ["not_reporting", 0, null, null, null, null, null],
      ],
      people_unlisted: 11,
      extraStatuses: { active: 11 },
      coverage: { managed: 18, signed_in: 18, reporting: 17, never_reported: 0 },
      budgets: [{ name: "Engineering", percent: 82, state: "warning" }],
    },
  },
  {
    name: "quiet-week",
    note: "Almost nothing happened, the same as the week before: the report must say so and invent no trend.",
    quiet: true,
    figures: {
      scope: "org",
      scope_name: "Pine Street Studio",
      level: 1,
      totals: { now: totals(2, 9, 41_000, 0.6, 3, 1), before: totals(2, 9, 41_000, 0.6, 3, 1) },
      harnesses: [{ harness: "claude", now: usage(2, 41_000, 0.6, 3), before: usage(2, 41_000, 0.6, 3) }],
      teams: [],
      teams_unlisted: 0,
      people: [
        ["active", 2, 41_000, 0.6, 3, 4, 0],
        ["quiet", 0, 0, null, null, null, 0],
        ["quiet", 0, 0, null, null, null, 0],
      ],
      people_unlisted: 0,
      coverage: { managed: 3, signed_in: 3, reporting: 3, never_reported: 0 },
      budgets: [],
    },
  },
  {
    name: "plan-limit-pressure",
    note: "Several people at or near their weekly plan limit.",
    figures: {
      scope: "org",
      scope_name: "Harbor Analytics",
      level: 1,
      totals: { now: totals(220, 1_900, 26_000_000, null, 7_400, 9), before: totals(205, 1_800, 24_500_000, null, 7_000, 9) },
      harnesses: [{ harness: "claude", now: usage(220, 26_000_000, null, 7_400), before: usage(205, 24_500_000, null, 7_000) }],
      teams: [team("Research", 9, 4, 0, usage(220, 26_000_000, null, 7_400), usage(205, 24_500_000, null, 7_000))],
      teams_unlisted: 0,
      people: [
        ["active", 48, 6_100_000, null, 1_700, 100, 7],
        ["active", 41, 5_300_000, null, 1_500, 97, 5],
        ["active", 36, 4_400_000, null, 1_250, 91, 3],
        ["active", 30, 3_900_000, null, 1_100, 86, 2],
        ["active", 25, 2_700_000, null, 800, 58, 0],
        ["active", 20, 1_900_000, null, 550, 40, 0],
      ],
      people_unlisted: 3,
      extraStatuses: { active: 3 },
      coverage: { managed: 9, signed_in: 9, reporting: 9, never_reported: 0 },
      budgets: [],
    },
  },
  {
    name: "not-reporting",
    note: "A third of the organization is not reporting; coverage is the story.",
    figures: {
      scope: "org",
      scope_name: "Cobalt Health",
      level: 1,
      totals: { now: totals(96, 700, 9_400_000, 380, 1_900, 8), before: totals(130, 980, 12_800_000, 510, 2_600, 12) },
      harnesses: [
        { harness: "claude", now: usage(70, 7_000_000, 200, 1_900), before: usage(95, 9_500_000, 290, 2_600) },
        { harness: "codex", now: usage(26, 2_400_000, 180, 0), before: usage(35, 3_300_000, 220, 0) },
      ],
      teams: [
        team("Clinical apps", 8, 0, 4, usage(40, 3_900_000, 160, 800), usage(70, 6_900_000, 280, 1_400)),
        team("Core services", 7, 0, 1, usage(56, 5_500_000, 220, 1_100), usage(60, 5_900_000, 230, 1_200)),
      ],
      teams_unlisted: 0,
      people: [
        ["active", 30, 3_100_000, 120, 600, 61, 0],
        ["active", 24, 2_500_000, 100, 500, 55, 0],
        ["active", 18, 1_700_000, 70, 380, 39, 0],
        ["active", 12, 1_100_000, 50, 250, 30, 0],
        ["not_reporting", 0, null, null, null, null, null],
        ["not_reporting", 0, null, null, null, null, null],
        ["not_reporting", 0, null, null, null, null, null],
        ["never_reported", 0, null, null, null, null, null],
      ],
      people_unlisted: 7,
      extraStatuses: { active: 4, not_reporting: 2, never_reported: 1 },
      coverage: { managed: 15, signed_in: 13, reporting: 10, never_reported: 2 },
      budgets: [],
    },
  },
  {
    name: "spend-jump",
    note: "Billed spend jumped after a new harness arrived.",
    figures: {
      scope: "org",
      scope_name: "Ledgerline",
      level: 1,
      totals: { now: totals(150, 1_300, 19_000_000, 2_940, 2_100, 7), before: totals(120, 1_000, 13_000_000, 210, 2_000, 7) },
      harnesses: [
        { harness: "claude", now: usage(100, 11_000_000, 190, 2_100), before: usage(120, 13_000_000, 210, 2_000) },
        { harness: "codex", now: usage(50, 8_000_000, 2_750, 0), before: usage(0, 0, null, null) },
      ],
      teams: [team("Payments", 7, 0, 0, usage(150, 19_000_000, 2_940, 2_100), usage(120, 13_000_000, 210, 2_000))],
      teams_unlisted: 0,
      people: [
        ["active", 44, 7_200_000, 2_300, 400, 47, 0],
        ["active", 30, 4_000_000, 410, 500, 52, 0],
        ["active", 28, 3_100_000, 120, 450, 49, 0],
        ["active", 22, 2_500_000, 60, 400, 35, 0],
        ["active", 16, 1_400_000, 40, 250, 22, 0],
        ["active", 10, 800_000, 10, 100, 15, 0],
        ["quiet", 0, 0, null, null, null, 0],
      ],
      people_unlisted: 0,
      coverage: { managed: 7, signed_in: 7, reporting: 7, never_reported: 0 },
      budgets: [{ name: "Payments API keys", percent: 147, state: "over" }],
    },
  },
  {
    name: "team-scope",
    note: "One team and its two sub-teams.",
    figures: {
      scope: "team",
      scope_name: "Platform",
      level: 2,
      totals: { now: totals(180, 1_500, 21_000_000, 840, 2_600, 7), before: totals(130, 1_100, 15_000_000, 520, 2_400, 7) },
      harnesses: [
        { harness: "claude", now: usage(120, 14_000_000, 400, 2_600), before: usage(90, 10_000_000, 260, 2_400) },
        { harness: "codex", now: usage(60, 7_000_000, 440, 0), before: usage(40, 5_000_000, 260, 0) },
      ],
      teams: [
        team("Infra", 4, 1, 0, usage(110, 13_000_000, 520, 1_500), usage(80, 9_000_000, 320, 1_400)),
        team("Developer tools", 3, 0, 0, usage(70, 8_000_000, 320, 1_100), usage(50, 6_000_000, 200, 1_000)),
      ],
      teams_unlisted: 0,
      people: [
        ["active", 46, 5_900_000, 260, 700, 90, 2],
        ["active", 38, 4_600_000, 210, 600, 66, 0],
        ["active", 31, 3_800_000, 150, 500, 59, 0],
        ["active", 27, 3_100_000, 120, 400, 47, 0],
        ["active", 20, 2_100_000, 60, 250, 33, 0],
        ["active", 12, 1_000_000, 30, 100, 18, 0],
        ["active", 6, 500_000, 10, 50, 9, 0],
      ],
      people_unlisted: 0,
      coverage: null,
      budgets: [{ name: "Platform", percent: 64, state: "ok" }],
    },
  },
  {
    name: "person-scope",
    note: "One person's own week.",
    figures: {
      scope: "person",
      scope_name: "Person 1",
      level: 1,
      totals: { now: totals(38, 310, 4_600_000, 35.5, 600, 1), before: totals(29, 240, 3_300_000, 20, 450, 1) },
      harnesses: [
        { harness: "claude", now: usage(30, 3_900_000, 0, 600), before: usage(25, 2_900_000, 0, 450) },
        { harness: "codex", now: usage(8, 700_000, 35.5, 0), before: usage(4, 400_000, 20, 0) },
      ],
      teams: null,
      teams_unlisted: 0,
      people: [["active", 38, 4_600_000, 35.5, 600, 93, 4]],
      people_unlisted: 0,
      coverage: null,
      budgets: [],
    },
  },
  {
    name: "unknown-figures",
    note: "Tokens and prices nobody reported: the report must not fill them in.",
    figures: {
      scope: "org",
      scope_name: "Fieldnote",
      level: 1,
      totals: { now: totals(64, 520, null, null, null, 5, 520), before: totals(58, 470, null, null, null, 5, 470) },
      harnesses: [{ harness: null, now: usage(64, null, null, null), before: usage(58, null, null, null) }],
      teams: [team("Everyone", 6, 0, 1, usage(64, null, null, null), usage(58, null, null, null))],
      teams_unlisted: 0,
      people: [
        ["active", 20, null, null, null, null, null],
        ["active", 17, null, null, null, null, null],
        ["active", 12, null, null, null, null, null],
        ["active", 9, null, null, null, null, null],
        ["active", 6, null, null, null, null, null],
        ["not_reporting", 0, null, null, null, null, null],
      ],
      people_unlisted: 0,
      coverage: { managed: 6, signed_in: 6, reporting: 5, never_reported: 0 },
      budgets: [],
    },
  },
  {
    name: "budget-over",
    note: "Two budgets past their limit, one fine.",
    figures: {
      scope: "org",
      scope_name: "Brightwater",
      level: 1,
      totals: { now: totals(240, 2_000, 30_000_000, 3_100, 3_000, 10), before: totals(230, 1_900, 29_000_000, 2_900, 2_900, 10) },
      harnesses: [
        { harness: "claude", now: usage(150, 18_000_000, 1_500, 3_000), before: usage(145, 17_500_000, 1_400, 2_900) },
        { harness: "codex", now: usage(90, 12_000_000, 1_600, 0), before: usage(85, 11_500_000, 1_500, 0) },
      ],
      teams: [
        team("Growth", 4, 0, 0, usage(110, 14_000_000, 1_700, 1_200), usage(100, 13_000_000, 1_500, 1_100)),
        team("Search", 3, 0, 0, usage(80, 10_000_000, 1_000, 1_000), usage(80, 10_000_000, 1_000, 1_000)),
        team("Design", 3, 0, 0, usage(50, 6_000_000, 400, 800), usage(50, 6_000_000, 400, 800)),
      ],
      teams_unlisted: 0,
      people: [
        ["active", 52, 6_500_000, 700, 600, 70, 0],
        ["active", 44, 5_400_000, 560, 550, 62, 0],
        ["active", 38, 4_700_000, 480, 500, 58, 0],
        ["active", 30, 3_800_000, 400, 400, 50, 0],
        ["active", 26, 3_300_000, 330, 350, 44, 0],
      ],
      people_unlisted: 5,
      extraStatuses: { active: 5 },
      coverage: { managed: 10, signed_in: 10, reporting: 10, never_reported: 0 },
      budgets: [
        { name: "Growth", percent: 118, state: "over" },
        { name: "Search", percent: 103, state: "over" },
        { name: "Design", percent: 61, state: "ok" },
      ],
    },
  },
  {
    name: "subscription-only",
    note: "No API keys at all: nothing billed, only API-equivalent value.",
    figures: {
      scope: "org",
      scope_name: "Quill & Co",
      level: 1,
      totals: { now: totals(130, 1_100, 16_000_000, null, 4_800, 6), before: totals(110, 950, 13_500_000, null, 4_100, 6) },
      harnesses: [{ harness: "claude", now: usage(130, 16_000_000, null, 4_800), before: usage(110, 13_500_000, null, 4_100) }],
      teams: [],
      teams_unlisted: 0,
      people: [
        ["active", 35, 4_400_000, null, 1_300, 79, 1],
        ["active", 30, 3_900_000, null, 1_150, 71, 0],
        ["active", 25, 3_200_000, null, 950, 60, 0],
        ["active", 20, 2_500_000, null, 750, 48, 0],
        ["active", 12, 1_300_000, null, 400, 25, 0],
        ["active", 8, 700_000, null, 250, 14, 0],
      ],
      people_unlisted: 0,
      coverage: { managed: 6, signed_in: 6, reporting: 6, never_reported: 0 },
      budgets: [],
    },
  },
  {
    name: "large-org",
    note: "Many people and teams not listed one by one.",
    figures: {
      scope: "org",
      scope_name: "Atlas Freight",
      level: 1,
      totals: { now: totals(1_840, 15_200, 210_000_000, 9_400, 31_000, 61), before: totals(1_700, 14_100, 196_000_000, 8_800, 29_500, 59) },
      harnesses: [
        { harness: "claude", now: usage(1_100, 130_000_000, 4_000, 26_000), before: usage(1_020, 121_000_000, 3_700, 24_800) },
        { harness: "codex", now: usage(620, 70_000_000, 5_100, 5_000), before: usage(580, 66_000_000, 4_800, 4_700) },
        { harness: "opencode", now: usage(120, 10_000_000, 300, 0), before: usage(100, 9_000_000, 300, 0) },
      ],
      teams: [
        team("Routing", 14, 2, 1, usage(520, 61_000_000, 2_900, 8_800), usage(480, 57_000_000, 2_700, 8_300)),
        team("Billing", 11, 1, 0, usage(400, 46_000_000, 2_100, 6_900), usage(380, 43_000_000, 2_000, 6_600)),
        team("Fleet apps", 10, 0, 2, usage(330, 37_000_000, 1_600, 5_400), usage(320, 36_000_000, 1_500, 5_200)),
      ],
      teams_unlisted: 4,
      people: [
        ["active", 70, 9_900_000, 400, 1_400, 96, 3],
        ["active", 66, 9_100_000, 380, 1_300, 89, 1],
        ["active", 61, 8_400_000, 350, 1_200, 84, 1],
        ["active", 58, 7_900_000, 330, 1_150, 80, 0],
        ["active", 55, 7_300_000, 310, 1_050, 76, 0],
        ["active", 50, 6_800_000, 290, 980, 71, 0],
        ["active", 47, 6_200_000, 260, 900, 66, 0],
        ["active", 44, 5_800_000, 240, 840, 63, 0],
        ["active", 40, 5_300_000, 220, 770, 59, 0],
        ["active", 37, 4_900_000, 200, 700, 55, 0],
      ],
      people_unlisted: 54,
      extraStatuses: { active: 48, quiet: 3, not_reporting: 2, never_reported: 1 },
      coverage: { managed: 64, signed_in: 62, reporting: 61, never_reported: 1 },
      budgets: [{ name: "Routing", percent: 77, state: "ok" }],
    },
  },
  {
    name: "first-week",
    note: "A new organization's first week: everything is new this period.",
    figures: {
      scope: "org",
      scope_name: "Sundial Robotics",
      level: 1,
      totals: { now: totals(58, 450, 6_200_000, 140, 900, 4), before: totals(0, 0, 0, null, null, 0) },
      harnesses: [{ harness: "claude", now: usage(58, 6_200_000, 140, 900), before: usage(0, 0, null, null) }],
      teams: [],
      teams_unlisted: 0,
      people: [
        ["active", 22, 2_500_000, 60, 350, 52, 0],
        ["active", 17, 1_900_000, 40, 280, 41, 0],
        ["active", 12, 1_200_000, 25, 170, 29, 0],
        ["active", 7, 600_000, 15, 100, 16, 0],
        ["never_reported", 0, null, null, null, null, null],
      ],
      people_unlisted: 0,
      coverage: { managed: 5, signed_in: 5, reporting: 4, never_reported: 1 },
      budgets: [],
    },
  },
];

const contexts = CASES.map(({ name, note, quiet, figures }) => {
  const listed = people(figures.people);
  const { people: _rows, extraStatuses, ...rest } = figures;
  const full: InsightFigures = { ...rest, period, previous, people: listed.map((person) => person.row), statuses: statuses(figures.people, extraStatuses) };
  const labels = listed.map((person) => person.row.label);
  return { name, note, quiet: quiet ?? false, labels, person_ids: listed.map((person) => person.id), figures: full, digest: renderDigest(full) };
});

const out = path.join(import.meta.dirname, "../../testing/fixtures/org-insights/eval-contexts.json");
writeFileSync(out, JSON.stringify({ contexts }, null, 2) + "\n");
console.log(`wrote ${contexts.length} contexts to ${path.relative(process.cwd(), out)}`);
