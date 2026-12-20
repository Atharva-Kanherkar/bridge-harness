// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import type { Board } from "../api";
import type { OrgView } from "../Console";
import { emptyBoard, fullBoard, noLedgers } from "../test/boards";
import { FINDINGS, findingList, signIn } from "../test/findings";
import { apiFor, byText, choose, cleanup, click, FakeCloud, noReload, ORG, render } from "../test/harness";
import { OverviewScreen, rangeOf } from "./OverviewScreen";

const BOARD = "GET /v1/organizations/org_1/telemetry/overview";

function cloudWith(board: Board | ((query: URLSearchParams) => Board)) {
  return new FakeCloud()
    .on(FINDINGS, findingList([]))
    .on(BOARD, (sent) => (typeof board === "function" ? board(new URL(sent.url).searchParams) : board))
    .on("GET /v1/organizations/org_1/telemetry/teams", {
      teams: [{ team_id: "own_platform", name: "Platform", ...emptyBoard().totals }],
      next_cursor: null,
    });
}

const queries = (cloud: FakeCloud) =>
  cloud.sent.filter((sent) => `${sent.method} ${sent.path}` === BOARD).map((sent) => new URL(sent.url).searchParams);

const show = (cloud: FakeCloud, org: OrgView = ORG) =>
  render(<OverviewScreen api={apiFor(cloud)} org={org} selfId="p_ada" reload={noReload} />);

const ledger = (host: HTMLElement, label: string) =>
  [...host.querySelectorAll('[aria-label="Cost ledgers"] dt')].find((dt) => dt.textContent === label)?.parentElement?.textContent ?? null;

const figure = (host: HTMLElement, label: string) =>
  [...host.querySelectorAll('[aria-label="Key figures"] dt')].find((dt) => dt.textContent === label)?.parentElement?.textContent ?? null;

afterEach(cleanup);

describe("overview", () => {
  it("puts what needs attention first for those who run it, and never asks for a member who sees totals", async () => {
    const host = await show(cloudWith(fullBoard()).on(FINDINGS, findingList([signIn()])));
    const order = [...host.querySelectorAll("section section, dl")].map((element) => element.getAttribute("aria-label"));
    expect(order[0]).toBe("Needs attention");
    expect(host.querySelector('section[aria-label="Needs attention"]')?.textContent).toContain("Ada Lovelace's Claude sign-in stopped working");
    await cleanup();
    const member = cloudWith(fullBoard());
    const theirs = await show(member, { ...ORG, role: "member" });
    expect(theirs.textContent).not.toContain("Needs attention");
    expect(member.count(FINDINGS)).toBe(0);
    await cleanup();
    const teamAdmin = cloudWith(fullBoard()).on("GET /v1/organizations/org_1/telemetry/access", { level: 2, scope: { teams: [], people: [] }, totals: "own" });
    const run = await show(teamAdmin, { ...ORG, role: "member", teamAdmin: true });
    expect(run.textContent).toContain("Nothing needs attention.");
  });

  it("shows the key figures, cost beside tokens, and labels API-equivalent as not billed", async () => {
    const host = await show(cloudWith(fullBoard()));
    expect(figure(host, "Active people")).toBe("Active people2");
    expect(figure(host, "Sessions")).toBe("Sessions5");
    expect(figure(host, "Tokens")).toBe("Tokens24,500");
    expect(figure(host, "Billed spend")).toBe("Billed spend$1.50API keys");
    expect(figure(host, "API-equivalent value")).toBe("API-equivalent value$2.50Subscriptions at list price, not billed");
    expect(figure(host, "Unpriced turns")).toBe("Unpriced turns2");
    const tip = host.querySelector('[aria-label="Key figures"] [data-tip]')?.getAttribute("data-tip") ?? "";
    expect(tip).toContain("Cache read: 20,000");
    expect(tip).toContain("Reasoning: Not measured");
    // Tokens and the two costs sit side by side, never one blended total.
    const labels = [...host.querySelectorAll('[aria-label="Key figures"] dt')].map((dt) => dt.textContent);
    expect(labels.slice(2, 5)).toEqual(["Tokens", "Billed spend", "API-equivalent value"]);
    expect(host.textContent).not.toContain("Total cost");
  });

  it("shows a Bridge ledger and an all agents ledger that names what ran outside Bridge (#1540)", async () => {
    const host = await show(cloudWith(fullBoard()));
    expect(ledger(host, "Bridge ledger")).toBe("Bridge ledger$4.00Agents run in Bridge");
    expect(ledger(host, "All agents ledger")).toBe("All agents ledger$4.60Includes $0.60 from 3 turns not run in Bridge, at list price");
  });

  it("says nothing ran outside Bridge when the two ledgers agree, one turn in the singular, and unpriced turns as such (#1540)", async () => {
    const board = fullBoard();
    const same = await show(cloudWith({ ...board, kpis: { ...board.kpis, ledgers: noLedgers({ bridge_microusd: 4_000_000, all_microusd: 4_000_000 }) } }));
    expect(ledger(same, "All agents ledger")).toBe("All agents ledger$4.00Nothing ran outside Bridge");
    await cleanup();
    const one = await show(
      cloudWith({ ...board, kpis: { ...board.kpis, ledgers: noLedgers({ bridge_microusd: 0, all_microusd: 10_000, outside_microusd: 10_000, outside_turns: 1 }) } }),
    );
    expect(ledger(one, "All agents ledger")).toBe("All agents ledger$0.01Includes $0.01 from 1 turn not run in Bridge, at list price");
    await cleanup();
    const unpriced = await show(
      cloudWith({ ...board, kpis: { ...board.kpis, ledgers: noLedgers({ bridge_microusd: 10_000, all_microusd: 10_000, outside_turns: 2 }) } }),
    );
    expect(ledger(unpriced, "All agents ledger")).toBe("All agents ledger$0.01Includes 2 turns not run in Bridge, none of them priced");
  });

  it("leaves out unpriced turns when there are none", async () => {
    const board = fullBoard();
    const host = await show(cloudWith({ ...board, kpis: { ...board.kpis, unpriced_turns: 0 } }));
    expect(figure(host, "Unpriced turns")).toBeNull();
  });

  it("stacks the daily trend by harness and switches metric without asking again", async () => {
    const cloud = cloudWith(fullBoard());
    const host = await show(cloud);
    const bars = () =>
      [...host.querySelectorAll('[aria-label="Daily trend"] rect')].map((rect) => `${rect.getAttribute("data-day")}:${rect.getAttribute("data-harness")}`);
    // Tokens by default: every day and harness with tokens.
    expect(bars()).toEqual(["2026-12-09:claude", "2026-12-10:claude", "2026-12-10:codex"]);
    await click(byText("Billed spend"));
    // Billed: only the API-key day; subscription value never stacks with it.
    expect(bars()).toEqual(["2026-12-10:codex"]);
    await click(byText("API-equivalent"));
    expect(bars()).toEqual(["2026-12-09:claude"]);
    expect(queries(cloud)).toHaveLength(1);
    expect(host.querySelector('[aria-label="Harnesses"]')?.textContent).toBe("ClaudeCodex");
    // The top lists follow the trend's metric.
    expect(host.querySelector('[aria-label="People"]')?.textContent).toBe("Ada Lovelace$2.50");
  });

  it("draws the week by hour in the browser's zone, naming the busiest people", async () => {
    const cloud = cloudWith(fullBoard());
    const host = await show(cloud);
    expect(queries(cloud)[0]?.get("tz")).toBe(Intl.DateTimeFormat().resolvedOptions().timeZone);
    const cell = host.querySelector('[data-cell="1:14"] title')?.textContent;
    expect(cell).toBe("Tue 14:00: 3. Ada Lovelace, Cy Young");
    await click(byText("Active minutes"));
    expect(host.querySelector('[data-cell="1:14"] title')?.textContent).toBe("Tue 14:00: 60. Ada Lovelace");
    expect(host.querySelector('[data-cell="0:0"] title')?.textContent).toBe("Mon 00:00: 0");
    expect(host.querySelectorAll("[data-cell]")).toHaveLength(7 * 24);
  });

  it("lists plan pressure, harnesses not measured, and who is not reporting", async () => {
    const host = await show(cloudWith(fullBoard()));
    const pressure = host.querySelector('[aria-label="Plan pressure"]')?.textContent ?? "";
    expect(pressure).toContain("Ada LovelaceClaude96%2");
    expect(pressure).toContain("Plan limits not measured for Codex.");
    expect(pressure).toContain("Rate limit errors: not measured.");
    const coverage = host.querySelector('[aria-label="Coverage"]')?.textContent ?? "";
    expect(coverage).toContain("Managed people3");
    expect(coverage).toContain("Never reported1");
    expect(host.querySelector('[aria-label="Not reporting"]')?.textContent).toBe("dee@acme.testNot signed in");
  });

  it("counts events ingest keys could not attribute, only when there are some", async () => {
    const covered = (host: HTMLElement) => host.querySelector('[aria-label="Coverage figures"]')?.textContent ?? "";
    const board = fullBoard();
    expect(covered(await show(cloudWith(board)))).not.toContain("Unmatched");
    await cleanup();
    const coverage = board.coverage ? { ...board.coverage, unmatched_events: 12 } : null;
    expect(covered(await show(cloudWith({ ...board, coverage })))).toContain("Unmatched ingest events12");
  });

  it("asks once per filter change, with the range, team and harness chosen", async () => {
    const cloud = cloudWith(fullBoard());
    await show(cloud);
    expect(queries(cloud)).toHaveLength(1);
    const first = queries(cloud)[0];
    expect([first?.get("from"), first?.get("to")]).toEqual(Object.values(rangeOf(30, Date.now())));
    expect(first?.has("team")).toBe(false);

    await choose("Range", "Last 7 days");
    expect(queries(cloud)).toHaveLength(2);
    expect(queries(cloud)[1]?.get("from")).toBe(rangeOf(7, Date.now()).from);

    await choose("Team", "Platform");
    expect(queries(cloud)).toHaveLength(3);
    expect(queries(cloud)[2]?.get("team")).toBe("own_platform");

    await choose("Harness", "Codex");
    expect(queries(cloud)).toHaveLength(4);
    expect(queries(cloud)[3]?.get("harness")).toBe("codex");
    expect(queries(cloud)[3]?.get("team")).toBe("own_platform");
  });

  it("links teams to their Team usage page for those who see names", async () => {
    const host = await show(cloudWith(fullBoard()));
    const team = host.querySelector<HTMLAnchorElement>('[aria-label="Teams"] a');
    expect(team?.textContent).toBe("Platform");
    expect(team?.getAttribute("href")).toBe("/org_1/teams-usage/own_platform");
    await cleanup();

    const teamAdmin = await show(cloudWith(fullBoard()), { ...ORG, role: "member", teamAdmin: true });
    expect(teamAdmin.querySelector<HTMLAnchorElement>('[aria-label="Teams"] a')?.getAttribute("href")).toBe("/org_1/teams-usage/own_platform");
  });

  it("explains an organization with capture off and links admins to Policy", async () => {
    const host = await show(cloudWith(emptyBoard(0)));
    expect(host.textContent).toContain("Agent telemetry is off");
    expect(byText<HTMLAnchorElement>("Turn it on in Policy", "a").getAttribute("href")).toBe("/org_1/policy");
    expect(host.querySelector('[aria-label="Key figures"]')).toBeNull();
    await cleanup();

    const member = await show(cloudWith(emptyBoard(0, { top: null, pressure: null, coverage: null })), { ...ORG, role: "member" });
    expect(member.textContent).toContain("An org owner or admin can turn it on.");
    expect(member.querySelector("a")).toBeNull();
  });

  it("says when the first uploads come when capture is on and nothing arrived yet", async () => {
    const host = await show(cloudWith(emptyBoard(1)));
    expect(host.textContent).toContain("Nothing recorded in this range yet");
    expect(host.textContent).toContain("within a few minutes of their next agent session");
    // Coverage still shows who has not reported.
    expect(host.querySelector('[aria-label="Coverage"]')).not.toBeNull();
  });

  it("shows a member the figures and trend with nobody named", async () => {
    const board = fullBoard({ top: null, pressure: null, coverage: null, names: { people: {}, teams: {} } });
    board.heatmap.cells = board.heatmap.cells.map(({ top: _hidden, ...cell }) => cell);
    const cloud = cloudWith(board);
    const host = await show(cloud, { ...ORG, role: "member" });
    expect(figure(host, "Sessions")).toBe("Sessions5");
    expect(host.querySelector('[aria-label="Daily trend"]')).not.toBeNull();
    for (const section of ["Plan pressure", "Coverage", "Top by tokens"]) {
      expect(host.querySelector(`[aria-label="${section}"]`), section).toBeNull();
    }
    expect(host.querySelector('[aria-label="Team"]')).toBeNull();
    expect(host.textContent).not.toContain("Ada");
    expect(cloud.count("GET /v1/organizations/org_1/telemetry/teams")).toBe(0);
  });

  it("filters team options to live administered teams and refreshes them with the range", async () => {
    const cloud = cloudWith(fullBoard())
      .on("GET /v1/organizations/org_1/telemetry/access", {
        scope: { teams: ["own_platform"] },
        content: false,
        totals: "org_totals",
        self_id: "p_ada",
        level: 3,
      })
      .on("GET /v1/organizations/org_1/telemetry/teams", {
        teams: [
          { team_id: "own_platform", name: "Platform", ...emptyBoard().totals },
          { team_id: "own_other", name: "Other", ...emptyBoard().totals },
          { team_id: "own_deleted", name: null, ...emptyBoard().totals },
        ],
        next_cursor: null,
      });
    await show(cloud, { ...ORG, role: "member" });
    const trigger = document.querySelector<HTMLElement>('[aria-label="Team"]');
    if (!trigger) throw new Error("expected Team select");
    await click(trigger);
    const options = [...document.querySelectorAll('[role="option"]')].map((option) => option.textContent);
    expect(options).toEqual(["All teams", "Platform"]);
    await click(trigger);

    const teamQueries = () =>
      cloud.sent
        .filter((sent) => sent.path === "/v1/organizations/org_1/telemetry/teams")
        .map((sent) => new URL(sent.url).searchParams);
    expect(teamQueries()).toHaveLength(1);
    expect([teamQueries()[0]?.get("from"), teamQueries()[0]?.get("to")]).toEqual(Object.values(rangeOf(30, Date.now())));

    await choose("Team", "Platform");
    expect(teamQueries()).toHaveLength(1);

    await choose("Range", "Last 7 days");
    expect(teamQueries()).toHaveLength(2);
    expect(teamQueries()[1]?.get("from")).toBe(rangeOf(7, Date.now()).from);
  });
});
