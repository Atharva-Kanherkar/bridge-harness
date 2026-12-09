/**
 * TD1: the capture policy for agent telemetry. The pure rules first (stored
 * values, PATCH validation, repository globs, the effective level), then the
 * routes against local D1.
 */
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { addMembership, createTeam } from "../src/directory";
import { HttpError } from "../src/http";
import { effectiveTelemetry, publicPolicy, repositoryMatches, telemetryPart } from "../src/policy";
import { parsePolicyPatch, parseUpdateTeamInput } from "../src/validate";
import { callJson, FakeWorkOS, makeKey, signIn, type SignedIn, type SigningKey } from "./helpers";
import { WorkosDirectoryFake } from "./workos-fake";

const DEFAULTS = {
  telemetry_level: 0,
  telemetry_scope: { repositories: null },
  telemetry_member_visibility: "own",
  telemetry_content_readers: "org_admins",
  telemetry_retention_days: 180,
};

function detailOf(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    if (error instanceof HttpError && error.status === 400) return error.detail ?? "";
    throw error;
  }
  throw new Error("accepted");
}

const refused = (body: unknown) => detailOf(() => parsePolicyPatch(body));

describe("stored telemetry policy", () => {
  it("reads every default from an empty policy", () => {
    expect(telemetryPart(publicPolicy({}))).toEqual(DEFAULTS);
  });

  it("reads damaged values as the default, and a damaged scope as no repository", () => {
    const read = publicPolicy({
      telemetry_level: 7,
      telemetry_scope: { repositories: ["NOT A GLOB"] },
      telemetry_member_visibility: "everyone",
      telemetry_content_readers: "anyone",
      telemetry_retention_days: 5,
    });
    expect(telemetryPart(read)).toEqual({ ...DEFAULTS, telemetry_scope: { repositories: [] } });
    expect(publicPolicy({ telemetry_level: "3" }).telemetry_level).toBe(0);
    expect(publicPolicy({ telemetry_level: 2.5 }).telemetry_level).toBe(0);
    expect(publicPolicy({ telemetry_scope: "acme/*" }).telemetry_scope).toEqual({ repositories: [] });
    expect(publicPolicy({ telemetry_scope: { repositories: null } }).telemetry_scope).toEqual({ repositories: null });
    expect(publicPolicy({ telemetry_retention_days: 365 }).telemetry_retention_days).toBe(365);
  });
});

describe("PATCH validation", () => {
  it("takes every valid value of every telemetry key", () => {
    for (const level of [0, 1, 2, 3, 4]) expect(parsePolicyPatch({ telemetry_level: level })).toEqual({ telemetry_level: level });
    for (const value of ["own", "team_totals", "org_totals"]) {
      expect(parsePolicyPatch({ telemetry_member_visibility: value })).toEqual({ telemetry_member_visibility: value });
    }
    for (const value of ["org_admins", "org_and_team_admins"]) {
      expect(parsePolicyPatch({ telemetry_content_readers: value })).toEqual({ telemetry_content_readers: value });
    }
    for (const days of [30, 180, 730]) {
      expect(parsePolicyPatch({ telemetry_retention_days: days })).toEqual({ telemetry_retention_days: days });
    }
    expect(parsePolicyPatch({ telemetry_scope: { repositories: null } })).toEqual({ telemetry_scope: { repositories: null } });
    expect(parsePolicyPatch({ telemetry_scope: { repositories: [] } })).toEqual({ telemetry_scope: { repositories: [] } });
  });

  it("lowercases repository globs and drops duplicates, keeping order", () => {
    expect(
      parsePolicyPatch({ telemetry_scope: { repositories: ["Acme/*", " acme-labs/API ", "acme/*", "*/infra"] } }),
    ).toEqual({ telemetry_scope: { repositories: ["acme/*", "acme-labs/api", "*/infra"] } });
  });

  it("refuses a bad level, retention, visibility or reader", () => {
    for (const level of [5, -1, 1.5, "1", null, true]) {
      expect(refused({ telemetry_level: level })).toBe("body.telemetry_level: 0, 1, 2, 3 or 4");
    }
    for (const days of [29, 731, 100.5, "180", null]) {
      expect(refused({ telemetry_retention_days: days })).toBe(
        "body.telemetry_retention_days: a whole number of days from 30 to 730",
      );
    }
    expect(refused({ telemetry_member_visibility: "everyone" })).toBe(
      "body.telemetry_member_visibility: own, team_totals or org_totals",
    );
    expect(refused({ telemetry_content_readers: "team_admins" })).toBe(
      "body.telemetry_content_readers: org_admins or org_and_team_admins",
    );
  });

  it("refuses a malformed scope", () => {
    expect(refused({ telemetry_scope: "acme/*" })).toBe("body.telemetry_scope: expected an object");
    expect(refused({ telemetry_scope: {} })).toBe("body.telemetry_scope: missing repositories");
    expect(refused({ telemetry_scope: { repositories: null, extra: 1 } })).toMatch(/^body.telemetry_scope: unknown field/);
    expect(refused({ telemetry_scope: { repositories: "acme/*" } })).toBe(
      "body.telemetry_scope.repositories: expected a list or null",
    );
    const bad = "an owner/name pattern such as acme/* or acme/api";
    for (const glob of ["acme", "acme/api/x", "acme/**", "/api", "acme/", "acme/a b", "acme/a?b", `acme/${"a".repeat(101)}`]) {
      expect(refused({ telemetry_scope: { repositories: [glob] } })).toBe(`body.telemetry_scope.repositories[0]: ${bad}`);
    }
    expect(refused({ telemetry_scope: { repositories: [7] } })).toBe("body.telemetry_scope.repositories[0]: expected a string");
    const many = Array.from({ length: 51 }, (_, index) => `acme/repo-${index}`);
    expect(refused({ telemetry_scope: { repositories: many } })).toBe(
      "body.telemetry_scope.repositories: at most 50 repositories",
    );
    expect(parsePolicyPatch({ telemetry_scope: { repositories: many.slice(0, 50) } }).telemetry_scope?.repositories).toHaveLength(50);
  });

  it("takes a team ceiling of 0 to 4, or null to follow the organization", () => {
    expect(parseUpdateTeamInput({ telemetry_level: 1 })).toEqual({ telemetry_level: 1 });
    expect(parseUpdateTeamInput({ telemetry_level: null })).toEqual({ telemetry_level: null });
    expect(detailOf(() => parseUpdateTeamInput({ telemetry_level: 9 }))).toBe("body.telemetry_level: 0, 1, 2, 3 or 4");
  });
});

describe("repository globs", () => {
  it("match owner/name, one side at a time, ignoring case", () => {
    expect(repositoryMatches(["acme/*"], "Acme/API")).toBe(true);
    expect(repositoryMatches(["acme/*"], "acme-labs/api")).toBe(false);
    expect(repositoryMatches(["acme/*"], "acme/api/extra")).toBe(false);
    expect(repositoryMatches(["*/api"], "anyone/api")).toBe(true);
    expect(repositoryMatches(["*/api"], "anyone/api-v2")).toBe(false);
    expect(repositoryMatches(["acme/api-*"], "acme/api-v2")).toBe(true);
    expect(repositoryMatches(["acme/a.b"], "acme/aXb")).toBe(false);
    expect(repositoryMatches(["acme/a.b"], "acme/a.b")).toBe(true);
    expect(repositoryMatches(["other/*", "acme/web"], "acme/web")).toBe(true);
  });

  it("treat null as every repository, [] as none, and a missing repository as outside any list", () => {
    expect(repositoryMatches(null, "acme/api")).toBe(true);
    expect(repositoryMatches(null, undefined)).toBe(true);
    expect(repositoryMatches([], "acme/api")).toBe(false);
    expect(repositoryMatches(["*/*"], undefined)).toBe(false);
    expect(repositoryMatches(["*/*"], "no-slash")).toBe(false);
  });
});

describe("effective telemetry", () => {
  const org3 = { telemetry_level: 3, team_telemetry_level: { team_a: 1, team_p: 2, team_high: 4 } };

  it("is off by default and for anyone the organization does not manage", () => {
    expect(effectiveTelemetry({}, [], true)).toEqual({ level: 0, repositories: null });
    expect(effectiveTelemetry(org3, [], false).level).toBe(0);
  });

  it("is the lowest of the organization and every team ceiling", () => {
    // Only in a team capped at 1.
    expect(effectiveTelemetry(org3, ["team_a"], true).level).toBe(1);
    // In the capped team and a team that follows the organization.
    expect(effectiveTelemetry(org3, ["team_a", "team_b"], true).level).toBe(1);
    // A sub-team of a parent capped at 2: callers pass the parent too.
    expect(effectiveTelemetry(org3, ["team_s", "team_p"], true).level).toBe(2);
    // A ceiling above the organization raises nothing.
    expect(effectiveTelemetry(org3, ["team_high"], true).level).toBe(3);
    expect(effectiveTelemetry(org3, ["team_b"], true).level).toBe(3);
  });

  it("carries the organization's scope", () => {
    const scoped = { telemetry_level: 2, telemetry_scope: { repositories: ["acme/*"] } };
    expect(effectiveTelemetry(scoped, [], true)).toEqual({ level: 2, repositories: ["acme/*"] });
  });
});

// Routes, against local D1.

let key: SigningKey;
let unique = 0;
const next = (prefix: string) => `${prefix}_${(unique += 1).toString().padStart(4, "0")}`;
const now = () => new Date().toISOString();

interface Person extends SignedIn {
  sub: string;
}

async function person(prefix = "user"): Promise<Person> {
  const sub = next(prefix);
  return { ...(await signIn(key, sub, `${next("device")}_mac`)), sub };
}

interface Org {
  id: string;
  ownerId: string;
  owner: Person;
  admin: Person;
  teamAdmin: Person;
  member: Person;
  teamA: string;
  teamB: string;
  parent: string;
  sub: string;
}

/**
 * An organization with an owner, an org admin, a team admin of team A, and a
 * member. Teams A and B sit in the organization; team Sub sits in Parent.
 */
async function organization(): Promise<Org> {
  const owner = await person("owner");
  const created = await callJson<{ organization: { id: string }; owner: { id: string } }>("/v1/organizations", {
    method: "POST",
    token: owner.token,
    device: owner.device,
    body: { name: "Acme" },
  });
  expect(created.status).toBe(201);
  const id = created.body.organization.id;
  const ownerId = created.body.owner.id;
  const actor = { personId: owner.sub, deviceId: owner.device };
  const team = async (name: string, parentOwnerId = ownerId) => {
    const teamId = await createTeam(env.DB, { orgId: id, parentOwnerId, name }, actor, now());
    if (!teamId) throw new Error("no team");
    return teamId;
  };
  const teamA = await team("A");
  const teamB = await team("B");
  const parent = await team("Parent");
  const sub = await team("Sub", parent);
  const admin = await person("admin");
  const teamAdmin = await person("teamadmin");
  const member = await person("member");
  for (const [who, role] of [
    [admin, "org_admin"],
    [teamAdmin, "member"],
    [member, "member"],
  ] as const) {
    await addMembership(env.DB, { ownerId, personId: who.sub, role, source: "manual" }, actor, now());
  }
  await addMembership(env.DB, { ownerId: teamA, personId: teamAdmin.sub, role: "team_admin", source: "manual" }, actor, now());
  return { id, ownerId, owner, admin, teamAdmin, member, teamA, teamB, parent, sub };
}

const patchPolicy = (org: Org, who: Person, body: unknown) =>
  callJson<{ policy: Record<string, unknown>; error?: string }>(`/v1/organizations/${org.id}/policy`, {
    method: "PATCH",
    token: who.token,
    device: who.device,
    body,
  });

const patchTeam = (org: Org, who: Person, teamId: string, body: unknown) =>
  callJson<{ team: { telemetry_level: number | null }; error?: string; detail?: string }>(
    `/v1/organizations/${org.id}/teams/${teamId}`,
    { method: "PATCH", token: who.token, device: who.device, body },
  );

async function auditRows(orgId: string, action: string) {
  const { results } = await env.DB.prepare(
    "SELECT target_id, detail FROM audit_events WHERE org_id = ?1 AND action = ?2 ORDER BY at, id",
  )
    .bind(orgId, action)
    .all<{ target_id: string; detail: string }>();
  return results.map((row) => ({ target: row.target_id, detail: JSON.parse(row.detail) as Record<string, unknown> }));
}

async function manage(who: Person, orgId: string) {
  await env.DB.prepare("UPDATE persons SET managed_org_id = ?2 WHERE id = ?1").bind(who.sub, orgId).run();
}

async function telemetryOf(who: Person, orgId: string) {
  const me = await callJson<{ owners: { kind: string; org_id: string | null; telemetry?: unknown }[] }>("/v1/me", {
    token: who.token,
    device: who.device,
  });
  expect(me.status).toBe(200);
  return me.body.owners.find((owner) => owner.kind === "org" && owner.org_id === orgId)?.telemetry;
}

beforeAll(async () => {
  key = await makeKey("kid-telemetry-policy");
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

describe("telemetry policy routes", () => {
  it("reads Off and every default for a fresh organization", async () => {
    const org = await organization();
    const read = await callJson<{ policy: Record<string, unknown> }>(`/v1/organizations/${org.id}/policy`, {
      token: org.member.token,
      device: org.member.device,
    });
    expect(read.status).toBe(200);
    expect(read.body.policy).toMatchObject(DEFAULTS);
  });

  it("lets only an org owner or org admin change a telemetry key", async () => {
    const org = await organization();
    for (const who of [org.member, org.teamAdmin]) {
      const answer = await patchPolicy(org, who, { telemetry_level: 1 });
      expect(answer.status).toBe(403);
      expect(answer.body.error).toBe("role_required");
    }
    expect(await auditRows(org.id, "policy.telemetry_changed")).toEqual([]);
    const saved = await patchPolicy(org, org.admin, { telemetry_level: 1 });
    expect(saved.status).toBe(200);
    expect(saved.body.policy.telemetry_level).toBe(1);
  });

  it("audits a telemetry change apart from a sync change, each with only its own keys", async () => {
    const org = await organization();
    const scope = { repositories: ["acme/*"] };
    expect((await patchPolicy(org, org.owner, { telemetry_level: 3, telemetry_scope: scope })).status).toBe(200);
    expect(await auditRows(org.id, "policy.update")).toEqual([]);
    expect(await auditRows(org.id, "policy.telemetry_changed")).toEqual([
      {
        target: org.ownerId,
        detail: { before: DEFAULTS, after: { ...DEFAULTS, telemetry_level: 3, telemetry_scope: scope } },
      },
    ]);

    // Both kinds at once: one row each, in one write.
    expect((await patchPolicy(org, org.admin, { personal_sync: "off", telemetry_level: 1 })).status).toBe(200);
    const updates = await auditRows(org.id, "policy.update");
    expect(updates).toHaveLength(1);
    expect(updates[0]?.detail.before).toMatchObject({ personal_sync: "allowed" });
    expect(updates[0]?.detail.after).toMatchObject({ personal_sync: "off" });
    expect(Object.keys(updates[0]?.detail.after ?? {})).not.toContain("telemetry_level");
    const telemetry = await auditRows(org.id, "policy.telemetry_changed");
    expect(telemetry).toHaveLength(2);
    expect(telemetry[1]?.detail).toEqual({
      before: { ...DEFAULTS, telemetry_level: 3, telemetry_scope: scope },
      after: { ...DEFAULTS, telemetry_level: 1, telemetry_scope: scope },
    });

    // Nothing changed: nothing written.
    expect((await patchPolicy(org, org.admin, { telemetry_level: 1 })).status).toBe(200);
    expect(await auditRows(org.id, "policy.telemetry_changed")).toHaveLength(2);

    const filtered = await callJson<{ events: { action: string }[] }>(
      `/v1/organizations/${org.id}/audit?action=policy.telemetry_changed`,
      { token: org.owner.token, device: org.owner.device },
    );
    expect(filtered.status).toBe(200);
    expect(filtered.body.events.map((event) => event.action)).toEqual(["policy.telemetry_changed", "policy.telemetry_changed"]);
  });

  it("lets an org admin cap a team below the organization, never above it, and audits it", async () => {
    const org = await organization();
    expect((await patchPolicy(org, org.owner, { telemetry_level: 3 })).status).toBe(200);

    const byTeamAdmin = await patchTeam(org, org.teamAdmin, org.teamA, { telemetry_level: 1 });
    expect(byTeamAdmin.status).toBe(403);
    expect(byTeamAdmin.body.error).toBe("role_required");
    // Even bundled with a change a team admin may make.
    expect((await patchTeam(org, org.teamAdmin, org.teamA, { name: "A2", telemetry_level: 1 })).status).toBe(403);

    const raised = await patchTeam(org, org.admin, org.teamA, { telemetry_level: 4 });
    expect(raised.status).toBe(400);
    expect(raised.body.error).toBe("team_level_above_org");

    const capped = await patchTeam(org, org.admin, org.teamA, { telemetry_level: 1 });
    expect(capped.status).toBe(200);
    expect(capped.body.team.telemetry_level).toBe(1);
    const teams = await callJson<{ teams: { id: string; telemetry_level: number | null }[] }>(
      `/v1/organizations/${org.id}/teams`,
      { token: org.admin.token, device: org.admin.device },
    );
    expect(teams.body.teams.find((team) => team.id === org.teamA)?.telemetry_level).toBe(1);
    expect(teams.body.teams.find((team) => team.id === org.teamB)?.telemetry_level).toBeNull();

    const cleared = await patchTeam(org, org.owner, org.teamA, { telemetry_level: null });
    expect(cleared.body.team.telemetry_level).toBeNull();
    expect((await auditRows(org.id, "policy.telemetry_changed")).slice(1)).toEqual([
      { target: org.teamA, detail: { team_owner_id: org.teamA, before: null, after: 1 } },
      { target: org.teamA, detail: { team_owner_id: org.teamA, before: 1, after: null } },
    ]);
    // Clearing again changes nothing and writes nothing.
    expect((await patchTeam(org, org.owner, org.teamA, { telemetry_level: null })).status).toBe(200);
    expect(await auditRows(org.id, "policy.telemetry_changed")).toHaveLength(3);
  });

  it("creates a team with a ceiling, and refuses one above the organization", async () => {
    const org = await organization();
    expect((await patchPolicy(org, org.owner, { telemetry_level: 2 })).status).toBe(200);
    const create = (body: unknown) =>
      callJson<{ team: { id: string; telemetry_level: number | null }; error?: string }>(
        `/v1/organizations/${org.id}/teams`,
        { method: "POST", token: org.admin.token, device: org.admin.device, body },
      );
    const made = await create({ name: "Quiet", telemetry_level: 0 });
    expect(made.status).toBe(201);
    expect(made.body.team.telemetry_level).toBe(0);
    const stored = await env.DB.prepare("SELECT policy FROM organizations WHERE id = ?1").bind(org.id).first<{ policy: string }>();
    expect(JSON.parse(stored?.policy ?? "{}").team_telemetry_level).toEqual({ [made.body.team.id]: 0 });
    expect((await create({ name: "Loud", telemetry_level: 3 })).body.error).toBe("team_level_above_org");
  });

  it("puts each caller's effective level on the organization in /v1/me", async () => {
    const org = await organization();
    expect((await patchPolicy(org, org.owner, { telemetry_level: 3, telemetry_scope: { repositories: ["acme/*"] } })).status).toBe(200);
    expect((await patchTeam(org, org.admin, org.teamA, { telemetry_level: 1 })).status).toBe(200);
    expect((await patchTeam(org, org.admin, org.parent, { telemetry_level: 2 })).status).toBe(200);
    const actor = { personId: org.owner.sub, deviceId: org.owner.device };
    const join = async (who: Person, ...teams: string[]) => {
      for (const teamId of teams) {
        await addMembership(env.DB, { ownerId: teamId, personId: who.sub, role: "member", source: "manual" }, actor, now());
      }
    };

    const onlyA = await person("only_a");
    const both = await person("both");
    const inSub = await person("in_sub");
    const guest = await person("guest");
    for (const who of [onlyA, both, inSub, guest]) {
      await addMembership(env.DB, { ownerId: org.ownerId, personId: who.sub, role: "member", source: "manual" }, actor, now());
    }
    await join(onlyA, org.teamA);
    await join(both, org.teamA, org.teamB);
    await join(inSub, org.sub);
    await join(guest, org.teamB);
    for (const who of [onlyA, both, inSub]) await manage(who, org.id);

    expect(await telemetryOf(onlyA, org.id)).toEqual({ level: 1, repositories: ["acme/*"] });
    expect(await telemetryOf(both, org.id)).toEqual({ level: 1, repositories: ["acme/*"] });
    expect(await telemetryOf(inSub, org.id)).toEqual({ level: 2, repositories: ["acme/*"] });
    // Not managed by this organization: never recorded.
    expect(await telemetryOf(guest, org.id)).toEqual({ level: 0, repositories: ["acme/*"] });
    // A managed person in no capped team gets the organization's level.
    await manage(org.member, org.id);
    expect(await telemetryOf(org.member, org.id)).toEqual({ level: 3, repositories: ["acme/*"] });
  });

  it("caps a team synced from the company's directory, whose name still comes from the directory", async () => {
    const org = await organization();
    expect((await patchPolicy(org, org.owner, { telemetry_level: 2 })).status).toBe(200);
    const actor = { personId: org.owner.sub, deviceId: org.owner.device };
    const synced = await createTeam(
      env.DB,
      { orgId: org.id, parentOwnerId: org.ownerId, name: "Synced", directoryGroupId: "directory_group_1" },
      actor,
      now(),
    );
    if (!synced) throw new Error("no team");
    const capped = await patchTeam(org, org.admin, synced, { telemetry_level: 1 });
    expect(capped.status).toBe(200);
    expect(capped.body.team.telemetry_level).toBe(1);
    expect((await patchTeam(org, org.admin, synced, { name: "Renamed", telemetry_level: 0 })).body.error).toBe("directory_managed");
  });

  it("drops a deleted team's ceiling", async () => {
    const org = await organization();
    expect((await patchPolicy(org, org.owner, { telemetry_level: 2 })).status).toBe(200);
    expect((await patchTeam(org, org.admin, org.teamB, { telemetry_level: 1 })).status).toBe(200);
    const deleted = await callJson(`/v1/organizations/${org.id}/teams/${org.teamB}`, {
      method: "DELETE",
      token: org.admin.token,
      device: org.admin.device,
    });
    expect(deleted.status).toBe(200);
    const stored = await env.DB.prepare("SELECT policy FROM organizations WHERE id = ?1").bind(org.id).first<{ policy: string }>();
    expect(JSON.parse(stored?.policy ?? "{}").team_telemetry_level).toEqual({});
  });
});
