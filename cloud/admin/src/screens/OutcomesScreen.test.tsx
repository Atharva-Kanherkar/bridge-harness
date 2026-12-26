// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { OutcomeFigures, Outcomes } from "../api";
import { apiFor, cleanup, FakeCloud, noReload, ORG, render } from "../test/harness";
import { formatMergeTime, OutcomesScreen } from "./OutcomesScreen";

const BASE = "/v1/organizations/org_1/outcomes";

const figures = (extra: Partial<OutcomeFigures> = {}): OutcomeFigures => ({
  prs: 10,
  merged: 7,
  closed: 1,
  open: 2,
  merge_rate: 0.7,
  median_hours_to_merge: 30,
  billed_per_merged_microusd: 4_000_000,
  api_equivalent_per_merged_microusd: 40_000_000,
  reviewed: 4,
  findings_per_reviewed: 2.5,
  ...extra,
});

const ready = (extra: Partial<Extract<Outcomes, { state: "ready" }>> = {}): Outcomes => ({
  state: "ready",
  level: 2,
  from: "2026-11-18",
  to: "2026-12-17",
  totals: figures(),
  by_team: [{ team_id: "team_a", name: "Payments", ...figures() }],
  by_repo: [
    { repo: "acme/api", ...figures({ prs: 6 }) },
    { repo: "acme/web", ...figures({ prs: 4, merged: 0, merge_rate: 0, median_hours_to_merge: null, billed_per_merged_microusd: null, api_equivalent_per_merged_microusd: null }) },
  ],
  by_harness: [{ harness: "claude", ...figures() }],
  ...extra,
});

const tiles = (host: HTMLElement) =>
  Object.fromEntries(
    [...host.querySelectorAll('dl[aria-label="Outcome figures"] > div')].map((tile) => [
      tile.querySelector("dt")?.textContent,
      [...tile.querySelectorAll("dd")].map((cell) => cell.textContent).join(" | "),
    ]),
  );
const headers = (host: HTMLElement, label: string) =>
  [...(host.querySelector(`table[aria-label="${label}"] thead tr`)?.querySelectorAll("th") ?? [])].map((cell) => cell.textContent);
const cells = (host: HTMLElement, label: string, id: string) =>
  [...(host.querySelector(`table[aria-label="${label}"] tr[data-row="${id}"]`)?.querySelectorAll("td") ?? [])].map((cell) => cell.textContent);

const show = (fake: FakeCloud) => render(<OutcomesScreen api={apiFor(fake)} org={ORG} selfId="p_self" reload={noReload} />);

beforeEach(() => {
  window.history.replaceState(null, "", "/org_1/outcomes");
});

afterEach(async () => {
  await cleanup();
});

describe("outcomes", () => {
  it("shows the tiles, with billed and API-equivalent apart and the API-equivalent at list prices", async () => {
    const host = await show(new FakeCloud().on(`GET ${BASE}`, ready()));
    expect(tiles(host)).toEqual({
      "PRs linked": "10",
      Merged: "7 | 1 closed, 2 open",
      "Merge rate": "70%",
      "Median time to merge": "30 h",
      "Billed per merged PR": "$4.00 | API keys",
      "API-equivalent per merged PR": "$40.00 | at list API prices, not billed",
      "Findings per reviewed PR": "2.5 | 4 reviewed by Bridge",
    });
  });

  it("shows a table per team, repository and harness, with the cost columns apart", async () => {
    const host = await show(new FakeCloud().on(`GET ${BASE}`, ready()));
    expect(headers(host, "By team")).toEqual([
      "Team",
      "PRs",
      "Merged",
      "Merge rate",
      "Median to merge",
      "Billed per mergedAPI keys",
      "API-equivalent per mergedat list API prices",
      "Findings per reviewed",
    ]);
    expect(cells(host, "By team", "team_a")).toEqual(["Payments", "10", "7", "70%", "30 h", "$4.00", "$40.00", "2.5"]);
    expect(cells(host, "By repository", "acme/web")).toEqual(["acme/web", "4", "0", "0%", "None", "None", "None", "2.5"]);
    expect(cells(host, "By harness", "claude")[0]).toBe("Claude");
    expect(host.textContent).not.toMatch(/lines of code|per commit/i);
  });

  it("asks for the Activity level below it, with no tables", async () => {
    const host = await show(new FakeCloud().on(`GET ${BASE}`, { state: "needs_activity", level: 1, from: "2026-11-18", to: "2026-12-17" }));
    expect(host.textContent).toContain("Outcomes needs the Activity level");
    expect(host.querySelector("table")).toBeNull();
    expect(host.querySelector('dl[aria-label="Outcome figures"]')).toBeNull();
  });

  it("says so when nothing was linked in the range", async () => {
    const empty = figures({ prs: 0, merged: 0, closed: 0, open: 0, merge_rate: null, median_hours_to_merge: null, billed_per_merged_microusd: null, api_equivalent_per_merged_microusd: null, reviewed: 0, findings_per_reviewed: null });
    const host = await show(new FakeCloud().on(`GET ${BASE}`, ready({ totals: empty, by_team: [], by_repo: [], by_harness: [] })));
    expect(host.textContent).toContain("No pull requests were linked to agent sessions in this range.");
    expect(host.querySelector("table")).toBeNull();
  });

  it("writes time to merge in hours under two days, then days", () => {
    expect(formatMergeTime(null)).toBe("None");
    expect(formatMergeTime(5.5)).toBe("5.5 h");
    expect(formatMergeTime(72)).toBe("3 days");
  });
});
