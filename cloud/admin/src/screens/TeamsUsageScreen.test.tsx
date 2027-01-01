// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { TeamMemberRow, TeamUsageFigures, TeamUsageList, TeamUsagePage, TeamUsageRow, TelemetryLevel } from "../api";
import type { OrgView } from "../Console";
import { apiFor, byText, choose, cleanup, click, FakeCloud, MEMBER, noReload, ORG, render, type Sent } from "../test/harness";
import { TeamsUsageScreen } from "./TeamsUsageScreen";

const BASE = "/v1/organizations/org_1/telemetry/team-usage";

const figures = (extra: Partial<TeamUsageFigures> = {}): TeamUsageFigures => ({
  people: 3,
  active_people: 2,
  sessions: 4,
  turns: 9,
  unpriced_turns: 0,
  tokens: 12_000,
  billed_microusd: 2_500_000,
  api_equivalent_microusd: null,
  harnesses: [
    { harness: "claude", sessions: 3, turns: 7, tokens: 9000 },
    { harness: "codex", sessions: 1, turns: 2, tokens: 3000 },
  ],
  pressure: 1,
  not_reporting: 2,
  ...extra,
});

const row = (id: string, name: string, extra: Partial<TeamUsageRow> = {}): TeamUsageRow => ({
  team_id: id,
  name,
  parent_id: null,
  members_now: 5,
  ...figures(),
  ...extra,
});

const list = (teams: TeamUsageRow[], extra: Partial<TeamUsageList> = {}): TeamUsageList => ({
  from: "2026-11-13",
  to: "2026-12-12",
  level: 2,
  attribution: "recorded",
  total: teams.length,
  teams,
  organization: null,
  next_cursor: null,
  ...extra,
});

const params = (sent: Sent) => Object.fromEntries(new URL(sent.url).searchParams);
const reads = (fake: FakeCloud) => fake.sent.filter((sent) => sent.path === BASE).map(params);
const cells = (host: HTMLElement, id: string) =>
  [...(host.querySelector(`tr[data-team="${id}"]`)?.querySelectorAll("td, th") ?? [])].map((cell) => cell.textContent);
const headers = (host: HTMLElement) => [...(host.querySelector('table[aria-label="Team usage"] thead tr')?.querySelectorAll("th") ?? [])].map((cell) => cell.textContent);

beforeEach(() => {
  window.history.replaceState(null, "", "/org_1/teams-usage");
});

afterEach(async () => {
  await cleanup();
});

const show = (fake: FakeCloud, org: OrgView = ORG) => render(<TeamsUsageScreen api={apiFor(fake)} org={org} selfId="p_self" reload={noReload} />);

describe("team usage", () => {
  it("lists teams with child teams under their parent, tokens beside spend, seats and the organization for org admins", async () => {
    const fake = new FakeCloud().on(
      `GET ${BASE}`,
      list(
        [
          row("own_a", "Platform", { seats_microusd: 400_000_000 }),
          row("own_b", "Infra", { parent_id: "own_a", seats_microusd: 0, harnesses: [], sessions: 0, tokens: null, billed_microusd: null }),
        ],
        { organization: { ...figures({ people: 7 }), seats_microusd: 600_000_000 } },
      ),
    );
    const host = await show(fake);
    expect(headers(host)).toEqual([
      "Team",
      "Peoplewith usage",
      "Activestarted a session",
      "Harness mixsessions",
      "Tokens",
      "Billed spendAPI keys",
      "API-equivalentnot billed",
      "Seatstoday's members",
      "At plan pressure",
      "Not reporting14 days",
    ]);
    expect(cells(host, "own_a")).toEqual([
      "Platform5 members now",
      "3",
      "2",
      "Sessions by harness: Claude 3, Codex 1",
      "12,000",
      "$2.50",
      "None",
      "$400.00",
      "1",
      "2",
    ]);
    expect(cells(host, "own_b").slice(3, 7)).toEqual(["None", "Not measured", "None", "None"]);
    // The child team sits indented under its parent.
    expect(host.querySelector('tr[data-team="own_b"] td')?.className).toContain("pl-7");
    expect(host.querySelector('tr[data-team="own_a"] td')?.className).not.toContain("pl-7");
    expect(cells(host, "organization")[0]).toBe("Whole organization");
    expect(cells(host, "organization")[7]).toBe("$600.00");
    expect(host.querySelector<HTMLAnchorElement>('tr[data-team="own_a"] a')?.getAttribute("href")).toBe("/org_1/teams-usage/own_a");
    expect(host.textContent).toContain("A person in two teams counts fully in each team and once in the organization.");
  });

  it("shows a team admin no seats column and no organization line", async () => {
    const fake = new FakeCloud().on(`GET ${BASE}`, list([row("own_a", "Platform")]));
    const host = await show(fake, { ...ORG, role: "member", teamAdmin: true });
    expect(headers(host)).not.toContain("Seatstoday's members");
    expect(host.querySelector('tr[data-team="organization"]')).toBeNull();
    expect(host.textContent).not.toContain("Seats count today's members");
  });

  it("sends the attribution and range to the server, keeps the attribution in links and the address, and pages", async () => {
    const fake = new FakeCloud().on(`GET ${BASE}`, (sent: Sent) => {
      const query = params(sent);
      if (query.cursor) return list([row("own_c", "Web")], { attribution: query.attribution as "current", total: 2 });
      return list([row("own_a", "Platform")], { attribution: query.attribution as "recorded" | "current", total: 2, next_cursor: "next_1" });
    });
    const host = await show(fake);
    expect(reads(fake)[0]).toMatchObject({ attribution: "recorded", limit: "50" });
    await click(host.querySelector<HTMLElement>('[role="switch"]') ?? host);
    expect(reads(fake).at(-1)).toMatchObject({ attribution: "current" });
    expect(window.location.search).toBe("?by=current");
    expect(host.querySelector<HTMLAnchorElement>('tr[data-team="own_a"] a')?.getAttribute("href")).toBe("/org_1/teams-usage/own_a?by=current");
    await choose("Range", "Last 7 days");
    const last = reads(fake).at(-1);
    expect(last?.attribution).toBe("current");
    expect(Date.parse(`${last?.to}T00:00:00Z`) - Date.parse(`${last?.from}T00:00:00Z`)).toBe(6 * 86_400_000);
    await click(byText("Load more"));
    expect(reads(fake).at(-1)).toMatchObject({ cursor: "next_1", attribution: "current" });
    expect(host.querySelectorAll("tbody tr")).toHaveLength(2);
    expect(host.textContent).toContain("Showing 2 of 2 teams.");
  });

  it("starts from the attribution in the address", async () => {
    window.history.replaceState(null, "", "/org_1/teams-usage?by=current");
    const fake = new FakeCloud().on(`GET ${BASE}`, list([], { attribution: "current" }));
    const host = await show(fake);
    expect(reads(fake)[0]?.attribution).toBe("current");
    expect(host.querySelector('[role="switch"]')?.getAttribute("aria-checked")).toBe("true");
  });

  it("says when telemetry is off and when there are no teams", async () => {
    const fake = new FakeCloud().on(`GET ${BASE}`, list([], { level: 0 as TelemetryLevel }));
    const host = await show(fake);
    expect(host.textContent).toContain("Agent telemetry is off");
    expect(byText<HTMLAnchorElement>("Turn it on in Policy", "a").getAttribute("href")).toBe("/org_1/policy");
    expect(byText<HTMLAnchorElement>("Create a team", "a").getAttribute("href")).toBe("/org_1/teams");
  });
});

const member = (id: string, extra: Partial<TeamMemberRow> = {}): TeamMemberRow => ({
  person_id: id,
  name: id === "p_ada" ? "Ada" : null,
  email: `${id}@acme.test`,
  member_now: true,
  sessions: 2,
  turns: 5,
  tokens: 4000,
  billed_microusd: 1_000_000,
  api_equivalent_microusd: null,
  active_days: 2,
  peak_7d: 92,
  five_hour_hits: null,
  ...extra,
});

const teamPage = (extra: Partial<TeamUsagePage> = {}): TeamUsagePage => ({
  from: "2026-11-13",
  to: "2026-12-12",
  level: 2,
  attribution: "recorded",
  team: { id: "own_a", name: "Platform", parent: null },
  figures: row("own_a", "Platform", { seats_microusd: 400_000_000 }),
  children: [row("own_b", "Infra", { parent_id: "own_a" })],
  trend: [{ day: "2026-12-10", harness: "claude", sessions: 2, tokens: 5000, billed_microusd: 1000, api_equivalent_microusd: null }],
  repositories: [{ repo: "acme/api", sessions: 3, turns: 6, tokens: 9000, billed_microusd: 2_000_000, api_equivalent_microusd: null }],
  members: [member("p_ada"), member("p_bo", { member_now: false, tokens: null, peak_7d: null, five_hour_hits: 0 })],
  members_total: 2,
  unlisted: 0,
  next_cursor: null,
  ...extra,
});

describe("a team's page", () => {
  beforeEach(() => {
    window.history.replaceState(null, "", "/org_1/teams-usage/own_a");
  });

  it("shows figures, the teams inside it, top repositories and members linked to their pages", async () => {
    const fake = new FakeCloud().on(`GET ${BASE}/own_a`, teamPage());
    const host = await show(fake);
    expect(host.querySelector("h1")?.textContent).toBe("Platform");
    const kpis = host.querySelector('[aria-label="Key figures"]')?.textContent ?? "";
    expect(kpis).toContain("People35 members now");
    expect(kpis).toContain("Seats$400.00");
    expect(host.querySelector('table[aria-label="Teams inside it"] tr[data-team="own_b"]')).not.toBeNull();
    expect(byText<HTMLAnchorElement>("acme/api", "a").getAttribute("href")).toBe("/org_1/repositories/acme/api");
    const rows = [...host.querySelectorAll('table[aria-label="Members"] tbody tr')].map((tr) =>
      [...tr.querySelectorAll("td")].map((cell) => cell.textContent),
    );
    expect(rows).toEqual([
      ["Ada", "2", "5", "4,000", "$1.00", "None", "2", "92%", "Not measured"],
      ["p_bo@acme.testNot in this team now", "2", "5", "Not measured", "$1.00", "None", "2", "Not measured", "0"],
    ]);
    expect(byText<HTMLAnchorElement>("Ada", "a").getAttribute("href")).toBe("/org_1/people/p_ada");
    expect(host.textContent).not.toContain("no longer in your teams");
  });

  it("says how many people are counted but not listed, and pages members with the attribution", async () => {
    window.history.replaceState(null, "", "/org_1/teams-usage/own_a?by=current");
    const fake = new FakeCloud().on(`GET ${BASE}/own_a`, (sent: Sent) =>
      params(sent).cursor
        ? teamPage({ attribution: "current", members: [member("p_cy")], members_total: 3, unlisted: 2 })
        : teamPage({ attribution: "current", members_total: 3, unlisted: 2, next_cursor: "m_2" }),
    );
    const host = await show(fake, { ...ORG, role: "member", teamAdmin: true });
    expect(params(fake.sent[0] as Sent)).toMatchObject({ attribution: "current" });
    expect(host.textContent).toContain("2 people no longer in your teams are counted in the figures but not listed.");
    await click(byText("Load more members"));
    expect(params(fake.sent.at(-1) as Sent)).toMatchObject({ cursor: "m_2", attribution: "current" });
    expect(host.querySelectorAll('table[aria-label="Members"] tbody tr')).toHaveLength(3);
    expect(byText<HTMLAnchorElement>("All teams", "a").getAttribute("href")).toBe("/org_1/teams-usage?by=current");
  });

  it("links back to the parent team and leaves out what is not there", async () => {
    window.history.replaceState(null, "", "/org_1/teams-usage/own_b");
    const fake = new FakeCloud().on(
      `GET ${BASE}/own_b`,
      teamPage({
        team: { id: "own_b", name: "Infra", parent: { id: "own_a", name: "Platform" } },
        figures: row("own_b", "Infra", { parent_id: "own_a" }),
        children: [],
        repositories: [],
        members: [],
        members_total: 0,
      }),
    );
    const host = await show(fake);
    expect(byText<HTMLAnchorElement>("Platform", "a").getAttribute("href")).toBe("/org_1/teams-usage/own_a");
    expect(host.querySelector('[aria-label="Teams inside it"]')).toBeNull();
    expect(host.textContent).toContain("No work in a repository in this range.");
    expect(host.textContent).toContain("Nobody in this team yet.");
    expect(host.querySelector('[aria-label="Key figures"]')?.textContent).not.toContain("Seats");
  });

  it("shows a member their teams' totals, and nobody by name", async () => {
    const { not_reporting: _, ...mine } = row("own_a", "Platform");
    const fake = new FakeCloud().on(`GET ${BASE}`, list([mine])).on(`GET ${BASE}/own_a`, teamPage({ figures: mine, children: [], members: [member("p_self")], unlisted: 4 }));
    window.history.replaceState(null, "", "/org_1/teams-usage");
    const table = await show(fake, MEMBER);
    expect(headers(table).some((text) => text?.startsWith("Not reporting"))).toBe(false);
    expect(cells(table, "own_a")).toHaveLength(headers(table).length);
    await cleanup();
    window.history.replaceState(null, "", "/org_1/teams-usage/own_a");
    const page = await show(fake, MEMBER);
    expect(page.querySelector('[aria-label="Key figures"]')?.textContent).not.toContain("Not reporting");
    expect(page.querySelector('[aria-label="Members"]')).toBeNull();
    expect(page.querySelector('a[href*="/people/"]')).toBeNull();
  });
});
