// Who reads what of an organization's agent telemetry (#1428): one access
// function, applied in every read route's store query. The table below is the
// issue's acceptance test: every role, every route.

import { env } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mayReadContent, telemetryAccess } from "../src/telemetry-access";
import { call, callJson, FakeWorkOS, makeKey, type SigningKey } from "./helpers";
import { join, manage, orgFixture, type Org, type Person } from "./org-fixture";
import { WorkosDirectoryFake } from "./workos-fake";

let key: SigningKey;
const { person, organization } = orgFixture(() => key);

beforeAll(async () => {
  key = await makeKey("kid-telemetry-access");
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

async function patchPolicy(org: Org, body: Record<string, unknown>) {
  const response = await call(`/v1/organizations/${org.id}/policy`, {
    method: "PATCH",
    token: org.owner.token,
    device: org.owner.device,
    body,
  });
  expect(response.status).toBe(200);
}

/** One session with a prompt and a turn, for `who`, today. */
async function work(who: Person, session: string) {
  const at = new Date(Date.now() - 60_000).toISOString();
  const event = (kind: string, extra: Record<string, unknown> = {}) => ({
    event_id: crypto.randomUUID(),
    kind,
    at,
    session_id: session,
    harness: "claude",
    repo: `acme/${session}`,
    ...extra,
  });
  const sent = await callJson("/v1/telemetry:ingest", {
    method: "POST",
    token: who.token,
    device: who.device,
    body: {
      schema: 1,
      events: [
        event("session.started"),
        event("prompt", { text: `${session} prompt` }),
        event("turn.usage", { tokens: { output: 10 }, cost: { estimated_microusd: 100 } }),
      ],
    },
  });
  expect(sent.status, session).toBe(202);
}

interface World {
  org: Org;
  /** Team admin of Parent, which holds Sub. */
  parentAdmin: Person;
  /** In Sub. */
  subMember: Person;
  /** In team B. */
  bMember: Person;
  /** An org member the organization does not manage. */
  guest: Person;
  /** Another organization's owner. */
  outsider: Person;
}

/**
 * Owner, org admin, team admin of A, member (in A), team admin of Parent, a
 * member of Sub (inside Parent), a member of B, a guest, and an outsider. All
 * but the guest are managed, and each managed person sent one session.
 */
async function world(): Promise<World> {
  const org = await organization();
  const parentAdmin = await person("parentadmin");
  const subMember = await person("submember");
  const bMember = await person("bmember");
  const guest = await person("guest");
  for (const who of [parentAdmin, subMember, bMember, guest]) await join(org, who, org.ownerId);
  await join(org, org.member, org.teamA);
  await join(org, parentAdmin, org.parent, "team_admin");
  await join(org, subMember, org.sub);
  await join(org, bMember, org.teamB);
  const managed = [org.owner, org.admin, org.teamAdmin, org.member, parentAdmin, subMember, bMember];
  for (const who of managed) await manage(who, org.id);
  await patchPolicy(org, { telemetry_level: 3 });
  for (const [index, who] of managed.entries()) await work(who, `s${index}`);
  const other = await organization();
  return { org, parentAdmin, subMember, bMember, guest, outsider: other.owner };
}

interface Read {
  status: number;
  body: Record<string, unknown>;
}

async function read(org: Org, who: Person, path: string): Promise<Read> {
  return callJson(`/v1/organizations/${org.id}/telemetry/${path}`, { token: who.token, device: who.device });
}

const rows = (answer: Read, list: string) => (answer.body[list] as Record<string, unknown>[] | undefined) ?? [];

/** What `who` gets from each route: ids where a route lists, statuses where it may refuse. */
async function view(w: World, who: Person, other: Person) {
  const { org } = w;
  const access = await read(org, who, "access");
  const overview = await read(org, who, "overview");
  const people = await read(org, who, "people");
  const someone = await read(org, who, `people/${encodeURIComponent(other.sub)}`);
  const sessions = await read(org, who, "sessions");
  const teams = await read(org, who, "teams");
  const repositories = await read(org, who, "repositories");
  return {
    access: access.status === 200 ? access.body : access.status,
    overview: overview.status === 200 ? (overview.body.people_reporting as number) : overview.status,
    people: people.status === 200 ? rows(people, "people").map((row) => row.person_id).toSorted() : people.status,
    person: someone.status,
    sessions:
      sessions.status === 200
        ? rows(sessions, "sessions")
            .map((row) => `${String(row.person_id)}${"has_text" in row ? "+text" : ""}`)
            .toSorted()
        : sessions.status,
    teams: teams.status === 200 ? rows(teams, "teams").map((row) => row.team_id).toSorted() : teams.status,
    repositories: repositories.status === 200 ? rows(repositories, "repositories").length : repositories.status,
  };
}

const sorted = (...ids: string[]) => ids.toSorted();
const withText = (...people: Person[]) => people.map((who) => `${who.sub}+text`);
const withoutText = (...people: Person[]) => people.map((who) => who.sub);

function failingDb(fragment: string): D1Database {
  return new Proxy(env.DB, {
    get(target, name, receiver) {
      if (name !== "prepare") return Reflect.get(target, name, receiver) as unknown;
      return (query: string) => {
        if (query.includes(fragment)) throw new Error("D1 is down");
        return target.prepare(query);
      };
    },
  });
}

describe("telemetry access, every role and every route", () => {
  it("gives each role its view, filtered in the store", async () => {
    const w = await world();
    const { org, parentAdmin, subMember, bMember } = w;
    const managed = [org.owner, org.admin, org.teamAdmin, org.member, parentAdmin, subMember, bMember];
    const everyone = sorted(...managed.map((who) => who.sub));
    const allTeams = sorted(org.teamA, org.teamB, org.parent, org.sub);
    const whole = (who: Person) => ({
      access: { scope: "org", content: true, totals: "org_totals", self_id: who.sub, level: 3 },
      overview: 7,
      people: everyone,
      person: 200,
      sessions: sorted(...withText(...managed)),
      teams: allTeams,
      repositories: 7,
    });
    expect(await view(w, org.owner, bMember), "org owner").toEqual(whole(org.owner));
    expect(await view(w, org.admin, bMember), "org admin").toEqual(whole(org.admin));

    expect(await view(w, parentAdmin, bMember), "team admin of a parent team").toEqual({
      access: { scope: { teams: sorted(org.parent, org.sub) }, content: false, totals: "own", self_id: parentAdmin.sub, level: 3 },
      overview: 2,
      people: sorted(parentAdmin.sub, subMember.sub),
      person: 404,
      sessions: sorted(...withText(parentAdmin), ...withoutText(subMember)),
      teams: sorted(org.parent, org.sub),
      repositories: 2,
    });
    expect(await view(w, org.teamAdmin, subMember), "team admin of a leaf team").toEqual({
      access: { scope: { teams: [org.teamA] }, content: false, totals: "own", self_id: org.teamAdmin.sub, level: 3 },
      overview: 2,
      people: sorted(org.teamAdmin.sub, org.member.sub),
      person: 404,
      sessions: sorted(...withText(org.teamAdmin), ...withoutText(org.member)),
      teams: [org.teamA],
      repositories: 2,
    });

    const member = (totals: string, overview: number, teams: string[] | number) => ({
      access: { scope: "self", content: false, totals, self_id: org.member.sub, level: 3 },
      overview,
      people: [org.member.sub],
      person: 404,
      sessions: withText(org.member),
      teams,
      repositories: 1,
    });
    expect(await view(w, org.member, org.teamAdmin), "member, own").toEqual(member("own", 1, 404));
    await patchPolicy(org, { telemetry_member_visibility: "team_totals" });
    expect(await view(w, org.member, org.teamAdmin), "member, team_totals").toEqual(member("team_totals", 2, [org.teamA]));
    await patchPolicy(org, { telemetry_member_visibility: "org_totals" });
    expect(await view(w, org.member, org.teamAdmin), "member, org_totals").toEqual(member("org_totals", 7, [org.teamA]));

    for (const [label, who] of [
      ["guest", w.guest],
      ["another organization's person", w.outsider],
    ] as const) {
      const statuses = await view(w, who, org.member);
      expect(statuses, label).toEqual({
        access: 404,
        overview: 404,
        people: 404,
        person: 404,
        sessions: 404,
        teams: 404,
        repositories: 404,
      });
    }
  });

  it("lets team admins read content in their subtree only when the policy says so", async () => {
    const w = await world();
    const { org, parentAdmin, subMember } = w;
    await patchPolicy(org, { telemetry_content_readers: "org_and_team_admins" });
    const seen = await view(w, parentAdmin, org.member);
    expect(seen.access).toMatchObject({ content: true });
    expect(seen.sessions).toEqual(sorted(...withText(parentAdmin, subMember)));
  });

  it("opens one session only for someone in scope, and leaves out text the caller may not read", async () => {
    const w = await world();
    const { org, parentAdmin, subMember, bMember } = w;
    const sub = await read(org, parentAdmin, `sessions/s5?person_id=${encodeURIComponent(subMember.sub)}`);
    expect(sub.status).toBe(200);
    expect(sub.body.session).not.toHaveProperty("has_text");
    const own = await read(org, parentAdmin, `sessions/s4?person_id=${encodeURIComponent(parentAdmin.sub)}`);
    expect(own.body.session).toMatchObject({ has_text: true });
    const outside = await read(org, parentAdmin, `sessions/s6?person_id=${encodeURIComponent(bMember.sub)}`);
    expect(outside.status).toBe(404);
    const narrowed = await read(org, parentAdmin, `sessions?person_id=${encodeURIComponent(bMember.sub)}`);
    expect(narrowed.body.sessions).toEqual([]);
  });

  it("counts a team inside another administered team once", async () => {
    const w = await world();
    await join(w.org, w.parentAdmin, w.org.sub, "team_admin");
    const access = await telemetryAccess(env.DB, w.parentAdmin.sub, w.org.id);
    expect(access?.scope).toEqual({ teams: sorted(w.org.parent, w.org.sub) });
    expect(access?.people).toEqual(sorted(w.parentAdmin.sub, w.subMember.sub));
  });

  it("answers for the caller alone when a directory read fails", async () => {
    const w = await world();
    const failing = new Proxy(env.DB, {
      get(target, name, receiver) {
        if (name !== "prepare") return Reflect.get(target, name, receiver) as unknown;
        return (query: string) => {
          if (query.includes("WITH RECURSIVE")) throw new Error("D1 is down");
          return target.prepare(query);
        };
      },
    });
    const access = await telemetryAccess(failing, w.parentAdmin.sub, w.org.id);
    expect(access).toMatchObject({ scope: "self", content: false, totals: "own", people: [w.parentAdmin.sub], teamsOpen: false });
  });

  it("does not promote a guest or unconfirmed caller to self when a directory read fails", async () => {
    const w = await world();
    expect(await telemetryAccess(failingDb("managed_org_id"), w.parentAdmin.sub, w.org.id)).toMatchObject({
      scope: "none",
      people: [],
      summed: [],
      teamsOpen: false,
    });
    expect(await telemetryAccess(failingDb("WITH RECURSIVE"), w.guest.sub, w.org.id)).toMatchObject({
      scope: "none",
      people: [],
      summed: [],
      teamsOpen: false,
    });
  });

  it("checks scope before granting content access", async () => {
    const w = await world();
    await patchPolicy(w.org, { telemetry_content_readers: "org_and_team_admins" });
    const teamAdmin = await telemetryAccess(env.DB, w.parentAdmin.sub, w.org.id);
    if (!teamAdmin) throw new Error("expected team admin access");
    expect(mayReadContent(teamAdmin, w.subMember.sub)).toBe(true);
    expect(mayReadContent(teamAdmin, w.bMember.sub)).toBe(false);
    const guest = await telemetryAccess(env.DB, w.guest.sub, w.org.id);
    if (!guest) throw new Error("expected guest access");
    expect(mayReadContent(guest, w.guest.sub)).toBe(false);
  });

  it("ignores dangling team memberships for people removed from the organization", async () => {
    const w = await world();
    await env.DB.prepare("DELETE FROM memberships WHERE owner_id = ?1 AND person_id = ?2")
      .bind(w.org.ownerId, w.subMember.sub)
      .run();
    const access = await telemetryAccess(env.DB, w.parentAdmin.sub, w.org.id);
    expect(access?.people).toEqual([w.parentAdmin.sub]);
  });

  it("is null for an unknown organization", async () => {
    const someone = await person();
    expect(await telemetryAccess(env.DB, someone.sub, `org_${"0".repeat(32)}`)).toBeNull();
  });
});

describe("the overview read (#1429)", () => {
  type Board = {
    level: number;
    kpis: { sessions: number; active_people: number };
    top: { people: Record<string, { person_id: string }[]>; teams: Record<string, { team_id: string }[]> } | null;
    pressure: unknown;
    coverage: { managed: number; signed_in: number; reporting: number; never_reported: number } | null;
    names: { people: Record<string, unknown>; teams: Record<string, unknown> };
    heatmap: { tz: string; cells: Record<string, unknown>[] };
  };
  const board = async (w: World, who: Person, query = "") => {
    const answer = await read(w.org, who, `overview${query}`);
    return { status: answer.status, body: answer.body as unknown as Board };
  };
  const topPeople = (body: Board) => (body.top?.people.sessions ?? []).map((row) => row.person_id).toSorted();

  it("names people only for admins, within their scope", async () => {
    const w = await world();
    const { org, parentAdmin, subMember } = w;
    const everyone = [org.owner, org.admin, org.teamAdmin, org.member, parentAdmin, subMember, w.bMember];

    const owner = (await board(w, org.owner)).body;
    expect(owner.level).toBe(3);
    expect(owner.kpis).toMatchObject({ sessions: 7, active_people: 7 });
    expect(topPeople(owner)).toEqual(sorted(...everyone.map((who) => who.sub)));
    expect(Object.keys(owner.names.people).toSorted()).toEqual(sorted(...everyone.map((who) => who.sub)));
    expect(owner.coverage).toMatchObject({ managed: 7, signed_in: 7, reporting: 7, never_reported: 0 });

    const teamAdmin = (await board(w, parentAdmin)).body;
    expect(teamAdmin.kpis).toMatchObject({ sessions: 2, active_people: 2 });
    expect(topPeople(teamAdmin)).toEqual(sorted(parentAdmin.sub, subMember.sub));
    expect(Object.keys(teamAdmin.names.people).toSorted()).toEqual(sorted(parentAdmin.sub, subMember.sub));
    expect(teamAdmin.coverage).toMatchObject({ managed: 2, reporting: 2 });

    await patchPolicy(org, { telemetry_member_visibility: "org_totals" });
    const member = (await board(w, org.member)).body;
    expect(member.kpis).toMatchObject({ sessions: 7, active_people: 7 });
    expect(member.top).toBeNull();
    expect(member.pressure).toBeNull();
    expect(member.coverage).toBeNull();
    expect(member.names).toEqual({ people: {}, teams: {} });
    expect(member.heatmap.cells.length).toBeGreaterThan(0);
    expect(member.heatmap.cells.some((cell) => "top" in cell)).toBe(false);
    expect(JSON.stringify(member)).not.toContain(org.teamAdmin.sub);
  });

  it("filters by a team and every team inside it, within the caller's scope", async () => {
    const w = await world();
    const { org, parentAdmin } = w;
    expect((await board(w, org.owner, `?team=${org.parent}`)).body.kpis).toMatchObject({ sessions: 2, active_people: 2 });
    expect((await board(w, org.owner, `?team=${org.sub}`)).body.kpis).toMatchObject({ sessions: 1, active_people: 1 });
    expect((await board(w, parentAdmin, `?team=${org.sub}`)).body.kpis).toMatchObject({ sessions: 1 });
    expect((await board(w, parentAdmin, `?team=${org.teamA}`)).status).toBe(404);
    expect((await board(w, org.owner, `?team=own_${"0".repeat(32)}`)).status).toBe(404);
    await patchPolicy(org, { telemetry_member_visibility: "org_totals" });
    expect((await board(w, org.member, `?team=${org.teamA}`)).status).toBe(404);
  });

  it("filters by harness, places the heatmap in the zone asked for, and refuses bad input", async () => {
    const w = await world();
    const { org } = w;
    expect((await board(w, org.owner, "?harness=codex")).body.kpis).toMatchObject({ sessions: 0, active_people: 0 });
    expect((await board(w, org.owner, "?harness=claude")).body.kpis).toMatchObject({ sessions: 7 });
    const tokyo = await board(w, org.owner, "?tz=Asia/Tokyo");
    expect(tokyo.status).toBe(200);
    expect(tokyo.body.heatmap.tz).toBe("Asia/Tokyo");
    expect((await board(w, org.owner, "?tz=Mars/Olympus")).status).toBe(400);
    expect((await board(w, org.owner, "?harness=no%20such")).status).toBe(400);
    expect((await board(w, org.owner, "?team=everyone")).status).toBe(400);
  });

  it("excludes soft-deleted teams from top.teams and removed org members from coverage", async () => {
    const w = await world();
    const { org, bMember } = w;
    await env.DB.prepare("UPDATE owners SET deleted_at = '2026-12-09T00:00:00.000Z' WHERE id = ?1").bind(org.teamA).run();
    await env.DB.prepare("DELETE FROM memberships WHERE owner_id = ?1 AND person_id = ?2")
      .bind(org.ownerId, bMember.sub)
      .run();
    const owner = (await board(w, org.owner)).body;
    const teamIds = Object.values(owner.top?.teams ?? {})
      .flat()
      .map((row) => row.team_id);
    expect(teamIds).not.toContain(org.teamA);
    expect(owner.coverage?.managed).toBe(6);
  });
});
