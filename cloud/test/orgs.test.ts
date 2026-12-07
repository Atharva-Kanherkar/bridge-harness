/**
 * Slice O1: organizations, teams (1-level nesting), roles, WorkOS invitations,
 * leaving/removing memberships, sharing a personal record to a team, and
 * audit logging.
 */
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import {
  call,
  callJson,
  change,
  CLIENT_ID,
  FakeWorkOS,
  makeKey,
  pull,
  push,
  signIn,
  type MeBody,
  type SignedIn,
  type SigningKey,
} from "./helpers";

let key: SigningKey;
let unique = 0;
const next = (prefix: string) => `${prefix}_${(unique += 1).toString().padStart(4, "0")}`;

interface Person extends SignedIn {
  sub: string;
}

interface FakeWorkosState {
  orgs: Map<string, { id: string; name: string }>;
  memberships: Map<string, { id: string; user_id: string; organization_id: string; status: string }>;
  invitations: Map<string, { id: string; email: string; organization_id: string; state: string; accepted_user_id?: string }>;
  deletedMemberships: string[];
  failNext: boolean;
}

let workosState: FakeWorkosState;

function installWorkosMock(workos: FakeWorkOS): FakeWorkosState {
  const state: FakeWorkosState = {
    orgs: new Map(),
    memberships: new Map(),
    invitations: new Map(),
    deletedMemberships: [],
    failNext: false,
  };
  workos.other = async (request: Request) => {
    const url = new URL(request.url);
    if (url.origin !== "https://api.workos.com") return null;
    if (url.pathname.startsWith("/sso/jwks/") || url.pathname.endsWith("/.well-known/openid-configuration")) {
      return null;
    }

    const auth = request.headers.get("authorization");
    if (auth !== "Bearer sk_test_bridge_cloud_secret") {
      return Response.json({ message: "unauthorized" }, { status: 401 });
    }
    if (state.failNext) {
      state.failNext = false;
      return new Response("secret upstream error body", { status: 500 });
    }

    if (request.method === "POST" && url.pathname === "/organizations") {
      const body = (await request.json()) as { name: string };
      const id = next("org_workos");
      const org = { id, name: body.name };
      state.orgs.set(id, org);
      return Response.json(org, { status: 201 });
    }

    if (request.method === "POST" && url.pathname === "/user_management/organization_memberships") {
      const body = (await request.json()) as { user_id: string; organization_id: string };
      const id = next("om");
      const membership = {
        id,
        user_id: body.user_id,
        organization_id: body.organization_id,
        status: "active",
      };
      state.memberships.set(id, membership);
      return Response.json(membership, { status: 201 });
    }

    if (request.method === "GET" && url.pathname === "/user_management/organization_memberships") {
      const userId = url.searchParams.get("user_id");
      const orgId = url.searchParams.get("organization_id");
      const data = [...state.memberships.values()].filter(
        (m) => (!userId || m.user_id === userId) && (!orgId || m.organization_id === orgId),
      );
      return Response.json({ data });
    }

    const deleteMatch = /^\/user_management\/organization_memberships\/([^/]+)$/.exec(url.pathname);
    if (request.method === "DELETE" && deleteMatch?.[1]) {
      const id = decodeURIComponent(deleteMatch[1]);
      state.memberships.delete(id);
      state.deletedMemberships.push(id);
      return new Response(null, { status: 204 });
    }

    if (request.method === "POST" && url.pathname === "/user_management/invitations") {
      const body = (await request.json()) as { email: string; organization_id: string };
      const id = next("inv");
      const inv = {
        id,
        email: body.email,
        organization_id: body.organization_id,
        state: "pending",
      };
      state.invitations.set(id, inv);
      return Response.json(
        {
          ...inv,
          accept_invitation_url: `https://auth.workos.test/invitations/${id}`,
        },
        { status: 201 },
      );
    }

    const invitationMatch = /^\/user_management\/invitations\/([^/]+)$/.exec(url.pathname);
    if (request.method === "GET" && invitationMatch?.[1]) {
      const invitation = state.invitations.get(decodeURIComponent(invitationMatch[1]));
      return Response.json(invitation ?? {}, { status: invitation ? 200 : 404 });
    }

    return null;
  };

  return state;
}

function acceptInvitation(invitationId: string, personId: string) {
  const invitation = workosState.invitations.get(invitationId);
  if (!invitation) throw new Error("WorkOS did not record the invitation");
  invitation.state = "accepted";
  invitation.accepted_user_id = personId;
}

async function person(name: string): Promise<Person> {
  const sub = next(`user_${name}`);
  return { sub, ...(await signIn(key, sub, next(`dev_${name}`))) };
}

async function createOrg(founder: Person, name: string) {
  const res = await callJson<{
    organization: { id: string; name: string; workos_organization_id: string };
    owner: { id: string; kind: string; name: string; org_id: string; role: string };
  }>("/v1/organizations", {
    method: "POST",
    token: founder.token,
    device: founder.device,
    body: { name },
  });
  expect(res.status).toBe(201);
  return res.body;
}

async function auditActionsForOrg(orgId: string): Promise<string[]> {
  const { results } = await env.DB.prepare(
    "SELECT action FROM audit_events WHERE org_id = ?1 ORDER BY rowid ASC",
  )
    .bind(orgId)
    .all<{ action: string }>();
  return results.map((r) => r.action);
}

beforeAll(async () => {
  key = await makeKey("kid_orgs_o1");
});

beforeEach(() => {
  const workos = new FakeWorkOS();
  workos.publish(CLIENT_ID, key);
  workosState = installWorkosMock(workos);
  workos.install();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("organizations and WorkOS secret handling", () => {
  it("returns 503 workos_unavailable when WORKOS_API_KEY is absent and never leaks upstream errors", async () => {
    const ana = await person("ana");
    const response = await worker.fetch(
      new Request("https://cloud.test/v1/organizations", {
        method: "POST",
        headers: {
          authorization: `Bearer ${ana.token}`,
          "x-bridge-device": ana.device,
          "content-type": "application/json",
        },
        body: JSON.stringify({ name: "No Key Org" }),
      }),
      { ...env, WORKOS_API_KEY: undefined },
    );
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: "workos_unavailable" });

    // Upstream failure must return 502 workos_error with no upstream body or secret.
    workosState.failNext = true;
    const failed = await call("/v1/organizations", {
      method: "POST",
      token: ana.token,
      device: ana.device,
      body: { name: "Failing Org" },
    });
    expect(failed.status).toBe(502);
    const failedText = await failed.text();
    expect(JSON.parse(failedText)).toEqual({ error: "workos_error" });
    expect(failedText).not.toContain("secret upstream error");
    expect(failedText).not.toContain("sk_test_bridge_cloud_secret");
  });

  it("creates an org in WorkOS + D1, returns it on /v1/me, and audits it", async () => {
    const ana = await person("ana");
    const created = await createOrg(ana, "Acme Corp");
    expect(created.organization.name).toBe("Acme Corp");
    expect(created.organization.workos_organization_id).toMatch(/^org_workos_/);
    expect(created.owner).toMatchObject({
      kind: "org",
      name: "Acme Corp",
      org_id: created.organization.id,
      role: "org_owner",
      workos_organization_id: created.organization.workos_organization_id,
    });

    const me = await callJson<MeBody>("/v1/me", { token: ana.token, device: ana.device });
    expect(me.status).toBe(200);
    expect(me.body.owners).toContainEqual(
      expect.objectContaining({
        id: created.owner.id,
        kind: "org",
        role: "org_owner",
        workos_organization_id: created.organization.workos_organization_id,
      }),
    );

    expect(await auditActionsForOrg(created.organization.id)).toContain("organization.create");
  });
});

describe("teams: hierarchy, updates, deletion, and role enforcement", () => {
  it("allows 1 level of team nesting and refuses a 4th level with team_nesting_limit", async () => {
    const owner = await person("owner");
    const outsider = await person("outsider");
    const { organization, owner: orgOwner } = await createOrg(owner, "Franchise");

    const east = await callJson<{ team: { id: string; parent_owner_id: string } }>(
      `/v1/organizations/${organization.id}/teams`,
      {
        method: "POST",
        token: owner.token,
        device: owner.device,
        body: { name: "Region East" },
      },
    );
    expect(east.status).toBe(201);
    expect(east.body.team.parent_owner_id).toBe(orgOwner.id);

    const marketing = await callJson<{ team: { id: string } }>(
      `/v1/organizations/${organization.id}/teams`,
      {
        method: "POST",
        token: owner.token,
        device: owner.device,
        body: { name: "Marketing" },
      },
    );
    expect(marketing.status).toBe(201);

    const store12 = await callJson<{ team: { id: string; parent_owner_id: string } }>(
      `/v1/organizations/${organization.id}/teams`,
      {
        method: "POST",
        token: owner.token,
        device: owner.device,
        body: { name: "Store 12", parent_owner_id: east.body.team.id },
      },
    );
    expect(store12.status).toBe(201);
    expect(store12.body.team.parent_owner_id).toBe(east.body.team.id);

    // 4th level (org -> Region East -> Store 12 -> Counter A) must be refused.
    const tooDeep = await callJson(`/v1/organizations/${organization.id}/teams`, {
      method: "POST",
      token: owner.token,
      device: owner.device,
      body: { name: "Counter A", parent_owner_id: store12.body.team.id },
    });
    expect(tooDeep.status).toBe(400);
    expect(tooDeep.body.error).toBe("team_nesting_limit");

    // Outsider cannot list or create teams.
    expect(
      (await callJson(`/v1/organizations/${organization.id}/teams`, { token: outsider.token, device: outsider.device }))
        .status,
    ).toBe(404);

    // Org member lists teams.
    const listed = await callJson<{ teams: { id: string; name: string }[] }>(
      `/v1/organizations/${organization.id}/teams`,
      { token: owner.token, device: owner.device },
    );
    expect(listed.status).toBe(200);
    expect(listed.body.teams.map((t) => t.name).toSorted()).toEqual(["Marketing", "Region East", "Store 12"]);
  });

  it("refuses deleting a non-empty team without cascade and tombstones records + drops child teams on cascade=true", async () => {
    const owner = await person("owner");
    const { organization } = await createOrg(owner, "Cascade Org");

    const parent = (
      await callJson<{ team: { id: string } }>(`/v1/organizations/${organization.id}/teams`, {
        method: "POST",
        token: owner.token,
        device: owner.device,
        body: { name: "Engineering" },
      })
    ).body.team;

    const child = (
      await callJson<{ team: { id: string } }>(`/v1/organizations/${organization.id}/teams`, {
        method: "POST",
        token: owner.token,
        device: owner.device,
        body: { name: "Platform", parent_owner_id: parent.id },
      })
    ).body.team;

    // Push a rule to child team.
    const pushed = await push(
      owner,
      [change({ collection: "taste_rule", id: "r_plat", payload: { body: "Use Rust" } })],
      child.id,
    );
    expect(pushed.status).toBe(200);

    // Deleting parent without cascade fails with 409 team_not_empty.
    const refused = await callJson(`/v1/organizations/${organization.id}/teams/${parent.id}`, {
      method: "DELETE",
      token: owner.token,
      device: owner.device,
    });
    expect(refused.status).toBe(409);
    expect(refused.body.error).toBe("team_not_empty");

    // Deleting with cascade=true deletes both parent and child, tombstoning records.
    const cascaded = await callJson<{ deleted: boolean; deleted_owner_ids: string[] }>(
      `/v1/organizations/${organization.id}/teams/${parent.id}?cascade=true`,
      { method: "DELETE", token: owner.token, device: owner.device },
    );
    expect(cascaded.status).toBe(200);
    expect(cascaded.body.deleted).toBe(true);
    expect(cascaded.body.deleted_owner_ids).toEqual([parent.id, child.id]);

    // Both teams are gone from list and inaccessible.
    const remaining = await callJson<{ teams: unknown[] }>(`/v1/organizations/${organization.id}/teams`, {
      token: owner.token,
      device: owner.device,
    });
    expect(remaining.body.teams).toEqual([]);
    expect((await pull(owner, "", child.id)).status).toBe(404);

    // Empty team deletes without cascade.
    const emptyTeam = (
      await callJson<{ team: { id: string } }>(`/v1/organizations/${organization.id}/teams`, {
        method: "POST",
        token: owner.token,
        device: owner.device,
        body: { name: "Temp" },
      })
    ).body.team;
    const deletedEmpty = await callJson(`/v1/organizations/${organization.id}/teams/${emptyTeam.id}`, {
      method: "DELETE",
      token: owner.token,
      device: owner.device,
    });
    expect(deletedEmpty.status).toBe(200);
    expect(await auditActionsForOrg(organization.id)).toContain("team.delete");
  });
});

describe("invitations, role matrix, leaving, and record sharing", () => {
  it("invites by email, reconciles accepted WorkOS membership on /v1/me, and lets invitee pull org + team rules", async () => {
    const founder = await person("founder");
    const invitee = await person("invitee");
    // Give invitee an email hint via /v1/me?email=... or person record.
    await env.DB.prepare("UPDATE persons SET email = ?2 WHERE id = ?1")
      .bind(invitee.sub, "invitee@acme.test")
      .run();

    const { organization, owner: orgOwner } = await createOrg(founder, "Invite Org");
    const team = (
      await callJson<{ team: { id: string } }>(`/v1/organizations/${organization.id}/teams`, {
        method: "POST",
        token: founder.token,
        device: founder.device,
        body: { name: "Core" },
      })
    ).body.team;

    // Push org and team rules.
    await push(
      founder,
      [change({ collection: "taste_rule", id: "r_org", payload: { kind: "prefer", body: "Org rule" } })],
      orgOwner.id,
    );
    await push(
      founder,
      [change({ collection: "taste_rule", id: "r_team", payload: { kind: "prefer", body: "Team rule" } })],
      team.id,
    );

    // Invite invitee to org (member) + Core team (member).
    const invited = await callJson<{ invitation: { id: string; email: string } }>(
      `/v1/organizations/${organization.id}/invitations`,
      {
        method: "POST",
        token: founder.token,
        device: founder.device,
        body: { email: "Invitee@Acme.Test", role: "member", team_owner_id: team.id, team_role: "member" },
      },
    );
    expect(invited.status).toBe(201);
    expect(invited.body.invitation.email).toBe("invitee@acme.test");

    // Before WorkOS acceptance, invitee has no access even after calling /v1/me.
    const meBefore = await callJson<MeBody>("/v1/me", { token: invitee.token, device: invitee.device });
    expect(meBefore.body.owners.map((o) => o.id)).toEqual([invitee.ownerId]);
    expect((await pull(invitee, "", orgOwner.id)).status).toBe(404);
    expect((await pull(invitee, "", team.id)).status).toBe(404);

    // Simulate invitee accepting the invitation in WorkOS (active org membership).
    workosState.memberships.set("om_accepted_1", {
      id: "om_accepted_1",
      user_id: invitee.sub,
      organization_id: organization.workos_organization_id,
      status: "active",
    });

    // Next /v1/me reconciles and grants both org and team memberships.
    const invitation = workosState.invitations.get(invited.body.invitation.id);
    if (!invitation) throw new Error("WorkOS did not record the invitation");
    const pending = await callJson<MeBody>("/v1/me", { token: invitee.token, device: invitee.device });
    expect(pending.body.owners.map((o) => o.id)).toEqual([invitee.ownerId]);
    invitation.state = "accepted";
    invitation.accepted_user_id = "another-workos-user";
    const otherRecipient = await callJson<MeBody>("/v1/me", { token: invitee.token, device: invitee.device });
    expect(otherRecipient.body.owners.map((o) => o.id)).toEqual([invitee.ownerId]);
    invitation.accepted_user_id = invitee.sub;
    const meAfter = await callJson<MeBody>("/v1/me", { token: invitee.token, device: invitee.device });
    expect(meAfter.status).toBe(200);
    expect(meAfter.body.owners.map((o) => o.id)).toEqual(
      expect.arrayContaining([invitee.ownerId, orgOwner.id, team.id]),
    );

    // Invitee can immediately pull org + team rules, and cannot write to them.
    const pulledOrg = await pull(invitee, "", orgOwner.id);
    expect(pulledOrg.status).toBe(200);
    expect(pulledOrg.body.records.map((r) => r.id)).toEqual(["r_org"]);

    const pulledTeam = await pull(invitee, "", team.id);
    expect(pulledTeam.status).toBe(200);
    expect(pulledTeam.body.records.map((r) => r.id)).toEqual(["r_team"]);

    const memberWrite = await push(
      invitee,
      [change({ collection: "taste_rule", id: "r_bad", payload: { body: "Nope" } })],
      team.id,
    );
    expect(memberWrite.status).toBe(403);

    const actions = await auditActionsForOrg(organization.id);
    expect(actions).toContain("invitation.create");
    expect(actions).toContain("membership.add");
  });

  it("enforces role matrix across members, role changes, removals, team edits, and leaving", async () => {
    const founder = await person("founder");
    const admin = await person("admin");
    const lead = await person("lead");
    const member = await person("member");
    const outsider = await person("outsider");

    await env.DB.batch([
      env.DB.prepare("UPDATE persons SET email = 'admin@t.test' WHERE id = ?1").bind(admin.sub),
      env.DB.prepare("UPDATE persons SET email = 'lead@t.test' WHERE id = ?1").bind(lead.sub),
      env.DB.prepare("UPDATE persons SET email = 'member@t.test' WHERE id = ?1").bind(member.sub),
    ]);

    const { organization, owner: orgOwner } = await createOrg(founder, "Roles Org");
    const team = (
      await callJson<{ team: { id: string } }>(`/v1/organizations/${organization.id}/teams`, {
        method: "POST",
        token: founder.token,
        device: founder.device,
        body: { name: "Design" },
      })
    ).body.team;

    // Invite admin (org_admin), lead (member + team_admin), member (member + member).
    for (const entry of [
      { person: admin, email: "admin@t.test", role: "org_admin", team_owner_id: undefined, team_role: undefined },
      { person: lead, email: "lead@t.test", role: "member", team_owner_id: team.id, team_role: "team_admin" },
      { person: member, email: "member@t.test", role: "member", team_owner_id: team.id, team_role: "member" },
    ]) {
      const inv = await callJson<{ invitation: { id: string } }>(`/v1/organizations/${organization.id}/invitations`, {
        method: "POST",
        token: founder.token,
        device: founder.device,
        body: {
          email: entry.email,
          role: entry.role,
          ...(entry.team_owner_id ? { team_owner_id: entry.team_owner_id, team_role: entry.team_role } : {}),
        },
      });
      expect(inv.status).toBe(201);
      acceptInvitation(inv.body.invitation.id, entry.person.sub);
      workosState.memberships.set(`om_${entry.person.sub}`, {
        id: `om_${entry.person.sub}`,
        user_id: entry.person.sub,
        organization_id: organization.workos_organization_id,
        status: "active",
      });
      await callJson("/v1/me", { token: entry.person.token, device: entry.person.device });
    }

    // Org admin cannot read another person's personal owner members.
    expect(
      (await callJson(`/v1/owners/${member.ownerId}/members`, { token: founder.token, device: founder.device })).status,
    ).toBe(404);

    // Outsider cannot read org or team members.
    expect(
      (await callJson(`/v1/owners/${orgOwner.id}/members`, { token: outsider.token, device: outsider.device })).status,
    ).toBe(404);

    // Member can list members, cannot create team, cannot edit team, cannot invite, cannot change roles.
    expect(
      (await callJson<{ members: unknown[] }>(`/v1/owners/${team.id}/members`, {
        token: member.token,
        device: member.device,
      })).status,
    ).toBe(200);
    expect(
      (
        await callJson(`/v1/organizations/${organization.id}/teams`, {
          method: "POST",
          token: member.token,
          device: member.device,
          body: { name: "Rogue" },
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await callJson(`/v1/organizations/${organization.id}/teams/${team.id}`, {
          method: "PATCH",
          token: member.token,
          device: member.device,
          body: { name: "Hacked" },
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await callJson(`/v1/organizations/${organization.id}/invitations`, {
          method: "POST",
          token: member.token,
          device: member.device,
          body: { email: "x@t.test" },
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await callJson(`/v1/owners/${team.id}/members/${lead.sub}`, {
          method: "PATCH",
          token: member.token,
          device: member.device,
          body: { role: "member" },
        })
      ).status,
    ).toBe(403);

    // Team admin can rename team and toggle share_requires_approval, but cannot create/delete teams.
    const renamed = await callJson<{ team: { name: string; share_requires_approval: boolean } }>(
      `/v1/organizations/${organization.id}/teams/${team.id}`,
      {
        method: "PATCH",
        token: lead.token,
        device: lead.device,
        body: { name: "Design Systems", share_requires_approval: true },
      },
    );
    expect(renamed.status).toBe(200);
    expect(renamed.body.team).toMatchObject({ name: "Design Systems", share_requires_approval: true });
    expect(
      (
        await callJson(`/v1/organizations/${organization.id}/teams/${team.id}`, {
          method: "DELETE",
          token: lead.token,
          device: lead.device,
        })
      ).status,
    ).toBe(403);

    // org_admin cannot promote someone to org_owner or demote/remove org_owner.
    expect(
      (
        await callJson(`/v1/owners/${orgOwner.id}/members/${admin.sub}`, {
          method: "PATCH",
          token: admin.token,
          device: admin.device,
          body: { role: "org_owner" },
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await callJson(`/v1/owners/${orgOwner.id}/members/${founder.sub}`, {
          method: "DELETE",
          token: admin.token,
          device: admin.device,
        })
      ).status,
    ).toBe(403);

    // Sole org_owner cannot demote self, remove self, or leave.
    expect(
      (
        await callJson(`/v1/owners/${orgOwner.id}/members/${founder.sub}`, {
          method: "PATCH",
          token: founder.token,
          device: founder.device,
          body: { role: "org_admin" },
        })
      ).body.error,
    ).toBe("last_org_owner");
    expect(
      (
        await callJson(`/v1/owners/${orgOwner.id}/leave`, {
          method: "POST",
          token: founder.token,
          device: founder.device,
        })
      ).body.error,
    ).toBe("last_org_owner");

    // Cannot leave personal owner.
    expect(
      (
        await callJson(`/v1/owners/${member.ownerId}/leave`, {
          method: "POST",
          token: member.token,
          device: member.device,
        })
      ).status,
    ).toBe(403);

    // Founder promotes admin to org_owner -> now founder can leave.
    const promoted = await callJson(`/v1/owners/${orgOwner.id}/members/${admin.sub}`, {
      method: "PATCH",
      token: founder.token,
      device: founder.device,
      body: { role: "org_owner" },
    });
    expect(promoted.status).toBe(200);

    // Member leaves team; lead is removed from org (cascading team + WorkOS membership delete).
    const leftTeam = await callJson(`/v1/owners/${team.id}/leave`, {
      method: "POST",
      token: member.token,
      device: member.device,
    });
    expect(leftTeam.status).toBe(200);
    expect((await pull(member, "", team.id)).status).toBe(404);
    expect((await pull(member, "", orgOwner.id)).status).toBe(200);

    const removedLead = await callJson(`/v1/owners/${orgOwner.id}/members/${lead.sub}`, {
      method: "DELETE",
      token: admin.token,
      device: admin.device,
    });
    expect(removedLead.status).toBe(200);
    expect((await pull(lead, "", orgOwner.id)).status).toBe(404);
    expect((await pull(lead, "", team.id)).status).toBe(404);
    expect(workosState.deletedMemberships).toContain(`om_${lead.sub}`);

    const actions = await auditActionsForOrg(organization.id);
    expect(actions).toEqual(
      expect.arrayContaining([
        "organization.create",
        "team.create",
        "team.update",
        "invitation.create",
        "membership.add",
        "membership.role_change",
        "membership.leave",
        "membership.remove",
      ]),
    );
  });

  it("shares a personal record to a team with new id, shared_from, updated_by_person, and respects share_requires_approval", async () => {
    const founder = await person("founder");
    const member = await person("member");
    await env.DB.prepare("UPDATE persons SET email = 'share-member@t.test' WHERE id = ?1")
      .bind(member.sub)
      .run();

    const { organization } = await createOrg(founder, "Share Org");
    const team = (
      await callJson<{ team: { id: string } }>(`/v1/organizations/${organization.id}/teams`, {
        method: "POST",
        token: founder.token,
        device: founder.device,
        body: { name: "Backend" },
      })
    ).body.team;

    const invited = await callJson<{ invitation: { id: string } }>(`/v1/organizations/${organization.id}/invitations`, {
      method: "POST",
      token: founder.token,
      device: founder.device,
      body: { email: "share-member@t.test", role: "member", team_owner_id: team.id, team_role: "member" },
    });
    expect(invited.status).toBe(201);
    acceptInvitation(invited.body.invitation.id, member.sub);
    workosState.memberships.set("om_share_member", {
      id: "om_share_member",
      user_id: member.sub,
      organization_id: organization.workos_organization_id,
      status: "active",
    });
    await callJson("/v1/me", { token: member.token, device: member.device });

    // Member pushes a personal taste rule.
    await push(member, [
      change({
        collection: "taste_rule",
        id: "tr_local_1",
        scope_key: "account",
        payload: { kind: "prefer", body: "Always write concise tests" },
      }),
    ]);

    // By default share_requires_approval is false -> member can share directly.
    const stale = await callJson(
      "/v1/owners/" + team.id + "/records:share", {
        method: "POST",
        token: member.token,
        device: member.device,
        body: { collection: "taste_rule", record_id: "tr_local_1", source_rev: 2 },
      },
    );
    expect(stale.status).toBe(409);
    expect(stale.body.error).toBe("source_changed");

    const shared = await callJson<{
      record: { owner_id: string; collection: string; id: string; rev: number };
    }>(`/v1/owners/${team.id}/records:share`, {
      method: "POST",
      token: member.token,
      device: member.device,
      body: { collection: "taste_rule", record_id: "tr_local_1" },
    });
    expect(shared.status).toBe(201);
    expect(shared.body.record.owner_id).toBe(team.id);
    expect(shared.body.record.id).toMatch(/^shr_/);
    expect(shared.body.record.id).not.toBe("tr_local_1");


    // Founder pulls the team record and sees the copy with shared_from and updated_by_person.
    const pulledTeam = await pull(founder, "", team.id);
    expect(pulledTeam.status).toBe(200);
    expect(pulledTeam.body.records).toHaveLength(1);
    const copied = pulledTeam.body.records[0];
    expect(copied).toBeDefined();
    expect(copied?.id).toBe(shared.body.record.id);
    expect(copied?.payload).toMatchObject({
      kind: "prefer",
      body: "Always write concise tests",
      shared_from: {
        owner_id: member.ownerId,
        record_id: "tr_local_1",
        person_id: member.sub,
      },
    });
    // Check updated_by_person on the pulled record (wire field).
    expect((copied as unknown as { updated_by_person: string }).updated_by_person).toBe(member.sub);

    // Original personal record is untouched.
    const pulledPersonal = await pull(member);
    expect(pulledPersonal.body.records).toHaveLength(1);
    const personalRecord = pulledPersonal.body.records[0];
    expect(personalRecord?.id).toBe("tr_local_1");
    expect((personalRecord?.payload as Record<string, unknown> | undefined)?.shared_from).toBeUndefined();

    // Enable share_requires_approval -> plain member gets 403 approval_required; founder can still share.
    await callJson(`/v1/organizations/${organization.id}/teams/${team.id}`, {
      method: "PATCH",
      token: founder.token,
      device: founder.device,
      body: { share_requires_approval: true },
    });
    const blocked = await callJson(`/v1/owners/${team.id}/records:share`, {
      method: "POST",
      token: member.token,
      device: member.device,
      body: { collection: "taste_rule", record_id: "tr_local_1" },
    });
    expect(blocked.status).toBe(403);
    expect(blocked.body.error).toBe("approval_required");

    await push(founder, [
      change({
        collection: "taste_rule",
        id: "tr_founder_1",
        scope_key: "account",
        payload: { kind: "avoid", body: "Never skip error checks" },
      }),
    ]);
    const adminShared = await callJson(`/v1/owners/${team.id}/records:share`, {
      method: "POST",
      token: founder.token,
      device: founder.device,
      body: { collection: "taste_rule", record_id: "tr_founder_1" },
    });
    expect(adminShared.status).toBe(201);
    expect(await auditActionsForOrg(organization.id)).toContain("record.share");

    // A workflow is shared only by someone who can edit and remove the team's
    // copy afterwards: a plain member is refused on role, nothing is copied,
    // even where the team lets members share without approval.
    await callJson(`/v1/organizations/${organization.id}/teams/${team.id}`, {
      method: "PATCH",
      token: founder.token,
      device: founder.device,
      body: { share_requires_approval: false },
    });
    await push(member, [
      change({ collection: "workflow", id: "wf_member_1", scope_key: "account", payload: { name: "Mine", steps: [] } }),
    ]);
    const memberWorkflow = await callJson(`/v1/owners/${team.id}/records:share`, {
      method: "POST",
      token: member.token,
      device: member.device,
      body: { collection: "workflow", record_id: "wf_member_1" },
    });
    expect(memberWorkflow.status).toBe(403);
    expect(memberWorkflow.body.error).toBe("role_required");
    expect((await pull(founder, "", team.id)).body.records.some((r) => r.collection === "workflow")).toBe(false);
  });

  it("strips a personal workflow's always-allow grants from the team copy it shares", async () => {
    const founder = await person("founder");
    const { organization } = await createOrg(founder, "Grant Org");
    const team = (
      await callJson<{ team: { id: string } }>(`/v1/organizations/${organization.id}/teams`, {
        method: "POST",
        token: founder.token,
        device: founder.device,
        body: { name: "Ops" },
      })
    ).body.team;

    const definition = { name: "Post standup", steps: [{ tool: "mcp__slack__post", args: { channel: "#ops" } }] };
    const pushed = await push(founder, [
      change({
        collection: "workflow",
        id: "wf_local_1",
        scope_key: "account",
        payload: { ...definition, always_allow: ["mcp__slack__post"], alwaysAllow: ["mcp__slack__post"] },
      }),
    ]);
    expect(pushed.body.results[0]).toMatchObject({ status: "applied" });

    const shared = await callJson<{ record: { id: string; collection: string } }>(
      `/v1/owners/${team.id}/records:share`,
      {
        method: "POST",
        token: founder.token,
        device: founder.device,
        body: { collection: "workflow", record_id: "wf_local_1" },
      },
    );
    expect(shared.status).toBe(201);
    expect(shared.body.record.collection).toBe("workflow");

    const pulledTeam = await pull(founder, "", team.id);
    const copy = pulledTeam.body.records.find((r) => r.id === shared.body.record.id);
    expect(copy?.payload).toEqual({
      ...definition,
      shared_from: { owner_id: founder.ownerId, record_id: "wf_local_1", person_id: founder.sub },
    });

    // The personal record keeps its person's grants.
    const personal = (await pull(founder)).body.records.find((r) => r.id === "wf_local_1");
    expect(personal?.payload).toMatchObject({ always_allow: ["mcp__slack__post"], alwaysAllow: ["mcp__slack__post"] });
  });
});
