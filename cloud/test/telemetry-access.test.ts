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
      access: { scope: "org", content: true, totals: "org_totals", self_id: who.sub },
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
      access: { scope: { teams: sorted(org.parent, org.sub) }, content: false, totals: "own", self_id: parentAdmin.sub },
      overview: 2,
      people: sorted(parentAdmin.sub, subMember.sub),
      person: 404,
      sessions: sorted(...withText(parentAdmin), ...withoutText(subMember)),
      teams: sorted(org.parent, org.sub),
      repositories: 2,
    });
    expect(await view(w, org.teamAdmin, subMember), "team admin of a leaf team").toEqual({
      access: { scope: { teams: [org.teamA] }, content: false, totals: "own", self_id: org.teamAdmin.sub },
      overview: 2,
      people: sorted(org.teamAdmin.sub, org.member.sub),
      person: 404,
      sessions: sorted(...withText(org.teamAdmin), ...withoutText(org.member)),
      teams: [org.teamA],
      repositories: 2,
    });

    const member = (totals: string, overview: number, teams: string[] | number) => ({
      access: { scope: "self", content: false, totals, self_id: org.member.sub },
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
