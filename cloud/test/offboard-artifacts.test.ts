/**
 * A11 part 4: shared pages when someone leaves an organization. A managed
 * employee's shared pages move to the team or the organization, unshared ones
 * go to the bin, a guest keeps theirs, and a repeated delivery changes nothing
 * more. Checks from `testing/feat-artifacts.md` (A11 part 4 test plan).
 */
import { env, exports } from "cloudflare:workers";
import * as Y from "yjs";
import { runInDurableObject } from "cloudflare:test";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { artifactPurgeTags, room } from "../src/artifacts";
import { assetKey } from "../src/assets-presign";
import { sha256Hex } from "../src/bytes";
import type { Env } from "../src/env";
import { offboardArtifacts } from "../src/offboard-artifacts";
import { callJson, FakeWorkOS, makeKey, type SignedIn, type SigningKey } from "./helpers";
import { join, now, orgFixture, type Org, type Person } from "./org-fixture";
import { newPageId, Page, pushPage, wireUpdate } from "./pages-fixture";
import { deliver, eventId, WorkosDirectoryFake } from "./workos-fake";

let key: SigningKey;
const fixture = orgFixture(() => key);

beforeAll(async () => {
  key = await makeKey("offboard-artifacts-key");
});

beforeEach(() => {
  const workos = new FakeWorkOS();
  workos.publish("client_test_primary", key);
  workos.install();
  new WorkosDirectoryFake().install(workos);
});

afterEach(() => vi.restoreAllMocks());

const send = <T = Record<string, unknown>>(who: SignedIn, path: string, method: string, body?: unknown) =>
  callJson<T>(path, { method, token: who.token, device: who.device, body });

async function workosId(org: Org): Promise<string> {
  const found = await env.DB.prepare("SELECT workos_organization_id FROM organizations WHERE id = ?1")
    .bind(org.id)
    .first<{ workos_organization_id: string }>();
  if (!found?.workos_organization_id) throw new Error("no workos organization");
  return found.workos_organization_id;
}

/** Someone the organization manages, their own space inside it, in team A. */
async function employee(org: Org): Promise<Person> {
  const who = await fixture.person("employee");
  const answer = await deliver("organization_membership.created", {
    object: "organization_membership",
    id: fixture.next("om"),
    user_id: who.sub,
    organization_id: await workosId(org),
    status: "active",
    directory_managed: true,
  });
  expect(answer.status).toBe(200);
  const own = await env.DB.prepare("SELECT org_id FROM owners WHERE id = ?1").bind(who.ownerId).first<{ org_id: string }>();
  expect(own?.org_id).toBe(org.id);
  await join(org, who, org.teamA);
  return who;
}

/** A guest: in the organization, their own space outside it. */
async function guest(org: Org): Promise<Person> {
  const who = await fixture.person("guest");
  await join(org, who, org.ownerId);
  return who;
}

/** Leaves through AuthKit. Returns the event id, for a replay. */
async function leave(org: Org, who: Person, id = eventId()) {
  const answer = await deliver(
    "organization_membership.deleted",
    { id: fixture.next("om"), user_id: who.sub, organization_id: await workosId(org), status: "active" },
    { id },
  );
  expect(answer.status, JSON.stringify(answer.body)).toBe(200);
  return id;
}

/** A page with an artifact in `ownerId`, its text naming `text`. */
async function artifact(who: SignedIn, ownerId: string, text = "# Plan"): Promise<{ id: string; pageId: string }> {
  const pageId = newPageId();
  expect((await pushPage(who, pageId, ownerId, [await wireUpdate(new Page().type(text))])).status).toBe(200);
  const made = await send<{ artifact: { id: string } }>(who, `/v1/pages/${pageId}/artifact`, "POST");
  expect(made.status, JSON.stringify(made.body)).toBe(201);
  return { id: made.body.artifact.id, pageId };
}

async function grant(artifactId: string, kind: "person" | "team" | "organization", principal: string, by: string) {
  await env.DB.prepare(
    "INSERT INTO artifact_grants (artifact_id, principal_kind, principal_id, role, granted_by, granted_at) VALUES (?1, ?2, ?3, 'viewer', ?4, ?5)",
  )
    .bind(artifactId, kind, principal, by, now())
    .run();
}

async function invite(artifactId: string, by: string, email = `${fixture.next("friend")}@example.test`, expiresAt = new Date(Date.now() + 86_400_000).toISOString()) {
  const id = fixture.next("inv");
  await env.DB.prepare(
    `INSERT INTO artifact_email_invites (id, artifact_id, email_lower, role, token_hash, invited_by, expires_at, created_at)
     VALUES (?1, ?2, ?3, 'viewer', ?4, ?5, ?6, ?7)`,
  )
    .bind(id, artifactId, email, fixture.next("hash"), by, expiresAt, now())
    .run();
  return id;
}

async function revokedAt(inviteId: string) {
  return (await env.DB.prepare("SELECT revoked_at FROM artifact_email_invites WHERE id = ?1").bind(inviteId).first<{ revoked_at: string | null }>())?.revoked_at ?? null;
}

/** Publish one version of an artifact, as the app does. */
async function publish(who: SignedIn, artifactId: string, title: string) {
  const bytes = new TextEncoder().encode(JSON.stringify({ databases: [], features: [], images: [], markdown: `body ${title}`, schema: 1, title }));
  const hash = await sha256Hex(bytes);
  const response = await exports.default.fetch(
    new Request(`https://cloud.test/v1/artifacts/${artifactId}/versions/${hash}`, {
      method: "PUT",
      headers: {
        authorization: `Bearer ${who.token}`,
        "x-bridge-device": who.device,
        "content-type": "application/json",
        "x-bridge-room-seq": "1",
        "x-bridge-title": encodeURIComponent(title),
      },
      body: bytes,
    }),
  );
  expect(response.status).toBe(201);
  const current = await send(who, `/v1/artifacts/${artifactId}/current`, "POST", { hash, mode: "manual", expected_current_version: null });
  expect(current.status, JSON.stringify(current.body)).toBe(200);
  return bytes.length;
}

/** A committed image of `ownerId`, in D1 and R2. */
async function image(ownerId: string, by: string, label: string): Promise<{ sha: string; size: number }> {
  const bytes = new TextEncoder().encode(`image ${label} ${Math.random()}`);
  const sha = await sha256Hex(bytes);
  await env.PAGES_BUCKET.put(assetKey(ownerId, sha), bytes);
  await env.DB.prepare(
    "INSERT INTO owner_assets (owner_id, sha256, mime, size_bytes, status, uploaded_by, expires_at, created_at) VALUES (?1, ?2, 'image/png', ?3, 'committed', ?4, NULL, ?5)",
  )
    .bind(ownerId, sha, bytes.length, by, now())
    .run();
  return { sha, size: bytes.length };
}

async function row(id: string) {
  return env.DB.prepare("SELECT owner_id, deleted_at, grant_epoch FROM artifacts WHERE id = ?1")
    .bind(id)
    .first<{ owner_id: string; deleted_at: string | null; grant_epoch: number }>();
}

async function audits(id: string, action: string) {
  const { results } = await env.DB.prepare("SELECT detail FROM audit_events WHERE target_id = ?1 AND action = ?2")
    .bind(id, action)
    .all<{ detail: string }>();
  return results.map((result) => JSON.parse(result.detail) as Record<string, unknown>);
}

async function usage(ownerId: string) {
  return env.DB.prepare("SELECT artifact_count, asset_bytes FROM owner_usage WHERE owner_id = ?1")
    .bind(ownerId)
    .first<{ artifact_count: number; asset_bytes: number }>();
}

describe("a managed employee leaves", () => {
  it("moves a page shared with one team to that team, with its images and usage", async () => {
    const org = await fixture.organization();
    const ana = await employee(org);
    const named = await image(ana.ownerId, ana.sub, "named");
    const published = await image(ana.ownerId, ana.sub, "published");
    const unused = await image(ana.ownerId, ana.sub, "unused");
    const { id, pageId } = await artifact(ana, ana.ownerId, `# Plan ![chart](assets/${named.sha.slice(0, 16)}.png)`);
    await env.DB.prepare("INSERT INTO artifact_assets (artifact_id, sha256, owner_id, ref_count) VALUES (?1, ?2, ?3, 1)")
      .bind(id, published.sha, ana.ownerId)
      .run();
    await grant(id, "team", org.teamA, ana.sub);
    const teamBefore = (await usage(org.teamA))?.artifact_count ?? 0;
    const epoch = (await row(id))?.grant_epoch ?? 0;

    await leave(org, ana);

    const after = await row(id);
    expect(after?.owner_id).toBe(org.teamA);
    expect(after?.deleted_at).toBeNull();
    expect(after?.grant_epoch).toBeGreaterThan(epoch);
    expect((await env.DB.prepare("SELECT owner_id FROM cloud_pages WHERE page_id = ?1").bind(pageId).first())?.owner_id).toBe(org.teamA);
    expect(await room(env, pageId).ownerUsage(org.teamA, id)).not.toBeNull();
    expect(await room(env, pageId).ownerUsage(ana.ownerId, id)).toBeNull();
    for (const kept of [named, published]) {
      expect(await env.PAGES_BUCKET.head(assetKey(org.teamA, kept.sha)), kept.sha).not.toBeNull();
      expect(
        await env.DB.prepare("SELECT status FROM owner_assets WHERE owner_id = ?1 AND sha256 = ?2").bind(org.teamA, kept.sha).first(),
      ).toEqual({ status: "committed" });
    }
    expect(await env.PAGES_BUCKET.head(assetKey(org.teamA, unused.sha))).toBeNull();
    expect(
      (await env.DB.prepare("SELECT owner_id FROM artifact_assets WHERE artifact_id = ?1").bind(id).first())?.owner_id,
    ).toBe(org.teamA);
    expect((await usage(org.teamA))?.artifact_count).toBe(teamBefore + 1);
    expect((await usage(org.teamA))?.asset_bytes).toBeGreaterThanOrEqual(named.size + published.size);
    expect((await usage(ana.ownerId))?.artifact_count ?? 0).toBe(0);
    const moved = await audits(id, "artifact.transfer");
    expect(moved).toHaveLength(1);
    expect(moved[0]).toMatchObject({ from_owner_id: ana.ownerId, to_owner_id: org.teamA, person_id: ana.sub, page_id: pageId });
  });

  it("promotes a pending upload of the same image on the team, and counts its bytes once", async () => {
    const org = await fixture.organization();
    const ana = await employee(org);
    const pic = await image(ana.ownerId, ana.sub, "pic");
    await env.DB.prepare(
      "INSERT INTO owner_assets (owner_id, sha256, mime, size_bytes, status, uploaded_by, expires_at, created_at) VALUES (?1, ?2, 'image/png', ?3, 'pending', ?4, ?5, ?5)",
    )
      .bind(org.teamA, pic.sha, pic.size, org.teamAdmin.sub, now())
      .run();
    await env.DB.prepare("INSERT INTO r2_gc_queue (r2_key, owner_id, kind, size_bytes, not_before_at, created_at) VALUES (?1, ?2, 'asset', ?3, ?4, ?4)")
      .bind(assetKey(org.teamA, pic.sha), org.teamA, pic.size, now())
      .run();
    const { id } = await artifact(ana, ana.ownerId, `# Plan ![p](assets/${pic.sha.slice(0, 16)}.png)`);
    await grant(id, "team", org.teamA, ana.sub);
    const before = (await usage(org.teamA))?.asset_bytes ?? 0;

    await leave(org, ana);

    expect((await row(id))?.owner_id).toBe(org.teamA);
    expect(
      await env.DB.prepare("SELECT status, expires_at FROM owner_assets WHERE owner_id = ?1 AND sha256 = ?2").bind(org.teamA, pic.sha).first(),
    ).toEqual({ status: "committed", expires_at: null });
    expect(await env.PAGES_BUCKET.head(assetKey(org.teamA, pic.sha))).not.toBeNull();
    expect(await env.DB.prepare("SELECT 1 FROM r2_gc_queue WHERE r2_key = ?1").bind(assetKey(org.teamA, pic.sha)).first()).toBeNull();
    expect((await usage(org.teamA))?.asset_bytes).toBe(before + pic.size);
  });

  it("moves a page whose image object is missing, and leaves that image's row where it was", async () => {
    const org = await fixture.organization();
    const ana = await employee(org);
    const lost = await image(ana.ownerId, ana.sub, "lost");
    await env.PAGES_BUCKET.delete(assetKey(ana.ownerId, lost.sha));
    const { id } = await artifact(ana, ana.ownerId);
    await env.DB.prepare("INSERT INTO artifact_assets (artifact_id, sha256, owner_id, ref_count) VALUES (?1, ?2, ?3, 1)")
      .bind(id, lost.sha, ana.ownerId)
      .run();
    await grant(id, "team", org.teamA, ana.sub);

    await leave(org, ana);

    expect((await row(id))?.owner_id).toBe(org.teamA);
    expect(await env.DB.prepare("SELECT 1 FROM owner_assets WHERE owner_id = ?1 AND sha256 = ?2").bind(org.teamA, lost.sha).first()).toBeNull();
    expect(
      (await env.DB.prepare("SELECT owner_id FROM artifact_assets WHERE artifact_id = ?1").bind(id).first())?.owner_id,
    ).toBe(ana.ownerId);
  });

  it("gives a page made before the person was managed the organization's org_id", async () => {
    const org = await fixture.organization();
    const ana = await fixture.person("early");
    const own = await artifact(ana, ana.ownerId);
    expect((await env.DB.prepare("SELECT org_id FROM artifacts WHERE id = ?1").bind(own.id).first())?.org_id).toBeNull();
    const made = await deliver("organization_membership.created", {
      object: "organization_membership",
      id: fixture.next("om"),
      user_id: ana.sub,
      organization_id: await workosId(org),
      status: "active",
      directory_managed: true,
    });
    expect(made.status).toBe(200);
    await join(org, ana, org.teamA);
    await grant(own.id, "team", org.teamA, ana.sub);

    await leave(org, ana);

    expect(await env.DB.prepare("SELECT owner_id, org_id FROM artifacts WHERE id = ?1").bind(own.id).first()).toEqual({
      owner_id: org.teamA,
      org_id: org.id,
    });
    expect((await env.DB.prepare("SELECT org_id FROM cloud_pages WHERE page_id = ?1").bind(own.pageId).first())?.org_id).toBe(org.id);
    expect(await runInDurableObject(room(env, own.pageId), (_instance, state) =>
      state.storage.sql.exec<{ value: string }>("SELECT value FROM meta WHERE key = 'org_id'").one().value,
    )).toBe(org.id);
  });

  it("cancels open agent dispatches on a moved page, and a repeated move reports nothing moved", async () => {
    const org = await fixture.organization();
    const ana = await employee(org);
    const own = await artifact(ana, ana.ownerId);
    await grant(own.id, "team", org.teamA, ana.sub);
    const at = now();
    await runInDurableObject(room(env, own.pageId), (_instance, state) => {
      state.storage.sql.exec(
        "INSERT INTO comments (id, thread_id, body, author_person_id, actor, created_at, updated_at) VALUES ('c1', 'c1', 'ask', ?1, 'person', ?2, ?2)",
        ana.sub,
        at,
      );
      state.storage.sql.exec(
        "INSERT INTO agent_dispatches (id, thread_id, comment_id, requested_by_person_id, status, created_at, updated_at) VALUES ('d1', 'c1', 'c1', ?1, 'queued', ?2, ?2), ('d2', 'c1', 'c1', ?1, 'replied', ?2, ?2)",
        ana.sub,
        at,
      );
    });

    await leave(org, ana);

    const statuses = await runInDurableObject(room(env, own.pageId), (_instance, state) =>
      state.storage.sql.exec<{ id: string; status: string }>("SELECT id, status FROM agent_dispatches ORDER BY id").toArray(),
    );
    expect(statuses).toEqual([{ id: "d1", status: "canceled" }, { id: "d2", status: "replied" }]);
    expect(await room(env, own.pageId).transferOwner(ana.ownerId, org.teamA, org.id)).toBe(false);
  });

  it("finds images in a note with map roots beside its body, and moves its published bundle bytes", async () => {
    const org = await fixture.organization();
    const ana = await employee(org);
    const pic = await image(ana.ownerId, ana.sub, "pic");
    const doc = new Y.Doc();
    doc.getMap("props").set("title", "Plan");
    doc.getMap("values").set("row", "x");
    doc.getText("body").insert(0, `# Plan ![p](assets/${pic.sha.slice(0, 16)}.png)`);
    const pageId = newPageId();
    expect((await pushPage(ana, pageId, ana.ownerId, [await wireUpdate(Y.encodeStateAsUpdate(doc))])).status).toBe(200);
    const made = await send<{ artifact: { id: string } }>(ana, `/v1/pages/${pageId}/artifact`, "POST");
    expect(made.status).toBe(201);
    const id = made.body.artifact.id;
    const bundle = await publish(ana, id, "Plan");
    await grant(id, "team", org.teamA, ana.sub);
    const before = await env.DB.prepare("SELECT bundle_bytes FROM owner_usage WHERE owner_id = ?1").bind(org.teamA).first<{ bundle_bytes: number }>();

    await leave(org, ana);

    expect((await row(id))?.owner_id).toBe(org.teamA);
    expect(await env.PAGES_BUCKET.head(assetKey(org.teamA, pic.sha))).not.toBeNull();
    const after = await env.DB.prepare("SELECT bundle_bytes FROM owner_usage WHERE owner_id = ?1").bind(org.teamA).first<{ bundle_bytes: number }>();
    expect((after?.bundle_bytes ?? 0) - (before?.bundle_bytes ?? 0)).toBe(bundle);
  });

  it("moves a page shared with the organization, or with two teams, to the organization's owner", async () => {
    const org = await fixture.organization();
    const ana = await employee(org);
    const toOrg = await artifact(ana, ana.ownerId);
    await grant(toOrg.id, "organization", org.id, ana.sub);
    const twoTeams = await artifact(ana, ana.ownerId);
    await grant(twoTeams.id, "team", org.teamA, ana.sub);
    await grant(twoTeams.id, "team", org.teamB, ana.sub);

    await leave(org, ana);

    const orgOwner = org.ownerId;
    expect((await row(toOrg.id))?.owner_id).toBe(orgOwner);
    expect((await row(twoTeams.id))?.owner_id).toBe(orgOwner);
    expect(await room(env, twoTeams.pageId).ownerUsage(orgOwner, twoTeams.id)).not.toBeNull();
  });

  it("puts a page shared with neither a team nor the organization in the bin", async () => {
    const org = await fixture.organization();
    const ana = await employee(org);
    const stranger = await fixture.person("stranger");
    const { id } = await artifact(ana, ana.ownerId);
    await grant(id, "person", stranger.sub, ana.sub);

    await leave(org, ana);

    const after = await row(id);
    expect(after?.owner_id).toBe(ana.ownerId);
    expect(after?.deleted_at).not.toBeNull();
    const deleted = await audits(id, "artifact.delete");
    expect(deleted).toHaveLength(1);
    expect(deleted[0]).toMatchObject({ source: "offboard", person_id: ana.sub });
    expect(await audits(id, "artifact.transfer")).toEqual([]);
  });

  it("changes nothing more when the same event arrives again", async () => {
    const org = await fixture.organization();
    const ana = await employee(org);
    const { id } = await artifact(ana, ana.ownerId);
    await grant(id, "team", org.teamA, ana.sub);
    const event = await leave(org, ana);
    const epoch = (await row(id))?.grant_epoch;
    const count = (await usage(org.teamA))?.artifact_count;

    const again = await deliver(
      "organization_membership.deleted",
      { id: fixture.next("om"), user_id: ana.sub, organization_id: await workosId(org), status: "active" },
      { id: event },
    );

    expect(again).toEqual({ status: 200, body: { received: true, duplicate: true } });
    expect((await row(id))?.grant_epoch).toBe(epoch);
    expect((await usage(org.teamA))?.artifact_count).toBe(count);
    expect(await audits(id, "artifact.transfer")).toHaveLength(1);
  });
});

describe("anyone who leaves", () => {
  it("loses their person grants and their open invites on the organization's pages", async () => {
    const org = await fixture.organization();
    const ben = await guest(org);
    const team = await artifact(org.teamAdmin, org.teamA);
    await grant(team.id, "person", ben.sub, org.teamAdmin.sub);
    const inviteId = fixture.next("inv");
    await env.DB.prepare(
      `INSERT INTO artifact_email_invites (id, artifact_id, email_lower, role, token_hash, invited_by, expires_at, created_at)
       VALUES (?1, ?2, 'friend@example.test', 'viewer', ?3, ?4, ?5, ?6)`,
    )
      .bind(inviteId, team.id, fixture.next("hash"), ben.sub, new Date(Date.now() + 86_400_000).toISOString(), now())
      .run();
    const epoch = (await row(team.id))?.grant_epoch ?? 0;

    await leave(org, ben);

    expect(
      await env.DB.prepare("SELECT 1 FROM artifact_grants WHERE artifact_id = ?1 AND principal_id = ?2").bind(team.id, ben.sub).first(),
    ).toBeNull();
    expect((await row(team.id))?.grant_epoch).toBeGreaterThan(epoch);
    expect((await row(team.id))?.owner_id).toBe(org.teamA);
    expect(
      (await env.DB.prepare("SELECT revoked_at FROM artifact_email_invites WHERE id = ?1").bind(inviteId).first())?.revoked_at,
    ).not.toBeNull();
    expect(await audits(team.id, "artifact.unshare")).toHaveLength(1);
    expect(await audits(team.id, "artifact.invite_revoke")).toHaveLength(1);
  });

  it("revokes an open invite waiting for their verified email, and leaves expired invites and deleted pages alone", async () => {
    const org = await fixture.organization();
    const ben = await guest(org);
    const email = `${ben.sub}@example.test`;
    await env.DB.prepare("UPDATE persons SET verified_email = ?2 WHERE id = ?1").bind(ben.sub, email).run();
    const live = await artifact(org.teamAdmin, org.teamA);
    const toThem = await invite(live.id, org.teamAdmin.sub, email);
    const expired = await invite(live.id, ben.sub, undefined, new Date(Date.now() - 60_000).toISOString());
    const gone = await artifact(org.teamAdmin, org.teamA);
    await grant(gone.id, "person", ben.sub, org.teamAdmin.sub);
    await env.DB.prepare("UPDATE artifacts SET deleted_at = ?2 WHERE id = ?1").bind(gone.id, now()).run();

    await leave(org, ben);

    expect(await revokedAt(toThem)).not.toBeNull();
    expect(await revokedAt(expired)).toBeNull();
    expect(await audits(live.id, "artifact.invite_revoke")).toHaveLength(1);
    expect(await audits(gone.id, "artifact.unshare")).toEqual([]);
  });

  it("removes grants and invites well past one batch of 100 statements, each with its own audit row", async () => {
    const org = await fixture.organization();
    const ben = await guest(org);
    const pages = [];
    for (let i = 0; i < 3; i += 1) pages.push(await artifact(org.teamAdmin, org.teamA));
    for (const page of pages) await grant(page.id, "person", ben.sub, org.teamAdmin.sub);
    const invites = [];
    for (let i = 0; i < 120; i += 1) invites.push(await invite(pages[i % 3]!.id, ben.sub));

    await leave(org, ben);

    expect(
      (await env.DB.prepare("SELECT count(*) AS n FROM artifact_grants WHERE principal_id = ?1").bind(ben.sub).first<{ n: number }>())?.n,
    ).toBe(0);
    expect(
      (await env.DB.prepare(
        "SELECT count(*) AS n FROM artifact_email_invites WHERE invited_by = ?1 AND revoked_at IS NULL",
      ).bind(ben.sub).first<{ n: number }>())?.n,
    ).toBe(0);
    let revokes = 0;
    for (const page of pages) {
      expect(await audits(page.id, "artifact.unshare")).toHaveLength(1);
      revokes += (await audits(page.id, "artifact.invite_revoke")).length;
    }
    expect(revokes).toBe(120);
  });
});

describe("removal without WorkOS", () => {
  it("offboards someone an admin removes, and someone who leaves on their own", async () => {
    const org = await fixture.organization();
    const ben = await guest(org);
    const cat = await guest(org);
    const own = await artifact(ben, ben.ownerId);
    await grant(own.id, "organization", org.id, ben.sub);
    const team = await artifact(org.teamAdmin, org.teamA);
    await grant(team.id, "person", cat.sub, org.teamAdmin.sub);

    expect((await send(org.owner, `/v1/owners/${org.ownerId}/members/${ben.sub}`, "DELETE")).status).toBe(200);
    expect((await send(cat, `/v1/owners/${org.ownerId}/leave`, "POST")).status).toBe(200);

    expect(await env.DB.prepare("SELECT 1 FROM artifact_grants WHERE artifact_id = ?1").bind(own.id).first()).toBeNull();
    expect((await row(own.id))?.owner_id).toBe(ben.ownerId);
    expect(await env.DB.prepare("SELECT 1 FROM artifact_grants WHERE artifact_id = ?1 AND principal_id = ?2").bind(team.id, cat.sub).first()).toBeNull();
    expect(await audits(team.id, "artifact.unshare")).toHaveLength(1);
  });
});

describe("a repeated delivery", () => {
  it("keeps a grant, invite and share made after the person came back", async () => {
    const org = await fixture.organization();
    const ben = await guest(org);
    const team = await artifact(org.teamAdmin, org.teamA);
    const own = await artifact(ben, ben.ownerId);
    const event = await leave(org, ben);
    await join(org, ben, org.ownerId);
    const later = new Date(Date.now() + 1_000).toISOString();
    await env.DB.prepare(
      "INSERT INTO artifact_grants (artifact_id, principal_kind, principal_id, role, granted_by, granted_at) VALUES (?1, 'person', ?2, 'viewer', ?3, ?4), (?5, 'organization', ?6, 'viewer', ?2, ?4)",
    )
      .bind(team.id, ben.sub, org.teamAdmin.sub, later, own.id, org.id)
      .run();
    const sent = await invite(team.id, ben.sub);
    await env.DB.prepare("UPDATE artifact_email_invites SET created_at = ?2 WHERE id = ?1").bind(sent, later).run();

    const again = await deliver(
      "organization_membership.deleted",
      { id: fixture.next("om"), user_id: ben.sub, organization_id: await workosId(org), status: "active" },
      { id: event },
    );

    expect(again.body).toMatchObject({ duplicate: true });
    const { results } = await env.DB.prepare("SELECT artifact_id, principal_kind FROM artifact_grants WHERE artifact_id IN (?1, ?2)")
      .bind(team.id, own.id)
      .all();
    expect(results).toHaveLength(2);
    expect(await revokedAt(sent)).toBeNull();
  });
});

describe("a failed first run", () => {
  it("is finished by the retry: purges, live rechecks and the room move all happen", async () => {
    const org = await fixture.organization();
    const ana = await employee(org);
    const teamPage = await artifact(org.teamAdmin, org.teamA);
    await grant(teamPage.id, "person", ana.sub, org.teamAdmin.sub);
    const pic = await image(ana.ownerId, ana.sub, "pic");
    const own = await artifact(ana, ana.ownerId, `# Mine ![p](assets/${pic.sha.slice(0, 16)}.png)`);
    await grant(own.id, "team", org.teamA, ana.sub);
    const target = { orgId: org.id, personId: ana.sub, managed: true, ownerIds: [ana.ownerId], at: now() };
    const bucket = env.PAGES_BUCKET;
    const failing = {
      ...env,
      PAGES_BUCKET: {
        get: (key: string) => bucket.get(key),
        head: (key: string) => bucket.head(key),
        put: async () => {
          throw new Error("r2 down");
        },
      },
    } as unknown as Env;

    await expect(offboardArtifacts(failing, target)).rejects.toThrow("r2 down");
    expect((await row(own.id))?.owner_id).toBe(ana.ownerId);

    const tags: string[] = [];
    const recording = { ...env, PAGES_PURGE: { enqueueTags: async (sent: string[]) => void tags.push(...sent) } } as unknown as Env;
    await offboardArtifacts(recording, target);

    expect(tags).toEqual(expect.arrayContaining([...artifactPurgeTags({ id: teamPage.id, public_token_hash: null }), `u:${ana.sub}`]));
    expect((await row(own.id))?.owner_id).toBe(org.teamA);
    expect(await room(env, own.pageId).ownerUsage(org.teamA, own.id)).not.toBeNull();
    expect(tags).toEqual(expect.arrayContaining(artifactPurgeTags({ id: own.id, public_token_hash: null })));
  });
});

describe("a move racing other changes", () => {
  /** An env whose first R2 put runs `during` first, like a change landing mid-move. */
  function racing(during: () => Promise<void>): Env {
    const bucket = env.PAGES_BUCKET;
    let fired = false;
    return {
      ...env,
      PAGES_BUCKET: {
        get: (key: string) => bucket.get(key),
        head: (key: string) => bucket.head(key),
        delete: (key: string) => bucket.delete(key),
        put: async (key: string, value: ReadableStream, options?: R2PutOptions) => {
          if (!fired) {
            fired = true;
            await during();
          }
          return bucket.put(key, value, options);
        },
      },
    } as unknown as Env;
  }

  it("copies an image a teammate published mid-move before flipping the owner", async () => {
    const org = await fixture.organization();
    const ana = await employee(org);
    const first = await image(ana.ownerId, ana.sub, "first");
    const late = await image(ana.ownerId, ana.sub, "late");
    const own = await artifact(ana, ana.ownerId, `# Mine ![p](assets/${first.sha.slice(0, 16)}.png)`);
    await grant(own.id, "team", org.teamA, ana.sub);
    const target = { orgId: org.id, personId: ana.sub, managed: true, ownerIds: [ana.ownerId], at: now() };

    await offboardArtifacts(
      racing(async () => {
        await env.DB.prepare("INSERT INTO artifact_assets (artifact_id, sha256, owner_id, ref_count) VALUES (?1, ?2, ?3, 1)")
          .bind(own.id, late.sha, ana.ownerId)
          .run();
      }),
      target,
    );

    expect((await row(own.id))?.owner_id).toBe(org.teamA);
    for (const pic of [first, late]) {
      expect(await env.PAGES_BUCKET.head(assetKey(org.teamA, pic.sha)), pic.sha).not.toBeNull();
    }
    expect(await audits(own.id, "artifact.transfer")).toHaveLength(1);
  });

  it("never hands a page to a team deleted mid-move", async () => {
    const org = await fixture.organization();
    const ana = await employee(org);
    const pic = await image(ana.ownerId, ana.sub, "pic");
    const own = await artifact(ana, ana.ownerId, `# Mine ![p](assets/${pic.sha.slice(0, 16)}.png)`);
    await grant(own.id, "team", org.teamB, ana.sub);
    const target = { orgId: org.id, personId: ana.sub, managed: true, ownerIds: [ana.ownerId], at: now() };

    await offboardArtifacts(
      racing(async () => {
        await env.DB.prepare("UPDATE owners SET deleted_at = ?2 WHERE id = ?1").bind(org.teamB, now()).run();
      }),
      target,
    );

    const after = await row(own.id);
    expect(after?.owner_id).not.toBe(org.teamB);
    expect(after?.deleted_at).not.toBeNull();
    expect(await audits(own.id, "artifact.transfer")).toEqual([]);
  });
});

describe("a guest leaves", () => {
  it("keeps their own page and drops only the share with the organization", async () => {
    const org = await fixture.organization();
    const ben = await guest(org);
    const friend = await fixture.person("friend");
    const { id } = await artifact(ben, ben.ownerId);
    await grant(id, "organization", org.id, ben.sub);
    await grant(id, "team", org.teamA, ben.sub);
    await grant(id, "person", friend.sub, ben.sub);

    await leave(org, ben);

    const after = await row(id);
    expect(after?.owner_id).toBe(ben.ownerId);
    expect(after?.deleted_at).toBeNull();
    const { results } = await env.DB.prepare("SELECT principal_kind, principal_id FROM artifact_grants WHERE artifact_id = ?1")
      .bind(id)
      .all();
    expect(results).toEqual([{ principal_kind: "person", principal_id: friend.sub }]);
    expect(await audits(id, "artifact.transfer")).toEqual([]);
  });

  it("names the team it unshared in the audit row, not the organization", async () => {
    const org = await fixture.organization();
    const ben = await guest(org);
    const { id } = await artifact(ben, ben.ownerId);
    await grant(id, "team", org.teamA, ben.sub);
    await grant(id, "team", org.teamB, ben.sub);

    await leave(org, ben);

    const rows = (await audits(id, "artifact.unshare")).map((detail) => [detail.principal_kind, detail.principal_id]);
    expect(rows.toSorted()).toEqual([["team", org.teamA], ["team", org.teamB]].toSorted());
  });
});
