// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import type { PersonUsage, TelemetryAccess, UsageTotals } from "../api";
import { noLedgers, personUsage } from "../test/boards";
import { FINDINGS, findingList, signIn } from "../test/findings";
import { apiFor, byText, cleanup, click, FakeCloud, inDialog, noReload, refusal, render } from "../test/harness";
import { formatCost, MyUsageScreen, NOT_MEASURED, tokenTotal } from "./MyUsageScreen";

const MEMBER = { id: "org_1", ownerId: "own_org1", name: "Acme", role: "member" as const, managed: true };
const MINE = "GET /v1/organizations/org_1/decisions/mine";
const NOTHING_MINE = { seats: [], requests: [], plans: { claude: ["pro", "max5x", "other"] } };

function totals(overrides: Partial<UsageTotals> = {}): UsageTotals {
  return {
    sessions: 3,
    turns: 12,
    tokens: { uncached_input: 1000, cache_read: null, cache_write: null, output: 500, reasoning: null },
    cost: { reported_microusd: null, estimated_microusd: 2_500_000 },
    unpriced_turns: 0,
    active_minutes: 40,
    ...overrides,
  };
}

const access = (totalsVisibility: TelemetryAccess["totals"]): TelemetryAccess => ({
  scope: "self",
  content: false,
  totals: totalsVisibility,
  self_id: "p_ada",
  level: 1,
});

/** Three sessions on Claude, on a subscription, on one day. */
function usage(overrides: Partial<PersonUsage> = {}): PersonUsage {
  return personUsage({
    totals: totals(),
    kpis: {
      sessions: 3,
      turns: 12,
      tokens: 1500,
      billed_microusd: null,
      api_equivalent_microusd: 2_500_000,
      active_minutes: 40,
      unpriced_turns: 0,
      ledgers: noLedgers(),
      active_days: 1,
    },
    trend: [
      {
        day: "2026-12-09",
        harness: "claude",
        sessions: 3,
        turns: 12,
        tokens: 1500,
        billed_microusd: null,
        api_equivalent_microusd: 2_500_000,
        active_minutes: 40,
      },
    ],
    pressure: [{ harness: "claude", measured: false, daily: [], weekly: [], five_hour_hits: null, hit_days: [] }],
    ...overrides,
  });
}

function cloud(visibility: TelemetryAccess["totals"], own = usage(), selfDelete = false) {
  return new FakeCloud()
    .on("GET /v1/organizations/org_1/policy", { policy: { telemetry_self_delete: selfDelete } })
    .on("GET /v1/organizations/org_1/telemetry/access", access(visibility))
    .on("GET /v1/organizations/org_1/telemetry/people/p_ada", own)
    .on(FINDINGS, findingList([]))
    .on("GET /v1/organizations/org_1/telemetry/sessions", { sessions: [], next_cursor: null })
    .on("GET /v1/organizations/org_1/telemetry/teams", {
      teams: [{ team_id: "t_a", name: "Platform", ...totals({ sessions: 9 }) }],
      next_cursor: null,
    })
    .on("GET /v1/organizations/org_1/telemetry/overview", { totals: totals({ sessions: 40 }), people_reporting: 6 })
    .on(MINE, NOTHING_MINE);
}

const asked = (fake: FakeCloud) => fake.sent.map((sent) => sent.path.split("?")[0]);

afterEach(cleanup);

describe("my usage", () => {
  it("is the person page for the signed-in person, and asks for nothing more with `own`", async () => {
    const fake = cloud("own");
    const host = await render(<MyUsageScreen api={apiFor(fake)} org={MEMBER} selfId="p_ada" reload={noReload} />);
    expect(host.querySelector("h1")?.textContent).toBe("My usage");
    const figures = host.querySelector('[aria-label="Key figures"]')?.textContent ?? "";
    expect(figures).toContain("Sessions3");
    expect(figures).toContain("Tokens1,500");
    expect(figures).toContain("API-equivalent value$2.50");
    expect(figures).toContain(`Billed spend${NOT_MEASURED}`);
    expect(host.querySelector('[aria-label="By harness"]')?.textContent).toContain("Claude");
    expect(host.textContent).not.toContain("Team totals");
    expect(host.textContent).not.toContain("Acme totals");
    expect([...asked(fake)].sort()).toEqual([
      "/v1/organizations/org_1/decisions/mine",
      "/v1/organizations/org_1/policy",
      "/v1/organizations/org_1/telemetry/access",
      "/v1/organizations/org_1/telemetry/findings",
      "/v1/organizations/org_1/telemetry/people/p_ada",
      "/v1/organizations/org_1/telemetry/sessions",
    ]);
    // The person read asks only about this person, and nothing on the page leads to anyone else.
    expect(fake.sent.find((sent) => sent.path.endsWith("/sessions"))?.url).toContain("person_id=p_ada");
    expect([...host.querySelectorAll("a")].map((link) => link.getAttribute("href"))).toEqual([]);
  });

  it("lists what needs their attention, worded to them, with nothing to acknowledge even for an admin", async () => {
    const fake = cloud("own").on(FINDINGS, findingList([signIn({ title: "Your Claude sign-in stopped working", fix: "Sign in to Claude again in Bridge." })], { may_acknowledge: true }));
    const host = await render(<MyUsageScreen api={apiFor(fake)} org={MEMBER} selfId="p_ada" reload={noReload} />);
    const panel = host.querySelector('section[aria-label="Needs attention"]')!;
    expect(panel.textContent).toContain("Your Claude sign-in stopped working");
    expect([...panel.querySelectorAll("button")]).toHaveLength(0);
    expect([...panel.querySelectorAll("a")].map((link) => link.textContent)).toEqual(["Failed session"]);
    expect(fake.sent.find((sent) => sent.path.endsWith("/findings"))?.url).toContain("person=p_ada");
  });

  it("adds their teams' totals with `team_totals`, and the organization's with `org_totals`", async () => {
    const teamsOnly = cloud("team_totals");
    let host = await render(<MyUsageScreen api={apiFor(teamsOnly)} org={MEMBER} selfId="p_ada" reload={noReload} />);
    expect(host.querySelector('[aria-label="Team totals"]')?.textContent).toContain("Platform");
    expect(host.textContent).not.toContain("Acme totals");
    expect(asked(teamsOnly)).not.toContain("/v1/organizations/org_1/telemetry/overview");
    await cleanup();

    host = await render(<MyUsageScreen api={apiFor(cloud("org_totals"))} org={MEMBER} selfId="p_ada" reload={noReload} />);
    expect(host.querySelector('[aria-label="Team totals"]')?.textContent).toContain("Platform");
    expect(host.querySelector('[aria-label="Acme totals"]')?.textContent).toContain("Sessions40");
  });

  it("does not label a team admin's scoped overview as organization totals under `org_totals`", async () => {
    const fake = cloud("org_totals").on("GET /v1/organizations/org_1/telemetry/access", {
      ...access("org_totals"),
      scope: { teams: ["t_a"] },
    });
    const host = await render(<MyUsageScreen api={apiFor(fake)} org={MEMBER} selfId="p_ada" reload={noReload} />);
    expect(host.querySelector('[aria-label="Team totals"]')?.textContent).toContain("Platform");
    expect(host.textContent).not.toContain("Acme totals");
    expect(asked(fake)).not.toContain("/v1/organizations/org_1/telemetry/overview");
  });

  it("says nothing was reported yet rather than showing zeros", async () => {
    const host = await render(<MyUsageScreen api={apiFor(cloud("own", personUsage()))} org={MEMBER} selfId="p_ada" reload={noReload} />);
    expect(host.textContent).toContain("Nothing reported yet.");
    expect(host.querySelector('[aria-label="Key figures"]')).toBeNull();
  });

  it("says the organization records nothing of a person it gives no access", async () => {
    const fake = new FakeCloud().on("GET /v1/organizations/org_1/telemetry/access", () => refusal(404, "not_found")).on(MINE, NOTHING_MINE);
    const host = await render(<MyUsageScreen api={apiFor(fake)} org={MEMBER} selfId="p_ada" reload={noReload} />);
    expect(host.textContent).toContain("Acme does not record your agent work.");
    // Seat requests do not depend on telemetry: a member may ask for a seat before anything is recorded.
    expect(host.querySelector("#seat-requests")?.textContent).toBe("Seat requests");
    expect([...asked(fake)].sort()).toEqual(["/v1/organizations/org_1/decisions/mine", "/v1/organizations/org_1/telemetry/access"]);
  });

  it("never turns a sum nobody sent into zero", () => {
    expect(tokenTotal(totals({ tokens: { uncached_input: null, cache_read: null, cache_write: null, output: null, reasoning: null } }))).toBeNull();
    expect(tokenTotal(totals({ tokens: { uncached_input: 0, cache_read: null, cache_write: null, output: null, reasoning: null } }))).toBe(0);
    expect(formatCost(null)).toBe(NOT_MEASURED);
    expect(formatCost(1_234_567)).toBe("$1.23");
  });

  it("hides By account when rows are unattributed and renders accounts and plan limits when present", async () => {
    const unattributed = usage({ by_account: [{ harness: "claude", account_id: null, account_label: null, account_email: null, ...totals() }] });
    let host = await render(<MyUsageScreen api={apiFor(cloud("own", unattributed))} org={MEMBER} selfId="p_ada" reload={noReload} />);
    expect(host.querySelector('[aria-label="By account"]')).toBeNull();
    await cleanup();

    const attributed = usage({
      by_account: [
        { harness: "claude", account_id: "default", account_label: "Your own login", account_email: "work@acme.test", ...totals({ turns: 8 }) },
        { harness: "claude", account_id: "personal", account_label: "Personal", account_email: "me@home.test", ...totals({ turns: 4 }) },
        { harness: "claude", account_id: null, account_label: null, account_email: null, ...totals({ turns: 1 }) },
      ],
      quota: [
        {
          harness: "claude",
          account_id: "default",
          account_label: "Your own login",
          account_email: "work@acme.test",
          window: "5h",
          used_percent: 25,
          resets_at: "2026-12-09T15:00:00.000Z",
          plan: "Team",
          at: "2026-12-09T12:00:00.000Z",
        },
        {
          harness: "claude",
          account_id: "personal",
          account_label: "Personal",
          account_email: "me@home.test",
          window: "5h",
          used_percent: 60,
          resets_at: null,
          plan: "Max",
          at: "2026-12-09T12:00:00.000Z",
        },
      ],
    });
    host = await render(<MyUsageScreen api={apiFor(cloud("own", attributed))} org={MEMBER} selfId="p_ada" reload={noReload} />);
    const table = host.querySelector('[aria-label="By account"]')?.textContent ?? "";
    expect(table).toContain("Claude · Your own login (work@acme.test)");
    expect(table).toContain("Claude · Personal (me@home.test)");
    expect(table).toContain("Claude · Unattributed");
    const limits = host.querySelectorAll('[aria-label="Claude latest readings"] li');
    expect(limits).toHaveLength(2);
    expect(limits[0]?.textContent).toContain("Claude · Your own login (work@acme.test), 5h: 25% used, resets 2026-12-09 15:00 UTC");
    expect(limits[1]?.textContent).toContain("Claude · Personal (me@home.test), 5h: 60% used");
  });

  it("offers to delete their own agent data only when the policy allows, then reads it again", async () => {
    let host = await render(<MyUsageScreen api={apiFor(cloud("own"))} org={MEMBER} selfId="p_ada" reload={noReload} />);
    expect(host.textContent).not.toContain("Delete my agent data");
    await cleanup();

    let deleted = false;
    const fake = cloud("own", usage(), true)
      .on("DELETE /v1/organizations/org_1/telemetry/people/p_ada", () => {
        deleted = true;
        return { deleted: { events: 12, bodies: 2, rollup_rows: 1 }, tombstone: null, scope: "content", pending: false };
      })
      .on("GET /v1/organizations/org_1/telemetry/people/p_ada", () => (deleted ? personUsage() : usage()));
    host = await render(<MyUsageScreen api={apiFor(fake)} org={MEMBER} selfId="p_ada" reload={noReload} />);
    await click(byText("Delete my agent data"));
    expect(document.body.textContent).toContain("Your daily spend totals, seats and budgets stay, so plans and budgets still add up.");
    await click(inDialog("Delete agent data"));
    expect(fake.count("DELETE /v1/organizations/org_1/telemetry/people/p_ada")).toBe(1);
    expect(host.textContent).toContain("Deleted 12 recorded events with their prompts and transcripts.");
    expect(host.textContent).toContain("Nothing reported yet.");
    expect(fake.count("GET /v1/organizations/org_1/telemetry/people/p_ada")).toBe(2);
    expect(fake.count("GET /v1/organizations/org_1/decisions/mine")).toBe(2);
  });

  it("always offers it to an org owner, without reading the policy", async () => {
    const fake = cloud("org_totals");
    const host = await render(<MyUsageScreen api={apiFor(fake)} org={{ ...MEMBER, role: "org_owner" }} selfId="p_ada" reload={noReload} />);
    expect(host.textContent).toContain("Delete my agent data");
    expect(fake.count("GET /v1/organizations/org_1/policy")).toBe(0);
  });
});
