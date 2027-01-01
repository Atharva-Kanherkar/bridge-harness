// Team and repository rollups (#1433), through the Worker: nested teams count
// a person once, a person in two teams counts in each, a move keeps last
// month with the team it was recorded for unless the caller asks for today's
// teams, and every role sees only its own subtree.

import { env } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { removeMembership } from "../src/directory";
import { call, callJson, FakeWorkOS, makeKey, type SigningKey } from "./helpers";
import { join, manage, now, orgFixture, type Org, type Person } from "./org-fixture";
import { WorkosDirectoryFake } from "./workos-fake";

let key: SigningKey;
const { person, organization } = orgFixture(() => key);

beforeAll(async () => {
  key = await makeKey("kid-telemetry-rollups");
});

beforeEach(() => {
  const workos = new FakeWorkOS();
  workos.publish("client_test_primary", key);
  workos.install();
  new WorkosDirectoryFake().install(workos);
});

afterEach(() => {
  vi.restoreAllMocks();
});

const DAY_MS = 86_400_000;
const ago = (days: number) => new Date(Date.now() - days * DAY_MS - 60_000).toISOString();
const as = (who: Person) => ({ token: who.token, device: who.device });

async function patchPolicy(org: Org, body: Record<string, unknown>) {
  const response = await call(`/v1/organizations/${org.id}/policy`, { method: "PATCH", ...as(org.owner), body });
  expect(response.status).toBe(200);
}

async function send(who: Person, events: Record<string, unknown>[]) {
  const sent = await callJson("/v1/telemetry:ingest", {
    method: "POST",
    ...as(who),
    body: { schema: 1, events: events.map((event) => ({ event_id: crypto.randomUUID(), ...event })) },
  });
  expect(sent.status, JSON.stringify(sent.body)).toBe(202);
}

/** A session with `turns` turns of 100 output tokens each, `daysAgo` days back. */
function session(id: string, daysAgo: number, turns: number, extra: Record<string, unknown> = {}) {
  const at = ago(daysAgo);
  const base = { session_id: id, harness: "claude", billing_mode: "api_key", repo: "acme/api", ...extra };
  return [
    { kind: "session.started", at, ...base },
    ...Array.from({ length: turns }, () => ({
      kind: "turn.usage",
      at,
      model: "opus",
      tokens: { output: 100 },
      cost: { reported_microusd: 1000 },
      ...base,
    })),
  ];
}

const actor = (org: Org) => ({ personId: org.owner.sub, deviceId: org.owner.device });

interface World {
  org: Org;
  both: Person;
  nest: Person;
  subOnly: Person;
  parentOnly: Person;
  mover: Person;
  never: Person;
  parentAdmin: Person;
  guest: Person;
}

/**
 * Activity level. Both is in A and B. Nest is in Parent and in Sub (inside
 * Parent); SubOnly in Sub; ParentOnly in Parent with a 95% 7-day reading.
 * Mover worked 10 days ago in A, then moved to B and worked today. Never is
 * a managed member of Sub who sent nothing. ParentAdmin runs Parent.
 */
async function world(): Promise<World> {
  const org = await organization();
  const both = await person("both");
  const nest = await person("nest");
  const subOnly = await person("subonly");
  const parentOnly = await person("parentonly");
  const mover = await person("mover");
  const never = await person("never");
  const parentAdmin = await person("parentadmin");
  const guest = await person("guest");
  for (const who of [both, nest, subOnly, parentOnly, mover, never, parentAdmin, guest]) await join(org, who, org.ownerId);
  await join(org, both, org.teamA);
  await join(org, both, org.teamB);
  await join(org, nest, org.parent);
  await join(org, nest, org.sub);
  await join(org, subOnly, org.sub);
  await join(org, parentOnly, org.parent);
  await join(org, mover, org.teamA);
  await join(org, never, org.sub);
  await join(org, parentAdmin, org.parent, "team_admin");
  for (const who of [org.owner, org.admin, org.teamAdmin, org.member, both, nest, subOnly, parentOnly, mover, never, parentAdmin]) {
    await manage(who, org.id);
  }
  await patchPolicy(org, { telemetry_level: 2 });
  await send(both, session("b1", 0, 2, { billing_mode: "subscription", cost: { estimated_microusd: 3000 } }));
  await send(nest, session("n1", 1, 3));
  await send(subOnly, session("s1", 2, 1, { harness: "codex", repo: "acme/web" }));
  await send(parentOnly, [
    ...session("p1", 0, 4),
    { kind: "quota.reading", at: ago(0), harness: "claude", quota: { window: "7d", used_percent: 95 } },
  ]);
  await send(mover, session("m1", 10, 5));
  await removeMembership(env.DB, { ownerId: org.teamA, personId: mover.sub }, actor(org), now());
  await join(org, mover, org.teamB);
  await send(mover, session("m2", 0, 6));
  return { org, both, nest, subOnly, parentOnly, mover, never, parentAdmin, guest };
}

interface TeamRow {
  team_id: string;
  name: string;
  parent_id: string | null;
  people: number;
  active_people: number;
  sessions: number;
  turns: number;
  tokens: number | null;
  billed_microusd: number | null;
  api_equivalent_microusd: number | null;
  harnesses: { harness: string | null; sessions: number; turns: number; tokens: number | null }[];
  pressure: number;
  members_now: number;
  not_reporting: number;
  seats_microusd?: number;
}

interface TeamList {
  attribution: string;
  total: number;
  teams: TeamRow[];
  organization: (TeamRow & { seats_microusd: number }) | null;
  next_cursor: string | null;
}

interface MemberRow {
  person_id: string;
  name: string | null;
  member_now: boolean;
  turns: number;
  tokens: number | null;
  peak_7d: number | null;
}

interface TeamPage {
  team: { id: string; name: string; parent: { id: string; name: string } | null };
  figures: TeamRow;
  children: TeamRow[];
  trend: { day: string; harness: string | null; sessions: number; tokens: number | null }[];
  repositories: { repo: string; tokens: number | null }[];
  members: MemberRow[];
  members_total: number;
  unlisted: number;
  next_cursor: string | null;
}

async function teams(w: World, who: Person, query = "") {
  const answer = await callJson<TeamList>(`/v1/organizations/${w.org.id}/telemetry/team-usage${query}`, as(who));
  expect(answer.status, JSON.stringify(answer.body)).toBe(200);
  return answer.body;
}

async function team(w: World, who: Person, teamId: string, query = "") {
  const answer = await callJson<TeamPage>(`/v1/organizations/${w.org.id}/telemetry/team-usage/${teamId}${query}`, as(who));
  expect(answer.status, JSON.stringify(answer.body)).toBe(200);
  return answer.body;
}

const byName = (list: TeamList) => Object.fromEntries(list.teams.map((row) => [row.name, row]));

describe("team usage", () => {
  it("counts a person in a parent and its child team once in the parent, and lists teams in tree order", async () => {
    const w = await world();
    const list = await teams(w, w.org.owner);
    expect(list.teams.map((row) => row.name)).toEqual(["A", "B", "Parent", "Sub"]);
    expect(list.total).toBe(4);
    const rows = byName(list);
    expect(rows.Sub?.parent_id).toBe(w.org.parent);
    expect(rows.Parent?.parent_id).toBeNull();
    // Parent is the union of Sub and its direct members: nest counts once.
    expect(rows.Parent).toMatchObject({ people: 3, active_people: 3, sessions: 3, turns: 3 + 1 + 4, tokens: 800 });
    expect(rows.Sub).toMatchObject({ people: 2, sessions: 2, turns: 3 + 1, tokens: 400 });
    expect(rows.Sub?.harnesses).toEqual([
      { harness: "claude", sessions: 1, turns: 3, tokens: 300 },
      { harness: "codex", sessions: 1, turns: 1, tokens: 100 },
    ]);
    // Today's members of the subtree: Parent holds nest, parentOnly, parentAdmin, subOnly and never.
    expect(rows.Parent?.members_now).toBe(5);
    expect(rows.Sub?.members_now).toBe(3);
  });

  it("counts a person in two teams fully in each and once in the organization", async () => {
    const w = await world();
    const rows = byName(await teams(w, w.org.admin));
    expect(rows.A).toMatchObject({ people: 2, turns: 2 + 5, api_equivalent_microusd: 6000, billed_microusd: 5000 });
    expect(rows.B).toMatchObject({ people: 2, turns: 2 + 6, api_equivalent_microusd: 6000, billed_microusd: 6000 });
    const list = await teams(w, w.org.admin);
    // Everyone once: both 2, nest 3, subOnly 1, parentOnly 4, mover 5 + 6.
    expect(list.organization).toMatchObject({ people: 5, turns: 21, sessions: 6, api_equivalent_microusd: 6000, billed_microusd: 19_000 });
  });

  it("keeps a moved person's earlier work with the team it was recorded for, unless asked for today's teams", async () => {
    const w = await world();
    const recorded = byName(await teams(w, w.org.owner, "?attribution=recorded"));
    expect(recorded.A?.turns).toBe(2 + 5);
    expect(recorded.B?.turns).toBe(2 + 6);
    const current = await teams(w, w.org.owner, "?attribution=current");
    expect(current.attribution).toBe("current");
    const rows = byName(current);
    expect(rows.A).toMatchObject({ people: 1, turns: 2 });
    expect(rows.B).toMatchObject({ people: 2, turns: 2 + 5 + 6 });
    // The same rules nest: under today's teams Parent still counts nest once.
    expect(rows.Parent).toMatchObject({ people: 3, turns: 8 });
  });

  it("gives a team created after the work nothing as recorded, and its members' history by today's teams", async () => {
    const w = await world();
    const { createTeam } = await import("../src/directory");
    const late = await createTeam(env.DB, { orgId: w.org.id, parentOwnerId: w.org.ownerId, name: "Late" }, actor(w.org), now());
    if (!late) throw new Error("no team");
    await join(w.org, w.both, late);
    expect(byName(await teams(w, w.org.owner)).Late).toMatchObject({ people: 0, turns: 0, tokens: null, billed_microusd: null });
    expect(byName(await teams(w, w.org.owner, "?attribution=current")).Late).toMatchObject({ people: 1, turns: 2 });
  });

  it("counts people at plan pressure and managed members not reporting", async () => {
    const w = await world();
    const rows = byName(await teams(w, w.org.owner));
    expect(rows.Parent?.pressure).toBe(1);
    expect(rows.Sub?.pressure).toBe(0);
    // Never is managed and sent nothing; parentAdmin is managed and sent nothing too.
    expect(rows.Sub?.not_reporting).toBe(1);
    expect(rows.Parent?.not_reporting).toBe(2);
    // A's team admin is managed and sent nothing; both reported today.
    expect(rows.A?.not_reporting).toBe(1);
    expect(rows.B?.not_reporting).toBe(0);
  });

  it("shows a team admin only their subtree, without seats or the organization", async () => {
    const w = await world();
    const parentView = await teams(w, w.parentAdmin);
    expect(parentView.teams.map((row) => row.name)).toEqual(["Parent", "Sub"]);
    expect(parentView.organization).toBeNull();
    for (const row of parentView.teams) expect(row).not.toHaveProperty("seats_microusd");
    expect((await teams(w, w.org.teamAdmin)).teams.map((row) => row.name)).toEqual(["A"]);
  });

  it("gives seats of today's members to org admins only, the ledger's own figures", async () => {
    const w = await world();
    const opened = await callJson(`/v1/organizations/${w.org.id}/seats`, {
      method: "POST",
      ...as(w.org.owner),
      body: { person_id: w.both.sub, harness: "claude", plan: "max20x", monthly_microusd: 200_000_000, billing_source: "company_card", started_on: ago(20).slice(0, 10) },
    });
    expect(opened.status, JSON.stringify(opened.body)).toBe(201);
    const list = await teams(w, w.org.admin);
    const cost = await callJson<{ total_microusd: number; by_person: { person_id: string; microusd: number }[] }>(
      `/v1/organizations/${w.org.id}/seats/cost?from=${(list as unknown as { from: string }).from}&to=${(list as unknown as { to: string }).to}`,
      as(w.org.admin),
    );
    const seat = cost.body.by_person.find((row) => row.person_id === w.both.sub)?.microusd ?? 0;
    expect(seat).toBeGreaterThan(0);
    const rows = byName(list);
    expect(rows.A?.seats_microusd).toBe(seat);
    expect(rows.B?.seats_microusd).toBe(seat);
    expect(rows.Parent?.seats_microusd).toBe(0);
    expect(list.organization?.seats_microusd).toBe(cost.body.total_microusd);
    // Billed spend stays the API-key usage: seats are never added into it.
    expect(rows.A?.billed_microusd).toBe(5000);
  });

  it("pages in tree order with a cursor bound to the attribution", async () => {
    const w = await world();
    const first = await teams(w, w.org.owner, "?limit=3");
    expect(first.teams.map((row) => row.name)).toEqual(["A", "B", "Parent"]);
    const cursor = first.next_cursor ?? "";
    const second = await teams(w, w.org.owner, `?limit=3&cursor=${cursor}`);
    expect(second.teams.map((row) => row.name)).toEqual(["Sub"]);
    expect(second.next_cursor).toBeNull();
    const crossed = await callJson(`/v1/organizations/${w.org.id}/telemetry/team-usage?limit=3&attribution=current&cursor=${cursor}`, as(w.org.owner));
    expect(crossed.status).toBe(400);
    expect(JSON.stringify(crossed.body)).toContain("query.cursor");
  });

  it("refuses bad queries with the field named", async () => {
    const w = await world();
    for (const [query, field] of [
      ["?attribution=today", "query.attribution"],
      ["?sort=name", "query"],
      ["?limit=0", "query.limit"],
      ["?limit=201", "query.limit"],
      ["?cursor=nope", "query.cursor"],
    ] as const) {
      const answer = await callJson(`/v1/organizations/${w.org.id}/telemetry/team-usage${query}`, as(w.org.owner));
      expect(answer.status, query).toBe(400);
      expect(JSON.stringify(answer.body), query).toContain(field);
    }
  });

  it("gives a member their own teams' totals once those are shared, and names nobody else", async () => {
    const w = await world();
    await patchPolicy(w.org, { telemetry_member_visibility: "team_totals" });
    const list = await teams(w, w.both);
    expect(list.teams.map((row) => row.name)).toEqual(["A", "B"]);
    expect(list.organization).toBeNull();
    const owners = byName(await teams(w, w.org.owner));
    for (const row of list.teams) {
      expect(row).not.toHaveProperty("not_reporting");
      expect(row).not.toHaveProperty("seats_microusd");
      expect(row).toMatchObject({ turns: owners[row.name]?.turns, tokens: owners[row.name]?.tokens, people: owners[row.name]?.people });
    }
    const page = await team(w, w.both, w.org.teamA);
    expect(page.figures.turns).toBe(owners.A?.turns);
    expect(page.members.map((row) => row.person_id)).toEqual([w.both.sub]);
    expect(page.unlisted).toBeGreaterThan(0);
    for (const answer of [list, page]) expect(JSON.stringify(answer)).not.toContain(w.mover.sub);
    for (const other of [w.org.parent, w.org.sub]) {
      expect((await call(`/v1/organizations/${w.org.id}/telemetry/team-usage/${other}`, as(w.both))).status).toBe(404);
    }
  });

  it("is a 404 for members without shared totals, guests and other organizations, on the table and on every team", async () => {
    const w = await world();
    const other = await organization();
    for (const who of [w.org.member, w.both, w.guest, other.owner, other.admin]) {
      for (const path of ["team-usage", `team-usage/${w.org.teamA}`]) {
        const answer = await call(`/v1/organizations/${w.org.id}/telemetry/${path}`, as(who));
        expect(answer.status, `${path} for ${who.sub}`).toBe(404);
      }
    }
  });
});

describe("a team's page", () => {
  it("has its figures, child teams, trend, top repositories and members, today's included", async () => {
    const w = await world();
    const page = await team(w, w.org.owner, w.org.parent);
    expect(page.team).toEqual({ id: w.org.parent, name: "Parent", parent: null });
    expect(page.figures).toMatchObject({ name: "Parent", people: 3, turns: 8 });
    expect(page.children.map((row) => [row.name, row.turns])).toEqual([["Sub", 4]]);
    expect(page.repositories.map((row) => [row.repo, row.tokens])).toEqual([
      ["acme/api", 700],
      ["acme/web", 100],
    ]);
    expect(page.trend.reduce((sum, row) => sum + (row.tokens ?? 0), 0)).toBe(800);
    // Most tokens first; today's members with no usage after, with zeros.
    expect(page.members.map((row) => [row.person_id, row.tokens, row.member_now])).toEqual([
      [w.parentOnly.sub, 400, true],
      [w.nest.sub, 300, true],
      [w.subOnly.sub, 100, true],
      ...[
        [w.never.sub, null, true],
        [w.parentAdmin.sub, null, true],
      ].toSorted((a, b) => String(a[0]).localeCompare(String(b[0]))),
    ]);
    expect(page.members.find((row) => row.person_id === w.parentOnly.sub)?.peak_7d).toBe(95);
    expect(page.unlisted).toBe(0);
    expect(page.members_total).toBe(5);
  });

  it("names a moved person to an org admin as no longer a member, and never to a team admin", async () => {
    const w = await world();
    const admin = await team(w, w.org.admin, w.org.teamA);
    const moved = admin.members.find((row) => row.person_id === w.mover.sub);
    expect(moved).toMatchObject({ member_now: false, turns: 5 });
    expect(admin.unlisted).toBe(0);

    const teamAdmin = await team(w, w.org.teamAdmin, w.org.teamA);
    expect(teamAdmin.members.some((row) => row.person_id === w.mover.sub)).toBe(false);
    expect(teamAdmin.unlisted).toBe(1);
    // The figures still count the work recorded for the team.
    expect(teamAdmin.figures.turns).toBe(2 + 5);

    const current = await team(w, w.org.teamAdmin, w.org.teamA, "?attribution=current");
    expect(current.unlisted).toBe(0);
    expect(current.figures.turns).toBe(2);
  });

  it("pages its members with a cursor bound to the team and attribution", async () => {
    const w = await world();
    const first = await team(w, w.org.owner, w.org.parent, "?limit=2");
    expect(first.members).toHaveLength(2);
    const second = await team(w, w.org.owner, w.org.parent, `?limit=2&cursor=${first.next_cursor}`);
    const third = await team(w, w.org.owner, w.org.parent, `?limit=2&cursor=${second.next_cursor}`);
    expect(third.next_cursor).toBeNull();
    expect(new Set([...first.members, ...second.members, ...third.members].map((row) => row.person_id)).size).toBe(5);
    for (const path of [`team-usage/${w.org.sub}?limit=2&cursor=${first.next_cursor}`, `team-usage/${w.org.parent}?attribution=current&cursor=${first.next_cursor}`]) {
      expect((await call(`/v1/organizations/${w.org.id}/telemetry/${path}`, as(w.org.owner))).status, path).toBe(400);
    }
  });

  it("is a 404 for a team outside a team admin's subtree, a deleted team, another organization's team and a non-team", async () => {
    const w = await world();
    const other = await organization();
    await env.DB.prepare("UPDATE owners SET deleted_at = ?2 WHERE id = ?1").bind(w.org.teamB, now()).run();
    const cases: [Person, string][] = [
      [w.org.teamAdmin, w.org.parent],
      [w.parentAdmin, w.org.teamA],
      [w.org.owner, w.org.teamB],
      [w.org.owner, other.teamA],
      [w.org.owner, w.org.ownerId],
      [w.org.owner, "own_nope"],
    ];
    for (const [who, teamId] of cases) {
      const answer = await call(`/v1/organizations/${w.org.id}/telemetry/team-usage/${teamId}`, as(who));
      expect(answer.status, `${teamId} for ${who.sub}`).toBe(404);
    }
    // A deleted team leaves the table too.
    expect((await teams(w, w.org.owner)).teams.map((row) => row.name)).toEqual(["A", "Parent", "Sub"]);
  });

  it("shows a team admin of a child team no parent", async () => {
    const w = await world();
    const subAdmin = await person("subadmin");
    await join(w.org, subAdmin, w.org.ownerId);
    await join(w.org, subAdmin, w.org.sub, "team_admin");
    const page = await team(w, subAdmin, w.org.sub);
    expect(page.team.parent).toBeNull();
    expect((await team(w, w.org.owner, w.org.sub)).team.parent).toEqual({ id: w.org.parent, name: "Parent" });
  });
});

interface RepoRow {
  repo: string;
  people: number;
  sessions: number;
  turns: number;
  tokens: number | null;
  billed_microusd: number | null;
  api_equivalent_microusd: number | null;
  top_harness: string | null;
  top_model: string | null;
  tool_calls?: number;
  tool_failures?: number;
  prs?: number;
}

interface RepoList {
  sort: string;
  total: number;
  repositories: RepoRow[];
  next_cursor: string | null;
}

interface RepoPage {
  repo: string;
  figures: RepoRow;
  harnesses: { harness: string | null; tokens: number | null }[];
  trend: { day: string; tokens: number | null }[];
  people: { person_id: string; name: string | null; tokens: number | null }[];
  people_total: number;
  unlisted: number;
  next_cursor: string | null;
}

/** The world, plus tool calls and pull requests in acme/api: two failures of three calls, PRs 7 (twice) and 8. */
async function repoWorld(): Promise<World> {
  const w = await world();
  const tool = (success: boolean) => ({
    kind: "tool.completed",
    at: ago(1),
    session_id: "n1",
    harness: "claude",
    repo: "acme/api",
    tool: { name: "Bash", kind: "builtin", success },
  });
  await send(w.nest, [
    tool(true),
    tool(false),
    tool(false),
    { kind: "pr.linked", at: ago(1), session_id: "n1", repo: "acme/api", pr: { repo: "acme/api", number: 7, state: "open" } },
    { kind: "pr.linked", at: ago(0), session_id: "n1", repo: "acme/api", pr: { repo: "acme/api", number: 7, state: "merged" } },
    { kind: "pr.linked", at: ago(0), session_id: "n1", repo: "acme/api", pr: { repo: "acme/api", number: 8, state: "open" } },
  ]);
  return w;
}

async function repos(w: World, who: Person, query = "") {
  const answer = await callJson<RepoList>(`/v1/organizations/${w.org.id}/telemetry/repository-usage${query}`, as(who));
  expect(answer.status, JSON.stringify(answer.body)).toBe(200);
  return answer.body;
}

async function repoPage(w: World, who: Person, path: string, query = "") {
  const answer = await callJson<RepoPage>(`/v1/organizations/${w.org.id}/telemetry/repository-usage/${path}${query}`, as(who));
  expect(answer.status, JSON.stringify(answer.body)).toBe(200);
  return answer.body;
}

describe("repository usage", () => {
  it("lists each repository's people, sessions, tokens beside cost, top harness and model, and from Activity tools and PRs", async () => {
    const w = await repoWorld();
    const list = await repos(w, w.org.owner);
    expect(list.sort).toBe("tokens");
    expect(list.repositories.map((row) => row.repo)).toEqual(["acme/api", "acme/web"]);
    expect(list.repositories[0]).toEqual({
      repo: "acme/api",
      people: 4,
      sessions: 5,
      turns: 2 + 3 + 4 + 5 + 6,
      unpriced_turns: 0,
      tokens: 2000,
      billed_microusd: 18_000,
      api_equivalent_microusd: 6000,
      top_harness: "claude",
      top_model: "opus",
      tool_calls: 3,
      tool_failures: 2,
      prs: 2,
    });
    expect(list.repositories[1]).toMatchObject({ repo: "acme/web", people: 1, tokens: 100, top_harness: "codex", tool_calls: 0, prs: 0 });
  });

  it("leaves out tool and pull request figures below Activity, even when they were stored", async () => {
    const w = await repoWorld();
    await patchPolicy(w.org, { telemetry_level: 1 });
    const list = await repos(w, w.org.owner);
    for (const row of list.repositories) {
      expect(row).not.toHaveProperty("tool_calls");
      expect(row).not.toHaveProperty("tool_failures");
      expect(row).not.toHaveProperty("prs");
    }
    expect((await repoPage(w, w.org.owner, "acme/api")).figures).not.toHaveProperty("prs");
  });

  it("sorts on the server and pages with a cursor bound to the sort", async () => {
    const w = await repoWorld();
    expect((await repos(w, w.org.owner, "?sort=name")).repositories.map((row) => row.repo)).toEqual(["acme/api", "acme/web"]);
    expect((await repos(w, w.org.owner, "?sort=people")).repositories.map((row) => row.repo)).toEqual(["acme/api", "acme/web"]);
    const first = await repos(w, w.org.owner, "?limit=1");
    expect(first.total).toBe(2);
    const second = await repos(w, w.org.owner, `?limit=1&cursor=${first.next_cursor}`);
    expect(second.repositories.map((row) => row.repo)).toEqual(["acme/web"]);
    expect(second.next_cursor).toBeNull();
    for (const [query, field] of [
      [`?sort=name&cursor=${first.next_cursor}`, "query.cursor"],
      ["?sort=cost", "query.sort"],
      ["?team=x", "query"],
      ["?limit=500", "query.limit"],
    ] as const) {
      const answer = await callJson(`/v1/organizations/${w.org.id}/telemetry/repository-usage${query}`, as(w.org.owner));
      expect(answer.status, query).toBe(400);
      expect(JSON.stringify(answer.body), query).toContain(field);
    }
  });

  it("adds up only a team admin's people", async () => {
    const w = await repoWorld();
    const list = await repos(w, w.parentAdmin);
    expect(list.repositories.map((row) => [row.repo, row.people, row.tokens])).toEqual([
      ["acme/api", 2, 700],
      ["acme/web", 1, 100],
    ]);
    const page = await repoPage(w, w.parentAdmin, "acme/api");
    expect(page.people.map((row) => row.person_id).toSorted()).toEqual([w.nest.sub, w.parentOnly.sub].toSorted());
  });

  it("opens one repository with its harnesses, trend and people, whatever the case of the path", async () => {
    const w = await repoWorld();
    const page = await repoPage(w, w.org.owner, "ACME/Api");
    expect(page.repo).toBe("acme/api");
    expect(page.figures).toMatchObject({ people: 4, tokens: 2000, prs: 2 });
    expect(page.harnesses).toEqual([expect.objectContaining({ harness: "claude", tokens: 2000 })]);
    expect(page.trend.reduce((sum, row) => sum + (row.tokens ?? 0), 0)).toBe(2000);
    expect(page.people.map((row) => [row.person_id, row.tokens])).toEqual([
      [w.mover.sub, 1100],
      [w.parentOnly.sub, 400],
      [w.nest.sub, 300],
      [w.both.sub, 200],
    ]);
    expect(page.people[0]?.name).not.toBeUndefined();
    const first = await repoPage(w, w.org.owner, "acme/api", "?limit=3");
    expect(first.people).toHaveLength(3);
    const second = await repoPage(w, w.org.owner, "acme/api", `?limit=3&cursor=${first.next_cursor}`);
    expect(second.people.map((row) => row.person_id)).toEqual([w.both.sub]);
    expect((await call(`/v1/organizations/${w.org.id}/telemetry/repository-usage/acme/web?cursor=${first.next_cursor}`, as(w.org.owner))).status).toBe(400);
  });

  it("answers a repository with nothing in the range with zeros", async () => {
    const w = await repoWorld();
    const page = await repoPage(w, w.org.owner, "acme/quiet");
    expect(page.figures).toEqual({
      repo: "acme/quiet",
      people: 0,
      sessions: 0,
      turns: 0,
      unpriced_turns: 0,
      tokens: null,
      billed_microusd: null,
      api_equivalent_microusd: null,
      top_harness: null,
      top_model: null,
      tool_calls: 0,
      tool_failures: 0,
      prs: 0,
    });
    expect(page.people).toEqual([]);
  });

  it("never holds a path: ingest refuses one, and a path-like repository is a 404", async () => {
    const w = await world();
    const refused = await callJson("/v1/telemetry:ingest", {
      method: "POST",
      ...as(w.both),
      body: { schema: 1, events: [{ event_id: crypto.randomUUID(), kind: "session.started", at: ago(0), repo: "/Users/ada/code/api" }] },
    });
    expect(refused.status).toBe(400);
    for (const path of ["acme/a%20b", "acme%2Fapi/x", "acme/..", "acme/%2E%2E", "acme", "acme/api/extra"]) {
      const answer = await call(`/v1/organizations/${w.org.id}/telemetry/repository-usage/${path}`, as(w.org.owner));
      expect(answer.status, path).toBe(404);
    }
    for (const row of (await repos(w, w.org.owner)).repositories) expect(row.repo).toMatch(/^[a-z0-9._-]+\/[a-z0-9._-]+$/);
  });

  it("gives a member their own work in each repository, and everyone's once the organization's totals are shared", async () => {
    const w = await repoWorld();
    await patchPolicy(w.org, { telemetry_member_visibility: "own" });
    const own = await repos(w, w.both);
    expect(own.repositories.map((row) => [row.repo, row.people, row.turns])).toEqual([["acme/api", 1, 2]]);
    await patchPolicy(w.org, { telemetry_member_visibility: "org_totals" });
    const shared = await repos(w, w.both);
    expect(shared.repositories).toEqual((await repos(w, w.org.owner)).repositories);

    const path = `/v1/organizations/${w.org.id}/telemetry/repository-usage/acme/api`;
    const mine = (await callJson<RepoPage>(path, as(w.both))).body;
    const owners = (await callJson<RepoPage>(path, as(w.org.owner))).body;
    expect(mine.figures).toEqual(owners.figures);
    expect(mine.people.map((row) => row.person_id)).toEqual([w.both.sub]);
    expect([mine.people_total, mine.unlisted]).toEqual([1, owners.people_total - 1]);
    expect(owners.unlisted).toBe(0);
    for (const answer of [shared, mine]) {
      for (const someone of [w.nest, w.parentOnly, w.mover]) expect(JSON.stringify(answer)).not.toContain(someone.sub);
    }
  });

  it("counts as much for a team admin as for a member once totals are shared, and still names only their people", async () => {
    const w = await repoWorld();
    const path = "acme/api";
    await patchPolicy(w.org, { telemetry_member_visibility: "own" });
    const scoped = await repoPage(w, w.org.teamAdmin, path);
    expect(scoped.unlisted).toBe(0);
    await patchPolicy(w.org, { telemetry_member_visibility: "org_totals" });
    expect((await repos(w, w.org.teamAdmin)).repositories).toEqual((await repos(w, w.both)).repositories);
    const owners = await repoPage(w, w.org.owner, path);
    const shared = await repoPage(w, w.org.teamAdmin, path);
    expect(shared.figures).toEqual(owners.figures);
    expect(shared.people).toEqual(scoped.people);
    expect(shared.unlisted).toBe(owners.people_total - scoped.people_total);
    expect(shared.unlisted).toBeGreaterThan(0);
  });

  it("is a 404 for guests and other organizations", async () => {
    const w = await world();
    const other = await organization();
    for (const who of [w.guest, other.owner]) {
      for (const path of ["repository-usage", "repository-usage/acme/api"]) {
        expect((await call(`/v1/organizations/${w.org.id}/telemetry/${path}`, as(who))).status, `${path} for ${who.sub}`).toBe(404);
      }
    }
  });

  it("leaves the existing teams and repositories reads as they were", async () => {
    const w = await world();
    const teamsRead = await callJson<{ teams: { team_id: string; turns: number; name: string | null }[] }>(
      `/v1/organizations/${w.org.id}/telemetry/teams`,
      as(w.org.owner),
    );
    expect(teamsRead.status).toBe(200);
    expect(Object.keys(teamsRead.body).toSorted()).toEqual(["from", "next_cursor", "teams", "to"]);
    const reposRead = await callJson<{ repositories: { repo: string | null }[] }>(`/v1/organizations/${w.org.id}/telemetry/repositories`, as(w.org.owner));
    expect(reposRead.body.repositories.map((row) => row.repo)).toEqual(["acme/api", "acme/web"]);
  });
});
