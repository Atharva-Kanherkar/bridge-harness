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
import { deliver, eventId } from "./workos-fake";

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
  /** AuthKit users by id: the address WorkOS holds for each. */
  users: Map<string, { id: string; email: string; email_verified: boolean }>;
  deletedMemberships: string[];
  /** `METHOD /path` of each call with the server key. */
  calls: string[];
  failNext: boolean;
}

let workosState: FakeWorkosState;

function installWorkosMock(workos: FakeWorkOS): FakeWorkosState {
  const state: FakeWorkosState = {
    orgs: new Map(),
    memberships: new Map(),
    invitations: new Map(),
    users: new Map(),
    deletedMemberships: [],
    calls: [],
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
    state.calls.push(`${request.method} ${url.pathname}`);
    if (state.failNext) {
      state.failNext = false;
      return new Response("secret upstream error body", { status: 500 });
    }

    const orgMatch = /^\/organizations\/([^/]+)$/.exec(url.pathname);
    if (request.method === "PUT" && orgMatch?.[1]) {
      const org = state.orgs.get(decodeURIComponent(orgMatch[1]));
      if (!org) return Response.json({ message: "not found" }, { status: 404 });
      org.name = ((await request.json()) as { name: string }).name;
      return Response.json(org);
    }

    // Revoke and resend act on a pending invitation only, as WorkOS does.
    const actMatch = /^\/user_management\/invitations\/([^/]+)\/(revoke|resend)$/.exec(url.pathname);
    if (request.method === "POST" && actMatch?.[1]) {
      const invitation = state.invitations.get(decodeURIComponent(actMatch[1]));
      if (!invitation) return Response.json({ message: "not found" }, { status: 404 });
      if (invitation.state !== "pending") return Response.json({ code: "invite_not_pending" }, { status: 400 });
      if (actMatch[2] === "revoke") invitation.state = "revoked";
      return Response.json(invitation);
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

    const userMatch = /^\/user_management\/users\/([^/]+)$/.exec(url.pathname);
    if (request.method === "GET" && userMatch?.[1]) {
      const user = state.users.get(decodeURIComponent(userMatch[1]));
      return Response.json(user ? { object: "user", ...user } : { message: "not found" }, { status: user ? 200 : 404 });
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
  // Accepting proves the address: WorkOS holds it, verified, for the user.
  workosState.users.set(personId, { id: personId, email: invitation.email, email_verified: true });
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

  it("shares a new organization's totals with its members, and leaves what an existing one shares alone", async () => {
    const ana = await person("ana");
    const created = await createOrg(ana, "Acme Corp");
    const visibility = async () =>
      (
        await callJson<{ policy: { telemetry_member_visibility: string } }>(`/v1/organizations/${created.organization.id}/policy`, {
          token: ana.token,
          device: ana.device,
        })
      ).body.policy.telemetry_member_visibility;
    expect(await visibility()).toBe("org_totals");
    // One from before this was stored has no key, which still means a member sees only their own usage.
    await env.DB.prepare("UPDATE organizations SET policy = '{}' WHERE id = ?1").bind(created.organization.id).run();
    expect(await visibility()).toBe("own");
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

    workosState.users.set(invitee.sub, { id: invitee.sub, email: "invitee@acme.test", email_verified: true });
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

    // A team admin reads who is in the organization, by name and email: the approval card for a team add needs it.
    await env.DB.prepare("UPDATE persons SET name = 'Mem Ber', email = 'mem@roster.test' WHERE id = ?1").bind(member.sub).run();
    const roster = await callJson<{ members: { person_id: string; name: string | null; email: string | null }[] }>(
      `/v1/owners/${orgOwner.id}/members`,
      { token: lead.token, device: lead.device },
    );
    expect(roster.status).toBe(200);
    expect(roster.body.members).toContainEqual(expect.objectContaining({ person_id: member.sub, name: "Mem Ber", email: "mem@roster.test" }));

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

/** Invite `who` and have them accept, so they are in the organization (and the team, when given). */
async function join(
  founder: Person,
  org: { id: string; workos_organization_id: string },
  who: Person,
  body: { role: "org_admin" | "member"; team_owner_id?: string; team_role?: "team_admin" | "member" },
) {
  const email = `${who.sub}@acme.test`.toLowerCase();
  await env.DB.prepare("UPDATE persons SET email = ?2 WHERE id = ?1").bind(who.sub, email).run();
  const invited = await callJson<{ invitation: { id: string } }>(`/v1/organizations/${org.id}/invitations`, {
    method: "POST",
    token: founder.token,
    device: founder.device,
    body: { email, ...body },
  });
  expect(invited.status).toBe(201);
  acceptInvitation(invited.body.invitation.id, who.sub);
  workosState.memberships.set(`om_${who.sub}`, {
    id: `om_${who.sub}`,
    user_id: who.sub,
    organization_id: org.workos_organization_id,
    status: "active",
  });
  expect((await callJson("/v1/me", { token: who.token, device: who.device })).status).toBe(200);
}

async function makeTeam(founder: Person, orgId: string, name: string) {
  const made = await callJson<{ team: { id: string } }>(`/v1/organizations/${orgId}/teams`, {
    method: "POST",
    token: founder.token,
    device: founder.device,
    body: { name },
  });
  expect(made.status).toBe(201);
  return made.body.team;
}

const addTo = (who: Person, orgId: string, teamId: string, body: unknown) =>
  callJson<{ member?: { owner_id: string; person_id: string; role: string }; error?: string }>(
    `/v1/organizations/${orgId}/teams/${teamId}/members`,
    { method: "POST", token: who.token, device: who.device, body },
  );

describe("team members, invitations, and organization settings", () => {
  it("adds an organization member to a team, with the role matrix", async () => {
    const founder = await person("founder");
    const admin = await person("admin");
    const lead = await person("lead");
    const plain = await person("plain");
    const newcomer = await person("newcomer");
    const outsider = await person("outsider");
    const { organization } = await createOrg(founder, "Team Members Org");
    const core = await makeTeam(founder, organization.id, "Core");
    const ops = await makeTeam(founder, organization.id, "Ops");
    await join(founder, organization, admin, { role: "org_admin" });
    await join(founder, organization, lead, { role: "member", team_owner_id: core.id, team_role: "team_admin" });
    await join(founder, organization, plain, { role: "member", team_owner_id: core.id, team_role: "member" });
    await join(founder, organization, newcomer, { role: "member" });

    await push(founder, [change({ collection: "taste_rule", id: "r_core", payload: { kind: "prefer", body: "Core rule" } })], core.id);
    expect((await pull(newcomer, "", core.id)).status).toBe(404);

    // An org admin adds; the person pulls the team at once.
    const added = await addTo(admin, organization.id, core.id, { person_id: newcomer.sub, role: "team_admin" });
    expect(added.status).toBe(201);
    expect(added.body.member).toEqual({ owner_id: core.id, person_id: newcomer.sub, role: "team_admin" });
    const pulled = await pull(newcomer, "", core.id);
    expect(pulled.status).toBe(200);
    expect(pulled.body.records.map((r) => r.id)).toEqual(["r_core"]);
    const audit = await env.DB.prepare(
      "SELECT actor_person_id, detail FROM audit_events WHERE org_id = ?1 AND action = 'membership.add' AND target_id = ?2 ORDER BY rowid DESC LIMIT 1",
    )
      .bind(organization.id, core.id)
      .first<{ actor_person_id: string; detail: string }>();
    expect(audit?.actor_person_id).toBe(admin.sub);
    expect(JSON.parse(audit?.detail ?? "{}")).toEqual({ person_id: newcomer.sub, role: "team_admin", source: "manual" });

    // Twice is a conflict; the role defaults to member.
    expect((await addTo(admin, organization.id, core.id, { person_id: newcomer.sub })).body.error).toBe("already_member");
    expect((await addTo(admin, organization.id, ops.id, { person_id: newcomer.sub })).body.member?.role).toBe("member");

    // The team's admin adds to it; a plain member of it cannot; an outsider cannot see it.
    expect((await addTo(lead, organization.id, core.id, { person_id: admin.sub })).status).toBe(201);
    const refused = await addTo(plain, organization.id, core.id, { person_id: founder.sub });
    expect([refused.status, refused.body.error]).toEqual([403, "role_required"]);
    expect((await addTo(lead, organization.id, ops.id, { person_id: plain.sub })).status).toBe(404);
    expect((await addTo(outsider, organization.id, core.id, { person_id: outsider.sub })).status).toBe(404);

    // Someone outside the organization, known or not, does not join its team.
    for (const personId of [outsider.sub, "user_nobody_at_all"]) {
      const answer = await addTo(founder, organization.id, ops.id, { person_id: personId });
      expect([answer.status, answer.body.error]).toEqual([400, "not_in_organization"]);
    }

    // Shape errors.
    for (const body of [{ person_id: plain.sub, role: "org_admin" }, { person_id: "has space" }, { role: "member" }, { person_id: plain.sub, extra: 1 }]) {
      expect((await addTo(founder, organization.id, ops.id, body)).status).toBe(400);
    }

    // A team in another organization is not found through this one.
    const { organization: other } = await createOrg(founder, "Other Org");
    const elsewhere = await makeTeam(founder, other.id, "Elsewhere");
    expect((await addTo(founder, organization.id, elsewhere.id, { person_id: plain.sub })).status).toBe(404);

    // A directory team is changed in the identity provider.
    await env.DB.prepare("UPDATE owners SET directory_group_id = 'directory_group_ops' WHERE id = ?1").bind(ops.id).run();
    const directory = await addTo(founder, organization.id, ops.id, { person_id: plain.sub });
    expect([directory.status, directory.body.error]).toEqual([409, "directory_managed"]);
  });

  it("lists, resends and cancels pending invitations", async () => {
    const founder = await person("founder");
    const plain = await person("plain");
    const { organization } = await createOrg(founder, "Invites Org");
    const core = await makeTeam(founder, organization.id, "Core");
    await join(founder, organization, plain, { role: "member" });

    const invite = async (body: Record<string, unknown>) => {
      const sent = await callJson<{ invitation: { id: string } }>(`/v1/organizations/${organization.id}/invitations`, {
        method: "POST",
        token: founder.token,
        device: founder.device,
        body,
      });
      expect(sent.status).toBe(201);
      return sent.body.invitation.id;
    };
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-01T10:00:00Z"));
    const first = await invite({ email: "first@acme.test" });
    vi.setSystemTime(new Date("2026-12-02T10:00:00Z"));
    const second = await invite({ email: "second@acme.test", role: "org_admin", team_owner_id: core.id, team_role: "team_admin" });
    vi.useRealTimers();

    type Listed = { invitations: Record<string, unknown>[] };
    const list = () => callJson<Listed>(`/v1/organizations/${organization.id}/invitations`, { token: founder.token, device: founder.device });
    const listed = await list();
    expect(listed.status).toBe(200);
    expect(listed.body.invitations).toEqual([
      {
        id: second,
        email: "second@acme.test",
        role: "org_admin",
        team_owner_id: core.id,
        team_name: "Core",
        team_role: "team_admin",
        invited_by: founder.sub,
        created_at: "2026-12-02T10:00:00.000Z",
      },
      {
        id: first,
        email: "first@acme.test",
        role: "member",
        team_owner_id: null,
        team_name: null,
        team_role: null,
        invited_by: founder.sub,
        created_at: "2026-12-01T10:00:00.000Z",
      },
    ]);
    // A member does not learn of them; nor may they act on one.
    expect((await callJson(`/v1/organizations/${organization.id}/invitations`, { token: plain.token, device: plain.device })).status).toBe(404);
    expect(
      (await callJson(`/v1/organizations/${organization.id}/invitations/${first}/resend`, { method: "POST", token: plain.token, device: plain.device })).status,
    ).toBe(403);
    expect(
      (await callJson(`/v1/organizations/${organization.id}/invitations/${first}`, { method: "DELETE", token: plain.token, device: plain.device })).status,
    ).toBe(403);

    const act = (id: string, how: "resend" | "cancel") =>
      callJson<{ invitation?: { id: string; email: string }; revoked?: boolean; error?: string }>(
        how === "resend" ? `/v1/organizations/${organization.id}/invitations/${id}/resend` : `/v1/organizations/${organization.id}/invitations/${id}`,
        { method: how === "resend" ? "POST" : "DELETE", token: founder.token, device: founder.device },
      );

    // Resend asks WorkOS and is audited.
    workosState.calls.length = 0;
    const resent = await act(first, "resend");
    expect(resent.status).toBe(200);
    expect(resent.body.invitation).toEqual({ id: first, email: "first@acme.test" });
    expect(workosState.calls).toEqual([`POST /user_management/invitations/${first}/resend`]);

    // An unknown id is 404 without asking WorkOS.
    workosState.calls.length = 0;
    for (const id of ["inv_unknown", "not-an-id!"]) {
      expect((await act(id, "resend")).body.error).toBe("invitation_not_found");
      expect((await act(id, "cancel")).body.error).toBe("invitation_not_found");
    }
    expect(workosState.calls).toEqual([]);

    // An expired one is replaced by a new invitation with the same role and team.
    const expiring = workosState.invitations.get(second);
    if (!expiring) throw new Error("WorkOS did not record the invitation");
    expiring.state = "expired";
    const renewed = await act(second, "resend");
    expect(renewed.status).toBe(200);
    const renewedId = renewed.body.invitation?.id ?? "";
    expect(renewedId).not.toBe(second);
    expect(workosState.invitations.get(renewedId)?.email).toBe("second@acme.test");
    const afterRenew = (await list()).body.invitations;
    expect(afterRenew.map((item) => item.id).toSorted()).toEqual([first, renewedId].toSorted());
    expect(afterRenew.find((item) => item.id === renewedId)).toMatchObject({ role: "org_admin", team_owner_id: core.id, team_role: "team_admin" });

    // An accepted one cannot be cancelled and stays, so the person still joins.
    acceptInvitation(renewedId, "user_someone");
    const accepted = await act(renewedId, "cancel");
    expect([accepted.status, accepted.body.error]).toEqual([409, "invitation_accepted"]);
    expect((await act(renewedId, "resend")).body.error).toBe("invitation_accepted");
    expect((await list()).body.invitations.map((item) => item.id)).toContain(renewedId);

    // Cancel revokes it in WorkOS and drops it.
    const cancelled = await act(first, "cancel");
    expect(cancelled.status).toBe(200);
    expect(cancelled.body).toEqual({ revoked: true, invitation_id: first });
    expect(workosState.invitations.get(first)?.state).toBe("revoked");
    expect((await list()).body.invitations.map((item) => item.id)).toEqual([renewedId]);
    expect((await act(first, "cancel")).body.error).toBe("invitation_not_found");

    // WorkOS down: nothing changes.
    const third = await invite({ email: "third@acme.test" });
    workosState.failNext = true;
    const down = await act(third, "cancel");
    expect([down.status, down.body.error]).toEqual([502, "workos_error"]);
    expect((await list()).body.invitations.map((item) => item.id)).toContain(third);

    const actions = await auditActionsForOrg(organization.id);
    expect(actions.filter((a) => a === "invitation.resend")).toHaveLength(1);
    expect(actions.filter((a) => a === "invitation.revoke")).toHaveLength(1);
    // Plain's, first, second, its renewal, third.
    expect(actions.filter((a) => a === "invitation.create")).toHaveLength(5);
  });

  it("renames an organization in WorkOS and Bridge", async () => {
    const founder = await person("founder");
    const admin = await person("admin");
    const plain = await person("plain");
    const { organization, owner } = await createOrg(founder, "Old Name");
    await join(founder, organization, admin, { role: "org_admin" });
    await join(founder, organization, plain, { role: "member" });

    const rename = (who: Person, body: unknown) =>
      callJson<{ organization?: { id: string; name: string }; error?: string }>(`/v1/organizations/${organization.id}`, {
        method: "PATCH",
        token: who.token,
        device: who.device,
        body,
      });

    const renamed = await rename(admin, { name: "  New Name  " });
    expect(renamed.status).toBe(200);
    expect(renamed.body.organization).toEqual({ id: organization.id, name: "New Name" });
    expect(workosState.orgs.get(organization.workos_organization_id)?.name).toBe("New Name");
    const me = await callJson<MeBody>("/v1/me", { token: plain.token, device: plain.device });
    expect(me.body.owners.find((o) => o.id === owner.id)?.name).toBe("New Name");
    expect(await auditActionsForOrg(organization.id)).toContain("organization.rename");

    const refused = await rename(plain, { name: "Mine Now" });
    expect([refused.status, refused.body.error]).toEqual([403, "role_required"]);
    const outsider = await person("outsider");
    expect((await rename(outsider, { name: "Mine Now" })).status).toBe(404);

    for (const body of [{ name: "   " }, { name: "x".repeat(101) }, {}, { name: "Ok", extra: true }]) {
      expect((await rename(founder, body)).status).toBe(400);
    }

    workosState.failNext = true;
    const down = await rename(founder, { name: "Never Saved" });
    expect([down.status, down.body.error]).toEqual([502, "workos_error"]);
    const after = await callJson<MeBody>("/v1/me", { token: founder.token, device: founder.device });
    expect(after.body.owners.find((o) => o.id === owner.id)?.name).toBe("New Name");
  });
});

const inviteTo = async (founder: Person, orgId: string, email: string) => {
  const sent = await callJson<{ invitation: { id: string } }>(`/v1/organizations/${orgId}/invitations`, {
    method: "POST",
    token: founder.token,
    device: founder.device,
    body: { email },
  });
  expect(sent.status).toBe(201);
  return sent.body.invitation.id;
};
const me = async (who: Person) => {
  workosState.calls.length = 0;
  const answer = await callJson<MeBody>("/v1/me", { token: who.token, device: who.device });
  expect(answer.status).toBe(200);
  return { owners: answer.body.owners.map((owner) => owner.id), calls: [...workosState.calls] };
};
const verifiedEmail = async (personId: string) =>
  (await env.DB.prepare("SELECT verified_email FROM persons WHERE id = ?1").bind(personId).first<{ verified_email: string | null }>())
    ?.verified_email ?? null;

describe("/v1/me asks WorkOS only about the caller's own invitations (#1539)", () => {
  it("a caller nobody invited reads their address once, then asks WorkOS nothing, whatever other organizations have pending", async () => {
    const founder = await person("busy_founder");
    for (let index = 0; index < 30; index += 1) {
      const { organization } = await createOrg(founder, `Busy Org ${index}`);
      await inviteTo(founder, organization.id, `someone-${index}@busy.test`);
    }
    const loner = await person("loner");
    workosState.users.set(loner.sub, { id: loner.sub, email: "Loner@Solo.test", email_verified: true });
    await env.DB.prepare("UPDATE persons SET verified_email = NULL WHERE id = ?1").bind(loner.sub).run();

    const first = await me(loner);
    expect(first.calls).toEqual([`GET /user_management/users/${loner.sub}`]);
    expect(await verifiedEmail(loner.sub)).toBe("loner@solo.test");
    expect(first.owners).toEqual([loner.ownerId]);

    for (let again = 0; again < 3; again += 1) expect((await me(loner)).calls).toEqual([]);
  });

  it("an address WorkOS has not verified narrows the search but is never kept", async () => {
    const founder = await person("unverified_founder");
    const { organization } = await createOrg(founder, "Unverified Org");
    await inviteTo(founder, organization.id, "elsewhere@unverified.test");
    const unsure = await person("unsure");
    workosState.users.set(unsure.sub, { id: unsure.sub, email: "unsure@unverified.test", email_verified: false });

    expect((await me(unsure)).calls).toEqual([`GET /user_management/users/${unsure.sub}`]);
    expect(await verifiedEmail(unsure.sub)).toBeNull();
  });

  it("an invitee reads only their own invitation and membership, among 40 sent to others", async () => {
    const founder = await person("big_founder");
    const { organization, owner } = await createOrg(founder, "Big Org");
    for (let index = 0; index < 40; index += 1) await inviteTo(founder, organization.id, `other-${index}@big.test`);
    const invitee = await person("big_invitee");
    const mine = await inviteTo(founder, organization.id, "invitee@big.test");
    workosState.users.set(invitee.sub, { id: invitee.sub, email: "invitee@big.test", email_verified: true });

    // Not accepted yet: one read of their invitation, nothing else.
    const waiting = await me(invitee);
    expect(waiting.calls.toSorted()).toEqual([`GET /user_management/invitations/${mine}`, `GET /user_management/users/${invitee.sub}`]);
    expect(waiting.owners).not.toContain(owner.id);

    acceptInvitation(mine, invitee.sub);
    workosState.memberships.set(`om_${invitee.sub}`, {
      id: `om_${invitee.sub}`,
      user_id: invitee.sub,
      organization_id: organization.workos_organization_id,
      status: "active",
    });
    const joined = await me(invitee);
    expect(joined.calls).toEqual([`GET /user_management/invitations/${mine}`, "GET /user_management/organization_memberships"]);
    expect(joined.owners).toContain(owner.id);

    // Consumed: the next call asks WorkOS nothing.
    expect((await me(invitee)).calls).toEqual([]);
  });

  it("an invitation accepted without an active membership is not applied", async () => {
    const founder = await person("left_founder");
    const { organization, owner } = await createOrg(founder, "Left Org");
    const invitee = await person("left_invitee");
    const mine = await inviteTo(founder, organization.id, "left@left.test");
    acceptInvitation(mine, invitee.sub);
    // Accepted, then removed from the WorkOS organization: no membership.
    const after = await me(invitee);
    expect(after.owners).not.toContain(owner.id);
    expect(after.calls).toContain("GET /user_management/organization_memberships");
  });

  it("drops an invitation WorkOS revoked and keeps an expired one for a resend", async () => {
    const founder = await person("stale_founder");
    const { organization } = await createOrg(founder, "Stale Org");
    const invitee = await person("stale_invitee");
    workosState.users.set(invitee.sub, { id: invitee.sub, email: "stale@stale.test", email_verified: true });
    const revoked = await inviteTo(founder, organization.id, "stale@stale.test");
    const core = await makeTeam(founder, organization.id, "Stale Core");
    const expired = await callJson<{ invitation: { id: string } }>(`/v1/organizations/${organization.id}/invitations`, {
      method: "POST",
      token: founder.token,
      device: founder.device,
      body: { email: "stale@stale.test", team_owner_id: core.id },
    });
    const revokedInvite = workosState.invitations.get(revoked);
    const expiredInvite = workosState.invitations.get(expired.body.invitation.id);
    if (!revokedInvite || !expiredInvite) throw new Error("WorkOS did not record the invitations");
    revokedInvite.state = "revoked";
    expiredInvite.state = "expired";

    await me(invitee);
    const listed = await callJson<{ invitations: { id: string }[] }>(`/v1/organizations/${organization.id}/invitations`, {
      token: founder.token,
      device: founder.device,
    });
    expect(listed.body.invitations.map((invite) => invite.id)).toEqual([expired.body.invitation.id]);
  });

  it("answers /v1/me when WorkOS fails, and applies the invitation on a later call", async () => {
    const founder = await person("flaky_founder");
    const { organization, owner } = await createOrg(founder, "Flaky Org");
    const invitee = await person("flaky_invitee");
    const mine = await inviteTo(founder, organization.id, "flaky@flaky.test");
    acceptInvitation(mine, invitee.sub);
    workosState.memberships.set(`om_${invitee.sub}`, {
      id: `om_${invitee.sub}`,
      user_id: invitee.sub,
      organization_id: organization.workos_organization_id,
      status: "active",
    });
    workosState.failNext = true;
    expect((await me(invitee)).owners).not.toContain(owner.id);
    expect((await me(invitee)).owners).toContain(owner.id);
  });

  it("rejects a malformed agent stamp before sending a WorkOS invitation or storing a pending invite", async () => {
    const founder = await person("bad_stamp_founder");
    const { organization } = await createOrg(founder, "Stamp Org");
    const beforeCount = workosState.invitations.size;
    const rejected = await callJson(`/v1/organizations/${organization.id}/invitations`, {
      method: "POST",
      token: founder.token,
      device: founder.device,
      headers: { "x-bridge-via": "bridge-org" },
      body: { email: "nope@stamp.test" },
    });
    expect(rejected.status).toBe(400);
    expect(workosState.invitations.size).toBe(beforeCount);
    const listed = await callJson<{ invitations: { id: string }[] }>(`/v1/organizations/${organization.id}/invitations`, {
      token: founder.token,
      device: founder.device,
    });
    expect(listed.body.invitations).toEqual([]);
    const audits = await env.DB.prepare("SELECT action FROM audit_events WHERE org_id = ?1 AND action = 'invitation.create'")
      .bind(organization.id)
      .all<{ action: string }>();
    expect(audits.results).toEqual([]);
  });
});

const joinEvent = (personId: string, workosOrgId: string) => ({
  object: "organization_membership",
  id: `om_${personId}`,
  user_id: personId,
  organization_id: workosOrgId,
  status: "active",
  directory_managed: false,
});
const activate = (personId: string, workosOrgId: string) => {
  workosState.memberships.set(`om_${personId}`, {
    id: `om_${personId}`,
    user_id: personId,
    organization_id: workosOrgId,
    status: "active",
  });
};
const rolesOf = async (personId: string, orgId: string) =>
  (
    await env.DB.prepare(
      `SELECT o.id, m.role FROM memberships m JOIN owners o ON o.id = m.owner_id
       WHERE m.person_id = ?1 AND o.org_id = ?2 AND o.kind IN ('org', 'team') ORDER BY o.kind`,
    )
      .bind(personId, orgId)
      .all<{ id: string; role: string }>()
  ).results;
const pendingIn = async (founder: Person, orgId: string) =>
  (
    await callJson<{ invitations: { id: string }[] }>(`/v1/organizations/${orgId}/invitations`, {
      token: founder.token,
      device: founder.device,
    })
  ).body.invitations.map((invitation) => invitation.id);

describe("accepting an invitation joins right away, from the WorkOS webhook", () => {
  it("adds someone who never opened Bridge, with the invited role and team, once", async () => {
    const founder = await person("hook_founder");
    const { organization, owner } = await createOrg(founder, "Hook Org");
    const team = await makeTeam(founder, organization.id, "Hook Core");
    const sent = await callJson<{ invitation: { id: string } }>(`/v1/organizations/${organization.id}/invitations`, {
      method: "POST",
      token: founder.token,
      device: founder.device,
      body: { email: "new@hook.test", role: "org_admin", team_owner_id: team.id, team_role: "team_admin" },
    });
    expect(sent.status).toBe(201);
    // No `signIn`: Bridge Cloud has never seen this person.
    const newcomer = next("user_hook_new");
    acceptInvitation(sent.body.invitation.id, newcomer);
    activate(newcomer, organization.workos_organization_id);

    const id = eventId();
    const data = joinEvent(newcomer, organization.workos_organization_id);
    expect(await deliver("organization_membership.created", data, { id })).toEqual({ status: 200, body: { received: true } });
    const roles = [
      { id: owner.id, role: "org_admin" },
      { id: team.id, role: "team_admin" },
    ];
    expect(await rolesOf(newcomer, organization.id)).toEqual(roles);
    expect(await verifiedEmail(newcomer)).toBe("new@hook.test");
    expect(await pendingIn(founder, organization.id)).toEqual([]);

    expect((await deliver("organization_membership.created", data, { id })).body).toEqual({ received: true, duplicate: true });
    expect((await deliver("organization_membership.updated", data)).body).toEqual({ received: true, ignored: true });
    expect(await rolesOf(newcomer, organization.id)).toEqual(roles);

    // Their first sign-in finds the membership and gives them their own space.
    const signedIn = await signIn(key, newcomer, next("dev_hook_new"));
    const first = await me({ sub: newcomer, ...signedIn });
    expect(first.owners).toEqual(expect.arrayContaining([signedIn.ownerId, owner.id, team.id]));
  });

  it("asks WorkOS to deliver again while the invitation is still pending there, for ten minutes", async () => {
    const founder = await person("settle_founder");
    const { organization, owner } = await createOrg(founder, "Settle Org");
    const invitee = await person("settle_invitee");
    const mine = await inviteTo(founder, organization.id, "settle@hook.test");
    workosState.users.set(invitee.sub, { id: invitee.sub, email: "settle@hook.test", email_verified: true });
    activate(invitee.sub, organization.workos_organization_id);
    const data = joinEvent(invitee.sub, organization.workos_organization_id);

    const id = eventId();
    const early = await deliver("organization_membership.created", data, { id });
    expect([early.status, early.body.error]).toEqual([503, "invitation_pending"]);
    const old = await deliver("organization_membership.created", data, { createdAt: new Date(Date.now() - 11 * 60 * 1000).toISOString() });
    expect(old.body).toEqual({ received: true, ignored: true });
    expect(await rolesOf(invitee.sub, organization.id)).toEqual([]);

    acceptInvitation(mine, invitee.sub);
    expect((await deliver("organization_membership.created", data, { id })).body).toEqual({ received: true });
    expect(await rolesOf(invitee.sub, organization.id)).toEqual([{ id: owner.id, role: "member" }]);
  });

  it("applies nobody else's invitation, and none without an active membership", async () => {
    const founder = await person("strict_founder");
    const { organization } = await createOrg(founder, "Strict Org");
    const stranger = await person("strict_stranger");
    const left = await person("strict_left");
    const theirs = await inviteTo(founder, organization.id, "theirs@hook.test");
    const gone = await inviteTo(founder, organization.id, "gone@hook.test");
    acceptInvitation(theirs, "user_someone_else");
    acceptInvitation(gone, left.sub);
    // The stranger holds a membership and even the same address, but did not accept.
    workosState.users.set(stranger.sub, { id: stranger.sub, email: "theirs@hook.test", email_verified: true });
    activate(stranger.sub, organization.workos_organization_id);

    for (const who of [stranger, left]) {
      const answer = await deliver("organization_membership.created", joinEvent(who.sub, organization.workos_organization_id));
      expect(answer.body).toEqual({ received: true, ignored: true });
      expect(await rolesOf(who.sub, organization.id)).toEqual([]);
    }
    expect((await pendingIn(founder, organization.id)).toSorted()).toEqual([theirs, gone].toSorted());
  });
});
