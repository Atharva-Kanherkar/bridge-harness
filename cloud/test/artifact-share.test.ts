/**
 * A3: sharing an artifact. Grants to people, teams and the organization stay
 * inside the organization's audience policy; the public link and email
 * invites carry tokens stored only hashed and sealed; narrowing bumps the
 * grant epoch; access requests never reveal an artifact to a stranger; every
 * change writes its audit row.
 */
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { openToken, sealToken, tokenHash } from "../src/artifact-tokens";
import type { Env } from "../src/env";
import { call, callJson, count, FakeWorkOS, makeKey, type SignedIn, type SigningKey } from "./helpers";
import { join, orgFixture, type Org, type Person } from "./org-fixture";
import { newPageId, Page, pushPage, wireUpdate } from "./pages-fixture";
import { WorkosDirectoryFake } from "./workos-fake";

let key: SigningKey;
let directory: WorkosDirectoryFake;
const fixture = orgFixture(() => key);

beforeAll(async () => {
  key = await makeKey("share-key");
});

beforeEach(() => {
  const workos = new FakeWorkOS();
  workos.publish("client_test_primary", key);
  workos.install();
  directory = new WorkosDirectoryFake();
  directory.install(workos);
});

afterEach(() => vi.restoreAllMocks());

interface Grant {
  principal_kind: string;
  principal_id: string;
  role: string;
  display_name: string;
}

interface Invite {
  id: string;
  email: string;
  role: string;
  invite_url: string | null;
}

interface AccessRequest {
  id: string;
  person_id: string;
  role: string;
  note: string;
}

interface ArtifactBody {
  id: string;
  page_id: string;
  visibility: string;
  grants: Grant[];
  pending_invites: Invite[];
  access_requests: AccessRequest[];
  public_link_role: string | null;
  links: { public_url: string | null };
  grant_epoch: number;
  allow_viewer_history: boolean;
  viewer_role: string;
  error?: string;
}

type Reply = { artifact: ArtifactBody; error?: string };

async function artifactFor(who: SignedIn, ownerId = who.ownerId): Promise<ArtifactBody> {
  const pageId = newPageId();
  expect((await pushPage(who, pageId, ownerId, [await wireUpdate(new Page().type("# Plan\n\nhello"))])).status).toBe(200);
  const made = await callJson<Reply>(`/v1/pages/${pageId}/artifact`, { method: "POST", token: who.token, device: who.device });
  expect(made.status).toBe(201);
  return made.body.artifact;
}

function send<T = Reply>(who: SignedIn, path: string, method: string, body?: unknown) {
  return callJson<T & { error?: string }>(path, { method, token: who.token, device: who.device, ...(body === undefined ? {} : { body }) });
}

const grant = (who: SignedIn, artifactId: string, kind: string, principal: string, role: string) =>
  send(who, `/v1/artifacts/${artifactId}/grants/${kind}/${encodeURIComponent(principal)}`, "PUT", { role });
const ungrant = (who: SignedIn, artifactId: string, kind: string, principal: string) =>
  send(who, `/v1/artifacts/${artifactId}/grants/${kind}/${encodeURIComponent(principal)}`, "DELETE");
const view = (who: SignedIn, artifactId: string) => send(who, `/v1/artifacts/${artifactId}`, "GET");

async function setPolicy(org: Org, patch: Record<string, unknown>) {
  const answer = await send<{ policy: Record<string, unknown> }>(org.owner, `/v1/organizations/${org.id}/policy`, "PATCH", patch);
  expect(answer.status, JSON.stringify(answer.body)).toBe(200);
  return answer.body.policy;
}

async function setEmail(who: Person, email: string) {
  await env.DB.prepare("UPDATE persons SET email = ?2 WHERE id = ?1").bind(who.sub, email).run();
  directory.addUser(who.sub, email);
}

async function auditActions(artifactId: string): Promise<string[]> {
  const rows = await env.DB.prepare("SELECT action FROM audit_events WHERE target_id = ? ORDER BY rowid")
    .bind(artifactId)
    .all<{ action: string }>();
  return rows.results.map((row) => row.action);
}

async function epoch(artifactId: string): Promise<number> {
  const row = await env.DB.prepare("SELECT grant_epoch FROM artifacts WHERE id = ?").bind(artifactId).first<{ grant_epoch: number }>();
  return row?.grant_epoch ?? -1;
}

/** An org with a team-owned artifact whose team admin is its owner. */
async function teamArtifact(): Promise<{ org: Org; artifact: ArtifactBody }> {
  const org = await fixture.organization();
  return { org, artifact: await artifactFor(org.teamAdmin, org.teamA) };
}

describe("grants", () => {
  it("shares with a person, a team and the organization; narrowing bumps the epoch and every change is audited", async () => {
    const { org, artifact } = await teamArtifact();
    const start = await epoch(artifact.id);
    // The member is in the org but not in team A: nothing until shared.
    expect((await view(org.member, artifact.id)).status).toBe(404);

    const shared = await grant(org.teamAdmin, artifact.id, "person", org.member.sub, "editor");
    expect(shared.status).toBe(200);
    expect(shared.body.artifact.grants).toContainEqual(
      expect.objectContaining({ principal_kind: "person", principal_id: org.member.sub, role: "editor" }),
    );
    expect(shared.body.artifact.visibility).toBe("shared");
    expect(await epoch(artifact.id)).toBe(start);
    expect((await view(org.member, artifact.id)).body.artifact.viewer_role).toBe("editor");

    // Same role again: no change, no audit row.
    await grant(org.teamAdmin, artifact.id, "person", org.member.sub, "editor");
    // Lowering is narrowing.
    expect((await grant(org.teamAdmin, artifact.id, "person", org.member.sub, "viewer")).status).toBe(200);
    expect(await epoch(artifact.id)).toBe(start + 1);
    expect((await view(org.member, artifact.id)).body.artifact.viewer_role).toBe("viewer");

    const team = await grant(org.teamAdmin, artifact.id, "team", org.teamB, "commenter");
    expect(team.status).toBe(200);
    const whole = await grant(org.teamAdmin, artifact.id, "organization", org.id, "viewer");
    expect(whole.body.artifact.visibility).toBe("organization");
    expect(whole.body.artifact.grants.find((g) => g.principal_kind === "organization")?.display_name).toBe("Acme");

    expect((await ungrant(org.teamAdmin, artifact.id, "person", org.member.sub)).status).toBe(200);
    expect(await epoch(artifact.id)).toBe(start + 2);
    // Removing a grant that is not there changes nothing.
    await ungrant(org.teamAdmin, artifact.id, "person", org.member.sub);
    expect(await epoch(artifact.id)).toBe(start + 2);

    expect(await auditActions(artifact.id)).toEqual([
      "artifact.create",
      "artifact.share",
      "artifact.role_change",
      "artifact.share",
      "artifact.share",
      "artifact.unshare",
    ]);
  });

  it("lets only the owner share", async () => {
    const { org, artifact } = await teamArtifact();
    await join(org, org.member, org.teamA);
    // A team member is an editor, not an owner: the same 404 as a stranger.
    const editor = await grant(org.member, artifact.id, "organization", org.id, "viewer");
    expect(editor.status).toBe(404);
    const stranger = await fixture.person("stranger");
    expect((await grant(stranger, artifact.id, "organization", org.id, "viewer")).status).toBe(404);
  });

  it("refuses principals outside the artifact's organization", async () => {
    const { org, artifact } = await teamArtifact();
    const other = await fixture.organization();
    const outsider = await fixture.person("outsider");
    expect((await grant(org.teamAdmin, artifact.id, "person", outsider.sub, "viewer")).body.error).toBe(
      "policy_people_outside_org",
    );
    expect((await grant(org.teamAdmin, artifact.id, "team", other.teamA, "viewer")).status).toBe(404);
    expect((await grant(org.teamAdmin, artifact.id, "organization", other.id, "viewer")).status).toBe(404);
    expect((await grant(org.teamAdmin, artifact.id, "person", "per_does_not_exist", "viewer")).status).toBe(404);
    expect((await grant(org.teamAdmin, artifact.id, "robot", org.member.sub, "viewer")).status).toBe(404);
    expect((await grant(org.teamAdmin, artifact.id, "person", org.member.sub, "owner")).status).toBe(400);
    expect(await count("artifact_grants", "artifact_id = ?", artifact.id)).toBe(0);
  });

  it("keeps sharing inside the audiences the organization allows", async () => {
    const { org, artifact } = await teamArtifact();
    await setPolicy(org, { artifact_audiences: ["people"] });
    expect((await grant(org.teamAdmin, artifact.id, "team", org.teamB, "viewer")).body.error).toBe("policy_audience_team");
    expect((await grant(org.teamAdmin, artifact.id, "organization", org.id, "viewer")).body.error).toBe(
      "policy_audience_organization",
    );
    expect((await grant(org.teamAdmin, artifact.id, "person", org.member.sub, "viewer")).status).toBe(200);
  });

  it("stops new sharing and publishing when the organization turns artifacts off, but still lets the owner narrow", async () => {
    const { org, artifact } = await teamArtifact();
    await grant(org.teamAdmin, artifact.id, "person", org.member.sub, "viewer");
    const before = (await view(org.teamAdmin, artifact.id)).body.artifact;
    await setPolicy(org, { artifacts: "off" });
    const off = await env.DB.prepare("SELECT policy_epoch FROM organizations WHERE id = ?").bind(org.id).first<{ policy_epoch: number }>();
    expect(off?.policy_epoch).toBeGreaterThan(1);
    expect((await grant(org.teamAdmin, artifact.id, "organization", org.id, "viewer")).body.error).toBe("policy_artifacts_off");
    // A new artifact cannot be made either.
    const pageId = newPageId();
    await pushPage(org.teamAdmin, pageId, org.teamA, [await wireUpdate(new Page().type("# Two"))]);
    const made = await send(org.teamAdmin, `/v1/pages/${pageId}/artifact`, "POST");
    expect(made.status).toBe(403);
    expect(made.body.error).toBe("policy_artifacts_off");
    // Removing access is always allowed.
    expect((await ungrant(org.teamAdmin, artifact.id, "person", org.member.sub)).status).toBe(200);
    expect(before.grants).toHaveLength(1);
  });

  it("refuses widening during a takedown and allows narrowing", async () => {
    const { org, artifact } = await teamArtifact();
    await grant(org.teamAdmin, artifact.id, "person", org.member.sub, "editor");
    await env.DB.prepare("UPDATE artifacts SET takedown_at = '2026-12-11T00:00:00.000Z', takedown_reason = 'test' WHERE id = ?")
      .bind(artifact.id)
      .run();
    expect((await grant(org.teamAdmin, artifact.id, "organization", org.id, "viewer")).body.error).toBe("takedown_active");
    expect((await grant(org.teamAdmin, artifact.id, "person", org.member.sub, "viewer")).status).toBe(200);
    expect((await ungrant(org.teamAdmin, artifact.id, "person", org.member.sub)).status).toBe(200);
  });
});

describe("public link", () => {
  it("is off by default inside an organization and opens when the policy allows it", async () => {
    const { org, artifact } = await teamArtifact();
    const refused = await send(org.teamAdmin, `/v1/artifacts/${artifact.id}`, "PATCH", { public_link_role: "viewer" });
    expect(refused.body.error).toBe("policy_audience_public_link");
    await setPolicy(org, { artifact_audiences: ["people", "team", "organization", "public_link"] });
    const on = await send(org.teamAdmin, `/v1/artifacts/${artifact.id}`, "PATCH", { public_link_role: "viewer" });
    expect(on.status).toBe(200);
    expect(on.body.artifact.visibility).toBe("public");
    expect(on.body.artifact.links.public_url).toMatch(/^https:\/\/pages\.test\/p\/pub_[A-Za-z0-9_-]{43}$/);
  });

  it("stores the token only hashed and sealed, resets it, and turns it off", async () => {
    const owner = await fixture.person("linker");
    const artifact = await artifactFor(owner);
    const start = await epoch(artifact.id);
    const on = await send(owner, `/v1/artifacts/${artifact.id}`, "PATCH", { public_link_role: "viewer" });
    const first = on.body.artifact.links.public_url ?? "";
    const token = first.split("/p/")[1] ?? "";
    expect(token).toMatch(/^pub_/);
    // Turning the link on widens: the epoch stays.
    expect(await epoch(artifact.id)).toBe(start);
    const row = await env.DB.prepare("SELECT public_token_hash, public_token_ciphertext, public_token_created_at FROM artifacts WHERE id = ?")
      .bind(artifact.id)
      .first<{ public_token_hash: string; public_token_ciphertext: string; public_token_created_at: string }>();
    expect(row?.public_token_hash).toBe(await tokenHash(token));
    expect(row?.public_token_ciphertext).toMatch(/^v1:k1:/);
    expect(row?.public_token_ciphertext).not.toContain(token);
    expect(row?.public_token_created_at).toBeTruthy();
    // A viewer never sees the link.
    const friend = await fixture.person("friend");
    await grant(owner, artifact.id, "person", friend.sub, "viewer");
    expect((await view(friend, artifact.id)).body.artifact.links.public_url).toBeNull();

    const reset = await send(owner, `/v1/artifacts/${artifact.id}/link:reset`, "POST");
    expect(reset.status).toBe(200);
    expect(reset.body.artifact.links.public_url).not.toBe(first);
    expect(await epoch(artifact.id)).toBe(start + 1);

    const off = await send(owner, `/v1/artifacts/${artifact.id}`, "PATCH", { public_link_role: null });
    expect(off.body.artifact.links.public_url).toBeNull();
    expect(off.body.artifact.public_link_role).toBeNull();
    expect(await epoch(artifact.id)).toBe(start + 2);
    expect((await send(owner, `/v1/artifacts/${artifact.id}/link:reset`, "POST")).body.error).toBe("public_link_off");
    const audits = await auditActions(artifact.id);
    expect(audits).toEqual(expect.arrayContaining(["artifact.link_create", "artifact.link_reset", "artifact.link_disable"]));
    // No token reached an audit row.
    const details = await env.DB.prepare("SELECT detail FROM audit_events WHERE target_id = ?").bind(artifact.id).all<{ detail: string }>();
    expect(details.results.some((d) => /pub_|ainv_[A-Za-z0-9_-]{43}/.test(d.detail))).toBe(false);
  });

  it("is cleared by unpublish, so a republish never brings an old link back", async () => {
    const owner = await fixture.person("unpub");
    const artifact = await artifactFor(owner);
    await send(owner, `/v1/artifacts/${artifact.id}`, "PATCH", { public_link_role: "viewer" });
    const done = await send(owner, `/v1/artifacts/${artifact.id}/unpublish`, "POST");
    expect(done.body.artifact.public_link_role).toBeNull();
    expect(await count("artifacts", "id = ? AND public_token_hash IS NULL", artifact.id)).toBe(1);
  });

  it("turns viewer history off as a narrowing change", async () => {
    const owner = await fixture.person("history");
    const artifact = await artifactFor(owner);
    const start = await epoch(artifact.id);
    expect((await send(owner, `/v1/artifacts/${artifact.id}`, "PATCH", { allow_viewer_history: true })).body.artifact.allow_viewer_history).toBe(true);
    expect(await epoch(artifact.id)).toBe(start);
    await send(owner, `/v1/artifacts/${artifact.id}`, "PATCH", { allow_viewer_history: false });
    expect(await epoch(artifact.id)).toBe(start + 1);
    expect((await send(owner, `/v1/artifacts/${artifact.id}`, "PATCH", { unknown: 1 })).status).toBe(400);
  });
});

describe("email invites", () => {
  it("grants an organization member directly instead of inviting them", async () => {
    const { org, artifact } = await teamArtifact();
    await setEmail(org.member, "Member@Acme.test");
    const made = await send(org.teamAdmin, `/v1/artifacts/${artifact.id}/invites`, "POST", { email: "member@acme.test", role: "commenter" });
    expect(made.status).toBe(200);
    expect(made.body.artifact.pending_invites).toEqual([]);
    expect(made.body.artifact.grants).toContainEqual(expect.objectContaining({ principal_id: org.member.sub, role: "commenter" }));
  });

  it("invites someone outside the organization only when the policy allows it", async () => {
    const { org, artifact } = await teamArtifact();
    const body = { email: "client@example.com", role: "viewer" };
    expect((await send(org.teamAdmin, `/v1/artifacts/${artifact.id}/invites`, "POST", body)).body.error).toBe(
      "policy_people_outside_org",
    );
    await setPolicy(org, { artifact_people_outside_org: true });
    const made = await send(org.teamAdmin, `/v1/artifacts/${artifact.id}/invites`, "POST", body);
    expect(made.status).toBe(201);
    const before = await epoch(artifact.id);
    const [invite] = made.body.artifact.pending_invites;
    expect(invite?.email).toBe("client@example.com");
    expect(invite?.invite_url).toMatch(/^https:\/\/pages\.test\/i\/ainv_[A-Za-z0-9_-]{43}$/);
    // The invitee is not made a member of the organization.
    const client = await fixture.person("client");
    await setEmail(client, "client@example.com");
    const token = invite?.invite_url?.split("/i/")[1] ?? "";
    const accepted = await send<{ artifact_id: string; role: string }>(client, "/v1/artifact-invites/accept", "POST", { token });
    expect(accepted.status).toBe(200);
    expect(accepted.body).toMatchObject({ artifact_id: artifact.id, role: "viewer" });
    expect(await epoch(artifact.id)).toBe(before + 1);
    expect((await view(client, artifact.id)).body.artifact.viewer_role).toBe("viewer");
    expect(await count("memberships m JOIN owners o ON o.id = m.owner_id", "m.person_id = ? AND o.org_id = ?", client.sub, org.id)).toBe(0);
    // Single use.
    expect((await send(client, "/v1/artifact-invites/accept", "POST", { token })).status).toBe(404);
    expect(await auditActions(artifact.id)).toEqual(expect.arrayContaining(["artifact.invite_create", "artifact.invite_accept"]));
  });

  it("answers the same 404 for a wrong, unverified, revoked, expired or made-up invite", async () => {
    const owner = await fixture.person("inviter");
    const artifact = await artifactFor(owner);
    const invite = async (email: string) => {
      const made = await send(owner, `/v1/artifacts/${artifact.id}/invites`, "POST", { email, role: "editor" });
      expect(made.status).toBe(201);
      const found = made.body.artifact.pending_invites.find((i) => i.email === email);
      return { id: found?.id ?? "", token: found?.invite_url?.split("/i/")[1] ?? "" };
    };
    const accept = (who: SignedIn, token: string) => send(who, "/v1/artifact-invites/accept", "POST", { token });

    const right = await invite("right@example.com");
    const wrong = await fixture.person("wrong");
    await setEmail(wrong, "wrong@example.com");
    expect((await accept(wrong, right.token)).status).toBe(404);

    const unverified = await fixture.person("unverified");
    await env.DB.prepare("UPDATE persons SET email = 'right@example.com' WHERE id = ?").bind(unverified.sub).run();
    directory.addUser(unverified.sub, "right@example.com", false);
    expect((await accept(unverified, right.token)).status).toBe(404);

    const revoked = await invite("gone@example.com");
    expect((await send(owner, `/v1/artifacts/${artifact.id}/invites/${revoked.id}`, "DELETE")).status).toBe(200);
    const gone = await fixture.person("gone");
    await setEmail(gone, "gone@example.com");
    expect((await accept(gone, revoked.token)).status).toBe(404);

    const late = await invite("late@example.com");
    await env.DB.prepare("UPDATE artifact_email_invites SET expires_at = '2020-01-01T00:00:00.000Z' WHERE id = ?").bind(late.id).run();
    const lateComer = await fixture.person("late");
    await setEmail(lateComer, "late@example.com");
    expect((await accept(lateComer, late.token)).status).toBe(404);

    expect((await accept(wrong, "ainv_" + "A".repeat(43))).status).toBe(404);
    expect((await accept(wrong, "not-a-token")).status).toBe(404);
    expect(await count("artifact_grants", "artifact_id = ?", artifact.id)).toBe(0);
    // Nothing stored in the clear.
    expect(await count("artifact_email_invites", "artifact_id = ? AND token_ciphertext LIKE '%ainv_%'", artifact.id)).toBe(0);
  });

  it("replaces an open invite to the same address", async () => {
    const owner = await fixture.person("again");
    const artifact = await artifactFor(owner);
    await send(owner, `/v1/artifacts/${artifact.id}/invites`, "POST", { email: "x@example.com", role: "viewer" });
    const second = await send(owner, `/v1/artifacts/${artifact.id}/invites`, "POST", { email: "x@example.com", role: "editor" });
    expect(second.body.artifact.pending_invites).toEqual([expect.objectContaining({ email: "x@example.com", role: "editor" })]);
    expect((await send(owner, `/v1/artifacts/${artifact.id}/invites`, "POST", { email: "nope", role: "viewer" })).status).toBe(400);
  });
});

describe("access requests", () => {
  it("lets a colleague ask, and the owner approve or deny", async () => {
    const { org, artifact } = await teamArtifact();
    const asked = await send<{ request: { id: string; status: string } }>(
      org.member,
      `/v1/artifacts/${artifact.id}/access-requests`,
      "POST",
      { role: "commenter", note: "for the review" },
    );
    expect(asked.status).toBe(202);
    // Asking twice keeps one pending request.
    const again = await send<{ request: { id: string } }>(org.member, `/v1/artifacts/${artifact.id}/access-requests`, "POST", {});
    expect(again.body.request.id).toBe(asked.body.request.id);
    const listed = await send<{ requests: AccessRequest[] }>(org.teamAdmin, `/v1/artifacts/${artifact.id}/access-requests`, "GET");
    expect(listed.body.requests).toEqual([expect.objectContaining({ person_id: org.member.sub, role: "commenter", note: "for the review" })]);
    // Only the owner decides.
    expect((await send(org.member, `/v1/artifacts/${artifact.id}/access-requests/${asked.body.request.id}:decide`, "POST", { decision: "approve" })).status).toBe(404);
    const approved = await send(org.teamAdmin, `/v1/artifacts/${artifact.id}/access-requests/${asked.body.request.id}:decide`, "POST", {
      decision: "approve",
    });
    expect(approved.status).toBe(200);
    expect(approved.body.artifact.access_requests).toEqual([]);
    expect((await view(org.member, artifact.id)).body.artifact.viewer_role).toBe("commenter");
    // Already in: nothing to ask for.
    expect((await send(org.member, `/v1/artifacts/${artifact.id}/access-requests`, "POST", {})).body.error).toBe("already_has_access");

    const admin2 = await fixture.person("asker");
    await join(org, admin2, org.ownerId);
    const second = await send<{ request: { id: string } }>(admin2, `/v1/artifacts/${artifact.id}/access-requests`, "POST", {});
    const denied = await send(org.teamAdmin, `/v1/artifacts/${artifact.id}/access-requests/${second.body.request.id}:decide`, "POST", {
      decision: "deny",
    });
    expect(denied.status).toBe(200);
    expect((await view(admin2, artifact.id)).status).toBe(404);
  });

  it("answers a stranger the same as an artifact that does not exist", async () => {
    const { artifact } = await teamArtifact();
    const stranger = await fixture.person("prober");
    const real = await send(stranger, `/v1/artifacts/${artifact.id}/access-requests`, "POST", {});
    const made_up = await send(stranger, `/v1/artifacts/art_${"Z".repeat(24)}/access-requests`, "POST", {});
    expect(real.status).toBe(404);
    expect(made_up.status).toBe(404);
    expect(real.body).toEqual(made_up.body);
    // A personal artifact has no colleagues to ask.
    const owner = await fixture.person("solo");
    const personal = await artifactFor(owner);
    expect((await send(stranger, `/v1/artifacts/${personal.id}/access-requests`, "POST", {})).status).toBe(404);
    expect(await count("artifact_access_requests", "requester_person_id = ?", stranger.sub)).toBe(0);
  });
});

describe("managed people", () => {
  it("governs a managed person's personal pages by the organization that manages them", async () => {
    const org = await fixture.organization();
    const managed = await fixture.person("managed");
    // Published before the organization took them over.
    const artifact = await artifactFor(managed);
    const link = () => send(managed, `/v1/artifacts/${artifact.id}`, "PATCH", { public_link_role: "viewer" });
    await env.DB.batch([
      env.DB.prepare("UPDATE persons SET managed_org_id = ?2 WHERE id = ?1").bind(managed.sub, org.id),
      env.DB.prepare("UPDATE owners SET org_id = ?2 WHERE id = ?1").bind(managed.ownerId, org.id),
    ]);
    // As enterprise sign-in does: the managed person joins the organization too.
    await join(org, managed, org.ownerId);
    expect((await link()).body.error).toBe("policy_audience_public_link");
    const outsider = await fixture.person("stranger2");
    expect((await grant(managed, artifact.id, "person", outsider.sub, "viewer")).body.error).toBe("policy_people_outside_org");
    const seen = (await view(managed, artifact.id)).body.artifact as ArtifactBody & { sharing_policy: unknown };
    expect(seen.sharing_policy).toEqual({ artifacts: "on", audiences: ["people", "team", "organization"], people_outside_org: false });
    // An ungoverned person may use every audience and sees no policy.
    const free = await fixture.person("free");
    const own = await artifactFor(free);
    expect((await send(free, `/v1/artifacts/${own.id}`, "PATCH", { public_link_role: "viewer" })).status).toBe(200);
    expect(((await view(free, own.id)).body.artifact as ArtifactBody & { sharing_policy: unknown }).sharing_policy).toBeNull();
  });
});

describe("policy and epochs", () => {
  it("reads a malformed stored artifact policy as its narrowest", async () => {
    const org = await fixture.organization();
    await env.DB.prepare(
      `UPDATE organizations SET policy = json_set(coalesce(policy, '{}'), '$.artifact_audiences', 'everyone',
         '$.artifacts', 'maybe', '$.artifact_agent_publish', 7) WHERE id = ?`,
    )
      .bind(org.id)
      .run();
    const read = await send<{ policy: Record<string, unknown> }>(org.owner, `/v1/organizations/${org.id}/policy`, "GET");
    expect(read.body.policy).toMatchObject({ artifact_audiences: [], artifacts: "off", artifact_agent_publish: "off" });
  });

  it("refuses a policy patch with an unknown audience", async () => {
    const org = await fixture.organization();
    const bad = await call(`/v1/organizations/${org.id}/policy`, {
      method: "PATCH",
      token: org.owner.token,
      device: org.owner.device,
      body: { artifact_audiences: ["people", "everyone"] },
    });
    expect(bad.status).toBe(400);
  });

  it("bumps a person's authz epoch when they leave a team", async () => {
    const { org } = await teamArtifact();
    await join(org, org.member, org.teamA);
    const before = await env.DB.prepare("SELECT authz_epoch FROM persons WHERE id = ?").bind(org.member.sub).first<{ authz_epoch: number }>();
    const removed = await call(`/v1/owners/${org.teamA}/members/${org.member.sub}`, {
      method: "DELETE",
      token: org.owner.token,
      device: org.owner.device,
    });
    expect(removed.status).toBe(200);
    const after = await env.DB.prepare("SELECT authz_epoch FROM persons WHERE id = ?").bind(org.member.sub).first<{ authz_epoch: number }>();
    expect(after?.authz_epoch).toBe((before?.authz_epoch ?? 0) + 1);
  });
});

describe("token sealing", () => {
  const keyA = btoa(String.fromCharCode(...new Uint8Array(32).fill(1)));
  const keyB = btoa(String.fromCharCode(...new Uint8Array(32).fill(2)));

  it("opens under the previous key after rotation and never for another artifact", async () => {
    const sealed = await sealToken({ ARTIFACT_TOKEN_KEY: keyA } as Env, "art_one", "pub_secret");
    expect(await openToken({ ARTIFACT_TOKEN_KEY: keyA } as Env, "art_one", sealed)).toBe("pub_secret");
    expect(await openToken({ ARTIFACT_TOKEN_KEY: keyB, ARTIFACT_TOKEN_KEY_PREV: keyA } as Env, "art_one", sealed)).toBe("pub_secret");
    expect(await openToken({ ARTIFACT_TOKEN_KEY: keyB } as Env, "art_one", sealed)).toBeNull();
    expect(await openToken({ ARTIFACT_TOKEN_KEY: keyA } as Env, "art_two", sealed)).toBeNull();
    expect(await openToken({ ARTIFACT_TOKEN_KEY: keyA } as Env, "art_one", "v1:k1:junk:junk")).toBeNull();
  });

  it("refuses to seal without a key", async () => {
    await expect(sealToken({} as Env, "art_one", "pub_secret")).rejects.toMatchObject({ status: 503, code: "artifacts_unavailable" });
  });
});
