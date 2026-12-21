/**
 * A12 part 1: per-owner quotas. Every reservation is one conditional
 * statement, so a parallel burst at the limit never ends past it, and a
 * refusal says which limit, how much is used and why in plain words.
 */
import { env, exports } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { assetKey } from "../src/assets-presign";
import { sha256Hex } from "../src/bytes";
import { QUOTA_DEFAULTS, resolveOwnerQuota, sizeText } from "../src/quotas";
import { call, callJson, count, FakeWorkOS, makeKey, type SignedIn, type SigningKey } from "./helpers";
import { now, orgFixture } from "./org-fixture";
import { newPageId, Page, pushPage, wireUpdate } from "./pages-fixture";
import { WorkosDirectoryFake } from "./workos-fake";

let key: SigningKey;
const fixture = orgFixture(() => key);

beforeAll(async () => {
  key = await makeKey("quotas-key");
});

beforeEach(() => {
  const workos = new FakeWorkOS();
  workos.publish("client_test_primary", key);
  workos.install();
  new WorkosDirectoryFake().install(workos);
});

afterEach(() => vi.restoreAllMocks());

interface Refusal {
  error?: string;
  resource?: string;
  limit?: number;
  used?: number;
  message?: string;
  status?: string;
  artifact?: { id: string };
}

async function override(ownerId: string, columns: { max_artifacts?: number; max_total_bytes?: number }) {
  await env.DB.prepare(
    `INSERT INTO owner_quotas (owner_id, max_artifacts, max_total_bytes, updated_at) VALUES (?1, ?2, ?3, ?4)
     ON CONFLICT (owner_id) DO UPDATE SET max_artifacts = ?2, max_total_bytes = ?3, updated_at = ?4`,
  )
    .bind(ownerId, columns.max_artifacts ?? null, columns.max_total_bytes ?? null, now())
    .run();
}

async function page(who: SignedIn): Promise<string> {
  const pageId = newPageId();
  expect((await pushPage(who, pageId, who.ownerId, [await wireUpdate(new Page().type("# Plan"))])).status).toBe(200);
  return pageId;
}

const share = (who: SignedIn, pageId: string) =>
  callJson<Refusal>(`/v1/pages/${pageId}/artifact`, { method: "POST", token: who.token, device: who.device });

const presign = async (who: SignedIn, pageId: string, sha256: string, size: number) => {
  const response = await call(`/v1/pages/${pageId}/assets:presign`, {
    method: "POST",
    token: who.token,
    device: who.device,
    body: { sha256, mime: "image/png", size_bytes: size },
  });
  return { status: response.status, body: (await response.json()) as Refusal, headers: response.headers };
};

const commit = (who: SignedIn, pageId: string, sha256: string) =>
  callJson<Refusal>(`/v1/pages/${pageId}/assets:commit`, { method: "POST", token: who.token, device: who.device, body: { sha256 } });

/** A distinct valid PNG head of `size` bytes. */
function png(seed: number, size = 64): Uint8Array {
  const bytes = new Uint8Array(size);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  new DataView(bytes.buffer).setUint32(16, seed);
  return bytes;
}

async function usage(ownerId: string) {
  return env.DB.prepare("SELECT artifact_count, asset_bytes, bundle_bytes FROM owner_usage WHERE owner_id = ?")
    .bind(ownerId)
    .first<{ artifact_count: number; asset_bytes: number; bundle_bytes: number }>();
}

async function publish(who: SignedIn, artifactId: string, markdown: string) {
  const bytes = new TextEncoder().encode(JSON.stringify({ databases: [], features: [], images: [], markdown, schema: 1, title: "Plan" }));
  const hash = await sha256Hex(bytes);
  const response = await exports.default.fetch(
    new Request(`https://cloud.test/v1/artifacts/${artifactId}/versions/${hash}`, {
      method: "PUT",
      headers: {
        authorization: `Bearer ${who.token}`,
        "x-bridge-device": who.device,
        "content-type": "application/json",
        "x-bridge-room-seq": "1",
      },
      body: bytes,
    }),
  );
  return { status: response.status, body: (await response.json()) as Refusal, hash, size: bytes.byteLength };
}

describe("limits", () => {
  it("defaults by owner kind, and an override replaces only its own column", async () => {
    const alice = await fixture.person("alice");
    const org = await fixture.organization();
    expect(await resolveOwnerQuota(env.DB, alice.ownerId)).toEqual({ ownerKind: "person", ...QUOTA_DEFAULTS.personal, maxPendingUploads: 50 });
    expect(QUOTA_DEFAULTS.personal).toEqual({ maxArtifacts: 200, maxTotalBytes: 536_870_912 });
    expect(await resolveOwnerQuota(env.DB, org.teamA)).toEqual({ ownerKind: "team", maxArtifacts: 2_000, maxTotalBytes: 5_368_709_120, maxPendingUploads: 50 });
    expect(await resolveOwnerQuota(env.DB, org.ownerId)).toEqual({ ownerKind: "org", maxArtifacts: 2_000, maxTotalBytes: 5_368_709_120, maxPendingUploads: 50 });
    await override(alice.ownerId, { max_artifacts: 7 });
    const changed = await resolveOwnerQuota(env.DB, alice.ownerId);
    expect(changed.maxArtifacts).toBe(7);
    expect(changed.maxTotalBytes).toBe(536_870_912);
    expect(sizeText(1)).toBe("1 byte");
    expect(sizeText(1024 ** 2 - 1)).toBe("1 MB");
    expect(sizeText(512 * 1024 ** 2 - 1)).toBe("512 MB");
    expect(sizeText(512 * 1024 ** 2 - 512 * 1024)).toBe("511.5 MB");
  });
});

describe("artifact count", () => {
  it("lets exactly the limit through a parallel burst, and refuses the rest with the numbers", async () => {
    const alice = await fixture.person("alice");
    await override(alice.ownerId, { max_artifacts: 5 });
    const pages = await Promise.all(Array.from({ length: 20 }, () => page(alice)));
    const answers = await Promise.all(pages.map((pageId) => share(alice, pageId)));
    expect(answers.filter((a) => a.status === 201)).toHaveLength(5);
    const refused = answers.filter((a) => a.status !== 201);
    expect(refused).toHaveLength(15);
    for (const answer of refused) {
      expect(answer.status).toBe(402);
      expect(answer.body).toMatchObject({ error: "quota_exceeded", resource: "artifacts", limit: 5, used: 5 });
      expect(answer.body.message).toBe("You have reached the limit of 5 shared pages. Delete one to share another.");
    }
    expect(await count("artifacts", "owner_id = ? AND deleted_at IS NULL", alice.ownerId)).toBe(5);
    expect(await count("audit_events", "actor_person_id = ? AND action = 'artifact.create'", alice.sub)).toBe(5);
    expect((await usage(alice.ownerId))?.artifact_count).toBe(5);
  });

  it("frees a slot when an artifact is deleted", async () => {
    const alice = await fixture.person("alice");
    await override(alice.ownerId, { max_artifacts: 1 });
    const first = await share(alice, await page(alice));
    expect(first.status).toBe(201);
    const second = await page(alice);
    expect((await share(alice, second)).status).toBe(402);
    const id = first.body.artifact?.id ?? "";
    expect((await callJson(`/v1/artifacts/${id}`, { method: "DELETE", token: alice.token, device: alice.device })).status).toBe(200);
    expect((await share(alice, second)).status).toBe(201);
  });

  it("speaks for a team or organization according to owner kind", async () => {
    const org = await fixture.organization();
    await override(org.teamA, { max_artifacts: 0 });
    const pageId = newPageId();
    expect((await pushPage(org.teamAdmin, pageId, org.teamA, [await wireUpdate(new Page().type("# Team"))])).status).toBe(200);
    const refused = await share(org.teamAdmin, pageId);
    expect(refused.status).toBe(402);
    expect(refused.body.message).toBe("This team has reached the limit of 0 shared pages. Delete one to share another.");

    await override(org.ownerId, { max_artifacts: 0 });
    const orgPageId = newPageId();
    expect((await pushPage(org.admin, orgPageId, org.ownerId, [await wireUpdate(new Page().type("# Org"))])).status).toBe(200);
    const orgRefused = await share(org.admin, orgPageId);
    expect(orgRefused.status).toBe(402);
    expect(orgRefused.body.message).toBe("This organization has reached the limit of 0 shared pages. Delete one to share another.");
  });
});

describe("bytes", () => {
  it("never counts past the byte limit when commits race, and retires refused pending uploads", async () => {
    const alice = await fixture.person("alice");
    const pageId = await page(alice);
    await override(alice.ownerId, { max_total_bytes: 64 * 3 });
    const images = Array.from({ length: 10 }, (_, i) => png(i + 1));
    const hashes = await Promise.all(images.map((bytes) => sha256Hex(bytes)));
    // Presign all ten while nothing is committed: only three fit, so presign
    // already stops the rest. Seed pending rows directly to race the commits.
    for (const [i, sha] of hashes.entries()) {
      await env.DB.prepare(
        `INSERT INTO owner_assets (owner_id, sha256, mime, size_bytes, status, uploaded_by, expires_at, created_at)
         VALUES (?1, ?2, 'image/png', 64, 'pending', ?3, ?4, ?5)`,
      )
        .bind(alice.ownerId, sha, alice.sub, new Date(Date.now() + 3_600_000).toISOString(), now())
        .run();
      await env.PAGES_BUCKET.put(assetKey(alice.ownerId, sha), images[i] as Uint8Array);
    }
    const answers = await Promise.all(hashes.map((sha) => commit(alice, pageId, sha)));
    expect(answers.filter((a) => a.status === 200)).toHaveLength(3);
    const refusedShas: string[] = [];
    for (const [i, answer] of answers.entries()) {
      if (answer.status === 200) continue;
      refusedShas.push(hashes[i] as string);
      expect(answer.status).toBe(402);
      expect(answer.body).toMatchObject({ error: "quota_exceeded", resource: "total_bytes", limit: 192, used: 192 });
    }
    expect((await usage(alice.ownerId))?.asset_bytes).toBe(192);
    expect(await count("owner_assets", "owner_id = ? AND status = 'committed'", alice.ownerId)).toBe(3);
    expect(await count("owner_assets", "owner_id = ? AND status = 'pending'", alice.ownerId)).toBe(0);
    for (const sha of refusedShas) {
      expect(await env.PAGES_BUCKET.head(assetKey(alice.ownerId, sha))).toBeNull();
    }
  });

  it("refuses a presign that would push committed plus pending past the limit, reporting pending bytes in used", async () => {
    const alice = await fixture.person("alice");
    const pageId = await page(alice);
    await override(alice.ownerId, { max_total_bytes: 100 });
    expect((await presign(alice, pageId, await sha256Hex(png(1)), 64)).body.status).toBe("upload");
    const refused = await presign(alice, pageId, await sha256Hex(png(2)), 64);
    expect(refused.status).toBe(402);
    expect(refused.body).toMatchObject({ error: "quota_exceeded", resource: "total_bytes", limit: 100, used: 64 });
    expect(refused.body.message).toBe("You have used all 100 bytes of storage for shared pages.");
  });

  it("caps live pending uploads at 50, blocks resurrecting expired rows past 50, and sends retry-after", async () => {
    const alice = await fixture.person("alice");
    const pageId = await page(alice);
    const hashes = await Promise.all(Array.from({ length: 105 }, (_, i) => sha256Hex(png(i + 100))));
    const firstBatch = await Promise.all(hashes.slice(0, 60).map((sha) => presign(alice, pageId, sha, 64)));
    expect(firstBatch.filter((a) => a.status === 200)).toHaveLength(50);
    for (const answer of firstBatch.filter((a) => a.status !== 200)) {
      expect(answer.status).toBe(429);
      expect(Number(answer.headers.get("retry-after"))).toBeGreaterThan(0);
      expect(answer.body).toMatchObject({ error: "quota_exceeded", resource: "pending_uploads", limit: 50, used: 50 });
    }
    expect(await count("owner_assets", "owner_id = ? AND status = 'pending'", alice.ownerId)).toBe(50);
    const livePending = hashes[firstBatch.findIndex((a) => a.status === 200)] as string;
    expect((await presign(alice, pageId, livePending, 64)).status).toBe(200);
    // Expire the first 50 rows, fill 50 fresh live rows, then verify an expired hash cannot bypass the cap.
    await env.DB.prepare("UPDATE owner_assets SET expires_at = ?2 WHERE owner_id = ?1").bind(alice.ownerId, "2000-01-01T00:00:00.000Z").run();
    const secondBatch = await Promise.all(hashes.slice(50, 100).map((sha) => presign(alice, pageId, sha, 64)));
    expect(secondBatch.filter((a) => a.status === 200)).toHaveLength(50);
    const resurrected = await presign(alice, pageId, livePending, 64);
    expect(resurrected.status).toBe(429);
    expect(resurrected.body).toMatchObject({ error: "quota_exceeded", resource: "pending_uploads", limit: 50, used: 50 });
  });

  it("refuses a publish past the limit before R2, keeps duplicate publishes idempotent at quota, and respects live pending bytes", async () => {
    const alice = await fixture.person("alice");
    const pageId = await page(alice);
    const made = await share(alice, pageId);
    const id = made.body.artifact?.id ?? "";
    const first = await publish(alice, id, "hello");
    expect(first.status).toBe(201);
    expect((await usage(alice.ownerId))?.bundle_bytes).toBe(first.size);
    // Idempotent republish succeeds even when the owner is already at or over max_total_bytes.
    await override(alice.ownerId, { max_total_bytes: first.size });
    const again = await publish(alice, id, "hello");
    expect(again.status).toBe(200);
    expect((await usage(alice.ownerId))?.bundle_bytes).toBe(first.size);

    await override(alice.ownerId, { max_total_bytes: first.size + 10 });
    const big = await publish(alice, id, "x".repeat(200));
    expect(big.status).toBe(402);
    expect(big.body).toMatchObject({ error: "quota_exceeded", resource: "total_bytes", used: first.size });
    expect(await env.PAGES_BUCKET.head(`artifacts/${id}/versions/${first.hash}.json`)).not.toBeNull();
    expect(await env.PAGES_BUCKET.head(`artifacts/${id}/versions/${big.hash}.json`)).toBeNull();
    expect((await usage(alice.ownerId))?.bundle_bytes).toBe(first.size);

    // A live pending asset reserves space against concurrent publishes too.
    await override(alice.ownerId, { max_total_bytes: first.size + 250 });
    expect((await presign(alice, pageId, await sha256Hex(png(999)), 200)).status).toBe(200);
    const blockedByPending = await publish(alice, id, "world");
    expect(blockedByPending.status).toBe(402);
    expect(blockedByPending.body).toMatchObject({ error: "quota_exceeded", resource: "total_bytes", used: first.size + 200 });
  });
});
