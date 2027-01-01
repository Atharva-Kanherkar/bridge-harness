// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { RepositoryList, RepositoryPage, RepositoryRow, SessionListRow, TelemetryLevel } from "../api";
import type { OrgView } from "../Console";
import { apiFor, byText, choose, cleanup, click, FakeCloud, MEMBER, noReload, ORG, render, type Sent } from "../test/harness";
import { RepositoriesScreen } from "./RepositoriesScreen";

const BASE = "/v1/organizations/org_1/telemetry/repository-usage";
const SESSIONS = "/v1/organizations/org_1/telemetry/sessions";

const repo = (name: string, extra: Partial<RepositoryRow> = {}): RepositoryRow => ({
  repo: name,
  people: 2,
  sessions: 3,
  turns: 8,
  unpriced_turns: 0,
  tokens: 12_000,
  billed_microusd: 1_500_000,
  api_equivalent_microusd: null,
  top_harness: "claude",
  top_model: "claude-sonnet-5-5",
  tool_calls: 4,
  tool_failures: 1,
  prs: 2,
  ...extra,
});

const list = (repositories: RepositoryRow[], extra: Partial<RepositoryList> = {}): RepositoryList => ({
  from: "2026-11-13",
  to: "2026-12-12",
  level: 2,
  sort: "tokens",
  total: repositories.length,
  repositories,
  next_cursor: null,
  ...extra,
});

const params = (sent: Sent) => Object.fromEntries(new URL(sent.url).searchParams);
const reads = (fake: FakeCloud, path = BASE) => fake.sent.filter((sent) => sent.path === path).map(params);
const headers = (host: HTMLElement, label: string) =>
  [...(host.querySelector(`table[aria-label="${label}"] thead tr`)?.querySelectorAll("th") ?? [])].map((cell) => cell.textContent);
const cells = (host: HTMLElement, name: string) =>
  [...(host.querySelector(`tr[data-repo="${name}"]`)?.querySelectorAll("td") ?? [])].map((cell) => cell.textContent);

const show = (fake: FakeCloud, org: OrgView = ORG) => render(<RepositoriesScreen api={apiFor(fake)} org={org} selfId="p_self" reload={noReload} />);

beforeEach(() => {
  window.history.replaceState(null, "", "/org_1/repositories");
});

afterEach(async () => {
  await cleanup();
});

describe("repositories", () => {
  it("lists repositories with activity columns at level 2, linked to their pages", async () => {
    const fake = new FakeCloud().on(`GET ${BASE}`, list([repo("acme/api"), repo("acme/web", { tool_calls: 0, tool_failures: 0, prs: 0, tokens: null, top_harness: null, top_model: null })]));
    const host = await show(fake);
    expect(headers(host, "Repositories")).toEqual([
      "Repository",
      "People",
      "Sessions",
      "Tokens",
      "Billed spendAPI keys",
      "API-equivalentnot billed",
      "Top harness",
      "Top model",
      "Tool failures",
      "Linked PRs",
    ]);
    expect(cells(host, "acme/api")).toEqual(["acme/api", "2", "3", "12,000", "$1.50", "None", "Claude", "claude-sonnet-5-5", "25% (1 of 4)", "2"]);
    expect(cells(host, "acme/web").slice(3)).toEqual(["Not measured", "$1.50", "None", "None", "None", "No tool calls", "0"]);
    expect(byText<HTMLAnchorElement>("acme/api", "a").getAttribute("href")).toBe("/org_1/repositories/acme/api");
    expect(host.textContent).toContain("Work outside a repository is not listed.");
  });

  it("leaves the activity columns out below level 2 and says where they come from", async () => {
    const plain = repo("acme/api");
    delete plain.tool_calls;
    delete plain.tool_failures;
    delete plain.prs;
    const fake = new FakeCloud().on(`GET ${BASE}`, list([plain], { level: 1 }));
    const host = await show(fake, { ...ORG, role: "member", teamAdmin: true });
    expect(headers(host, "Repositories")).not.toContain("Tool failures");
    expect(headers(host, "Repositories")).not.toContain("Linked PRs");
    expect(cells(host, "acme/api")).toHaveLength(8);
    expect(host.textContent).toContain("Tool failures and pull requests are recorded from Activity.");
  });

  it("sends the sort and range to the server and pages with the sort", async () => {
    const fake = new FakeCloud().on(`GET ${BASE}`, (sent: Sent) => {
      const query = params(sent);
      if (query.cursor) return list([repo("acme/web")], { sort: query.sort as "name", total: 2 });
      return list([repo("acme/api")], { sort: query.sort as "tokens", total: 2, next_cursor: "r_2" });
    });
    const host = await show(fake);
    expect(reads(fake)[0]).toMatchObject({ sort: "tokens", limit: "50" });
    await choose("Sort", "Name");
    expect(reads(fake).at(-1)).toMatchObject({ sort: "name" });
    await choose("Range", "Last 90 days");
    const last = reads(fake).at(-1);
    expect(last?.sort).toBe("name");
    expect(Date.parse(`${last?.to}T00:00:00Z`) - Date.parse(`${last?.from}T00:00:00Z`)).toBe(89 * 86_400_000);
    await click(byText("Load more"));
    expect(reads(fake).at(-1)).toMatchObject({ cursor: "r_2", sort: "name" });
    expect(host.querySelectorAll('table[aria-label="Repositories"] tbody tr')).toHaveLength(2);
    expect(host.textContent).toContain("Showing 2 of 2.");
  });

  it("says when telemetry is off and when there is no repository work", async () => {
    const fake = new FakeCloud().on(`GET ${BASE}`, list([], { level: 0 as TelemetryLevel }));
    const host = await show(fake);
    expect(host.textContent).toContain("Agent telemetry is off");
    expect(byText<HTMLAnchorElement>("Turn it on in Policy", "a").getAttribute("href")).toBe("/org_1/policy");
    expect(host.textContent).toContain("No agent work in a repository in this range.");
  });
});

const person = (id: string, extra: Partial<RepositoryPage["people"][number]> = {}): RepositoryPage["people"][number] => ({
  person_id: id,
  name: id === "p_ada" ? "Ada" : null,
  email: `${id}@acme.test`,
  sessions: 2,
  turns: 5,
  tokens: 4000,
  billed_microusd: 1_000_000,
  api_equivalent_microusd: null,
  ...extra,
});

const repoPage = (extra: Partial<RepositoryPage> = {}): RepositoryPage => ({
  from: "2026-11-13",
  to: "2026-12-12",
  level: 2,
  repo: "acme/api",
  figures: repo("acme/api"),
  harnesses: [
    { harness: "claude", sessions: 2, turns: 6, tokens: 9000, billed_microusd: 1_000_000, api_equivalent_microusd: null },
    { harness: "codex", sessions: 1, turns: 2, tokens: null, billed_microusd: null, api_equivalent_microusd: 500_000 },
  ],
  trend: [{ day: "2026-12-10", harness: "claude", sessions: 2, tokens: 5000, billed_microusd: 1000, api_equivalent_microusd: null }],
  people: [person("p_ada"), person("p_bo", { tokens: null })],
  people_total: 2,
  unlisted: 0,
  next_cursor: null,
  ...extra,
});

const session = (id: string, personId: string): SessionListRow => ({
  person_id: personId,
  session_id: id,
  harness: "claude",
  repo: "acme/api",
  started_at: "2026-12-10T09:30:00.000Z",
  ended_at: "2026-12-10T10:00:00.000Z",
  turns: 4,
  tokens_total: 3000,
  estimated_microusd: 250_000,
  tool_calls: 2,
  tool_failures: 0,
  denials: 0,
  duration_ms: 1_800_000,
  name: personId === "p_ada" ? "Ada" : null,
  email: `${personId}@acme.test`,
  teams: [],
});

describe("a repository's page", () => {
  beforeEach(() => {
    window.history.replaceState(null, "", "/org_1/repositories/Acme/API");
  });

  it("labels a repository session not run in Bridge (#1540)", async () => {
    const fake = new FakeCloud()
      .on(`GET ${BASE}/Acme/API`, repoPage())
      .on(`GET ${SESSIONS}`, { level: 2, sort: "started", sessions: [{ ...session("s_1", "p_ada"), outside: true }, session("s_2", "p_bo")], next_cursor: null });
    const host = await show(fake);
    const first = (id: string) => host.querySelector(`tr[data-session="${id}"] td span`)?.textContent;
    expect(first("s_1")).toBe("Claude, Not run in Bridge");
    expect(first("s_2")).toBe("Claude");
  });

  it("shows figures, harnesses, people linked to their pages and the repository's sessions", async () => {
    const fake = new FakeCloud()
      .on(`GET ${BASE}/Acme/API`, repoPage())
      .on(`GET ${SESSIONS}`, { level: 2, sort: "started", sessions: [session("s_1", "p_ada")], next_cursor: null });
    const host = await show(fake);
    expect(host.querySelector("h1")?.textContent).toBe("acme/api");
    const kpis = host.querySelector('[aria-label="Key figures"]')?.textContent ?? "";
    expect(kpis).toContain("Tool failures25% (1 of 4)");
    expect(kpis).toContain("Linked pull requests2");
    const harnesses = [...host.querySelectorAll('table[aria-label="Harnesses"] tbody tr')].map((tr) => [...tr.querySelectorAll("td")].map((cell) => cell.textContent));
    expect(harnesses).toEqual([
      ["Claude", "2", "6", "9,000", "$1.00", "None"],
      ["Codex", "1", "2", "Not measured", "None", "$0.50"],
    ]);
    expect(byText<HTMLAnchorElement>("Ada", "a").getAttribute("href")).toBe("/org_1/people/p_ada");
    expect(byText<HTMLAnchorElement>("p_bo@acme.test", "a").getAttribute("href")).toBe("/org_1/people/p_bo");
    // The sessions read asks for the stored (lowercase) name, inside the page's range.
    const asked = reads(fake, SESSIONS)[0];
    expect(asked).toMatchObject({ repo: "acme/api", limit: "20" });
    expect(asked?.from).toBe(reads(fake, `${BASE}/Acme/API`)[0]?.from);
    expect(host.querySelector<HTMLAnchorElement>('tr[data-session="s_1"] a')?.getAttribute("href")).toBe("/org_1/sessions/s_1?person=p_ada");
    expect(byText<HTMLAnchorElement>("All repositories", "a").getAttribute("href")).toBe("/org_1/repositories");
  });

  it("pages people, hides activity figures below level 2, and keeps the figures when sessions fail", async () => {
    const fake = new FakeCloud()
      .on(`GET ${BASE}/Acme/API`, (sent: Sent) =>
        params(sent).cursor
          ? repoPage({ level: 1, people: [person("p_cy")], people_total: 3 })
          : repoPage({ level: 1, people_total: 3, next_cursor: "p_2" }),
      )
      .on(`GET ${SESSIONS}`, () => Response.json({ error: "boom" }, { status: 500 }));
    const host = await show(fake);
    expect(host.querySelector('[aria-label="Key figures"]')?.textContent).not.toContain("Tool failures");
    expect(host.textContent).toContain("No sessions to show.");
    await click(byText("Load more people"));
    expect(reads(fake, `${BASE}/Acme/API`).at(-1)).toMatchObject({ cursor: "p_2" });
    expect(host.querySelectorAll('table[aria-label="People"] tbody tr')).toHaveLength(3);
    expect(host.textContent).toContain("Showing 3 of 3.");
  });

  it("says when telemetry is off or the repository has no work, and reads Not measured for missing tokens", async () => {
    const fake = new FakeCloud()
      .on(`GET ${BASE}/Acme/API`, repoPage({ level: 0, figures: repo("acme/api", { sessions: 0, people: 0, tokens: null }), harnesses: [], trend: [], people: [], people_total: 0 }))
      .on(`GET ${SESSIONS}`, { level: 0, sort: "started", sessions: [], next_cursor: null });
    const host = await show(fake);
    expect(host.textContent).toContain("Agent telemetry is off");
    expect(host.textContent).toContain("No agent work in this repository in this range.");
    expect(host.querySelector('[aria-label="Key figures"]')?.textContent).toContain("TokensNot measured");
    expect(host.textContent).toContain("Nobody in your scope worked here in this range.");
  });

  it("tells a team admin how many more people the figures count", async () => {
    const fake = new FakeCloud()
      .on(`GET ${BASE}/Acme/API`, repoPage({ unlisted: 3 }))
      .on(`GET ${SESSIONS}`, { level: 2, sort: "started", sessions: [], next_cursor: null });
    const host = await show(fake, { ...MEMBER, teamAdmin: true });
    expect(host.querySelector('section[aria-label="People"]')?.textContent).toContain("Showing 2 of 2. The figures also count 3 people outside your teams.");
  });

  it("shows a member the repository's figures and their own sessions, and nobody by name", async () => {
    const fake = new FakeCloud()
      .on(`GET ${BASE}/Acme/API`, repoPage({ people: [person("p_self")], people_total: 1, unlisted: 3 }))
      .on(`GET ${SESSIONS}`, { level: 2, sort: "started", sessions: [session("s_1", "p_self")], next_cursor: null });
    const host = await show(fake, MEMBER);
    expect(host.querySelector('[aria-label="Key figures"]')).not.toBeNull();
    expect(host.querySelector('section[aria-label="People"]')).toBeNull();
    expect(host.querySelector('section[aria-label="Your latest sessions"] tr[data-session="s_1"]')).not.toBeNull();
    expect(host.querySelector('a[href*="/people/"]')).toBeNull();
  });
});
