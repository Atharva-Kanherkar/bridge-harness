/**
 * A2: published versions. Bundles are checked against their hash and stored
 * once; the current pointer moves by compare-and-set (manual) or forward only
 * (share latest); retention keeps current, pinned and named versions; a
 * deleted version releases its images and queues its object for cleanup.
 */
import { env, exports } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { sha256Hex } from "../src/bytes";
import { assetKey } from "../src/assets-presign";
import { ROOM_LIMITS } from "../src/page-room";
import { call, callJson, count, FakeWorkOS, makeKey, type SignedIn, type SigningKey, recordPurges } from "./helpers";
import { join, orgFixture } from "./org-fixture";
import { newPageId, Page, pushPage, wireUpdate } from "./pages-fixture";
import { WorkosDirectoryFake } from "./workos-fake";

let key: SigningKey;
const fixture = orgFixture(() => key);

beforeAll(async () => {
  key = await makeKey("versions-key");
});

beforeEach(() => {
  const workos = new FakeWorkOS();
  workos.publish("client_test_primary", key);
  workos.install();
  new WorkosDirectoryFake().install(workos);
});

afterEach(() => vi.restoreAllMocks());

interface ArtifactBody {
  id: string;
  current_version: string | null;
  current_version_room_seq: number;
  pinned_version: string | null;
  share_latest: boolean;
  title: string;
  summary: string;
  grant_epoch: number;
  viewer_role: string;
  links: { web_url: string; app_url: string };
}

async function sharedPage(who: SignedIn, ownerId = who.ownerId): Promise<{ pageId: string; artifact: ArtifactBody }> {
  const pageId = newPageId();
  expect((await pushPage(who, pageId, ownerId, [await wireUpdate(new Page().type("# Plan\n\nhello"))])).status).toBe(200);
  const made = await callJson<{ artifact: ArtifactBody }>(`/v1/pages/${pageId}/artifact`, {
    method: "POST",
    token: who.token,
    device: who.device,
  });
  expect(made.status).toBe(201);
  return { pageId, artifact: made.body.artifact };
}

function bundle(markdown: string, images: string[] = []): Uint8Array {
  return new TextEncoder().encode(
    JSON.stringify({ databases: [], features: [], images: images.map((sha256) => ({ sha256 })), markdown, schema: 1, title: "Plan" }),
  );
}

// `call` only sends a JSON body; a bundle goes up as raw bytes.
async function putRaw(who: SignedIn, artifactId: string, bytes: Uint8Array, roomSeq = 1, extra: Record<string, string> = {}, hash?: string) {
  const digest = hash ?? (await sha256Hex(bytes));
  const response = await exports.default.fetch(
    new Request(`https://cloud.test/v1/artifacts/${artifactId}/versions/${digest}`, {
      method: "PUT",
      headers: {
        authorization: `Bearer ${who.token}`,
        "x-bridge-device": who.device,
        "content-type": "application/json",
        "x-bridge-room-seq": String(roomSeq),
        "x-bridge-title": encodeURIComponent("Plan ✓"),
        "x-bridge-summary": encodeURIComponent("hello"),
        ...extra,
      },
      body: bytes,
    }),
  );
  return { hash: digest, response, body: (await response.json()) as { created?: boolean; error?: string; version?: { hash: string } } };
}

async function setCurrent(who: SignedIn, artifactId: string, body: Record<string, unknown>) {
  return callJson<{ status: string; artifact: ArtifactBody; error?: string }>(`/v1/artifacts/${artifactId}/current`, {
    method: "POST",
    token: who.token,
    device: who.device,
    body,
  });
}

async function versions(who: SignedIn, artifactId: string) {
  return callJson<{ versions: { hash: string; name: string | null; is_current: boolean; is_pinned: boolean }[] }>(
    `/v1/artifacts/${artifactId}/versions?limit=200`,
    { token: who.token, device: who.device },
  );
}

describe("artifact", () => {
  it("is made once per page, with links on the pages host, and hidden from strangers", async () => {
    const alice = await fixture.person("alice");
    const bob = await fixture.person("bob");
    const { pageId, artifact } = await sharedPage(alice);
    expect(artifact.id).toMatch(/^art_[A-Za-z0-9]{24}$/);
    expect(artifact.links.web_url).toBe(`https://pages.test/a/${artifact.id}`);
    expect(artifact.links.app_url).toBe(`bridge://a/${artifact.id}`);
    expect(artifact.viewer_role).toBe("owner");
    const again = await callJson<{ artifact: ArtifactBody }>(`/v1/pages/${pageId}/artifact`, {
      method: "POST",
      token: alice.token,
      device: alice.device,
    });
    expect(again.status).toBe(200);
    expect(again.body.artifact.id).toBe(artifact.id);
    expect(await count("audit_events", "action = 'artifact.create' AND target_id = ?", artifact.id)).toBe(1);
    expect((await callJson(`/v1/artifacts/${artifact.id}`, { token: bob.token, device: bob.device })).status).toBe(404);
    expect((await callJson(`/v1/artifacts/art_${"x".repeat(24)}`, { token: bob.token, device: bob.device })).status).toBe(404);
    // Another install finds a page's artifact by the page; a stranger and an unpublished page get 404.
    const found = await callJson<{ artifact: ArtifactBody }>(`/v1/pages/${pageId}/artifact`, { token: alice.token, device: alice.device });
    expect(found.status).toBe(200);
    expect(found.body.artifact.id).toBe(artifact.id);
    expect((await callJson(`/v1/pages/${pageId}/artifact`, { token: bob.token, device: bob.device })).status).toBe(404);
    const { pageId: bare } = await sharedPage(alice).then(async ({ pageId: other, artifact: made }) => {
      await callJson(`/v1/artifacts/${made.id}`, { method: "DELETE", token: alice.token, device: alice.device });
      return { pageId: other };
    });
    expect((await callJson(`/v1/pages/${bare}/artifact`, { token: alice.token, device: alice.device })).status).toBe(404);
  });
});

describe("versions", () => {
  it("stores a bundle once under the artifact's prefix and refuses one that does not hash to its name", async () => {
    const alice = await fixture.person("alice");
    const { artifact } = await sharedPage(alice);
    const bytes = bundle("hello");
    const first = await putRaw(alice, artifact.id, bytes);
    expect(first.response.status).toBe(201);
    expect(await env.PAGES_BUCKET.head(`artifacts/${artifact.id}/versions/${first.hash}.json`)).not.toBeNull();
    const again = await putRaw(alice, artifact.id, bytes);
    expect(again.response.status).toBe(200);
    expect(again.body.created).toBe(false);
    const lying = await putRaw(alice, artifact.id, bundle("other"), 1, {}, first.hash.replace(/.$/, "0"));
    expect(lying.response.status).toBe(400);
    expect(await count("owner_usage", "owner_id = ? AND bundle_bytes = ?", alice.ownerId, bytes.byteLength)).toBe(1);
  });

  it("refuses a bundle naming an image that was never committed", async () => {
    const alice = await fixture.person("alice");
    const { artifact } = await sharedPage(alice);
    const refused = await putRaw(alice, artifact.id, bundle("img", ["a".repeat(64)]));
    expect(refused.response.status).toBe(409);
    expect(refused.body.error).toBe("images_not_committed");
  });

  it("publishes by compare-and-set and answers 409 to a stale manual publish", async () => {
    const alice = await fixture.person("alice");
    const { artifact } = await sharedPage(alice);
    const v1 = await putRaw(alice, artifact.id, bundle("one"), 1);
    const v2 = await putRaw(alice, artifact.id, bundle("two"), 2);
    const published = await setCurrent(alice, artifact.id, { hash: v1.hash, mode: "manual", expected_current_version: null });
    expect(published.body.status).toBe("published");
    expect(published.body.artifact.current_version).toBe(v1.hash);
    expect(published.body.artifact.title).toBe("Plan ✓");
    const unchanged = await setCurrent(alice, artifact.id, { hash: v1.hash, mode: "manual", expected_current_version: v1.hash });
    expect(unchanged.body.status).toBe("unchanged");
    const stale = await setCurrent(alice, artifact.id, { hash: v2.hash, mode: "manual", expected_current_version: null });
    expect(stale.status).toBe(409);
    expect(stale.body.error).toBe("version_conflict");
    expect(await count("audit_events", "action = 'artifact.publish' AND target_id = ?", artifact.id)).toBe(1);
  });

  it("moves share-latest forward only, once a minute, and never while pinned", async () => {
    const alice = await fixture.person("alice");
    const { artifact } = await sharedPage(alice);
    const v5 = await putRaw(alice, artifact.id, bundle("five"), 5);
    const v3 = await putRaw(alice, artifact.id, bundle("three"), 3);
    const v9 = await putRaw(alice, artifact.id, bundle("nine"), 9);
    // On for a new link; turned off, an auto publish changes nothing.
    expect(artifact.share_latest).toBe(true);
    await callJson(`/v1/artifacts/${artifact.id}`, { method: "PATCH", token: alice.token, device: alice.device, body: { share_latest: false } });
    expect((await setCurrent(alice, artifact.id, { hash: v5.hash, mode: "auto", base_room_seq: 5 })).body.status).toBe("skipped_stale");
    await callJson(`/v1/artifacts/${artifact.id}`, { method: "PATCH", token: alice.token, device: alice.device, body: { share_latest: true } });
    expect((await setCurrent(alice, artifact.id, { hash: v5.hash, mode: "auto", base_room_seq: 5 })).body.status).toBe("published");
    // A lagging Mac with an older base cannot roll the link back.
    const lagging = await setCurrent(alice, artifact.id, { hash: v3.hash, mode: "auto", base_room_seq: 3 });
    expect(lagging.body.status).toBe("skipped_stale");
    expect(lagging.body.artifact.current_version).toBe(v5.hash);
    // A newer base inside the minute waits.
    expect((await setCurrent(alice, artifact.id, { hash: v9.hash, mode: "auto", base_room_seq: 9 })).body.status).toBe("skipped_stale");
    await env.DB.prepare("UPDATE artifacts SET last_published_at = '2000-01-01T00:00:00.000Z' WHERE id = ?").bind(artifact.id).run();
    // Pinned: auto publishing holds off even with a newer base.
    const pinned = await setCurrent(alice, artifact.id, { hash: v5.hash, mode: "pin", expected_current_version: v5.hash });
    expect(pinned.body.artifact.pinned_version).toBe(v5.hash);
    expect((await setCurrent(alice, artifact.id, { hash: v9.hash, mode: "auto", base_room_seq: 9 })).body.status).toBe("skipped_stale");
    await setCurrent(alice, artifact.id, { mode: "unpin", expected_current_version: v5.hash });
    await env.DB.prepare("UPDATE artifacts SET last_published_at = '2000-01-01T00:00:00.000Z' WHERE id = ?").bind(artifact.id).run();
    const moved = await setCurrent(alice, artifact.id, { hash: v9.hash, mode: "auto", base_room_seq: 9 });
    expect(moved.body.status).toBe("published");
    expect(moved.body.artifact.current_version_room_seq).toBe(9);
  });

  it("keeps the newest 50 unnamed versions plus current, pinned and named ones", async () => {
    const alice = await fixture.person("alice");
    const { artifact } = await sharedPage(alice);
    const first = await putRaw(alice, artifact.id, bundle("v0"), 1, { "x-bridge-version-name": encodeURIComponent("Launch") });
    const second = await putRaw(alice, artifact.id, bundle("v1"), 2);
    await setCurrent(alice, artifact.id, { hash: second.hash, mode: "pin", expected_current_version: null });
    let last = second.hash;
    for (let i = 2; i < ROOM_LIMITS.keepUnnamedVersions + 8; i += 1) {
      const next = await putRaw(alice, artifact.id, bundle(`v${i}`), i + 1);
      last = next.hash;
    }
    await setCurrent(alice, artifact.id, { mode: "unpin", expected_current_version: second.hash });
    await setCurrent(alice, artifact.id, { hash: second.hash, mode: "pin", expected_current_version: second.hash });
    const listed = await versions(alice, artifact.id);
    const hashes = listed.body.versions.map((v) => v.hash);
    expect(hashes).toContain(first.hash);
    expect(hashes).toContain(second.hash);
    expect(hashes).toContain(last);
    const unnamed = listed.body.versions.filter((v) => v.name === null && v.hash !== second.hash);
    expect(unnamed.length).toBeLessThanOrEqual(ROOM_LIMITS.keepUnnamedVersions);
    expect(await count("r2_gc_queue", "kind = 'version' AND r2_key LIKE ?", `artifacts/${artifact.id}/%`)).toBeGreaterThan(0);
  }, 60_000);

  it("deletes a historical version: images released, object queued, epoch bumped, audited; current refused", async () => {
    const alice = await fixture.person("alice");
    const { pageId, artifact } = await sharedPage(alice);
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
    const sha = await sha256Hex(png);
    await callJson(`/v1/pages/${pageId}/assets:presign`, {
      method: "POST",
      token: alice.token,
      device: alice.device,
      body: { sha256: sha, mime: "image/png", size_bytes: png.byteLength },
    });
    await env.PAGES_BUCKET.put(assetKey(alice.ownerId, sha), png);
    await callJson(`/v1/pages/${pageId}/assets:commit`, { method: "POST", token: alice.token, device: alice.device, body: { sha256: sha } });
    const leaked = await putRaw(alice, artifact.id, bundle("secret", [sha]), 1);
    expect(leaked.response.status).toBe(201);
    expect(await count("artifact_assets", "artifact_id = ? AND sha256 = ?", artifact.id, sha)).toBe(1);
    const clean = await putRaw(alice, artifact.id, bundle("clean"), 2);
    const publishing = recordPurges();
    await setCurrent(alice, artifact.id, { hash: clean.hash, mode: "manual", expected_current_version: null });
    publishing.stop();
    // A routine publish reaches readers through the 30 s cache lifetime; it purges nothing.
    expect(publishing.tags).toEqual([]);
    const inUse = await callJson(`/v1/artifacts/${artifact.id}/versions/${clean.hash}`, { method: "DELETE", token: alice.token, device: alice.device });
    expect(inUse.status).toBe(409);
    const before = await callJson<{ artifact: ArtifactBody }>(`/v1/artifacts/${artifact.id}`, { token: alice.token, device: alice.device });
    const purges = recordPurges();
    const deleted = await callJson(`/v1/artifacts/${artifact.id}/versions/${leaked.hash}`, { method: "DELETE", token: alice.token, device: alice.device });
    purges.stop();
    expect(deleted.status).toBe(200);
    // Open viewer tickets are rechecked at once, not after their markers expire.
    expect(purges.tags).toEqual([[`a:${artifact.id}`]]);
    expect((await versions(alice, artifact.id)).body.versions.map((v) => v.hash)).toEqual([clean.hash]);
    expect(await count("artifact_assets", "artifact_id = ? AND sha256 = ?", artifact.id, sha)).toBe(0);
    expect(await count("r2_gc_queue", "r2_key = ?", `artifacts/${artifact.id}/versions/${leaked.hash}.json`)).toBe(1);
    expect(await count("audit_events", "action = 'artifact.version_delete' AND target_id = ?", artifact.id)).toBe(1);
    const after = await callJson<{ artifact: ArtifactBody }>(`/v1/artifacts/${artifact.id}`, { token: alice.token, device: alice.device });
    expect(after.body.artifact.grant_epoch).toBe(before.body.artifact.grant_epoch + 1);
    const gone = await call(`/v1/artifacts/${artifact.id}/versions/${leaked.hash}`, { token: alice.token, device: alice.device });
    expect(gone.status).toBe(404);
  });

  it("refuses publishing while taken down, and lets a team editor publish but not delete", async () => {
    const org = await fixture.organization();
    await join(org, org.member, org.teamA);
    const { artifact } = await sharedPage(org.teamAdmin, org.teamA);
    const v1 = await putRaw(org.member, artifact.id, bundle("by member"), 1);
    expect(v1.response.status).toBe(201);
    expect((await setCurrent(org.member, artifact.id, { hash: v1.hash, mode: "manual", expected_current_version: null })).body.status).toBe(
      "published",
    );
    const v2 = await putRaw(org.member, artifact.id, bundle("second"), 2);
    const denied = await callJson(`/v1/artifacts/${artifact.id}/versions/${v2.hash}`, {
      method: "DELETE",
      token: org.member.token,
      device: org.member.device,
    });
    expect(denied.status).toBe(404);
    await env.DB.prepare("UPDATE artifacts SET takedown_at = '2026-12-11T00:00:00.000Z', takedown_reason = 'test' WHERE id = ?")
      .bind(artifact.id)
      .run();
    const blocked = await putRaw(org.member, artifact.id, bundle("after takedown"), 3);
    expect(blocked.response.status).toBe(403);
    expect(blocked.body.error).toBe("takedown_active");
  });

  it("names, unpublishes and deletes", async () => {
    const alice = await fixture.person("alice");
    const { artifact } = await sharedPage(alice);
    const v1 = await putRaw(alice, artifact.id, bundle("one"), 1);
    await setCurrent(alice, artifact.id, { hash: v1.hash, mode: "manual", expected_current_version: null });
    const named = await callJson<{ version: { name: string } }>(`/v1/artifacts/${artifact.id}/versions/${v1.hash}`, {
      method: "PATCH",
      token: alice.token,
      device: alice.device,
      body: { name: "  Launch\u0007 " },
    });
    expect(named.body.version.name).toBe("Launch");
    const unpublished = await callJson<{ artifact: ArtifactBody }>(`/v1/artifacts/${artifact.id}/unpublish`, {
      method: "POST",
      token: alice.token,
      device: alice.device,
    });
    expect(unpublished.body.artifact.current_version).toBeNull();
    expect(await count("audit_events", "action = 'artifact.unpublish' AND target_id = ?", artifact.id)).toBe(1);
    expect((await call(`/v1/artifacts/${artifact.id}`, { method: "DELETE", token: alice.token, device: alice.device })).status).toBe(200);
    expect((await call(`/v1/artifacts/${artifact.id}`, { token: alice.token, device: alice.device })).status).toBe(404);
  });

  it("isolates versions across artifact recreation, keeps viewer current version visible, enforces CAS, clears GC queue on re-upload, and returns 404 on malformed ids", async () => {
    const alice = await fixture.person("alice");
    const bob = await fixture.person("bob");
    const { pageId, artifact } = await sharedPage(alice);
    const b1 = bundle("v1");
    const v1 = await putRaw(alice, artifact.id, b1, 1);
    const v2 = await putRaw(alice, artifact.id, bundle("v2"), 2);
    expect((await setCurrent(alice, artifact.id, { hash: v1.hash, mode: "manual", expected_current_version: null })).body.status).toBe(
      "published",
    );
    // Stale expected_current_version must return 409 even when hash already matches current_version.
    const stale = await setCurrent(alice, artifact.id, { hash: v1.hash, mode: "manual", expected_current_version: v2.hash });
    expect(stale.status).toBe(409);

    // Viewer without history still gets current_version with limit=1 when newer drafts exist.
    await env.DB.prepare(
      `INSERT INTO artifact_grants (artifact_id, principal_kind, principal_id, role, granted_by, granted_at)
       VALUES (?, 'person', (SELECT person_id FROM memberships WHERE owner_id = ? LIMIT 1), 'viewer',
               (SELECT person_id FROM memberships WHERE owner_id = ? LIMIT 1), '2026-12-11T00:00:00.000Z')`,
    )
      .bind(artifact.id, bob.ownerId, alice.ownerId)
      .run();
    const listed = await callJson<{ versions: { hash: string }[] }>(`/v1/artifacts/${artifact.id}/versions?limit=1`, {
      token: bob.token,
      device: bob.device,
    });
    expect(listed.status).toBe(200);
    expect(listed.body.versions.map((v) => v.hash)).toEqual([v1.hash]);

    // Deleting v2 queues its R2 key; re-uploading v2 removes it from r2_gc_queue.
    const v2Key = `artifacts/${artifact.id}/versions/${v2.hash}.json`;
    expect((await call(`/v1/artifacts/${artifact.id}/versions/${v2.hash}`, { method: "DELETE", token: alice.token, device: alice.device })).status).toBe(200);
    expect(await count("r2_gc_queue", "r2_key = ?", v2Key)).toBe(1);
    expect((await putRaw(alice, artifact.id, bundle("v2"), 2)).response.status).toBe(201);
    expect(await count("r2_gc_queue", "r2_key = ?", v2Key)).toBe(0);

    // Deleting and recreating an artifact on the same page starts with empty versions.
    expect((await call(`/v1/artifacts/${artifact.id}`, { method: "DELETE", token: alice.token, device: alice.device })).status).toBe(200);
    const recreated = await callJson<{ artifact: ArtifactBody }>(`/v1/pages/${pageId}/artifact`, {
      method: "POST",
      token: alice.token,
      device: alice.device,
    });
    expect(recreated.status).toBe(201);
    const afterRecreate = await callJson<{ versions: { hash: string }[] }>(`/v1/artifacts/${recreated.body.artifact.id}/versions`, {
      token: alice.token,
      device: alice.device,
    });
    expect(afterRecreate.status).toBe(200);
    expect(afterRecreate.body.versions).toEqual([]);

    // Malformed percent-encoding yields 404 instead of 500.
    expect((await call("/v1/artifacts/%E0%A4%A", { token: alice.token, device: alice.device })).status).toBe(404);
    expect((await call("/v1/pages/%E0%A4%A/state", { token: alice.token, device: alice.device })).status).toBe(404);
  });
});
