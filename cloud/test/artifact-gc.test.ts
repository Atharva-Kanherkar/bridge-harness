/**
 * A11 part 3: artifact retention and the hourly collector. Checks from
 * `testing/feat-artifacts.md` (A11 part 3 test plan).
 */
import { env, exports } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { sha256Hex } from "../src/bytes";
import { GC_LIMITS, nextTry, runArtifactGc } from "../src/gc";
import { softDeleteArtifact } from "../src/org-artifacts";
import type { ArtifactRow } from "../src/artifacts";
import { callJson, FakeWorkOS, makeKey, type SignedIn, type SigningKey } from "./helpers";
import { orgFixture, type Org } from "./org-fixture";
import { newPageId, Page, pullPage, pushPage, wireUpdate } from "./pages-fixture";
import { WorkosDirectoryFake } from "./workos-fake";

let signingKey: SigningKey;
const fixture = orgFixture(() => signingKey);
const DAY = 24 * 60 * 60 * 1000;

beforeAll(async () => {
  signingKey = await makeKey("artifact-gc-key");
});

beforeEach(() => {
  const workos = new FakeWorkOS();
  workos.publish("client_test_primary", signingKey);
  workos.install();
  new WorkosDirectoryFake().install(workos);
});

afterEach(() => vi.restoreAllMocks());

const send = <T = Record<string, unknown>>(who: SignedIn, path: string, method: string, body?: unknown) =>
  callJson<T>(path, { method, token: who.token, device: who.device, body });

const setPolicy = (who: SignedIn, org: Org, patch: Record<string, unknown>) => send<{ policy: Record<string, unknown>; error?: string }>(who, `/v1/organizations/${org.id}/policy`, "PATCH", patch);

async function publish(who: SignedIn, artifactId: string, title: string) {
  const bytes = new TextEncoder().encode(JSON.stringify({ databases: [], features: [], images: [], markdown: `body ${title} ${Math.random()}`, schema: 1, title }));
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
  return hash;
}

/** A published artifact on a fresh page of `owner`, by `who`. */
async function artifactOn(who: SignedIn, owner: string, title: string): Promise<{ id: string; pageId: string; hash: string }> {
  const pageId = newPageId();
  expect((await pushPage(who, pageId, owner, [await wireUpdate(new Page().type(`# ${title}`))])).status).toBe(200);
  const made = await send<{ artifact: { id: string } }>(who, `/v1/pages/${pageId}/artifact`, "POST");
  expect(made.status, JSON.stringify(made.body)).toBe(201);
  const hash = await publish(who, made.body.artifact.id, title);
  return { id: made.body.artifact.id, pageId, hash };
}

/** The member's own space, governed by the organization as a managed person's is. */
async function managedSpace(org: Org): Promise<string> {
  await env.DB.prepare("UPDATE owners SET org_id = ?2 WHERE id = ?1").bind(org.member.ownerId, org.id).run();
  return org.member.ownerId;
}

async function age(id: string, days: number, now = Date.now()) {
  const at = new Date(now - days * DAY).toISOString();
  await env.DB.prepare("UPDATE artifacts SET last_published_at = ?2, updated_at = ?2, created_at = ?2 WHERE id = ?1").bind(id, at).run();
}

const row = (id: string) => env.DB.prepare("SELECT * FROM artifacts WHERE id = ?1").bind(id).first<Record<string, unknown>>();
const audits = (id: string, action: string) =>
  env.DB.prepare("SELECT actor_person_id, detail FROM audit_events WHERE target_id = ?1 AND action = ?2").bind(id, action).all<{ actor_person_id: string | null; detail: string }>();
const usage = (owner: string) => env.DB.prepare("SELECT * FROM owner_usage WHERE owner_id = ?1").bind(owner).first<{ artifact_count: number; asset_bytes: number; bundle_bytes: number }>();

describe("retention policy", () => {
  it("defaults to keep forever and takes null or 7 to 3650 whole days", async () => {
    const org = await fixture.organization();
    const read = await send<{ policy: Record<string, unknown> }>(org.owner, `/v1/organizations/${org.id}/policy`, "GET");
    expect(read.body.policy).toMatchObject({ artifact_retention_days_private: null, artifact_retention_days_shared: null });
    for (const bad of [6, 3651, 7.5, "30", true]) {
      const answer = await setPolicy(org.owner, org, { artifact_retention_days_private: bad });
      expect(answer.status, String(bad)).toBe(400);
    }
    expect((await setPolicy(org.owner, org, { artifact_retention_days_private: 7, artifact_retention_days_shared: 3650 })).body.policy).toMatchObject({
      artifact_retention_days_private: 7,
      artifact_retention_days_shared: 3650,
    });
    expect((await setPolicy(org.owner, org, { artifact_retention_days_private: null })).body.policy).toMatchObject({ artifact_retention_days_private: null });
  });

  it("lets an admin lengthen retention, but only the owner sets or shortens it", async () => {
    const org = await fixture.organization();
    expect((await setPolicy(org.admin, org, { artifact_retention_days_shared: 90 })).status).toBe(403);
    expect((await setPolicy(org.owner, org, { artifact_retention_days_shared: 90 })).status).toBe(200);
    expect((await setPolicy(org.admin, org, { artifact_retention_days_shared: 30 })).status).toBe(403);
    expect((await setPolicy(org.admin, org, { artifact_retention_days_shared: 365 })).status).toBe(200);
    expect((await setPolicy(org.admin, org, { artifact_retention_days_shared: null })).status).toBe(200);
  });

  it("reads a stored value out of range as keep forever, and does not move the policy epoch", async () => {
    const org = await fixture.organization();
    const before = await env.DB.prepare("SELECT policy_epoch FROM organizations WHERE id = ?1").bind(org.id).first<{ policy_epoch: number }>();
    expect((await setPolicy(org.owner, org, { artifact_retention_days_private: 30 })).status).toBe(200);
    const after = await env.DB.prepare("SELECT policy_epoch FROM organizations WHERE id = ?1").bind(org.id).first<{ policy_epoch: number }>();
    expect(after?.policy_epoch).toBe(before?.policy_epoch);
    await env.DB.prepare("UPDATE organizations SET policy = json_set(policy, '$.artifact_retention_days_private', 2) WHERE id = ?1").bind(org.id).run();
    const read = await send<{ policy: Record<string, unknown> }>(org.owner, `/v1/organizations/${org.id}/policy`, "GET");
    expect(read.body.policy.artifact_retention_days_private).toBeNull();
  });
});

describe("expire", () => {
  it("expires each class past its own days, once, and leaves the rest", async () => {
    const org = await fixture.organization();
    const mine = await managedSpace(org);
    const oldPrivate = await artifactOn(org.member, mine, "Old private");
    const newPrivate = await artifactOn(org.member, mine, "New private");
    const oldTeam = await artifactOn(org.teamAdmin, org.teamA, "Old team");
    const youngTeam = await artifactOn(org.teamAdmin, org.teamA, "Young team");
    await age(oldPrivate.id, 8);
    await age(newPrivate.id, 6);
    await age(oldTeam.id, 31);
    await age(youngTeam.id, 20);
    expect((await setPolicy(org.owner, org, { artifact_retention_days_private: 7 })).status).toBe(200);
    const countBefore = (await usage(mine))?.artifact_count ?? 0;

    let report = await runArtifactGc(env, Date.now());
    expect(report.errors).toEqual([]);
    expect((await row(oldPrivate.id))?.deleted_at).not.toBeNull();
    expect((await row(newPrivate.id))?.deleted_at).toBeNull();
    // Shared has no retention yet: an old team page stays.
    expect((await row(oldTeam.id))?.deleted_at).toBeNull();
    expect((await usage(mine))?.artifact_count).toBe(countBefore - 1);
    const rows = (await audits(oldPrivate.id, "artifact.expire")).results;
    expect(rows).toHaveLength(1);
    expect(rows[0]?.actor_person_id).toBeNull();
    expect(JSON.parse(rows[0]?.detail ?? "{}")).toMatchObject({ class: "private", days: 7 });

    expect((await setPolicy(org.owner, org, { artifact_retention_days_shared: 30 })).status).toBe(200);
    report = await runArtifactGc(env, Date.now());
    expect((await row(oldTeam.id))?.deleted_at).not.toBeNull();
    expect((await row(youngTeam.id))?.deleted_at).toBeNull();
    expect(JSON.parse((await audits(oldTeam.id, "artifact.expire")).results[0]?.detail ?? "{}")).toMatchObject({ class: "shared", days: 30 });

    // A second run changes nothing.
    report = await runArtifactGc(env, Date.now());
    expect(report.expired).toBe(0);
    expect((await audits(oldPrivate.id, "artifact.expire")).results).toHaveLength(1);
  });

  it("classes a private page with a grant or a public link as shared", async () => {
    const org = await fixture.organization();
    const mine = await managedSpace(org);
    const granted = await artifactOn(org.member, mine, "Granted");
    await env.DB.prepare("INSERT INTO artifact_grants (artifact_id, principal_kind, principal_id, role, granted_by, granted_at) VALUES (?1, 'person', ?2, 'viewer', ?3, ?4)")
      .bind(granted.id, org.admin.sub, org.member.sub, new Date().toISOString())
      .run();
    await age(granted.id, 10);
    expect((await setPolicy(org.owner, org, { artifact_retention_days_private: 7 })).status).toBe(200);
    await runArtifactGc(env, Date.now());
    expect((await row(granted.id))?.deleted_at).toBeNull();
  });

  it("never expires the artifacts of an organization with no retention", async () => {
    const org = await fixture.organization();
    const old = await artifactOn(org.teamAdmin, org.teamA, "Ancient");
    await age(old.id, 4000);
    await runArtifactGc(env, Date.now());
    expect((await row(old.id))?.deleted_at).toBeNull();
  });

  it("skips expiry when a private artifact is republished or shared concurrently", async () => {
    const org = await fixture.organization();
    const mine = await managedSpace(org);
    const republished = await artifactOn(org.member, mine, "Republished");
    const shared = await artifactOn(org.member, mine, "Shared");
    await age(republished.id, 10);
    await age(shared.id, 10);
    const beforeRepub = (await row(republished.id)) as unknown as ArtifactRow;
    const beforeShared = (await row(shared.id)) as unknown as ArtifactRow;

    // Simulate a republish landing after expire's SELECT.
    await env.DB.prepare("UPDATE artifacts SET updated_at = ?2, last_published_at = ?2 WHERE id = ?1")
      .bind(republished.id, new Date().toISOString())
      .run();
    const repubDone = await softDeleteArtifact(
      env,
      { ...beforeRepub, org_id: org.id },
      { action: "artifact.expire", actorPersonId: null, deviceId: null, detail: { class: "private", days: 7 } },
      Date.now(),
      { updatedAt: beforeRepub.updated_at, lastPublishedAt: beforeRepub.last_published_at, expectPrivateAt: new Date().toISOString() },
    );
    expect(repubDone).toBe(false);
    expect((await row(republished.id))?.deleted_at).toBeNull();

    // Simulate a direct grant landing after expire's SELECT (promoting private -> shared without updating updated_at).
    await env.DB.prepare(
      "INSERT INTO artifact_grants (artifact_id, principal_kind, principal_id, role, granted_by, granted_at) VALUES (?1, 'person', ?2, 'viewer', ?3, ?4)",
    )
      .bind(shared.id, org.admin.sub, org.member.sub, new Date().toISOString())
      .run();
    const sharedDone = await softDeleteArtifact(
      env,
      { ...beforeShared, org_id: org.id },
      { action: "artifact.expire", actorPersonId: null, deviceId: null, detail: { class: "private", days: 7 } },
      Date.now(),
      { updatedAt: beforeShared.updated_at, lastPublishedAt: beforeShared.last_published_at, expectPrivateAt: new Date().toISOString() },
    );
    expect(sharedDone).toBe(false);
    expect((await row(shared.id))?.deleted_at).toBeNull();
  });
});

describe("hard delete", () => {
  it("removes rows deleted 30 days ago with what cascades, keeps younger ones, and leaves the page's own updates", async () => {
    const org = await fixture.organization();
    const old = await artifactOn(org.teamAdmin, org.teamA, "Old");
    const young = await artifactOn(org.teamAdmin, org.teamA, "Young");
    await env.DB.prepare("INSERT INTO artifact_reports (id, artifact_id, org_id, reason, detail, reporter_ip_hash, status, created_at) VALUES (?1, ?2, ?3, 'other', '', 'h', 'open', ?4)")
      .bind(`arep_${crypto.randomUUID().replace(/-/g, "").slice(0, 24)}`, old.id, org.id, new Date().toISOString())
      .run();
    for (const [artifact, days] of [[old, 31], [young, 29]] as const) {
      expect((await send(org.admin, `/v1/organizations/${org.id}/artifacts/${artifact.id}`, "DELETE")).status).toBe(200);
      await env.DB.prepare("UPDATE artifacts SET deleted_at = ?2 WHERE id = ?1").bind(artifact.id, new Date(Date.now() - days * DAY).toISOString()).run();
    }
    const report = await runArtifactGc(env, Date.now());
    expect(report.hardDeleted).toBe(1);
    expect(await row(old.id)).toBeNull();
    expect(await row(young.id)).not.toBeNull();
    expect((await env.DB.prepare("SELECT count(*) AS n FROM artifact_reports WHERE artifact_id = ?1").bind(old.id).first<{ n: number }>())?.n).toBe(0);
    const pulled = await pullPage(org.teamAdmin, old.pageId);
    expect(pulled.status).toBe(200);
    expect(pulled.body.head_seq).toBeGreaterThan(0);
  });

  it("keeps soft-deleted taken-down tombstones so a taken-down page cannot mint a fresh artifact after 30 days", async () => {
    const org = await fixture.organization();
    const taken = await artifactOn(org.teamAdmin, org.teamA, "Phishing");
    const clean = await artifactOn(org.teamAdmin, org.teamA, "Clean");
    const ogHash = "b".repeat(64);
    await env.DB.prepare("UPDATE artifacts SET og_image_hash = ?2 WHERE id = ?1").bind(clean.id, ogHash).run();
    expect((await send(org.admin, `/v1/organizations/${org.id}/artifacts/${taken.id}/takedown`, "POST", { reason: "Phishing" })).status).toBe(200);
    // Soft-delete both and backdate deleted_at past 30 days.
    for (const art of [taken, clean]) {
      expect((await send(org.admin, `/v1/organizations/${org.id}/artifacts/${art.id}`, "DELETE")).status).toBe(200);
      await env.DB.prepare("UPDATE artifacts SET deleted_at = ?2 WHERE id = ?1").bind(art.id, new Date(Date.now() - 40 * DAY).toISOString()).run();
    }
    // Remove clean's OG from r2_gc_queue and place the object in R2 to prove hardDelete queues it and drain deletes it.
    const cleanOgKey = `artifacts/${clean.id}/og/${ogHash}.png`;
    await env.PAGES_BUCKET.put(cleanOgKey, "og-bytes");
    await env.DB.prepare("DELETE FROM r2_gc_queue WHERE r2_key = ?1").bind(cleanOgKey).run();
    const report = await runArtifactGc(env, Date.now());
    expect(report.errors).toEqual([]);
    expect(report.hardDeleted).toBe(1);
    expect(await row(clean.id)).toBeNull();
    expect(await env.PAGES_BUCKET.head(cleanOgKey)).toBeNull();
    expect(await row(taken.id)).not.toBeNull();
    // Creating a new artifact on the taken-down page is still refused.
    const remade = await send<{ error?: string }>(org.teamAdmin, `/v1/pages/${taken.pageId}/artifact`, "POST");
    expect([remade.status, remade.body.error]).toEqual([403, "takedown_active"]);
  });

  it("continues hard-deleting healthy artifacts when one room throws", async () => {
    const org = await fixture.organization();
    const first = await artifactOn(org.teamAdmin, org.teamA, "First");
    const second = await artifactOn(org.teamAdmin, org.teamA, "Second");
    for (const [art, days] of [[first, 45], [second, 40]] as const) {
      expect((await send(org.admin, `/v1/organizations/${org.id}/artifacts/${art.id}`, "DELETE")).status).toBe(200);
      await env.DB.prepare("UPDATE artifacts SET deleted_at = ?2 WHERE id = ?1").bind(art.id, new Date(Date.now() - days * DAY).toISOString()).run();
    }
    const realGet = env.PAGE_ROOM.get.bind(env.PAGE_ROOM);
    const badId = env.PAGE_ROOM.idFromName(first.pageId).toString();
    vi.spyOn(env.PAGE_ROOM, "get").mockImplementation((id) => {
      if (id.toString() === badId) {
        return { clearVersions: () => Promise.reject(new Error("room down")) } as unknown as ReturnType<typeof realGet>;
      }
      return realGet(id);
    });
    const report = await runArtifactGc(env, Date.now());
    expect(report.errors).toContain("hard_delete");
    expect(report.hardDeleted).toBe(1);
    expect(await row(first.id)).not.toBeNull();
    expect(await row(second.id)).toBeNull();
  });
});

describe("abandoned uploads", () => {
  it("deletes expired pending rows and their objects, never a committed or unexpired one", async () => {
    const org = await fixture.organization();
    const owner = org.teamA;
    const put = async (sha: string, status: "pending" | "committed", expiresAt: string | null) => {
      await env.DB.prepare(
        "INSERT INTO owner_assets (owner_id, sha256, mime, size_bytes, status, uploaded_by, expires_at, created_at) VALUES (?1, ?2, 'image/png', 4, ?3, ?4, ?5, ?6)",
      )
        .bind(owner, sha, status, org.owner.sub, expiresAt, new Date().toISOString())
        .run();
      await env.PAGES_BUCKET.put(`owners/${owner}/assets/${sha}`, "data");
    };
    const shas = ["a", "b", "c"].map((c) => c.repeat(64));
    const [expired = "", fresh = "", committed = ""] = shas;
    await put(expired, "pending", new Date(Date.now() - 1000).toISOString());
    await put(fresh, "pending", new Date(Date.now() + DAY).toISOString());
    await put(committed, "committed", null);
    await runArtifactGc(env, Date.now());
    const left = await env.DB.prepare("SELECT sha256 FROM owner_assets WHERE owner_id = ?1 ORDER BY sha256").bind(owner).all<{ sha256: string }>();
    expect(left.results.map((r) => r.sha256)).toEqual([shas[1], shas[2]]);
    expect(await env.PAGES_BUCKET.head(`owners/${owner}/assets/${shas[0]}`)).toBeNull();
    expect(await env.PAGES_BUCKET.head(`owners/${owner}/assets/${shas[1]}`)).not.toBeNull();
    expect(await env.PAGES_BUCKET.head(`owners/${owner}/assets/${shas[2]}`)).not.toBeNull();
  });
});

const queue = (key: string, kind: string, owner: string, notBefore: number, attempts = 0) =>
  env.DB.prepare(
    "INSERT INTO r2_gc_queue (r2_key, owner_id, kind, size_bytes, not_before_at, attempts, created_at) VALUES (?1, ?2, ?3, 10, ?4, ?5, ?6)",
  )
    .bind(key, owner, kind, new Date(notBefore).toISOString(), attempts, new Date().toISOString())
    .run();
const queued = (key: string) => env.DB.prepare("SELECT * FROM r2_gc_queue WHERE r2_key = ?1").bind(key).first<{ attempts: number; not_before_at: string; last_error: string | null }>();

describe("drain", () => {

  it("deletes due dead keys, drops live ones without deleting, waits for undue ones, and leaves usage alone", async () => {
    const org = await fixture.organization();
    const live = await artifactOn(org.teamAdmin, org.teamA, "Live");
    const liveKey = `artifacts/${live.id}/versions/${live.hash}.json`;
    const deadKey = `artifacts/${live.id}/versions/${"f".repeat(64)}.json`;
    const laterKey = `pages/${live.pageId}/state/${"e".repeat(64)}.yjs`;
    await env.PAGES_BUCKET.put(deadKey, "old");
    await env.PAGES_BUCKET.put(laterKey, "old");
    expect(await env.PAGES_BUCKET.head(liveKey)).not.toBeNull();
    await queue(liveKey, "version", org.teamA, Date.now() - 1000);
    await queue(deadKey, "version", org.teamA, Date.now() - 1000);
    await queue(laterKey, "snapshot", org.teamA, Date.now() + DAY);
    const before = await usage(org.teamA);

    const report = await runArtifactGc(env, Date.now());
    expect(report.errors).toEqual([]);
    expect(await env.PAGES_BUCKET.head(deadKey)).toBeNull();
    expect(await queued(deadKey)).toBeNull();
    expect(await env.PAGES_BUCKET.head(liveKey)).not.toBeNull();
    expect(await queued(liveKey)).toBeNull();
    expect(await env.PAGES_BUCKET.head(laterKey)).not.toBeNull();
    expect(await queued(laterKey)).not.toBeNull();
    const after = await usage(org.teamA);
    expect(after?.bundle_bytes).toBe(before?.bundle_bytes);
  });

  it("keeps live OG images and unexpired pending assets out of R2 deletion, while deleting retired OG images", async () => {
    const org = await fixture.organization();
    const live = await artifactOn(org.teamAdmin, org.teamA, "Card");
    const liveOgHash = "1".repeat(64);
    const deadOgHash = "2".repeat(64);
    const pendingSha = "3".repeat(64);
    await env.DB.prepare("UPDATE artifacts SET og_image_hash = ?2 WHERE id = ?1").bind(live.id, liveOgHash).run();
    await env.DB.prepare(
      "INSERT INTO owner_assets (owner_id, sha256, mime, size_bytes, status, uploaded_by, expires_at, created_at) VALUES (?1, ?2, 'image/png', 4, 'pending', ?3, ?4, ?5)",
    )
      .bind(org.teamA, pendingSha, org.owner.sub, new Date(Date.now() + DAY).toISOString(), new Date().toISOString())
      .run();
    const liveOgKey = `artifacts/${live.id}/og/${liveOgHash}.png`;
    const deadOgKey = `artifacts/${live.id}/og/${deadOgHash}.png`;
    const pendingKey = `owners/${org.teamA}/assets/${pendingSha}`;
    await env.PAGES_BUCKET.put(liveOgKey, "live-og");
    await env.PAGES_BUCKET.put(deadOgKey, "dead-og");
    await env.PAGES_BUCKET.put(pendingKey, "pending-img");
    await queue(liveOgKey, "og", org.teamA, Date.now() - 1000);
    await queue(deadOgKey, "og", org.teamA, Date.now() - 1000);
    await queue(pendingKey, "asset", org.teamA, Date.now() - 1000);

    const report = await runArtifactGc(env, Date.now());
    expect(report.errors).toEqual([]);
    expect(await env.PAGES_BUCKET.head(liveOgKey)).not.toBeNull();
    expect(await queued(liveOgKey)).toBeNull();
    expect(await env.PAGES_BUCKET.head(pendingKey)).not.toBeNull();
    expect(await queued(pendingKey)).toBeNull();
    expect(await env.PAGES_BUCKET.head(deadOgKey)).toBeNull();
    expect(await queued(deadOgKey)).toBeNull();
  });

  it("backs a failing delete off and keeps the row", async () => {
    const org = await fixture.organization();
    const key = `artifacts/art_gone/versions/${"d".repeat(64)}.json`;
    await queue(key, "version", org.teamA, Date.now() - 1000, 2);
    vi.spyOn(env.PAGES_BUCKET, "delete").mockRejectedValue(new Error("r2 down"));
    const now = Date.now();
    const report = await runArtifactGc(env, now);
    expect(report.failed).toBeGreaterThanOrEqual(1);
    const left = await queued(key);
    expect(left?.attempts).toBe(3);
    expect(left?.last_error).toContain("r2 down");
    expect(left?.not_before_at).toBe(nextTry(2, now));
    expect(nextTry(2, 0)).toBe(new Date(4 * 60 * 60 * 1000).toISOString());
    expect(nextTry(20, 0)).toBe(new Date(7 * DAY).toISOString());
  });

  it("leaves rows that ran out of attempts", async () => {
    const org = await fixture.organization();
    const key = `artifacts/art_tired/versions/${"c".repeat(64)}.json`;
    await queue(key, "version", org.teamA, Date.now() - 1000, GC_LIMITS.maxAttempts);
    const spy = vi.spyOn(env.PAGES_BUCKET, "delete");
    await runArtifactGc(env, Date.now());
    expect(spy.mock.calls.flat(2)).not.toContain(key);
    expect(await queued(key)).not.toBeNull();
  });
});

describe("drift and isolation", () => {
  it("corrects a wrong count and byte total", async () => {
    const org = await fixture.organization();
    const made = await artifactOn(org.teamAdmin, org.teamA, "Counted");
    expect(made.id).toBeTruthy();
    await env.DB.prepare("UPDATE owner_usage SET artifact_count = 42, asset_bytes = 999, updated_at = '2000-01-01T00:00:00.000Z' WHERE owner_id = ?1").bind(org.teamA).run();
    const report = await runArtifactGc(env, Date.now());
    expect(report.drifted).toBeGreaterThanOrEqual(1);
    expect(await usage(org.teamA)).toMatchObject({ artifact_count: 1, asset_bytes: 0 });
  });

  it("runs the other passes when one throws", async () => {
    const org = await fixture.organization();
    await env.DB.prepare("UPDATE owner_usage SET artifact_count = 7, updated_at = '2000-01-01T00:00:00.000Z' WHERE owner_id = ?1").bind(org.teamA).run();
    await env.DB.prepare(
      "INSERT INTO owner_usage (owner_id, artifact_count, updated_at) VALUES (?1, 7, '2000-01-01T00:00:00.000Z') ON CONFLICT (owner_id) DO UPDATE SET artifact_count = 7, updated_at = '2000-01-01T00:00:00.000Z'",
    )
      .bind(org.teamA)
      .run();
    const pendingSha = "9".repeat(64);
    const pendingKey = `owners/${org.teamA}/assets/${pendingSha}`;
    await env.DB.prepare(
      "INSERT INTO owner_assets (owner_id, sha256, mime, size_bytes, status, uploaded_by, expires_at, created_at) VALUES (?1, ?2, 'image/png', 4, 'pending', ?3, '2000-01-01T00:00:00.000Z', '2000-01-01T00:00:00.000Z')",
    )
      .bind(org.teamA, pendingSha, org.owner.sub)
      .run();
    vi.spyOn(env.PAGES_BUCKET, "delete").mockRejectedValue(new Error("r2 down"));
    const report = await runArtifactGc(env, Date.now());
    expect(report.errors).toContain("uploads");
    // The failed abandoned upload is queued for retry instead of leaking in R2 forever.
    const retry = await queued(pendingKey);
    expect(retry?.attempts).toBe(1);
    expect(retry?.last_error).toContain("r2 down");
    expect((await usage(org.teamA))?.artifact_count).toBe(0);
  });

  it("runs from the hourly cron", async () => {
    const org = await fixture.organization();
    const old = await artifactOn(org.teamAdmin, org.teamA, "Cron");
    await age(old.id, 40);
    expect((await setPolicy(org.owner, org, { artifact_retention_days_shared: 30 })).status).toBe(200);
    const worker = exports.default as unknown as { scheduled(controller: { scheduledTime: Date; cron: string }): Promise<unknown> };
    await worker.scheduled({ scheduledTime: new Date(), cron: "0 * * * *" });
    await vi.waitFor(async () => expect((await row(old.id))?.deleted_at).not.toBeNull(), { timeout: 5000 });
  });
});
