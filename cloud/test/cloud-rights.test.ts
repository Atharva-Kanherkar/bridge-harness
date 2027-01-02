// What an organization allows in cloud projects: its choices, its teams' stricter ones, and what the projects Worker is told.

import { env, exports } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { OPEN_POLICY, type CloudPolicy, type TeamChoices } from "../../shared/cloud-projects/rights";
import { publicPolicy, teamCloud } from "../src/policy";
import { HttpError } from "../src/http";
import { parsePolicyPatch, parseUpdateTeamInput } from "../src/validate";
import { callJson, FakeWorkOS, makeKey, type SigningKey } from "./helpers";
import { join, orgFixture, type Org, type Person } from "./org-fixture";
import { WorkosDirectoryFake } from "./workos-fake";

let key: SigningKey;
const { person, organization } = orgFixture(() => key);

const patchPolicy = (org: Org, who: Person, body: unknown) =>
  callJson<{ policy: CloudPolicy; error?: string; detail?: string }>(`/v1/organizations/${org.id}/policy`, { method: "PATCH", token: who.token, device: who.device, body });
const patchTeam = (org: Org, who: Person, teamId: string, body: unknown) =>
  callJson<{ team: { cloud: TeamChoices }; error?: string; detail?: string }>(`/v1/organizations/${org.id}/teams/${teamId}`, { method: "PATCH", token: who.token, device: who.device, body });
const membership = (who: Person, org: Org) => exports.CloudAccess.membership(who.sub, org.id);

async function auditOf(org: Org, action: string) {
  const { results } = await env.DB.prepare("SELECT actor_person_id, target_id, detail FROM audit_events WHERE org_id = ?1 AND action = ?2 ORDER BY at, id")
    .bind(org.id, action)
    .all<{ actor_person_id: string; target_id: string; detail: string }>();
  return results.map((row) => ({ by: row.actor_person_id, target: row.target_id, detail: JSON.parse(row.detail) as Record<string, unknown> }));
}

beforeAll(async () => {
  key = await makeKey("kid-cloud-rights");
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

describe("reading stored choices", () => {
  it("is open when nothing was chosen", () => {
    expect(publicPolicy({})).toMatchObject(OPEN_POLICY);
    expect(teamCloud({}, "own_a")).toEqual({});
  });

  it("reads a damaged value as the strictest", () => {
    const damaged = { cloud_use: "all", cloud_use_teams: "own_a", cloud_setup: 1, cloud_keys: null, cloud_sites: "Everyone", cloud_groups: {}, cloud_large_computers: [], cloud_personal_keys: true, cloud_blocked_sites: ["example.com", 7] };
    expect(publicPolicy(damaged)).toMatchObject({
      cloud_use: "nobody",
      cloud_use_teams: [],
      cloud_setup: "admins",
      cloud_keys: "admins",
      cloud_sites: "admins",
      cloud_groups: "admins",
      cloud_large_computers: "admins",
      cloud_personal_keys: "off",
      cloud_blocked_sites: ["*"],
    });
    const closed = { cloud_setup: "admins", cloud_keys: "admins", cloud_sites: "admins", cloud_groups: "admins", cloud_large_computers: "admins" };
    expect(teamCloud({ team_cloud: "x" }, "own_a")).toEqual(closed);
    expect(teamCloud({ team_cloud: { own_a: 3 } }, "own_a")).toEqual(closed);
    expect(teamCloud({ team_cloud: { own_a: { cloud_setup: "none", cloud_keys: "ask" } } }, "own_a")).toEqual({ cloud_setup: "admins", cloud_keys: "ask" });
  });
});

const refused = (body: unknown, parse: (body: unknown) => unknown = parsePolicyPatch) => {
  try {
    parse(body);
  } catch (error) {
    return error instanceof HttpError ? error.detail : undefined;
  }
  return "accepted";
};

describe("checking new choices", () => {
  it("keeps blocked websites as plain names, sorted and once each", () => {
    expect(parsePolicyPatch({ cloud_blocked_sites: ["https://Paste.example/x", "*.files.example", "files.example"] })).toEqual({ cloud_blocked_sites: ["files.example", "paste.example"] });
  });

  it("refuses anything that is not a choice", () => {
    expect(refused({ cloud_use: "some" })).toBe("body.cloud_use: everyone, teams or nobody");
    expect(refused({ cloud_use_teams: ["own_x"] })).toBe("body.cloud_use_teams[0]: not a team");
    expect(refused({ cloud_setup: "off" })).toBe("body.cloud_setup: everyone, ask or admins");
    expect(refused({ cloud_personal_keys: true })).toBe("body.cloud_personal_keys: on or off");
    for (const site of ["*", "localhost", "10.0.0.1", "*.com"]) expect(refused({ cloud_blocked_sites: [site] }), site).toBe("body.cloud_blocked_sites[0]: not a website such as example.com");
    expect(refused({ cloud_blocked_sites: Array.from({ length: 201 }, (_, at) => `a${at}.example.com`) })).toBe("body.cloud_blocked_sites: at most 200");
    for (const cloud of [{}, { cloud_use: "nobody" }, { cloud_setup: "off" }, null]) expect(refused({ cloud }, parseUpdateTeamInput), JSON.stringify(cloud)).toMatch(/^body\.cloud/);
  });
});

describe("the company's choices", () => {
  it("are saved by admins only, leave the rest alone and are audited", async () => {
    const org = await organization();
    for (const who of [org.member, org.teamAdmin]) expect((await patchPolicy(org, who, { cloud_setup: "admins" })).status).toBe(403);
    const saved = await patchPolicy(org, org.admin, { cloud_setup: "ask", cloud_use: "teams", cloud_use_teams: [org.teamA], cloud_blocked_sites: ["paste.example"] });
    expect(saved.status).toBe(200);
    expect(saved.body.policy).toMatchObject({ ...OPEN_POLICY, cloud_setup: "ask", cloud_use: "teams", cloud_use_teams: [org.teamA], cloud_blocked_sites: ["paste.example"] });
    const back = await patchPolicy(org, org.owner, { cloud_use_teams: [], cloud_blocked_sites: [] });
    expect(back.body.policy).toMatchObject({ cloud_setup: "ask", cloud_use_teams: [], cloud_blocked_sites: [] });
    const rows = await auditOf(org, "policy.update");
    expect(rows).toMatchObject([
      { by: org.admin.sub, detail: { before: { cloud_setup: "everyone" }, after: { cloud_setup: "ask", cloud_use_teams: [org.teamA] } } },
      { by: org.owner.sub, detail: { before: { cloud_use_teams: [org.teamA] }, after: { cloud_use_teams: [] } } },
    ]);
  });

  it("name only the organization's own teams, and forget one that is deleted", async () => {
    const [org, other] = [await organization(), await organization()];
    expect(await patchPolicy(org, org.owner, { cloud_use_teams: [other.teamA] })).toMatchObject({ status: 400, body: { detail: "body.cloud_use_teams: not a team of this organization" } });
    expect((await patchPolicy(org, org.owner, { cloud_use: "teams", cloud_use_teams: [org.teamA, org.teamB] })).status).toBe(200);
    expect((await patchTeam(org, org.owner, org.teamA, { cloud: { cloud_keys: "ask" } })).status).toBe(200);
    await callJson(`/v1/organizations/${org.id}/teams/${org.teamA}?cascade=true`, { method: "DELETE", token: org.owner.token, device: org.owner.device });
    const row = await env.DB.prepare("SELECT policy FROM organizations WHERE id = ?1").bind(org.id).first<{ policy: string }>();
    expect(JSON.parse(row?.policy ?? "{}")).toMatchObject({ cloud_use_teams: [org.teamB], team_cloud: {} });
    expect(row?.policy).not.toContain(org.teamA);
  });
});

describe("a team's choices", () => {
  it("may be stricter than the company's, never looser, and are set by the team's admin too", async () => {
    const org = await organization();
    await patchPolicy(org, org.owner, { cloud_setup: "ask" });
    expect(await patchTeam(org, org.teamAdmin, org.teamA, { cloud: { cloud_setup: "everyone" } })).toMatchObject({
      status: 400,
      body: { error: "team_choice_looser", detail: "body.cloud.cloud_setup: a team cannot allow more than its organization" },
    });
    await join(org, org.member, org.teamA);
    expect((await patchTeam(org, org.member, org.teamA, { cloud: { cloud_setup: "admins" } })).status).toBe(403);
    expect((await patchTeam(org, org.teamAdmin, org.teamB, { cloud: { cloud_setup: "admins" } })).status).toBe(404);
    expect((await patchTeam(org, org.teamAdmin, org.teamA, { cloud: { cloud_setup: "admins", cloud_keys: "ask" } })).body.team.cloud).toEqual({ cloud_setup: "admins", cloud_keys: "ask" });
    // What is strict now, a team admin cannot take back.
    for (const cloud of [{ cloud_setup: null }, { cloud_setup: "ask" }, { cloud_keys: "everyone" }, { cloud_keys: "admins", cloud_setup: null }]) {
      expect(await patchTeam(org, org.teamAdmin, org.teamA, { cloud }), JSON.stringify(cloud)).toMatchObject({ status: 403, body: { error: "role_required" } });
    }
    expect((await patchTeam(org, org.admin, org.teamA, { cloud: { cloud_setup: null } })).body.team.cloud).toEqual({ cloud_keys: "ask" });
    // The same choice again changes nothing and writes nothing.
    expect((await patchTeam(org, org.admin, org.teamA, { cloud: { cloud_keys: "ask", cloud_setup: null } })).status).toBe(200);
    const teams = await callJson<{ teams: { id: string; cloud: TeamChoices }[] }>(`/v1/organizations/${org.id}/teams`, { token: org.member.token, device: org.member.device });
    expect(teams.body.teams.map(({ id, cloud }) => [id, cloud])).toContainEqual([org.teamA, { cloud_keys: "ask" }]);
    expect(await auditOf(org, "team.cloud_change")).toMatchObject([
      { by: org.teamAdmin.sub, target: org.teamA, detail: { before: {}, after: { cloud_setup: "admins", cloud_keys: "ask" } } },
      { by: org.admin.sub, target: org.teamA, detail: { before: { cloud_setup: "admins", cloud_keys: "ask" }, after: { cloud_keys: "ask" } } },
    ]);
  });
});

describe("what the projects Worker is told", () => {
  it("has the person's role, their teams and the choices that touch them", async () => {
    const org = await organization();
    const inside = await person("inside");
    await join(org, inside, org.ownerId);
    await join(org, inside, org.sub);
    await patchPolicy(org, org.owner, { cloud_sites: "ask" });
    await patchTeam(org, org.owner, org.parent, { cloud: { cloud_setup: "admins" } });
    await patchTeam(org, org.owner, org.teamB, { cloud: { cloud_setup: "ask" } });
    expect(await membership(inside, org)).toEqual({
      standing: { person: inside.sub, role: "member", teams: [{ id: org.sub, parent: org.parent, admin: false }] },
      rules: { ...OPEN_POLICY, cloud_sites: "ask", teams: { [org.sub]: {}, [org.parent]: { cloud_setup: "admins" } } },
    });
    expect((await membership(org.teamAdmin, org))?.standing.teams).toEqual([{ id: org.teamA, parent: null, admin: true }]);
    expect((await membership(org.admin, org))?.standing.role).toBe("org_admin");
  });

  it("is nothing for an outsider, and for a member from the moment they are removed", async () => {
    const [org, other] = [await organization(), await organization()];
    expect(await membership(other.owner, org)).toBeNull();
    expect(await membership(org.member, org)).not.toBeNull();
    const removed = await callJson(`/v1/owners/${org.ownerId}/members/${org.member.sub}`, { method: "DELETE", token: org.owner.token, device: org.owner.device });
    expect(removed.status).toBeLessThan(300);
    expect(await membership(org.member, org)).toBeNull();
  });
});
